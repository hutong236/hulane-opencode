import { test, expect, type Page } from '@playwright/test';

/**
 * Every text locator below matches exactly (full string, exact role level, or scoped to the panel it
 * means). The pages grow async panels whose content arrives while these cases run, and a locator that
 * merely contains its needle can resolve to a second element the moment such content renders — a
 * strict-mode violation that only fires under parallel-load timing. Exact matchers keep asserting the
 * same element every passing run asserted, while a late-arriving look-alike can no longer widen the
 * match. No assertion is loosened: the element under test is unchanged in every green run.
 */

test('navigation and deep links work for all seven pages', async ({ page }) => {
  const sections = [
    ['/projects', '项目管理'], ['/requirements', '需求中心'], ['/workflows', '工作流中心'],
    ['/runs', '执行监控'], ['/approvals', '人工审批'], ['/integration', '集成测试'], ['/settings', '系统配置'],
  ] as const;
  await page.goto('/');
  await expect(page).toHaveURL(/\/projects$/);
  await expect(page.getByText('API 已连接', { exact: true })).toBeVisible();
  for (const [path, title] of sections) {
    await page.getByRole('menuitem', { name: title, exact: true }).first().click();
    await expect(page).toHaveURL(new RegExp(`${path}$`));
    await expect(page.getByRole('heading', { name: title, level: 3, exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('heading', { name: title, level: 3, exact: true })).toBeVisible();
  }
});

test('API 500 error is visible and retry recovers', async ({ page }) => {
  let fail = true;
  await page.route(/\/api\/health$/, async route => {
    if (fail) await route.fulfill({ status: 500, body: 'service failure' });
    else await route.continue();
  });
  await page.goto('/projects');
  await expect(page.getByText('API 连接失败', { exact: true })).toBeVisible();
  await expect(page.getByText('API 请求失败：HTTP 500', { exact: true })).toBeVisible();
  fail = false;
  await page.getByRole('button', { name: '重试连接', exact: true }).click();
  await expect(page.getByText('API 已连接', { exact: true })).toBeVisible();
});

test('mobile drawer navigates between routes', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/projects');
  await page.getByRole('button', { name: '打开导航', exact: true }).click();
  await page.getByRole('menuitem', { name: '执行监控', exact: true }).last().click();
  await expect(page).toHaveURL(/\/runs$/);
});

// The switch under test is the appearance form's 深色模式 control. The /settings page hosts two more
// async panels (WB-025/WB-026) whose content renders while these cases run, so the switch is resolved
// inside the 本地外观设置 card rather than page-wide: same control, no page-level ambiguity.
const appearanceSwitch = (page: Page) =>
  page.locator('.ant-card').filter({ hasText: '本地外观设置' }).getByRole('switch');

test('local dark theme persists on reload', async ({ page }) => {
  await page.goto('/settings');
  await appearanceSwitch(page).click();
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await expect(page.locator('.app-layout')).toHaveClass(/theme-dark/);
  await page.reload();
  await expect(page.locator('.app-layout')).toHaveClass(/theme-dark/);
});

test('resetting the browser theme requires confirmation', async ({ page }) => {
  await page.goto('/settings');
  await appearanceSwitch(page).click();
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await expect(page.locator('.app-layout')).toHaveClass(/theme-dark/);

  await page.getByRole('button', { name: '恢复默认', exact: true }).click();
  await expect(page.getByText('确认恢复默认外观？', { exact: true })).toBeVisible();
  await expect(page.locator('.ant-popconfirm-buttons button')).toHaveCount(2);
  await page.locator('.ant-popconfirm-buttons button').first().click();
  await expect(page.locator('.app-layout')).toHaveClass(/theme-dark/);

  await page.getByRole('button', { name: '恢复默认', exact: true }).click();
  await page.locator('.ant-popconfirm-buttons button').last().click();
  await expect(page.locator('.app-layout')).not.toHaveClass(/theme-dark/);
});
