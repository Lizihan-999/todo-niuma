import { expect, test } from '@playwright/test';
import { createTask, newUsername, registerAndLogin, TEST_PASSWORD } from './helpers';

test('same-page logout and account switch clear tags, tasks and profile', async ({ page }) => {
	test.setTimeout(60_000);
	await registerAndLogin(page);
	await createTask(page, 'private-account-A-task');
	await page.getByLabel('新标签名', { exact: true }).fill('private-account-A-tag');
	await page.getByRole('button', { name: '贴！', exact: true }).click();
	await expect(page.locator('.tag-list')).toContainText('private-account-A-tag');
	await page.getByRole('button', { name: '打开设置中心' }).click();
	await page.getByPlaceholder('比如：搬砖小王子').fill('private-account-A-profile');
	await page.getByRole('button', { name: /保存档案/ }).click();
	await expect(page.locator('.user-name')).toHaveText('private-account-A-profile');
	await page.getByRole('button', { name: '关闭设置中心' }).click();
	await page.getByRole('button', { name: /下班打卡/ }).click();
	await page.getByRole('tab', { name: '新马注册' }).click();
	const username = newUsername();
	await page.locator('#login-username').fill(username);
	await page.locator('#login-password').fill(TEST_PASSWORD);
	await page.getByRole('button', { name: /入职！/ }).click();
	await expect(page.locator('.user-name')).toHaveText(username);
	await expect(page.locator('.tag-row')).toHaveCount(0);
	await expect(page.locator('li.task-item')).toHaveCount(0);
	await page.getByRole('button', { name: '打开设置中心' }).click();
	await expect(page.getByPlaceholder('比如：搬砖小王子')).toHaveValue('');
});

test('chat HTTP failure releases the input and a subsequent JSON fallback succeeds', async ({
	page,
}) => {
	test.setTimeout(60_000);
	await page.route('**/api/profile', async (route) => {
		const response = await route.fetch();
		if (!response.ok()) {
			await route.fulfill({ response });
			return;
		}
		const data = await response.json();
		await route.fulfill({
			response,
			json: { ...data, aiKey: { configured: true, masked: 'test-only' } },
		});
	});
	let sends = 0;
	await page.route('**/api/chat/**', async (route) => {
		const pathname = new URL(route.request().url()).pathname;
		if (pathname.endsWith('/send')) {
			sends++;
			await route.fulfill(
				sends === 1
					? { status: 500, json: { error: 'offline simulated failure' } }
					: {
							json: {
								sessionId: 'offline-session',
								reply: 'offline recovery succeeded',
								toolTrace: [],
								usage: {
									prompt_tokens: 1,
									completion_tokens: 1,
									byModel: {
										'qwen-plus': { prompt_tokens: 1, completion_tokens: 1 },
									},
									usageComplete: true,
								},
							},
						},
			);
		} else {
			await route.fulfill({
				json: pathname.endsWith('/care')
					? { care: null }
					: pathname.endsWith('/memories') || pathname.endsWith('/plans')
						? []
						: { sessions: [] },
			});
		}
	});
	await registerAndLogin(page);
	await page.getByRole('button', { name: /军师陪聊/ }).click();
	const panel = page.locator('aside[aria-label="军师陪聊面板"]');
	const input = panel.locator('textarea.chat-input');
	await input.fill('first');
	await panel.locator('.chat-send').click();
	await expect.poll(() => sends).toBe(1);
	await expect(input).toHaveValue('first');
	await expect(input).toBeEnabled();
	await input.fill('second');
	await panel.locator('.chat-send').click();
	await expect(panel).toContainText('offline recovery succeeded');
	expect(sends).toBe(2);
});
