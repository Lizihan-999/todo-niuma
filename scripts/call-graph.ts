/**
 * 函数级调用链可视化脚本（MVP）：从入口文件出发做 BFS，提取函数/方法调用关系，
 * 输出 Mermaid flowchart（flowchart TD）或 sequenceDiagram。
 *
 * 用法：
 *   npx tsx scripts/call-graph.ts --entry backend/src/server.ts --depth 3 \
 *     --out docs/arch/backend-calls.mmd --format flowchart
 *
 * 已知限制：
 * - 仅处理 .ts 文件；.vue SFC 需要 @vue/compiler-sfc 预处理，暂不支持。
 * - 匿名回调（路由 handler、Promise then 等）内的调用归属到最近的具名函数或 <module>。
 * - new 表达式不计入调用边（可后续扩展）。
 * - 调用目标解析不到项目内声明时（全局内置、node_modules），归并为「外部调用」叶子节点。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve as resolvePath } from 'node:path';
import { parseArgs } from 'node:util';
import { type CallExpression, Node, Project, type SourceFile, SyntaxKind } from 'ts-morph';

interface CliOptions {
	entry: string;
	depth: number;
	out: string | undefined;
	format: 'flowchart' | 'sequence';
	tsconfig: string;
}

interface GraphEdge {
	toKey: string;
	label: string;
}

const MODULE_LABEL = '<module>';
const SRC_FILE_RE = /^(backend|frontend|shared|packages)\/.+\.([cm]?ts)$/;

function parseCli(): CliOptions {
	const { values } = parseArgs({
		options: {
			entry: { type: 'string' },
			depth: { type: 'string', default: '3' },
			out: { type: 'string' },
			format: { type: 'string', default: 'flowchart' },
			tsconfig: { type: 'string', default: 'tsconfig.arch.json' },
			help: { type: 'boolean', short: 'h', default: false },
		},
	});
	if (values.help || !values.entry) {
		throw new Error(
			'用法: tsx scripts/call-graph.ts --entry <file.ts> [--depth 3] [--out out.mmd] ' +
				'[--format flowchart|sequence] [--tsconfig tsconfig.arch.json]',
		);
	}
	if (values.format !== 'flowchart' && values.format !== 'sequence') {
		throw new Error(`--format 仅支持 flowchart | sequence，收到: ${String(values.format)}`);
	}
	const depth = Number.parseInt(values.depth, 10);
	if (!Number.isFinite(depth) || depth < 0) {
		throw new Error(`--depth 必须为非负整数，收到: ${String(values.depth)}`);
	}
	return {
		entry: values.entry,
		depth,
		out: values.out,
		format: values.format,
		tsconfig: values.tsconfig,
	};
}

/** 统一的节点/边登记器：file 级节点为 `<file>#<module>`，函数级为 `<file>#<name>` */
class CallGraph {
	private fileIds = new Map<string, number>();
	private fnIds = new Map<string, Map<string, number>>();
	private fnLabels = new Map<string, Map<string, string>>();
	private edges = new Map<string, GraphEdge[]>();

	nodeId(file: string, fn: string | null): string {
		let fileId = this.fileIds.get(file);
		if (fileId === undefined) {
			fileId = this.fileIds.size;
			this.fileIds.set(file, fileId);
			this.fnIds.set(file, new Map());
			this.fnLabels.set(file, new Map());
		}
		if (fn === null) {
			return `f${fileId}`;
		}
		const fns = this.fnIds.get(file) as Map<string, number>;
		const labels = this.fnLabels.get(file) as Map<string, string>;
		let fnId = fns.get(fn);
		if (fnId === undefined) {
			fnId = fns.size;
			fns.set(fn, fnId);
		}
		labels.set(fn, fn);
		return `f${fileId}__fn${fnId}`;
	}

	fileLabel(file: string): string {
		return file;
	}

	fnLabel(fn: string | null): string {
		return fn === null ? MODULE_LABEL : fn;
	}

	addEdge(fromKey: string, edge: GraphEdge): void {
		const list = this.edges.get(fromKey);
		if (list) {
			list.push(edge);
		} else {
			this.edges.set(fromKey, [edge]);
		}
	}

