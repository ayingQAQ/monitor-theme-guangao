import { memo, useEffect, useMemo, useState } from "react"
import {
  Area, AreaChart, Brush, CartesianGrid, ComposedChart, Line, ResponsiveContainer,
  Text, Tooltip, XAxis, YAxis, type DotItemDotProps, type XAxisTickContentProps,
} from "recharts"

import { Badge } from "@/components/ui/badge"
import { Country, Status } from "@/components/NodeCard"
import { api, type Node } from "@/lib/api"
import {
  axisBytes, axisTop, bytes, clockFor, cycle, despike, quarters, cpuName, FOREVER, money, osName, rate, RATE_FLOOR,
  rateAxis, tickClock, timeTicks, trafficBase, windows, withGaps,
} from "@/lib/format"

type Point = {
  ts: number
  cpu: number
  mem_used: number
  disk_used: number
  net_rx: number
  net_tx: number
  // Added by Hub 1.4.1. Older hubs omit these history averages; they are
  // optional and are not required to draw the existing resource charts.
  swap_used?: number
  tcp?: number
  udp?: number
  procs?: number
  // The highest rate the agent measured over one report interval within the
  // bucket, never below its mean. Absent from hubs predating it.
  net_rx_max?: number
  net_tx_max?: number
}
// `latency` is the bucket's median round trip, null when every probe in it timed
// out. `band` is the range its answers spanned, absent when they spanned nothing.
// `loss` is the percentage that timed out, absent when none did.
type PingPoint = {
  task_id: number
  ts: number
  latency: number | null
  band?: [number, number]
  loss?: number
}
/** Probe names by id, sent alongside the samples they label. */
type Probes = Record<string, string>
/**
 * Proportion of the whole window each probe lost, by id, absent for probes that
 * lost nothing. Sent because it cannot be derived here: every bucket's `loss` is
 * already a percentage of that bucket, so the sample counts it was divided by are
 * unavailable. Averaging them would weight a bucket holding one sample equally
 * with one holding twelve, and the window's first and last buckets are partial
 * regardless of what the probe does.
 */
type Loss = Record<string, number>

const AXIS = { stroke: "currentColor", fontSize: 11, tickLine: false, axisLine: false }

// No grow-in animation: it would spend 1.5 s drawing a line across the panel on
// every range change, on a page meant to be read at a glance, and on the latency
// chart across seven hundred points per probe.
const SERIES = { dot: false as const, strokeWidth: 1.5, isAnimationActive: false }

// A resource chart's series. A row with a gap on either side has no neighbour to
// draw a line to, so it is marked with a dot; without one, a node back for a
// single bucket after a stretch offline would not show at all.
const RESOURCE_SERIES = {
  ...SERIES,
  dot: ({ cx, cy, index, points, stroke }: DotItemDotProps) =>
    cy == null || points[index - 1]?.y != null || points[index + 1]?.y != null ? null : (
      <circle cx={cx} cy={cy} r={2} fill={stroke} />
    ),
}

// Nor does the tooltip slide. Entering a chart at its right edge, it appears
// beside the cursor first and would glide 400 ms back within the chart,
// overhanging the page by up to 140 px and flashing a horizontal scrollbar.
const TOOLTIP = {
  isAnimationActive: false,
  labelFormatter: (ts: unknown) => new Date(Number(ts)).toLocaleString("zh-CN"),
  contentStyle: { fontSize: 12 },
}

// One width for every stacked panel's value axis. Sized to their own labels --
// 40px under "100%", 68px under "172 MB" -- the four plot areas would be offset by
// 28px, placing a CPU spike and the network spike that caused it at different x.
//
// Every listed tick is drawn: the lists are spaced to fit, while recharts' own
// collision pass would nudge the top label 5 px inward, drop the tick beneath it,
// and thin the gridlines separately -- the CPU axis would lose its 30% gridline,
// and a rate axis of 1 KB/s to 100 MB/s its 10 MB/s label and two gridlines.
const VALUE_AXIS = { ...AXIS, width: 68, interval: 0 }

