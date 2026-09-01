export type Priority = 'low' | 'medium' | 'high';
export interface Task {
	id: string;
	title: string;
	description?: string;
	completed: boolean;
	priority: Priority;
	dueDate?: string; // 'YYYY-MM-DD'
	tagIds: string[];
	createdAt: string; // ISO
	updatedAt: string;
}
export interface Tag {
	id: string;
	name: string;
	color?: string;
	createdAt: string;
}
export interface TaskCreateInput {
	title: string;
	description?: string;
	priority?: Priority;
	dueDate?: string;
	tagIds?: string[];
}
export interface TaskUpdateInput {
	title?: string;
	description?: string | null;
	completed?: boolean;
	priority?: Priority;
	dueDate?: string | null;
	tagIds?: string[];
}
export interface TagCreateInput {
	name: string;
	color?: string;
}
export interface TagUpdateInput {
	name?: string;
	color?: string;
}
export type TaskSortKey = 'dueDate' | 'priority' | 'createdAt';
export type SortOrder = 'asc' | 'desc';
export type CompletedFilter = 'all' | 'active' | 'done';

// 阶段 2/3 鉴权相关类型
export interface AuthUser {
	id: string;
	username: string;
}
export interface LoginInput {
	username: string;
	password: string;
}
export interface RegisterInput {
	username: string;
	password: string;
}

// AI 升级一期：军师拆解产出的草稿任务（待用户确认批量入库）
export interface AiDraftTask {
	title: string;
	description?: string;
	priority: Priority;
	dueDate?: string;
}

// 二期阶段 1：个人信息 + 自带百炼 Key
/** 用户自带钥匙的展示态：永不回显明文，仅掩码 */
export interface AiKeyInfo {
	configured: boolean;
	masked: string | null;
}
export interface UserProfile {
	displayName: string | null;
	motto: string | null;
	hasAvatar: boolean;
	aiKey: AiKeyInfo;
}
/** PATCH 语义：键存在才更新，null 清除 */
export interface ProfilePatch {
	displayName?: string | null;
	motto?: string | null;
	avatar?: string | null;
}

// 三期：个人知识库
export type KbSource = 'note' | 'pdf' | 'task' | 'image';
export interface KbItem {
	id: string;
	title?: string;
	content: string;
	source: KbSource;
	sourceRef?: string;
	createdAt: string;
}
export interface KbCreateInput {
	title?: string;
	content: string;
	source: KbSource;
	sourceRef?: string;
}