	allEdges(): Array<{ fromKey: string } & GraphEdge> {
		const out: Array<{ fromKey: string } & GraphEdge> = [];
		for (const [fromKey, list] of this.edges) {
			for (const edge of list) {
				out.push({ fromKey, ...edge });
			}
		}
		return out;
	}
}

function nodeKey(file: string, fn: string | null): string {
	return fn === null ? `${file}#${MODULE_LABEL}` : `${file}#${fn}`;
}

function splitKey(key: string): { file: string; fn: string | null } {
	const idx = key.indexOf('#');
	const file = key.slice(0, idx);
	const fn = key.slice(idx + 1);
	return { file, fn: fn === MODULE_LABEL ? null : fn };
}

function toPosix(p: string): string {
	return p.replaceAll('\\', '/');
}

/** 仅统计五个包 src 下的 .ts 文件（排除声明文件与测试） */
function isProjectSrc(relPath: string): boolean {
	return SRC_FILE_RE.test(relPath) && !relPath.endsWith('.d.ts');
}

/** 取方法所属类/接口名前缀（如 `Foo.`）；无则返回空串。ts-morph 无 getParentOfClassOrInterface，改用 getParent 判定 */
function classPrefixOf(node: Node): string {
	const parent = node.getParent();
	if (parent && (Node.isClassDeclaration(parent) || Node.isInterfaceDeclaration(parent))) {
		const name = parent.getName();
		if (name) {
			return `${name}.`;
		}
	}
	return '';
}

/** 由声明节点推导 `<file>#<fn>` 键；匿名声明回退到所在文件的 <module> */
function keyForDeclaration(decl: Node): string | null {
	const sf = decl.getSourceFile();
	const relPath = toPosix(relative(process.cwd(), sf.getFilePath()));
	if (!isProjectSrc(relPath)) {
		return null;
	}
	if (Node.isFunctionDeclaration(decl)) {
		const name = decl.getName();
		return name ? nodeKey(relPath, name) : null;
	}
	if (Node.isMethodDeclaration(decl)) {
		return nodeKey(relPath, `${classPrefixOf(decl)}${decl.getName()}`);
	}
	if (Node.isVariableDeclaration(decl)) {
		const init = decl.getInitializer();
		if (init && (Node.isArrowFunction(init) || Node.isFunctionExpression(init))) {
			return nodeKey(relPath, decl.getName());
		}
	}
	return nodeKey(relPath, null);
}

/** 找到调用点所属的最近具名函数；匿名回调穿透归属，模块顶层归 <module> */
function ownerOfCall(call: CallExpression): string {
	let current: Node | undefined = call.getParent();
	while (current) {
		if (Node.isFunctionDeclaration(current) && current.getName()) {
			const relPath = toPosix(relative(process.cwd(), current.getSourceFile().getFilePath()));
			return nodeKey(relPath, current.getName() as string);
		}
		if (Node.isMethodDeclaration(current)) {
			const relPath = toPosix(relative(process.cwd(), current.getSourceFile().getFilePath()));
			return nodeKey(relPath, `${classPrefixOf(current)}${current.getName()}`);
		}
		if (Node.isVariableDeclaration(current)) {
			const init = current.getInitializer();
			const isFn = init && (Node.isArrowFunction(init) || Node.isFunctionExpression(init));
			if (
				isFn &&
				(init === current.getParent() || current.getParent()?.getParent() === init)
			) {
				const relPath = toPosix(
					relative(process.cwd(), current.getSourceFile().getFilePath()),
				);
				return nodeKey(relPath, current.getName());
			}
		}
		current = current.getParent();
	}
	const relPath = toPosix(relative(process.cwd(), call.getSourceFile().getFilePath()));
	return nodeKey(relPath, null);
}

interface ResolvedCall {
	key: string;
	label: string;
}

/**
 * 解析被调符号：仅保留项目源码（backend/frontend/shared/packages 的 src）内的函数/方法调用；
 * 全局内置（console/JSON/Math/Promise 等）与 node_modules 依赖一律过滤（返回 null）。
 */
