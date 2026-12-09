import { test, expect } from '@playwright/test';
import { demoNodes } from '../dev/fixtures';

test('Hub 1.6.0 uses the provider base for node traffic and keeps legacy units', async ({ page }) => {
  const traffic = {
    traffic_limit: 1_000_000_000_000,
    month_used: 500_000_000_000,
    day_rx: 1_000_000_000,
    day_tx: 1_000_000,
    total_rx: 500_000_000_000,
    total_tx: 0,
    mem_total: 1_000_000_000,
  };
  const nodes = [
    { ...demoNodes[0], ...traffic, traffic_base: 1000 },
    { ...demoNodes[1], ...traffic },
  ];
  await page.routeWebSocket('**/api/ws*', () => {});
  await page.route('**/api/nodes', route => route.fulfill({ json: { nodes } }));
  await page.goto('/');

  const modern = page.getByRole('article').filter({ hasText: nodes[0].name });
  const legacy = page.getByRole('article').filter({ hasText: nodes[1].name });
  await expect(modern.locator('.traffic-copy')).toContainText('已用 500 GB / 1.00 TB');
  await expect(modern.locator('.traffic-copy strong')).toHaveText('500 GB');
  await expect(legacy.locator('.traffic-copy')).toContainText('已用 466 GB / 931 GB');
  await expect(modern.locator('.traffic-stamp b')).toHaveText('50%');
  await expect(legacy.locator('.traffic-stamp b')).toHaveText('50%');
  await expect(modern).toContainText('954 MB 内存');
  await expect(page.getByText('累计流量', { exact: false }).filter({ hasText: '931 GB' }).first()).toBeVisible();

  await page.goto(`/node/${nodes[0].id}`);
  await expect(page.getByText('↓ 1.00 GB · ↑ 1.00 MB', { exact: true })).toBeVisible();
});
