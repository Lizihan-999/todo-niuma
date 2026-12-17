import type { Priority } from '@todo/shared';

export type PlanStatus =
	| 'generating'
	| 'awaiting_approval'
	| 'executing'
	| 'failed'
	| 'completed'
	| 'rejected';

export interface PlanItem {
	id: string;
	title: string;
	priority: Priority;
	dueDate?: string;
	description?: string;
	phaseId?: string;
	phaseTitle?: string;
}

export interface ApprovedPlanItem extends PlanItem {
	taskId: string;
}

export interface PlanRun {
	id: string;
	userId: string;
	sessionId: string | null;
	requestHash: string;
	goal: string;
	model: string;
	kind: 'goal' | 'weekly_legacy';
	weekStart: string | null;
	targetDate: string | null;
	draftVersion: number;
	status: PlanStatus;
	draft: PlanItem[] | null;
	approved: ApprovedPlanItem[] | null;
	leaseToken: string | null;
	leaseExpiresAt: Date | null;
	errorCode: string | null;
	errorMessage: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface PlanView {
	runId: string;
	kind: 'goal' | 'weekly_legacy';
	sessionId: string | null;
	goal: string;
	model: string;
	weekStart: string | null;
	targetDate: string | null;
	draftVersion: number;
	progress: Array<{
		itemId: string;
		taskId: string;
		phaseId: string | null;
		created: boolean;
		completed: boolean;
		missing: boolean;
	}>;
	status: PlanStatus;
	draft: PlanItem[] | null;
	approved: ApprovedPlanItem[] | null;
	createdTaskIds: string[];
	leaseExpiresAt: string | null;
	errorCode: string | null;
	errorMessage: string | null;
	createdAt: string;
	updatedAt: string;
}