function resolveCall(call: CallExpression): ResolvedCall | null {
	const expr = call.getExpression();
	let label: string;
	if (Node.isPropertyAccessExpression(expr)) {
		label = expr.getName();
	} else if (Node.isIdentifier(expr)) {
		label = expr.getText();
	} else {
		return null;
	}
	const root = Node.isPropertyAccessExpression(expr) ? expr.getExpression() : expr;
	let symbol = root.getType().getSymbol();
	if (!symbol && Node.isIdentifier(root)) {
		symbol = root.getSymbol();
	}
	if (!symbol) {
		return null;
	}
	for (const decl of symbol.getDeclarations()) {
		const key = keyForDeclaration(decl);
		if (key) {
			const { fn } = splitKey(key);
			return { key, label: fn ?? label };
		}
	}
	return null;
}

/** 展开一个源文件：收集全部调用边（含模块顶层的接线调用，如 router.use(handler)） */
function expandFile(sf: SourceFile, relPath: string, graph: CallGraph): void {
	graph.nodeId(relPath, null);
	for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
		const target = resolveCall(call);
		if (!target) {
			continue;
		}
		const { file: targetFile, fn: targetFn } = splitKey(target.key);
		graph.nodeId(targetFile, targetFn);
		graph.addEdge(ownerOfCall(call), { toKey: target.key, label: target.label });
	}
}

function createProject(tsconfig: string): Project {
	const fallbackOptions = {
		compilerOptions: {
			strict: true,
			skipLibCheck: true,
			target: 99,
			module: 99,
			moduleResolution: 100,
		},
		skipFileDependencyResolution: true,
	};
	const tsconfigPath = resolvePath(tsconfig);
	try {
		return new Project({ tsConfigFilePath: tsconfigPath, skipAddingFilesFromTsConfig: true });
	} catch (err) {
		console.warn(
			`[call-graph] 警告: 无法加载 tsconfig (${String(err)})，降级为按 glob 收集源文件（跨包符号解析可能不完整）`,
		);
		const project = new Project(fallbackOptions);
		project.addSourceFilesAtPaths([
			'backend/src/**/*.ts',
			'frontend/src/**/*.ts',
			'shared/src/**/*.ts',
			'packages/*/src/**/*.ts',
		]);
		return project;
	}
}

function renderFlowchart(graph: CallGraph): string {
	const edges = graph.allEdges();
	const declared = new Set<string>();
	const nodeSpecs: string[] = [];
	// 每个节点只声明一次（矩形），避免重复定义让图臃肿
	const ensureNode = (key: string): string => {
		const { file, fn } = splitKey(key);
		const id = graph.nodeId(file, fn);
		if (!declared.has(id)) {
			declared.add(id);
			const label = mermaidEscape(`${file} : ${graph.fnLabel(fn)}`);
			nodeSpecs.push(`    ${id}["${label}"]`);
		}
		return id;
	};
	const edgeLines: string[] = [];
	for (const edge of edges) {
		const fromId = ensureNode(edge.fromKey);
		const toId = ensureNode(edge.toKey);
		edgeLines.push(`    ${fromId} -->|${mermaidEscape(edge.label)}| ${toId}`);
	}
	return `${['flowchart TD', ...nodeSpecs, ...edgeLines].join('\n')}\n`;
}

function renderSequence(graph: CallGraph): string {
	const lines = ['sequenceDiagram'];
	const participantIds = new Map<string, string>();
	const edges = graph.allEdges();
	for (const edge of edges) {
		for (const key of [edge.fromKey, edge.toKey]) {
			const { file } = splitKey(key);
			if (!participantIds.has(file)) {
				participantIds.set(file, `P${participantIds.size}`);
			}
		}
	}
	for (const [file, pid] of participantIds) {
		lines.push(`    participant ${pid} as ${mermaidEscape(graph.fileLabel(file))}`);
	}
	const seen = new Set<string>();
	for (const edge of edges) {
		const from = splitKey(edge.fromKey);
		const to = splitKey(edge.toKey);
		if (from.file === to.file && from.fn === to.fn) {
			continue;
		}
		const pid = participantIds.get(from.file) as string;
		const tid = participantIds.get(to.file) as string;
		const message = `${graph.fnLabel(from.fn)} -> ${graph.fnLabel(to.fn)} : ${edge.label}`;
		const dedupe = `${pid}|${tid}|${message}`;
		if (seen.has(dedupe)) {
			continue;
		}
		seen.add(dedupe);
		lines.push(`    ${pid}->>${tid}: ${mermaidEscape(message)}`);
	}
	return `${lines.join('\n')}\n`;
}

