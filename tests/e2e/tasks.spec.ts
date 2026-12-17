import { expect, test } from '@playwright/test';

import { createTask, registerAndLogin, taskItem } from './helpers';

/**
 * 任务管理 E2E（任务 #84）：覆盖创建 / 打卡完成 / 编辑 / 删除。
 *
 * ⚠️ 关键前提：REPO_MODE=json 的 JsonRepo.listTasks 忽略 userId、返回**全局**任务列表
 * （本地逃生门仓储是单租户的，见 backend/src/repo.ts）。因此：
 *   - 不能假设「新用户列表为空」——同一 run 内所有测试、乃至复用的脏库里都可能有别的任务；
 *   - 所有断言必须按**唯一标题**把操作/校验限定到本测试自己创建的那条任务；
 *   - 标题带每次运行唯一的 nonce 后缀，杜绝与历史/并行数据撞名导致定位到多条。
 * 每个测试仍注册全新工号登录（beforeEach），保证鉴权路径独立。
 */
const nonce = Math.random().toString(36).slice(2, 8);

test.describe('任务管理', () => {
	test.beforeEach(async ({ page }) => {
		await registerAndLogin(page);
	});

	test('创建新任务后出现在列表中', async ({ page }) => {
		const title = `写完季度汇报 PPT-${nonce}`;
		await createTask(page, title);
		await expect(taskItem(page, title)).toBeVisible();
		// 提交后表单标题被清空，可继续领下一个活
		await expect(page.locator('#task-title')).toHaveValue('');
	});

	test('打卡完成任务后状态变更', async ({ page }) => {
		const title = `早上跑 5 公里-${nonce}`;
		await createTask(page, title);
		const item = taskItem(page, title);

		// 完成按钮 aria-label 初始为「标为完成」
		const check = item.getByRole('button', { name: '标为完成' });
		await expect(check).toBeVisible();
		await check.click();

		// 完成后：任务项获得 done 样式类，按钮 aria-label 翻转为「标为未完成」
		await expect(item).toHaveClass(/done/);
		await expect(item.getByRole('button', { name: '标为未完成' })).toBeVisible();
	});

	test('编辑任务标题后列表同步更新', async ({ page }) => {
		const title = `买咖啡豆-${nonce}`;
		const edited = `买精品咖啡豆-${nonce}`;
		await createTask(page, title);

		await taskItem(page, title).getByTitle('编辑').click();
		// 进入编辑态：表单标题变为「改活现场」，提交按钮变为「改好了」
		await expect(page.getByRole('heading', { name: '改活现场' })).toBeVisible();
		await page.locator('#task-title').fill(edited);
		await page.getByRole('button', { name: /改好了/ }).click();

		await expect(taskItem(page, edited)).toBeVisible();
		await expect(taskItem(page, title)).toHaveCount(0);
	});

	test('删除任务后从列表消失', async ({ page }) => {
		const title = `清理收件箱-${nonce}`;
		await createTask(page, title);

		// 删除走 window.confirm，必须先挂 dialog 处理器再点删除
		page.once('dialog', (dialog) => void dialog.accept());
		await taskItem(page, title).getByTitle('删除').click();

		// 只校验本测试创建的那条任务消失（全局库可能还有别的任务，不做空列表断言）
		await expect(taskItem(page, title)).toHaveCount(0);
	});
});
