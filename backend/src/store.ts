import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Tag, Task } from '@todo/shared';
import { PRIORITIES } from './validate.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 默认落盘路径：backend/data/db.json（未被 TODO_DB_PATH 覆盖时的唯一真相）。 */
const DEFAULT_DB_PATH = path.join(__dirname, '..', 'data', 'db.json');

/**
 * 兼容既有导出：默认 db.json 路径常量。
 * 注意：实际读写一律经 resolveDbPath()（惰性读 env），本常量仅为默认值/向后兼容用途；
 * 目前仓库内无其它模块 import 它。
 */
export const DB_PATH = DEFAULT_DB_PATH;

/**
 * 运行时真实 db.json 路径（F-2b 测试隔离）。
 * 惰性读 process.env.TODO_DB_PATH：未设置则回落默认 backend/data/db.json（生产/开发行为逐字不变）；
 * 设置后（如测试预加载 tests/_isolate-db.ts 指向 os.tmpdir()）则把落盘重定向到临时文件，
 * 使「跑测试绝不改写开发者真实 db.json」。
 * 采用惰性（每次读写时求值）而非模块加载期定值：即便 env 在 store.ts 被 import 之后、
 * 首次读写之前才设置，也能生效——比模块级常量更鲁棒。
 */
function resolveDbPath(): string {
	return process.env.TODO_DB_PATH ?? DEFAULT_DB_PATH;
}

export interface Db {
	tasks: Task[];
	tags: Tag[];
}

/** 进程内共享的可变数据库对象，所有路由直接读写它。 */
export const db: Db = { tasks: [], tags: [] };

function isValidDb(value: unknown): value is Db {
	if (typeof value !== 'object' || value === null) return false;
	const candidate = value as Partial<Db>;
	return Array.isArray(candidate.tasks) && Array.isArray(candidate.tags);
}

/** 单个任务的最小形状校验：运行时必需字段齐全且类型正确，否则视为畸形 */
function isValidTask(value: unknown): value is Task {
	if (typeof value !== 'object' || value === null) return false;
	const t = value as Record<string, unknown>;
	return (
		typeof t.id === 'string' &&
		typeof t.title === 'string' &&
		typeof t.completed === 'boolean' &&
		typeof t.priority === 'string' &&
		(PRIORITIES as readonly string[]).includes(t.priority) &&
		Array.isArray(t.tagIds) &&
		t.tagIds.every((id) => typeof id === 'string') &&
		typeof t.createdAt === 'string' &&
		typeof t.updatedAt === 'string' &&
		(t.description === undefined || typeof t.description === 'string') &&
		(t.dueDate === undefined || typeof t.dueDate === 'string') &&
		// 五期：recurrence 必须 undefined-tolerant——旧 db.json 里的任务没有该字段。
		// 若按必填校验（typeof === 'string'），存量任务会被 sanitizeDb 的 .filter() 静默丢弃、
		// 再被 loadDb 立即落盘覆盖（不同于 JSON.parse 失败路径会先备份）→ 本地数据不可恢复丢失。
		(t.recurrence === undefined || t.recurrence === 'once' || t.recurrence === 'daily')
	);
}

/** 单个标签的最小形状校验 */
function isValidTag(value: unknown): value is Tag {
	if (typeof value !== 'object' || value === null) return false;
	const t = value as Record<string, unknown>;
	return (
		typeof t.id === 'string' &&
		typeof t.name === 'string' &&
		typeof t.createdAt === 'string' &&
		(t.color === undefined || typeof t.color === 'string')
	);
}

/** 元素级清洗：过滤畸形任务/标签（保留合法项），返回各自剔除数量 */
function sanitizeDb(parsed: Db): {
	tasks: Task[];
	tags: Tag[];
	droppedTasks: number;
	droppedTags: number;
} {
	const tasks = parsed.tasks.filter(isValidTask);
	const tags = parsed.tags.filter(isValidTag);
	return {
		tasks,
		tags,
		droppedTasks: parsed.tasks.length - tasks.length,
		droppedTags: parsed.tags.length - tags.length,
	};
}

