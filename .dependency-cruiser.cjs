/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
	forbidden: [
		{
			name: 'no-circular',
			severity: 'warn',
			comment: '禁止循环依赖：环会放大耦合、破坏加载顺序假设。',
			from: {},
			to: { circular: true },
		},
		{
			name: 'no-orphans',
			severity: 'info',
			comment:
				'孤儿模块：没有任何模块导入它（入口文件、.d.ts、.vue 除外——Vue SFC 暂不解析，其被引用情况看不到）。',
			from: {
				orphan: true,
				pathNot: [
					'\\.d\\.ts$',
					'\\.vue$',
					'(^|/)(server|main|app|index)\\.ts$',
					'(^|/)vite\\.config\\.',
				],
			},
			to: {},
		},
		{
			name: 'not-to-unresolvable',
			severity: 'error',
			comment: '禁止无法解析的导入（.vue / .scss 等非 TS 资源除外，暂不在解析范围）。',
			from: {},
			to: {
				couldNotResolve: true,
				pathNot: ['\\.vue$', '\\.scss$', '\\.css$'],
			},
		},

		/* ========== 跨包边界规则 ========== */
		{
			name: 'frontend-not-to-backend',
			severity: 'error',
			comment: 'frontend 不得直接依赖 backend 源码；共享内容走 shared / api-core。',
			from: { path: '^frontend/src/.+' },
			to: { path: '^backend/src/.+' },
		},
		{
			name: 'shared-is-bottom-layer',
			severity: 'error',
			comment: 'shared 是最底层公共包，不得依赖任何其他包。',
			from: { path: '^shared/src/.+' },
			to: { path: '^(backend|frontend|packages)/src/.+' },
		},
		{
			name: 'miniprogram-not-to-frontend',
			severity: 'error',
			comment:
				'packages/miniprogram 不得依赖 frontend（两端仅通过 shared / api-core 共享）。',
			from: { path: '^packages/miniprogram/src/.+' },
			to: { path: '^frontend/src/.+' },
		},
		{
			name: 'api-core-not-to-apps',
			severity: 'error',
			comment: 'packages/api-core 为跨端协议层，不得依赖 backend 或 frontend。',
			from: { path: '^packages/api-core/src/.+' },
			to: { path: '^(backend|frontend)/src/.+' },
		},
		{
			name: 'backend-lower-layers-not-to-routes',
			severity: 'error',
			comment: '运行时、应用流程、Agent 与仓储不能依赖 HTTP 路由。',
			from: {
				path: '^backend/src/(agent-runtime|agent|chat|plans|db)/|^backend/src/(repo|chat-repo|memory-repo|kb-repo)\\.ts$',
			},
			to: { path: '^backend/src/routes/' },
		},
		{
			name: 'backend-runtime-not-to-applications',
			severity: 'error',
			comment: 'Agent 运行契约不依赖聊天或规划应用流程。',
			from: { path: '^backend/src/agent-runtime/' },
			to: { path: '^backend/src/(chat|plans|routes)/' },
		},
		{
			name: 'backend-repositories-not-to-applications',
			severity: 'error',
			comment: '仓储只负责数据访问，不反向依赖 Agent 和应用流程。',
			from: {
				path: '^backend/src/(db/|repo\\.ts$|chat-repo\\.ts$|memory-repo\\.ts$|kb-repo\\.ts$)',
			},
			to: { path: '^backend/src/(agent|agent-runtime|chat|plans|routes)/' },
		},
	],

	options: {
		doNotFollow: {
			path: ['node_modules', 'dist', '\\.turbo', '\\.vercel', '\\.git'],
		},

		/* 只纳入五个包的 src；.vue 文件会作为叶子节点出现在图中，但不解析其内容 */
		includeOnly: '^(backend|frontend|shared|packages)/src',

		/*
		 * 统一使用根目录的 tsconfig.arch.json 做模块解析：
		 * 它集中声明了 @todo/shared、@todo/api-core、@/*（frontend）三组 paths，
		 * 且用 Bundler 解析（兼容 NodeNext 风格的 .js 后缀导入与目录 index 推断）。
		 * 各包自己的 tsconfig 互不兼容（moduleResolution 不同），无法单指其一。
		 */
		tsConfig: {
			fileName: 'tsconfig.arch.json',
		},

		enhancedResolveOptions: {
			extensions: ['.ts', '.tsx', '.js', '.json'],
			exportsFields: ['exports'],
			conditionNames: ['import', 'require', 'node', 'default', 'types'],
			mainFields: ['module', 'main', 'types'],
		},
	},
};
