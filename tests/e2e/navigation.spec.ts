import { expect, test } from '@playwright/test';

import { registerAndLogin } from './helpers';

/**
 * 面板导航 E2E（任务 #84）：验证顶栏各抽屉面板可开合。
 * 面板均为懒加载异步组件（defineAsyncComponent），点击后需等待其挂载可见。
 * 用 aside[aria-label] 精确定位面板，避免与主布局里的 <aside class="side"> 侧栏混淆。
 */
test.describe('面板导航', () => {
	test.beforeEach(async ({ page }) => {
		await registerAndLogin(page);
	});

	test('可以打开并关闭牛马军师面板', async ({ page }) => {
		const panel = page.locator('aside[aria-label="牛马军师面板"]');
		await expect(panel).toHaveCount(0);

		await page.getByRole('button', { name: /牛马军师/ }).click();
		await expect(panel).toBeVisible();
		await expect(panel.getByRole('heading', { name: /牛马军师/ })).toBeVisible();

		// 关闭按钮（aria-label「关闭军师面板」）收起面板
		await panel.getByRole('button', { name: '关闭军师面板' }).click();
		await expect(panel).toHaveCount(0);
	});

	test('可以打开并关闭知识库面板', async ({ page }) => {
		const panel = page.locator('aside[aria-label="知识库面板"]');
		await expect(panel).toHaveCount(0);

		await page.getByRole('button', { name: /知识库/ }).click();
		await expect(panel).toBeVisible();
		await expect(panel.getByRole('heading', { name: /知识库/ })).toBeVisible();

		await panel.getByRole('button', { name: '关闭知识库面板' }).click();
		await expect(panel).toHaveCount(0);
	});

	test('点击工号徽章打开设置中心', async ({ page }) => {
		await page.getByRole('button', { name: '打开设置中心' }).click();
		// 设置中心面板挂载后，其 aria-expanded 同步为 true
		await expect(page.getByRole('button', { name: '打开设置中心' })).toHaveAttribute(
			'aria-expanded',
			'true',
		);
	});
});
