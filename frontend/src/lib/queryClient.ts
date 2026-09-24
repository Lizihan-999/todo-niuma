/**
 * TanStack Vue Query — 全局 QueryClient 单例。
 *
 * 设计：
 * - 模块级单例，所有 composable 共享同一缓存池；
 * - main.ts 以此实例注册 VueQueryPlugin，组件内 useQuery/useMutation 自动 inject 到同一 client；
 * - 非组件上下文（如 Node 测试）可显式 import 此实例传入 useQuery 第二参数，无需 Vue provide/inject。
 */
import { QueryClient } from '@tanstack/vue-query';

export const queryClient = new QueryClient({
	defaultOptions: {
		queries: {
			staleTime: 30_000,       // 30s 内认为数据新鲜，避免重复拉取
			gcTime: 5 * 60_000,      // 5 分钟无订阅者后垃圾回收
			retry: 1,                // 失败最多重试 1 次
			refetchOnWindowFocus: true,
		},
		mutations: {
			retry: 0,                // 变更操作不自动重试（幂等性不保证）
		},
	},
});