function mermaidEscape(text: string): string {
	return text.replaceAll('"', "'").replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** 解析并校验入口文件；失败时打印错误并返回 null */
function resolveEntry(project: Project, entry: string): SourceFile | null {
	const entryAbs = resolvePath(entry);
	const sf =
		project.getSourceFile(entryAbs) ??
		project.addSourceFileAtPathIfExists(entryAbs) ??
		undefined;
	if (!sf) {
		console.error(`[call-graph] 错误: 入口文件不存在或不在 tsconfig 覆盖范围: ${entry}`);
		return null;
	}
	const rel = toPosix(relative(process.cwd(), entryAbs));
	if (!rel.endsWith('.ts') || rel.endsWith('.d.ts')) {
		console.error(`[call-graph] 错误: 入口必须是 .ts 文件（.vue/.d.ts 暂不支持）: ${entry}`);
		return null;
	}
	return sf;
}

/** 收集一个源文件 import 到的项目内源文件 */
function importedProjectFiles(sf: SourceFile): Array<{ sf: SourceFile; relPath: string }> {
	const out: Array<{ sf: SourceFile; relPath: string }> = [];
	for (const imp of sf.getImportDeclarations()) {
		const dep = imp.getModuleSpecifierSourceFile();
		if (!dep) {
			continue;
		}
		const relPath = toPosix(relative(process.cwd(), dep.getFilePath()));
		if (isProjectSrc(relPath)) {
			out.push({ sf: dep, relPath });
		}
	}
	return out;
}

/** 从入口做 BFS，逐层展开调用边，直到 maxDepth */
function traverse(entrySf: SourceFile, entryRel: string, maxDepth: number, graph: CallGraph): void {
	const scanned = new Set<string>([entryRel]);
	const queue: Array<{ sf: SourceFile; relPath: string; depth: number }> = [
		{ sf: entrySf, relPath: entryRel, depth: 0 },
	];
	while (queue.length > 0) {
		const item = queue.shift() as { sf: SourceFile; relPath: string; depth: number };
		expandFile(item.sf, item.relPath, graph);
		if (item.depth >= maxDepth) {
			continue;
		}
		for (const dep of importedProjectFiles(item.sf)) {
			if (scanned.has(dep.relPath)) {
				continue;
			}
			scanned.add(dep.relPath);
			queue.push({ sf: dep.sf, relPath: dep.relPath, depth: item.depth + 1 });
		}
	}
}

/** 输出 Mermaid：有 --out 写文件，否则打印到 stdout */
function emit(mermaid: string, edgeCount: number, out: string | undefined): void {
	if (!out) {
		process.stdout.write(mermaid);
		return;
	}
	const outAbs = resolvePath(out);
	mkdirSync(dirname(outAbs), { recursive: true });
	writeFileSync(outAbs, mermaid, 'utf8');
	const lineCount = mermaid.split('\n').length - 1;
	console.log(`[call-graph] 完成: ${lineCount} 行 Mermaid, ${edgeCount} 条调用边 → ${out}`);
}

function main(): void {
	let opts: CliOptions;
	try {
		opts = parseCli();
	} catch (err) {
		console.error(err instanceof Error ? err.message : String(err));
		process.exitCode = 1;
		return;
	}

	const project = createProject(opts.tsconfig);
	const entrySf = resolveEntry(project, opts.entry);
	if (!entrySf) {
		process.exitCode = 1;
		return;
	}

	const graph = new CallGraph();
	const entryRel = toPosix(relative(process.cwd(), resolvePath(opts.entry)));
	traverse(entrySf, entryRel, opts.depth, graph);

	const mermaid = opts.format === 'sequence' ? renderSequence(graph) : renderFlowchart(graph);
	emit(mermaid, graph.allEdges().length, opts.out);
}

main();