// Dedicated latency colours keep probes distinct without changing resource charts.
// Hiding a probe keeps its assigned colour; every latency series is a solid line.
const PALETTE = [
  { stroke: "var(--latency-1)" },
  { stroke: "var(--latency-2)" },
  { stroke: "var(--latency-3)" },
  { stroke: "var(--latency-4)" },
  { stroke: "var(--latency-5)" },
]
const TABS = [
  { key: "resources", label: "资源" },
  { key: "latency", label: "网络延迟" },
] as const

function Panel({ title, controls, children }: { title: string; controls?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div>
      <h4 className="mb-2 text-xs font-medium text-muted-foreground">{title}</h4>
      {controls}
      <div className="h-40 w-full text-muted-foreground">{children}</div>
    </div>
  )
}

// `narrow` tightens the padding on a phone, so the seven windows of a year of
// history fit one row of a 360px screen.
function Tab({ active, onClick, narrow = false, children }: {
  active: boolean
  onClick: () => void
  narrow?: boolean
  children: string
}) {
  return (
    <button
      aria-pressed={active}
      onClick={onClick}
      className={`rounded-md py-1 text-xs transition-colors ${narrow ? "px-1.5 sm:px-2.5" : "px-2.5"} ${
        active ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted"
      }`}
    >
      {children}
    </button>
  )
}

/**
 * How many samples of a probe's own series make up seven minutes of neighbours.
 *
 * The window the filter judges against has to be a duration, not a count: the
 * hub buckets a window to the `points` asked for below, so the same day arrives
 * as one-minute buckets on a desktop and two-minute ones on a phone, and a fixed
 * count would clip a five-minute stall on the first while keeping it on the
 * second. The smallest gap between the probe's samples is its spacing, the
 * bucket or its own interval if longer; a wider one is the node being offline.
 * Odd, so the window has a middle, and bounded so a sparse probe still has
 * neighbours and a dense one does not pay for a wide sort.
 */
function despikeWindow(points: { ts: number }[]): number {
  let step = Infinity
  for (let i = 1; i < points.length; i++) step = Math.min(step, points[i].ts - points[i - 1].ts)
  return Math.min(15, Math.max(3, Math.round(420 / step) | 1))
}

function Fact({ label, value }: { label: string; value?: string | number | null }) {
  if (value === null || value === undefined || value === "") return null
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="truncate text-sm">{value}</dd>
    </div>
  )
}

/**
 * `historyDays` is how far back the hub keeps history. Both tabs offer every
 * window within it: up to a day each ping is on the latency chart, and past it a
 * point is a bucket -- its median, the range its answers spanned and the share
 * lost -- which over a month shows a route's evening pattern a day cannot.
 */
