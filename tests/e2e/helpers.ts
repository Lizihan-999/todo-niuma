import { expect, type Page } from '@playwright/test';

/**
 * E2E 共享辅助（任务 #84）。
 *
 * 说明：本应用的账号标识是「工号（用户名）」而非邮箱（见 LoginView.vue / routes/auth.ts），
 * 故这里统一用 username。注册即登录（后端 register 直接种 httpOnly cookie 并回显 user）。
 * 约束：username ≤ 30 字符、password ≥ 8 位（后端 validateRegister）。
 */

export const TEST_PASSWORD = 'TestPass123!';

/** 生成唯一工号：时间戳(base36) + 随机后缀，长度远小于 30，保证每次运行/每个测试互不冲突 */
export function newUsername(): string {
	return `e2e${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

/** 打开首页并等待登录界面就绪（启动探测登录态时会先显示「正在打卡…」加载屏） */
export async function gotoLogin(page: Page): Promise<void> {
	await page.goto('/');
	await expect(page.getByRole('tab', { name: '打卡登录' })).toBeVisible();
}

/** 主界面就绪断言：顶栏标题「牛马待办」出现即视为已登录 */
export async function expectLoggedIn(page: Page): Promise<void> {
	await expect(page.getByRole('heading', { name: '牛马待办' })).toBeVisible();
}

/** 注册新工号（注册即登录，成功后落到主界面） */
export async function register(
	page: Page,
	username: string,
	password: string = TEST_PASSWORD,
): Promise<void> {
	await gotoLogin(page);
	await page.getByRole('tab', { name: '新马注册' }).click();
	await page.locator('#login-username').fill(username);
	await page.locator('#login-password').fill(password);
	await page.getByRole('button', { name: /入职！/ }).click();
	await expectLoggedIn(page);
}

/** 已有工号登录 */
export async function login(
	page: Page,
	username: string,
	password: string = TEST_PASSWORD,
): Promise<void> {
	await gotoLogin(page);
	await page.getByRole('tab', { name: '打卡登录' }).click();
	await page.locator('#login-username').fill(username);
	await page.locator('#login-password').fill(password);
	await page.getByRole('button', { name: /打卡！/ }).click();
	await expectLoggedIn(page);
}

/** 一步到位：注册一个全新工号并登录，返回其凭据（默认随机工号） */
export async function registerAndLogin(
	page: Page,
	username: string = newUsername(),
	password: string = TEST_PASSWORD,
): Promise<{ username: string; password: string }> {
	await register(page, username, password);
	return { username, password };
}

/** 按标题定位任务项（li.task-item），用于把操作限定到具体某条任务，避免多条时误选 */
export function taskItem(page: Page, title: string) {
	return page.locator('li.task-item').filter({ hasText: title });
}

/** 创建一个任务并等待其出现在列表中 */
export async function createTask(page: Page, title: string): Promise<void> {
	await page.locator('#task-title').fill(title);
	await page.getByRole('button', { name: /上架新活/ }).click();
	await expect(taskItem(page, title)).toBeVisible();
}