/**
 * 启动时加载 db.json：
 * - 文件不存在 → 初始化为空库 { tasks: [], tags: [] }
 * - 文件存在但读取失败（权限/被占用/是目录）→ 告警并以空库启动
 * - JSON.parse 失败或顶层形状非法 → 备份为 db.json.bak-<时间戳>（备份失败仅告警）并重建空库
 * - 元素畸形（如任务缺必需字段）→ 过滤剔除并告警，保留其余合法数据
 *
 * 返回 true 表示需要立即把内存中的干净数据落盘（调用方应紧接着 saveDb）。
 */
export function loadDb(): boolean {
	const dbPath = resolveDbPath();
	let raw: string;
	try {
		raw = fs.readFileSync(dbPath, 'utf8');
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
			db.tasks = [];
			db.tags = [];
			return false;
		}
		console.warn(`[store] db.json 读取失败（${(err as Error).message}），以空库启动`);
		db.tasks = [];
		db.tags = [];
		return true;
	}

	// F-2a：剥离可能存在的 UTF-8 BOM（EF BB BF）。Node 的 'utf8' 解码**不会**去掉 BOM，
	// 带 BOM 时 JSON.parse 会抛 "Unexpected token '﻿'" → 落入下方 catch 被误判为文件损坏 →
	// 备份 db.json.bak-<ts> 后重建空库并落盘覆盖，表现为「起一次后端本地任务全没了」。
	// BOM 常由 PowerShell 5.1 Set-Content/Out-File 或部分编辑器写入产生，肉眼不可见（仅多 3 字节）。
	raw = raw.replace(/^\uFEFF/, '');

	try {
		const parsed: unknown = JSON.parse(raw);
		if (!isValidDb(parsed)) {
			throw new Error('invalid db.json shape');
		}
		const { tasks, tags, droppedTasks, droppedTags } = sanitizeDb(parsed);
		db.tasks = tasks;
		db.tags = tags;
		const dropped = droppedTasks + droppedTags;
		if (dropped > 0) {
			console.warn(
				`[store] db.json 含 ${dropped} 条畸形数据（任务 ${droppedTasks} / 标签 ${droppedTags}），` +
					'已过滤剔除，保留其余合法数据',
			);
			// 立即落盘清洗后的结果，避免下次启动重复过滤
			return true;
		}
		return false;
	} catch (err) {
		const backupPath = `${dbPath}.bak-${Date.now()}`;
		try {
			fs.copyFileSync(dbPath, backupPath);
			console.warn(
				`[store] db.json 无法解析（${(err as Error).message}），已备份为 ` +
					`${path.basename(backupPath)} 并重建空库`,
			);
		} catch (backupErr) {
			// 备份失败（磁盘满/只读等）不中断恢复流程：仅告警，继续重建空库
			console.warn(
				`[store] db.json 无法解析（${(err as Error).message}），备份 ` +
					`${path.basename(backupPath)} 也失败（${(backupErr as Error).message}），直接重建空库`,
			);
		}
		db.tasks = [];
		db.tags = [];
		return true;
	}
}

/** 真正执行一次落盘：写临时文件后原子重命名覆盖。 */
async function writeDb(): Promise<void> {
	const dbPath = resolveDbPath();
	// 目录随 dbPath 派生：默认 backend/data；被 TODO_DB_PATH 覆盖时（如 os.tmpdir()）自动指向其所在目录。
	await fs.promises.mkdir(path.dirname(dbPath), { recursive: true });
	const tmpPath = `${dbPath}.tmp`;
	await fs.promises.writeFile(tmpPath, `${JSON.stringify(db, null, '\t')}\n`, 'utf8');
	await fs.promises.rename(tmpPath, dbPath);
}

/** 进程内 promise 链，串行化所有写操作，避免并发写互相覆盖。 */
let writeChain: Promise<void> = Promise.resolve();

export function saveDb(): Promise<void> {
	// 前一个写失败也不阻塞后续写入
	writeChain = writeChain.then(writeDb, writeDb);
	return writeChain;
}