export function NodeDetail({ node, historyDays }: { node: Node; historyDays: number }) {
  const base = trafficBase(node.traffic_base)
  const m = node.metrics
  return (
    <div className="space-y-4">
      {/* Wraps below the name on a phone, where the badges beside it would
          leave a 320px screen two characters of it. */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <div className="flex min-w-0 items-center gap-2">
          <Country node={node} />
          <h2 className="truncate text-lg font-medium" title={node.name}>{node.name}</h2>
        </div>
        <Status node={node} />
        {node.agent_version && (
          <Badge className="font-normal">
            agent {node.agent_version}
          </Badge>
        )}
      </div>

      {/* One flat grid of facts: one machine's spec sheet, where a box around
          a single topic would be just a box. Three across at lg, two at md, one
          on a phone -- a kernel version or a CPU model needs about 270px to
          stay whole. */}
      <dl className="grid gap-x-6 gap-y-3 md:grid-cols-2 lg:grid-cols-3">
        <Fact label="系统" value={[osName(node.os), node.kernel].filter(Boolean).join(" · ")} />
        <Fact
          label="CPU"
          value={node.cpu_name ? `${cpuName(node.cpu_name)} × ${node.cpu_cores}` : `${node.cpu_cores} 核`}
        />
        <Fact label="内存 / 硬盘" value={`${bytes(node.mem_total)} / ${bytes(node.disk_total)}`} />
        <Fact
          label="架构"
          value={[node.arch, node.virt !== "none" ? node.virt : "", m ? `${m.procs} 进程` : ""]
            .filter(Boolean)
            .join(" · ")}
        />
        <Fact label="今日流量" value={`↓ ${bytes(node.day_rx, undefined, base)} · ↑ ${bytes(node.day_tx, undefined, base)}`} />
        <Fact
          label="续费"
          value={[
            node.price > 0
              ? `${money(node.price, node.currency)} / ${cycle(node.billing_cycle)}`
              : "免费",
            node.expires_at ? `${node.expires_at} 到期` : FOREVER,
          ].join(" · ")}
        />
      </dl>

      {node.remark && (
        <p className="rounded-md bg-muted px-3 py-2 text-sm whitespace-pre-wrap">{node.remark}</p>
      )}

      <NodeHistory nodeId={node.id} memTotal={node.mem_total} diskTotal={node.disk_total} historyDays={historyDays} />
    </div>
  )
}

// History changes with its requested series, not with each live snapshot.
const NodeHistory = memo(function NodeHistory({ nodeId, memTotal, diskTotal, historyDays }: {
  nodeId: number; memTotal: number; diskTotal: number; historyDays: number;
}) {
  const ranges = useMemo(() => windows(historyDays), [historyDays])
  const [tab, setTab] = useState<(typeof TABS)[number]["key"]>("resources")
  // Each tab keeps its own range: a 7-day trend and a 1-hour trace answer
  // different questions.
  const [picked, setPicked] = useState({ resources: 6, latency: 6 })
  const hours = picked[tab]
  const [smooth, setSmooth] = useState(false)
  const [showRatePeaks, setShowRatePeaks] = useState(false)
  // Probes switched off. Hiding a slow one is what makes the fast ones readable,
  // as the axis rescales to what remains.
  const [hiddenProbes, setHiddenProbes] = useState<number[]>([])
  const [data, setData] = useState<{ metrics: Point[]; ping: PingPoint[]; probes: Probes; loss?: Loss } | null>(null)
  // Retained rather than folded into an empty result: a refused request and an
  // empty window are different answers, and the hub has reason to refuse this one
  // -- it caps how many history windows it builds concurrently. Rendered as an
  // empty window, a 503 would misdirect the reader.
  const [failed, setFailed] = useState("")
  const [attempt, setAttempt] = useState(0)
  // Where the brush has been dragged, so the axis reticks for the visible span
  // rather than retaining the whole window's ticks.
  const [zoom, setZoom] = useState<[number, number] | null>(null)
  // Where the chart begins on screen, so its height can occupy the remainder.
  const [chartTop, setChartTop] = useState(0)

  useEffect(() => {
    let active = true
    // The charts must not continue drawing the old range while the new one is in
    // flight.
    // oxlint-disable-next-line react/set-state-in-effect
    setData(null)
    // oxlint-disable-next-line react/set-state-in-effect
    setZoom(null)
    // oxlint-disable-next-line react/set-state-in-effect
    setFailed("")
    // What this screen can resolve, in device pixels, which is the unit the line
    // is drawn in: a 1280-wide retina panel has 2560 of them for a day of minutes.
    // Read here rather than from a ref, since the hub only thins further, an
    // approximate figure suffices, and the viewport is known before layout. A
    // rotation keeps whatever it fetched with.
    //
    // The tab determines which half is requested; the other accounted for a third
    // to two thirds of every response and was never drawn.
    const points = Math.round(globalThis.innerWidth * (globalThis.devicePixelRatio || 1))
    const series = tab === "latency" ? "ping" : "metrics"
    api<{ metrics: Point[]; ping: PingPoint[]; probes: Probes; loss?: Loss }>(
      `/nodes/${nodeId}/metrics?hours=${hours}&points=${points}&series=${series}`,
    )
      .then((next) => { if (active) setData(next) })
      .catch((e: Error) => {
        if (active) { setFailed(e.message); setData({ metrics: [], ping: [], probes: {} }) }
      })
    return () => { active = false }
  }, [nodeId, hours, tab, attempt])

  // One series per probe that reported, labelled from the names the samples
  // arrived with. Memoised, as are the two below: the node prop changes every few
  // seconds as live metrics arrive, and rebuilding the chart's data array on those
  // renders would reset the brush.
  const pingSeries = useMemo(
    () =>
      [...new Set((data?.ping ?? []).map((p) => p.task_id))]
        .map((id) => {
          // Timeouts are retained: dropping them would draw a probe losing half
          // its packets as an unbroken line, and one that never answered not at
          // all.
          const points = (data?.ping ?? []).filter((p) => p.task_id === id)
          // Taken from the hub rather than summed from the buckets above, each of
          // which is already a percentage of its own bucket, so averaging them
          // would report one lost round in thirteen as 50%. Left unrounded, since
          // `Math.round` would render 0.28% and 0.00% as the same badge, and the
          // absence of a badge denotes no loss.
          const loss = data?.loss?.[id] ?? 0
          return { id, name: data?.probes?.[id] ?? `探测 ${id}`, points, loss }
        })
        .filter((s) => s.points.length > 0),
    [data],
  )

  // The hub answers in seconds; the time axis requires milliseconds. Each rate
  // also spans from its mean to its peak, which is the band drawn behind the
  // line; without a peak the band has no height. The rates drawn are lifted to
  // the floor of their log axis, which has no zero, while `net_rx` and `net_tx`
  // keep the hub's figures for the tooltip.
  const metricRows = useMemo(() => {
    const lift = (v: number) => Math.max(v, RATE_FLOOR)
    return (data?.metrics ?? []).map((p) => ({
      ...p,
      ts: p.ts * 1_000,
      rx: lift(p.net_rx),
      tx: lift(p.net_tx),
      rx_band: [lift(p.net_rx), lift(p.net_rx_max ?? p.net_rx)],
      tx_band: [lift(p.net_tx), lift(p.net_tx_max ?? p.net_tx)],
    }))
  }, [data])
  // What the four panels draw: the rows above, broken where the node was silent.
  // The axes are fitted to the rows alone.
  const chartRows = useMemo(() => withGaps(metricRows), [metricRows])
  // The window's highest rate each way, or null from a hub that sends no peak:
  // a maximum of the means would be labelled a peak it is not.
  const peak = useMemo(() => {
    const rows = data?.metrics ?? []
    if (!rows.some((m) => m.net_rx_max !== undefined)) return null
    const max = (pick: (m: Point) => number | undefined) => rows.reduce((hi, m) => Math.max(hi, pick(m) ?? 0), 0)
    return { rx: max((m) => m.net_rx_max), tx: max((m) => m.net_tx_max) }
  }, [data])

  // Axes for the two panels with no capacity to measure against. CPU and a
  // transfer rate do not express fullness: against a fixed 0-100, a machine
  // sitting at 0.4% draws as a line along the panel's floor. Memory and disk keep
  // their totals as tops, where fullness is the entire question.
  const axes = useMemo(() => {
    const max = (pick: (m: (typeof metricRows)[number]) => number) =>
      metricRows.reduce((hi, m) => Math.max(hi, pick(m)), 0)
    // A floor of 4%, or a machine that never exceeds 0.4% would get an axis of
    // 0-0.4 and render every scheduler blip as a peak. Capped at 100.
    const cpu = axisTop(max((m) => m.cpu), 4, 100)
    return {
      cpu: { domain: [0, cpu], ticks: quarters(cpu) },
      // From the slowest rate drawn to the highest peak, so the band stays
      // within the panel.
      rate: rateAxis(
        metricRows.reduce((lo, m) => Math.min(lo, m.rx, m.tx), Infinity),
        max((m) => showRatePeaks ? Math.max(m.rx_band[1], m.tx_band[1]) : Math.max(m.rx, m.tx)),
      ),
    }
  }, [metricRows, showRatePeaks])

  const shownProbes = useMemo(
    () => pingSeries.filter((s) => !hiddenProbes.includes(s.id)),
    [pingSeries, hiddenProbes],
  )
  // Keyed on the full list, so a line keeps its shade when others are hidden.
  const style = (id: number) => PALETTE[pingSeries.findIndex((p) => p.id === id) % PALETTE.length]

  // The hub stamps every sample with its bucket rather than the second the probe
  // finished, so probes reporting at the bucket's rate share rows instead of each
  // contributing its own: a day of four probes is 717 rows rather than 2,868. A
  // slower probe leaves gaps in its own column, which is what `connectNulls`
  // addresses.
  //
  // Every probe and both versions of every sample are held here whether or not
  // they are on screen: recharts resets the brush when the data array changes
  // identity, and re-reads a controlled selection only when the index props
  // change, which they do not. Hiding a probe or enabling despiking therefore
  // selects a `dataKey` rather than rebuilding the array.
  const pingRows = useMemo(() => {
    const rows = new Map<
      number,
      { ts: number } & Record<string, number | [number, number] | null>
    >()
    for (const s of pingSeries) {
      const windowSize = despikeWindow(s.points)
      const smoothed = despike(s.points.map((p) => p.latency), windowSize)
      // The band spans the same outliers as the line, and with one probe on
      // screen it is what the axis is fitted to, so it is clipped alongside it
      // rather than left to pull the axis back open. The latency fills the
      // buckets that carry no band, keeping each filter's window dense.
      const lo = despike(s.points.map((p) => p.band?.[0] ?? p.latency), windowSize)
      const hi = despike(s.points.map((p) => p.band?.[1] ?? p.latency), windowSize)
      s.points.forEach((p, i) => {
        const row = rows.get(p.ts) ?? { ts: p.ts * 1_000 }
        row[`t${s.id}`] = p.latency
        row[`s${s.id}`] = smoothed[i]
        row[`l${s.id}`] = p.loss ?? 0
        // A bucket with a single answer carries no band and spans only that
        // answer. Left null, `connectNulls` would bridge the hours between the
        // few buckets that have one: 2 to 10 of 1,440 in a day, the widest gap
        // 803 minutes, drawn as one large wedge.
        row[`b${s.id}`] = p.band ?? (p.latency === null ? null : [p.latency, p.latency])
        // Taken as the span of three filtered series rather than a pair: the two
        // edges are filtered independently, so a bucket that answered slightly
        // faster than usual can trip the low edge alone and come back above the
        // high one -- [180, 178] against a line of 176, drawn backwards with the
        // line outside it.
        const [low, high] = [lo[i], hi[i]]
        row[`c${s.id}`] =
          low === null || high === null
            ? null
            : [Math.min(low, high, smoothed[i] ?? low), Math.max(low, high, smoothed[i] ?? high)]
        rows.set(p.ts, row)
      })
    }
    return [...rows.values()].sort((a, b) => a.ts - b.ts)
  }, [pingSeries])

  // A real time axis rather than the category axis recharts defaults to: on a
  // category axis ticks are selected by index, so a period the agent was offline
  // for collapses to nothing.
  const timeAxis = (rows: { ts: number }[], from = 0, to = rows.length - 1) => {
    // Explicit, or recharts places them at 05:14 and 10:22. Any that still collide
    // are dropped by `minTickGap`.
    const ticks = rows.length ? timeTicks(rows[from].ts, rows[to].ts) : []
    return {
      dataKey: "ts",
      type: "number" as const,
      domain: ["dataMin", "dataMax"] as const,
      ticks,
      tickFormatter: tickClock(ticks, hours),
      // Recharts measures tick widths outside the theme's font context. Anchor
      // the last label inside its actual timestamp instead of trusting that
      // estimate at the SVG's right edge (also after Brush zoom or resizing).
      tick: ({ x, y, index, visibleTicksCount, payload, className }: XAxisTickContentProps) => (
        <Text
          x={index === visibleTicksCount - 1 ? payload.coordinate : Number(x)}
          y={Number(y)} fontSize={11} fill="currentColor" verticalAnchor="start"
          textAnchor={index === visibleTicksCount - 1 ? "end" : "middle"}
          className={className}
        >{tickClock(ticks, hours)(payload.value)}</Text>
      ),
      minTickGap: hours > 24 ? 72 : 40,
      ...AXIS,
    }
  }

  return (
    <div className="space-y-4">
      <div className="space-y-2 border-t pt-4">
        <div className="flex gap-1">
          {TABS.map((t) => (
            <Tab key={t.key} active={tab === t.key} onClick={() => setTab(t.key)}>
              {t.label}
            </Tab>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {/* Wraps on a screen narrower than the seven windows of a year. */}
          <div className="flex flex-wrap gap-1">
            {ranges.map((r) => (
              <Tab
                key={r.hours}
                narrow
                active={hours === r.hours}
                onClick={() => setPicked((all) => ({ ...all, [tab]: r.hours }))}
              >
                {r.label}
              </Tab>
            ))}
          </div>
          {tab === "latency" && (
            <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={smooth}
                onChange={(e) => setSmooth(e.target.checked)}
                className="accent-foreground"
              />
              削峰
            </label>
          )}
        </div>
      </div>

      {!data ? (
        <div className="history-loading" role="status" aria-live="polite">
          <span className="history-loading-label">历史档案 · 正在调取</span>
          <p>正在加载历史数据…</p>
          <div className="history-loading-lines" aria-hidden="true"><i /><i /><i /></div>
        </div>
      ) : failed ? (
        <p className="py-8 text-center text-sm text-destructive" role="alert">
          读取历史数据失败：{failed}
          <button className="ml-2 underline" onClick={() => setAttempt((n) => n + 1)}>重试</button>
        </p>
      ) : tab === "latency" ? (
        pingSeries.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">这段时间没有延迟数据</p>
        ) : (
          // An explicit pixel height on the column, so the chart can be `flex-1`
          // within it while the legend takes what it needs: four probes are one row
          // of chips on a desktop and two on a phone, so any fixed reservation is
          // wrong on one of them.
          <div
            // `+ scrollY`, because getBoundingClientRect is measured from the
            // viewport and this callback runs on every render; a live node
            // re-renders every two seconds, so a scrolled page would re-derive the
            // height from a top that has moved.
            ref={(el) => {
              if (el) setChartTop(el.getBoundingClientRect().top + scrollY)
            }}
            style={
              chartTop
                ? { height: `calc(100svh - ${Math.round(chartTop)}px - 1rem)` }
                : undefined
            }
            className="flex min-h-72 flex-col gap-3">
            {/* `min-h-0` is what makes `flex-1` a real number rather than the
                content's own height: ResponsiveContainer reads its parent, and
                a flex child not told it may shrink reports whatever the SVG
                last was. The column above has a height in pixels, so this
                resolves at layout instead of coming back 0. */}
            <div className="min-h-0 w-full flex-1 text-muted-foreground">
              {shownProbes.length === 0 ? (
                <p className="py-8 text-center text-sm">没有选中任何探测</p>
              ) : (
                <ResponsiveContainer>
                  <ComposedChart data={pingRows}>
                    <CartesianGrid strokeDasharray="3 3" className="stroke-border" vertical={false} />
                    <XAxis
                      {...timeAxis(
                        pingRows,
                        Math.min(zoom?.[0] ?? 0, pingRows.length - 1),
                        Math.min(zoom?.[1] ?? pingRows.length - 1, pingRows.length - 1),
                      )}
                    />
                    {/* Not anchored at zero: these lines live in a narrow band
                        far from it, and zero flattens every wobble. */}
                    <YAxis unit="ms" width={52} domain={["auto", "auto"]} {...AXIS} />
                    <Tooltip
                      {...TOOLTIP}
                      // The line is drawn from what answered, so without this a
                      // bucket that lost most of its packets reads as normal.
                      // `dataKey` is `t7`/`s7`; the loss sits at `l7`.
                      //
                      // Rounded because a clipped sample carries the median of
                      // an even window, which falls between two of the whole
                      // milliseconds the hub stores.
                      formatter={(v, name, item) => {
                        const loss = Number(item?.payload?.[`l${String(item.dataKey).slice(1)}`] ?? 0)
                        return [`${Math.round(Number(v))} ms${loss > 0 ? ` · 丢 ${loss}%` : ""}`, name]
                      }}
                    />
                    {/* Behind the line, the range that bucket's answers
                        spanned -- Smokeping's "smoke". At the day window a
                        bucket moves 63 ms at the 90th percentile against the
                        25 ms the trend moves, so a line alone draws the smaller
                        of the two.

                        Only with one probe on screen: rendered for four, the
                        bands overlap into a fog and their extremes drag the
                        axis from 165-385 out to 140-420. */}
                    {shownProbes.length === 1 &&
                      shownProbes.map((s) => (
                        <Area
                          key={`band${s.id}`}
                          dataKey={`${smooth ? "c" : "b"}${s.id}`}
                          stroke="none"
                          fill={style(s.id).stroke}
                          fillOpacity={0.16}
                          isAnimationActive={false}
                          tooltipType="none"
                          legendType="none"
                          connectNulls
                        />
                      ))}
                    {shownProbes.map((s) => (
                      <Line
                        key={s.id}
                        dataKey={`${smooth ? "s" : "t"}${s.id}`}
                        name={s.name}
                        stroke={style(s.id).stroke}
                        {...SERIES}
                        connectNulls
                      />
                    ))}
                    {/* Drag either handle to zoom into a stretch of the trend. */}
                    <Brush
                      dataKey="ts"
                      height={22}
                      travellerWidth={8}
                      tickFormatter={clockFor(hours)}
                      className="fill-muted"
                      stroke="var(--color-muted-foreground)"
                      onChange={(r) => setZoom([r.startIndex ?? 0, r.endIndex ?? pingRows.length - 1])}
                    />
                  </ComposedChart>
                </ResponsiveContainer>
              )}
            </div>

            {/* Under the chart: what it covers is picked at the top, what is
                drawn in it is picked here. Recharts paints the brush into the
                same SVG as the axis, so this is as close beneath as HTML
                sits. */}
            {(pingSeries.length > 1 || pingSeries.some((s) => s.loss > 0)) && (
              <div className="flex flex-wrap items-center justify-center gap-1.5">
                {pingSeries.map((s) => {
                  const shown = !hiddenProbes.includes(s.id)
                  return (
                    <button
                      key={s.id}
                      aria-pressed={shown}
                      onClick={() =>
                        setHiddenProbes((h) => (shown ? [...h, s.id] : h.filter((id) => id !== s.id)))
                      }
                      className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-opacity ${
                        shown ? "" : "opacity-40"
                      }`}
                    >
                      {/* The swatch carries the same shade and dash as the line. */}
                      <svg width="14" height="6" className="shrink-0" aria-hidden>
                        <line
                          x1="0"
                          y1="3"
                          x2="14"
                          y2="3"
                          stroke={style(s.id).stroke}
                          strokeWidth="2"
                        />
                      </svg>
                      {s.name}
                      {/* The line is only what answered, so a probe dropping
                          half its packets draws like a healthy one. */}
                      {s.loss > 0 && (
                        <span className="tnum opacity-60">
                          丢 {s.loss < 1 ? "<1" : Math.round(s.loss)}%
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        )
      ) : data.metrics.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted-foreground">这段时间没有历史数据</p>
      ) : (
        <div className="space-y-5">
          <Panel title="CPU">
            <ResponsiveContainer>
              <AreaChart data={chartRows}>
                <CartesianGrid strokeDasharray="3 3" className="stroke-border" vertical={false} />
                <XAxis {...timeAxis(chartRows)} />
                <YAxis {...axes.cpu} unit="%" {...VALUE_AXIS} />
                <Tooltip {...TOOLTIP} formatter={(v) => [`${Number(v).toFixed(1)}%`, "CPU"]} />
                <Area dataKey="cpu" stroke="var(--color-chart-1)" fill="var(--color-chart-1)" fillOpacity={0.15} {...RESOURCE_SERIES} />
              </AreaChart>
            </ResponsiveContainer>
          </Panel>

          {/* The axis top is the machine's memory, so the line's height is the
              fraction in use whatever range is picked. Tracking the window's
              own maximum, which is what an area chart does by default, puts
              127 MB of a 457 MB box at the top of the panel. The size is in the
              title because the axis top is claiming it. */}
          <Panel title={`内存 · ${bytes(memTotal)}`}>
            <ResponsiveContainer>
              <AreaChart data={chartRows}>
                <CartesianGrid strokeDasharray="3 3" className="stroke-border" vertical={false} />
                <XAxis {...timeAxis(chartRows)} />
                <YAxis domain={[0, memTotal]} ticks={quarters(memTotal)} tickFormatter={axisBytes} {...VALUE_AXIS} />
                <Tooltip {...TOOLTIP} formatter={(v) => bytes(Number(v))} />
                <Area dataKey="mem_used" name="内存" stroke="var(--color-chart-2)" fill="var(--color-chart-2)" fillOpacity={0.15} {...RESOURCE_SERIES} />
              </AreaChart>
            </ResponsiveContainer>
          </Panel>

          {/* A rate has no total to be a fraction of, and its range spans orders
              of magnitude: a week of one node runs from 0.2 KB/s idle to bursts
              of 70 MB/s. Fitted to the bursts, a linear axis would draw the
              median minute less than a pixel above the floor on seven of nine
              nodes at the day window, so this one is logarithmic, each tenfold
              step the same height.

              The line is the bucket's mean, so it integrates to the traffic
              totals, and a 15-second speed test averaged over its minute draws
              at a quarter of the rate it ran at. The band behind it reaches the
              highest rate measured within the bucket. It is optional so the
              default chart reads as two mean lines, with exact peaks retained
              in the title and tooltip. No smoothing changes the measurements. */}
          <section aria-label="网络速率历史图">
            <Panel
              title={peak ? `网络速率 · 峰值 ↓ ${rate(peak.rx)} · ↑ ${rate(peak.tx)}` : "网络速率"}
              controls={(
                <div className="network-chart-controls">
                  <div className="network-chart-legend">
                    <span className="network-download"><i aria-hidden="true" />下行均值</span>
                    <span className="network-upload"><i aria-hidden="true" />上行均值</span>
                  </div>
                  {peak && <button type="button" aria-pressed={showRatePeaks} onClick={() => setShowRatePeaks(!showRatePeaks)}>峰值区间</button>}
                </div>
              )}
            >
              <ResponsiveContainer>
                <ComposedChart data={chartRows}>
                  <CartesianGrid strokeDasharray="3 6" strokeOpacity={0.45} className="stroke-border" vertical={false} />
                  <XAxis {...timeAxis(chartRows)} />
                  <YAxis scale="log" {...axes.rate} tickFormatter={axisBytes} unit="/s" {...VALUE_AXIS} />
                  <Tooltip
                    {...TOOLTIP}
                    // The hub's figures rather than `v`, which is lifted to the
                    // axis floor.
                    formatter={(_, name, item) => {
                      const mean = item?.payload?.[`net_${item.dataKey}`]
                      const top = item?.payload?.[`net_${item.dataKey}_max`]
                      return [top === undefined ? rate(mean) : `均值 ${rate(mean)} · 峰值 ${rate(top)}`, name]
                    }}
                  />
                  {showRatePeaks && [
                    { key: "rx", stroke: "var(--chart-2)" },
                    { key: "tx", stroke: "var(--chart-1)" },
                  ].map((s) => (
                    <Area
                      key={s.key}
                      dataKey={`${s.key}_band`}
                      stroke="none"
                      fill={s.stroke}
                      fillOpacity={0.07}
                      isAnimationActive={false}
                      tooltipType="none"
                      legendType="none"
                    />
                  ))}
                  <Line dataKey="rx" name="下行均值" stroke="var(--chart-2)" {...RESOURCE_SERIES} strokeWidth={2} />
                  <Line dataKey="tx" name="上行均值" stroke="var(--chart-1)" {...RESOURCE_SERIES} strokeWidth={2} />
                </ComposedChart>
              </ResponsiveContainer>
            </Panel>
            </section>

          {/* The disk it is filling, for the same reason as memory: a node
              using 2.7% of its disk draws along the top of the panel when the
              axis tracks the window's own maximum. */}
          <Panel title={`硬盘 · ${bytes(diskTotal)}`}>
            <ResponsiveContainer>
              <AreaChart data={chartRows}>
                <CartesianGrid strokeDasharray="3 3" className="stroke-border" vertical={false} />
                <XAxis {...timeAxis(chartRows)} />
                <YAxis domain={[0, diskTotal]} ticks={quarters(diskTotal)} tickFormatter={axisBytes} {...VALUE_AXIS} />
                <Tooltip {...TOOLTIP} formatter={(v) => bytes(Number(v))} />
                <Area dataKey="disk_used" name="硬盘" stroke="var(--color-chart-2)" fill="var(--color-chart-2)" fillOpacity={0.15} {...RESOURCE_SERIES} />
              </AreaChart>
            </ResponsiveContainer>
          </Panel>
        </div>
      )}
    </div>
  )
})
