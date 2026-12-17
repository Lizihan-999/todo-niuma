import { expect, test } from '@playwright/test';
import { registerAndLogin } from './helpers';

test('goal plan review, selection and reload recovery', async ({ page }) => {
	test.skip(process.env.E2E_GOAL_PLAN !== 'on');
	test.setTimeout(60_000);
	let plan: Record<string, unknown> | null = null;
	let submitted: Record<string, unknown> | null = null;
	await page.route('**/api/chat/**', async (route) => {
		const url = new URL(route.request().url());
		if (url.pathname === '/api/chat/plans' && route.request().method() === 'GET') {
			await route.fulfill({ json: plan ? [plan] : [] });
			return;
		}
		if (url.pathname === '/api/chat/plans' && route.request().method() === 'POST') {
			const body = route.request().postDataJSON() as { runId: string; goal: string };
			plan = {
				runId: body.runId,
				kind: 'goal',
				sessionId: body.runId,
				goal: body.goal,
				model: 'qwen-plus',
				weekStart: null,
				targetDate: null,
				draftVersion: 2,
				progress: [],
				status: 'awaiting_approval',
				createdTaskIds: [],
				leaseExpiresAt: null,
				errorCode: null,
				errorMessage: null,
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				approved: null,
				draft: [
					{
						id: crypto.randomUUID(),
						title: '准备题目',
						phaseId: 'phase-a',
						phaseTitle: '准备',
						priority: 'medium',
					},
					{
						id: crypto.randomUUID(),
						title: '模拟面试',
						phaseId: 'phase-b',
						phaseTitle: '演练',
						priority: 'high',
					},
				],
			};
			await route.fulfill({ json: plan });
			return;
		}
		if (url.pathname.endsWith('/decision')) {
			submitted = route.request().postDataJSON() as Record<string, unknown>;
			const draftItems = (plan?.draft ?? []) as Array<{ id: string; phaseId: string }>;
			const selected = (submitted.items as Array<Record<string, unknown>>)
				.filter((item) => item.selected)
				.map((item) => ({
					...item,
					phaseId: draftItems.find((draft) => draft.id === item.id)?.phaseId,
					phaseTitle: '准备',
					taskId: 'task-created',
				}));
			plan = {
				...plan,
				status: 'completed',
				approved: selected,
				createdTaskIds: ['task-created'],
				progress: selected.map((item) => ({
					itemId: item.id,
					taskId: 'task-created',
					phaseId: 'phase-a',
					created: true,
					completed: false,
					missing: false,
				})),
			};
			await route.fulfill({ json: plan });
			return;
		}
		if (url.pathname === '/api/chat/sessions') {
			await route.fulfill({
				json: plan
					? [
							{
								id: plan.runId,
								title: '目标规划',
								summary: null,
								msgCount: 0,
								lastActiveAt: new Date().toISOString(),
							},
						]
					: [],
			});
			return;
		}
		if (url.pathname.startsWith('/api/chat/sessions/')) {
			await route.fulfill({ json: { messages: [], usage: { tokensIn: 0, tokensOut: 0 } } });
			return;
		}
		await route.fulfill({ json: url.pathname.endsWith('/care') ? { care: null } : [] });
	});
	await registerAndLogin(page);
	await page.getByRole('button', { name: /军师陪聊/ }).click();
	const panel = page.locator('aside[aria-label="军师陪聊面板"]');
	await panel.locator('textarea.chat-input').fill('准备后端面试');
	await panel.getByRole('button', { name: '规划目标' }).click();
	await expect(panel.getByLabel('任务标题').first()).toHaveValue('准备题目');
	await panel.getByLabel('任务标题').first().fill('准备 TypeScript 题目');
	await panel.getByLabel('优先级').first().selectOption('high');
	await panel.getByLabel('任务日期，可留空').first().fill('2026-09-30');
	await panel.getByLabel('选择任务').nth(1).uncheck();
	await panel.getByRole('button', { name: '确认创建' }).click();
	await expect(panel.getByText('准备：完成 0 / 1')).toBeVisible();
	expect(submitted).toBeDefined();
	const submittedItems = submitted!.items as Array<Record<string, unknown>>;
	expect(submittedItems[0].title).toBe('准备 TypeScript 题目');
	expect(submittedItems[0].priority).toBe('high');
	expect(submittedItems[0].dueDate).toBe('2026-09-30');
	expect(submittedItems[1].selected).toBe(false);
	await page.reload();
	await page.getByRole('button', { name: /军师陪聊/ }).click();
	await expect(page.getByText('准备：完成 0 / 1')).toBeVisible();
});

test('network retry reuses the same plan run ID', async ({ page }) => {
	test.skip(process.env.E2E_GOAL_PLAN !== 'on');
	const ids: string[] = [];
	await page.route('**/api/chat/**', async (route) => {
		const path = new URL(route.request().url()).pathname;
		if (path === '/api/chat/plans' && route.request().method() === 'POST') {
			ids.push((route.request().postDataJSON() as { runId: string }).runId);
			await route.fulfill(
				ids.length === 1
					? { status: 503, json: { error: 'network lost' } }
					: {
							json: {
								runId: ids[0],
								sessionId: ids[0],
								goal: '准备考试',
								model: 'qwen-plus',
								kind: 'goal',
								weekStart: null,
								targetDate: null,
								draftVersion: 2,
								progress: [],
								status: 'awaiting_approval',
								draft: [],
								approved: null,
								createdTaskIds: [],
								leaseExpiresAt: null,
								errorCode: null,
								errorMessage: null,
								createdAt: new Date().toISOString(),
								updatedAt: new Date().toISOString(),
							},
						},
			);
			return;
		}
		if (path === '/api/chat/plans') {
			await route.fulfill({ json: [] });
			return;
		}
		if (path === '/api/chat/sessions') {
			await route.fulfill({ json: [] });
			return;
		}
		if (path.startsWith('/api/chat/sessions/')) {
			await route.fulfill({ json: { messages: [], usage: { tokensIn: 0, tokensOut: 0 } } });
			return;
		}
		await route.fulfill({ json: path.endsWith('/care') ? { care: null } : [] });
	});
	await registerAndLogin(page);
	await page.getByRole('button', { name: /军师陪聊/ }).click();
	const panel = page.locator('aside[aria-label="军师陪聊面板"]');
	await panel.locator('textarea.chat-input').fill('准备考试');
	await panel.getByRole('button', { name: '规划目标' }).click();
	await expect.poll(() => ids.length).toBe(1);
	await panel.getByRole('button', { name: '规划目标' }).click();
	await expect.poll(() => ids.length).toBe(2);
	expect(ids[0]).toBe(ids[1]);
});
