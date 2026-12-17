import { expect, test } from '@playwright/test';

import { login, newUsername, register, TEST_PASSWORD } from './helpers';

/**
 * 认证流程 E2E（任务 #84）。
 *
 * 三个测试共享同一个工号：workers=1 + fullyParallel=false 保证按文件内顺序串行执行，
 * 且后端在整个 run 内是同一进程、同一份 JSON 库，故 test1 注册的工号可被 test2/test3 复用。
 * 工号在模块加载时生成一次（含时间戳+随机），每次运行都是全新账号 → 幂等。
 */
const sharedUsername = newUsername();

test.describe('认证流程', () => {
	test('注册新账号并自动登录', async ({ page }) => {
		await register(page, sharedUsername);
		// 注册即登录：进入主界面，顶栏出现工号徽章（打开设置中心按钮）
		await expect(page.getByRole('heading', { name: '牛马待办' })).toBeVisible();
		await expect(page.getByRole('button', { name: '打开设置中心' })).toBeVisible();
	});

	test('已有账号可以登录', async ({ page }) => {
		// 复用上一个测试注册的工号（先登出态打开首页 → 登录）
		await login(page, sharedUsername);
		await expect(page.getByRole('button', { name: '打开设置中心' })).toBeVisible();
	});

	test('密码错误时显示提示且不进入主界面', async ({ page }) => {
		await page.goto('/');
		await page.getByRole('tab', { name: '打卡登录' }).click();
		await page.locator('#login-username').fill(sharedUsername);
		await page.locator('#login-password').fill('WrongPass999!');
		await page.getByRole('button', { name: /打卡！/ }).click();

		// 后端对「工号不存在/密码错误」统一 401，前端在 .login-error 展示梗式提示
		const errorBox = page.locator('.login-error');
		await expect(errorBox).toBeVisible();
		await expect(errorBox).toContainText('工号或密码不对');
		// 仍停留在登录页，未进入主界面
		await expect(page.getByRole('heading', { name: '牛马待办' })).toHaveCount(0);
	});
});

test.describe('登录表单前端校验', () => {
	test('工号为空时给出提示', async ({ page }) => {
		await page.goto('/');
		await page.getByRole('tab', { name: '打卡登录' }).click();
		await page.locator('#login-password').fill(TEST_PASSWORD);
		await page.getByRole('button', { name: /打卡！/ }).click();
		await expect(page.locator('.login-error')).toContainText('工号不能是空气');
	});
});
