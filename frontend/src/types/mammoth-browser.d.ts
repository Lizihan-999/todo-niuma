/**
 * mammoth/mammoth.browser 的类型垫片。
 * mammoth 主包类型只覆盖 lib/index.d.ts，浏览器 bundle 子路径无声明；
 * 这里补齐动态 import 用到的最小结构（extractRawText），避免 vue-tsc 报隐式 any。
 */
declare module 'mammoth/mammoth.browser' {
	export interface MammothMessage {
		type: string;
		message: string;
	}
	export interface MammothResult {
		value: string;
		messages: MammothMessage[];
	}
	export interface MammothBrowser {
		extractRawText(input: { arrayBuffer: ArrayBuffer }): Promise<MammothResult>;
	}
	const mammoth: MammothBrowser;
	export default mammoth;
}
