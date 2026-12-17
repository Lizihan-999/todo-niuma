import type { SSEFrame } from './types.js';

/* ---------------- HttpAdapter 接口 ---------------- */

export interface RequestOptions {
	method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
	body?: unknown;
	headers?: Record<string, string>;
	timeout?: number;
}

export interface UploadResult {
	statusCode: number;
	data: unknown;
}

export interface StreamHandle {
	abort(): void;
}

/**
 * 平台无关的 HTTP 适配器接口。
 * Web 端用 fetch 实现，小程序端用 wx.request 实现。
 */
export interface HttpAdapter {
	request<T>(path: string, options?: RequestOptions): Promise<T>;
	stream(
		path: string,
		body: unknown,
		onFrame: (frame: SSEFrame) => void,
		onError?: (err: Error) => void,
	): StreamHandle;
	upload(
		path: string,
		filePath: string,
		name: string,
		formData?: Record<string, string>,
	): Promise<UploadResult>;
}

/* ---------------- 模块级配置 ---------------- */

let _adapter: HttpAdapter | null = null;
let _baseUrl = '';

/**
 * 注入平台适配器与基础 URL。
 * 应用启动时调用一次（Web 端注入 FetchAdapter，小程序端注入 WxRequestAdapter）。
 */
export function configureApiClient(adapter: HttpAdapter, baseUrl = ''): void {
	_adapter = adapter;
	_baseUrl = baseUrl;
}

/** 获取已注入的适配器；未配置时抛出，防止静默失败 */
export function getAdapter(): HttpAdapter {
	if (!_adapter) {
		throw new Error(
			'[@todo/api-core] adapter not configured. Call configureApiClient() before using API methods.',
		);
	}
	return _adapter;
}

/** 获取基础 URL（可能为空字符串，表示同源） */
export function getBaseUrl(): string {
	return _baseUrl;
}
