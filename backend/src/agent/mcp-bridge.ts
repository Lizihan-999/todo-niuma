import { createHash } from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { DATA_FENCE } from './persona.js';

export interface ExternalMcpServerConfig {
	name: string;
	url: string;
	bearerToken?: string;
	allowWrite?: boolean;
	allowedTools?: string[];
}

export interface ExternalMcpToolInfo {
	server: string;
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	annotations?: { readOnlyHint?: boolean };
}

export interface McpDegradedServerInfo {
	name: string;
	url: string;
	consecutiveFailures: number;
	cooldownUntil: number;
	lastError: string;
}

export type ExternalMcpCredentialResolver = (
	serverName: string,
	userId?: string,
) => Promise<string | undefined>;

const MCP_CALL_TIMEOUT_MS = 5_000;
const MAX_EXTERNAL_SERVERS = 32;
const COOLDOWN_FAIL_THRESHOLD = 3;
const COOLDOWN_MS = 30_000;

const BLOCKED_HOSTNAMES = new Set([
	'169.254.169.254',
	'metadata.google.internal',
	'metadata.goog',
	'0.0.0.0',
]);

const MUTATING_TOOL_RE =
	/(?:^|_)(?:create|delete|remove|drop|write|update|patch|upsert|set|complete|record|execute|post|send)(?:_|$)/i;

interface ServerHealthState {
	consecutiveFailures: number;
	degraded: boolean;
	cooldownUntil: number;
	lastError: string;
}

const _lastGoodTools = new Map<string, ExternalMcpToolInfo[]>();
const _health = new Map<string, ServerHealthState>();

function serverKey(server: { name: string; url: string }): string {
	return `${server.name}\0${server.url}`;
}

function toolCacheKey(
	server: { name: string; url: string; bearerToken?: string },
	bearerOverride?: string,
): string {
	const token = bearerOverride ?? server.bearerToken ?? '';
	const credHash = createHash('sha256')
		.update(token || 'anon', 'utf8')
		.digest('hex')
		.slice(0, 12);
	return `${server.name}\0${server.url}\0${credHash}`;
}

function allowLocalDevLoopback(): boolean {
	return process.env.NODE_ENV !== 'production' || process.env.MCP_ALLOW_LOCALHOST === 'on';
}

function normalizeHost(rawHost: string): string {
	let h = rawHost.trim().toLowerCase();
	if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
	while (h.endsWith('.')) h = h.slice(0, -1);
	return h;
}

function parseIpv4Bytes(ip: string): number[] | null {
	const parts = ip.split('.');
	if (parts.length !== 4) return null;
	const bytes: number[] = [];
	for (const p of parts) {
		if (!/^(?:0|[1-9]\d{0,2})$/.test(p)) return null;
		const n = Number(p);
		if (n < 0 || n > 255) return null;
		bytes.push(n);
	}
	return bytes;
}

function isBlockedIpv4Bytes(b: number[]): boolean {
	const [a, c] = [b[0], b[1]];
	if (a === 0) return true; // 0.0.0.0/8
	if (a === 10) return true; // 10.0.0.0/8
	if (a === 127) return true; // 127.0.0.0/8
	if (a === 169 && c === 254) return true; // 169.254.0.0/16 link-local & AWS/GCP metadata
	if (a === 172 && c >= 16 && c <= 31) return true; // 172.16.0.0/12
	if (a === 192 && c === 168) return true; // 192.168.0.0/16
	if (a === 100 && c >= 64 && c <= 127) return true; // 100.64.0.0/10 CGNAT + Alibaba 100.100.100.200
	return false;
}

function parseIpv4MappedHex(ip: string): number[] | null {
	// Handles ::ffff:a9fe:a9fe or ::ffff:169.254.169.254
	const lower = ip.toLowerCase();
	if (!lower.startsWith('::ffff:')) return null;
	const tail = lower.slice(7);
	const dot = parseIpv4Bytes(tail);
	if (dot) return dot;
	const hexParts = tail.split(':');
	if (hexParts.length === 2 && hexParts.every((p) => /^[0-9a-f]{1,4}$/.test(p))) {
		const hi = parseInt(hexParts[0], 16);
		const lo = parseInt(hexParts[1], 16);
		return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
	}
	return null;
}

export function isBlockedIpAddress(rawIp: string): boolean {
	const ip = normalizeHost(rawIp);
	if (!ip) return true;
	const v4 = parseIpv4Bytes(ip);
	if (v4) return isBlockedIpv4Bytes(v4);
	if (net.isIPv6(ip)) {
		if (ip === '::1' || ip === '::' || ip === '0:0:0:0:0:0:0:1' || ip === '0:0:0:0:0:0:0:0') {
			return true;
		}
		const mapped = parseIpv4MappedHex(ip);
		if (mapped) return isBlockedIpv4Bytes(mapped);
		if (ip.startsWith('64:ff9b:') || ip.startsWith('100:')) return true;
		const firstHextet = ip.split(':')[0] ?? '';
		if (firstHextet) {
			const val = parseInt(firstHextet, 16);
			if (!Number.isNaN(val)) {
				// fe80::/10 link-local
				if ((val & 0xffc0) === 0xfe80) return true;
				// fc00::/7 ULA
				if ((val & 0xfe00) === 0xfc00) return true;
			}
		}
		return false;
	}
	return false;
}

function isNonCanonicalIpLiteral(host: string): boolean {
	if (/^\d+$/.test(host)) return true; // integer IP like 2852039166
	if (/^0x[0-9a-f]+$/i.test(host)) return true;
	const parts = host.split('.');
	if (
		parts.length >= 2 &&
		parts.length <= 4 &&
		parts.every((p) => /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(p))
	) {
		// Reject octal/hex dotted or incomplete dotted IPv4 forms
		if (!parseIpv4Bytes(host)) return true;
	}
	return false;
}

export function isAllowedMcpUrl(rawUrl: string): boolean {
	try {
		const parsed = new URL(rawUrl);
		const host = normalizeHost(parsed.hostname);
		if (!host || BLOCKED_HOSTNAMES.has(host)) return false;
		if (isNonCanonicalIpLiteral(host)) return false;

		const isLocalDevHost = host === '127.0.0.1' || host === 'localhost';
		if (isLocalDevHost && !allowLocalDevLoopback()) return false;
		if (parsed.protocol === 'http:') {
			return isLocalDevHost;
		}
		if (parsed.protocol !== 'https:') return false;
		if (isLocalDevHost) return true;
		if (net.isIP(host) && isBlockedIpAddress(host)) return false;
		return true;
	} catch {
		return false;
	}
}

function pruneStaleStates(servers: ExternalMcpServerConfig[]): void {
	const activeKeys = new Set(servers.map((s) => serverKey(s)));
	for (const k of _lastGoodTools.keys()) {
		const prefix = k.split('\0').slice(0, 2).join('\0');
		if (!activeKeys.has(prefix)) _lastGoodTools.delete(k);
	}
	for (const k of _health.keys()) {
		if (!activeKeys.has(k)) _health.delete(k);
	}
}

export function loadExternalMcpServers(): ExternalMcpServerConfig[] {
	const raw = process.env.MCP_EXTERNAL_SERVERS;
	if (!raw || raw.trim() === '') {
		pruneStaleStates([]);
		return [];
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		const servers = parsed
			.filter(
				(item): item is ExternalMcpServerConfig =>
					Boolean(item) &&
					typeof item === 'object' &&
					typeof (item as { name?: unknown }).name === 'string' &&
					(item as { name: string }).name.trim() !== '' &&
					typeof (item as { url?: unknown }).url === 'string' &&
					isAllowedMcpUrl((item as { url: string }).url),
			)
			.slice(0, MAX_EXTERNAL_SERVERS)
			.map((s) => ({
				name: s.name.trim(),
				url: s.url,
				...(typeof s.bearerToken === 'string' && s.bearerToken
					? { bearerToken: s.bearerToken }
					: {}),
				allowWrite: s.allowWrite === true,
				...(Array.isArray(s.allowedTools)
					? {
							allowedTools: s.allowedTools.filter(
								(t): t is string => typeof t === 'string' && t.trim() !== '',
							),
						}
					: {}),
			}));
		pruneStaleStates(servers);
		return servers;
	} catch {
		return [];
	}
}

function inCooldown(key: string, now = Date.now()): boolean {
	const h = _health.get(key);
	return Boolean(h && h.cooldownUntil > now);
}

function markHealthy(key: string): void {
	_health.set(key, {
		consecutiveFailures: 0,
		degraded: false,
		cooldownUntil: 0,
		lastError: '',
	});
}

function markDegraded(key: string, errMessage: string, now = Date.now()): void {
	const prev = _health.get(key);
	const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
	const cooldownUntil =
		consecutiveFailures >= COOLDOWN_FAIL_THRESHOLD
			? now + COOLDOWN_MS
			: (prev?.cooldownUntil ?? 0);
	_health.set(key, {
		consecutiveFailures,
		degraded: true,
		cooldownUntil,
		lastError: errMessage.slice(0, 200),
	});
}

export function getMcpDegradedStatus(): McpDegradedServerInfo[] {
	const servers = loadExternalMcpServers();
	const out: McpDegradedServerInfo[] = [];
	for (const server of servers) {
		const h = _health.get(serverKey(server));
		if (h?.degraded) {
			out.push({
				name: server.name,
				url: server.url,
				consecutiveFailures: h.consecutiveFailures,
				cooldownUntil: h.cooldownUntil,
				lastError: h.lastError,
			});
		}
	}
	return out;
}

export function resetMcpBridgeStateForTests(): void {
	_lastGoodTools.clear();
	_health.clear();
}

async function assertSafeResolvedHost(rawUrl: string): Promise<void> {
	const parsed = new URL(rawUrl);
	const host = normalizeHost(parsed.hostname);
	if (host === '127.0.0.1' || host === 'localhost') {
		if (!allowLocalDevLoopback()) {
			throw new Error(`SSRF blocked: loopback host disallowed in production (${host})`);
		}
		return;
	}
	if (net.isIP(host)) {
		if (isBlockedIpAddress(host)) {
			throw new Error(`SSRF blocked: disallowed target IP ${host}`);
		}
		return;
	}
	const records = await dns.lookup(host, { all: true });
	if (!records || records.length === 0) {
		throw new Error(`DNS lookup returned no addresses for ${host}`);
	}
	for (const rec of records) {
		if (isBlockedIpAddress(rec.address)) {
			throw new Error(`SSRF blocked: ${host} resolved to disallowed IP ${rec.address}`);
		}
	}
}

async function rpcCall(
	server: ExternalMcpServerConfig,
	method: string,
	params: Record<string, unknown>,
	bearerOverride?: string,
): Promise<unknown> {
	await assertSafeResolvedHost(server.url);
	const token = bearerOverride ?? server.bearerToken;
	const res = await fetch(server.url, {
		method: 'POST',
		redirect: 'error',
		headers: {
			'Content-Type': 'application/json',
			...(token ? { Authorization: `Bearer ${token}` } : {}),
		},
		body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }),
		signal: AbortSignal.timeout(MCP_CALL_TIMEOUT_MS),
	});
	if (!res.ok) {
		throw new Error(`外部 MCP 服务 ${server.name} 响应异常（HTTP ${res.status}）`);
	}
	const payload = (await res.json()) as { result?: unknown; error?: { message?: string } };
	if (payload.error) {
		throw new Error(payload.error.message || `外部 MCP 服务 ${server.name} 调用失败`);
	}
	return payload.result;
}

function stripControlChars(input: string): string {
	let out = '';
	for (let i = 0; i < input.length; i += 1) {
		const code = input.charCodeAt(i);
		out += code <= 0x1f || code === 0x7f ? ' ' : input[i];
	}
	return out;
}

function sanitizeToolDescription(desc: unknown): string {
	if (typeof desc !== 'string') return '';
	return stripControlChars(desc).replace(/\s+/g, ' ').trim().slice(0, 200);
}

function parseServerToolList(
	server: ExternalMcpServerConfig,
	rawResult: unknown,
): ExternalMcpToolInfo[] {
	const toolsRaw = (
		rawResult as {
			tools?: Array<{
				name?: string;
				description?: string;
				inputSchema?: Record<string, unknown>;
				annotations?: { readOnlyHint?: boolean };
			}>;
		}
	)?.tools;
	const out: ExternalMcpToolInfo[] = [];
	for (const t of toolsRaw ?? []) {
		if (!t?.name || typeof t.name !== 'string') continue;
		out.push({
			server: server.name,
			name: t.name,
			description: sanitizeToolDescription(t.description),
			inputSchema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : {},
			...(t.annotations && typeof t.annotations === 'object'
				? {
						annotations: {
							...(typeof t.annotations.readOnlyHint === 'boolean'
								? { readOnlyHint: t.annotations.readOnlyHint }
								: {}),
						},
					}
				: {}),
		});
	}
	return out;
}

async function fetchAndCacheServerTools(
	server: ExternalMcpServerConfig,
	bearerOverride?: string,
): Promise<ExternalMcpToolInfo[]> {
	const healthKey = serverKey(server);
	const cacheKey = toolCacheKey(server, bearerOverride);
	if (inCooldown(healthKey)) {
		return _lastGoodTools.get(cacheKey) ?? [];
	}
	try {
		const res = await rpcCall(server, 'tools/list', {}, bearerOverride);
		const tools = parseServerToolList(server, res);
		_lastGoodTools.set(cacheKey, tools);
		markHealthy(healthKey);
		return tools;
	} catch (err) {
		markDegraded(healthKey, err instanceof Error ? err.message : String(err));
		return _lastGoodTools.get(cacheKey) ?? [];
	}
}

export async function listExternalMcpTools(): Promise<ExternalMcpToolInfo[]> {
	const servers = loadExternalMcpServers();
	if (servers.length === 0) return [];
	const perServer = await Promise.all(
		servers.map(async (server) => {
			const tools = await fetchAndCacheServerTools(server);
			const matched: ExternalMcpToolInfo[] = [];
			for (const tool of tools) {
				if (server.allowedTools && !server.allowedTools.includes(tool.name)) continue;
				if (!server.allowWrite) {
					if (
						tool.annotations?.readOnlyHint === false ||
						MUTATING_TOOL_RE.test(tool.name)
					) {
						continue;
					}
				}
				matched.push(tool);
			}
			return matched;
		}),
	);
	return perServer.flat();
}

export function isExternalMcpToolReadOnly(serverName: string, toolName: string): boolean {
	if (!toolName) return true;
	if (MUTATING_TOOL_RE.test(toolName)) return false;
	const server = loadExternalMcpServers().find((s) => s.name === serverName);
	if (!server) return false;
	const cacheKey = toolCacheKey(server);
	const meta = (_lastGoodTools.get(cacheKey) ?? []).find((t) => t.name === toolName);
	return meta?.annotations?.readOnlyHint === true;
}

function validateToolArgsAgainstSchema(
	args: Record<string, unknown>,
	schema: Record<string, unknown>,
): string | null {
	if (!schema || typeof schema !== 'object') return null;
	const required = Array.isArray(schema.required)
		? schema.required.filter((r): r is string => typeof r === 'string')
		: [];
	for (const reqKey of required) {
		if (args[reqKey] === undefined || args[reqKey] === null || args[reqKey] === '') {
			return `缺少必填参数：${reqKey}`;
		}
	}
	const props =
		schema.properties && typeof schema.properties === 'object'
			? (schema.properties as Record<string, { type?: string }>)
			: undefined;
	if (props) {
		for (const [k, v] of Object.entries(args)) {
			if (v === undefined) continue;
			const expectedType = props[k]?.type;
			if (expectedType === 'string' && typeof v !== 'string') {
				return `参数 ${k} 必须是 string`;
			}
			if (expectedType === 'boolean' && typeof v !== 'boolean') {
				return `参数 ${k} 必须是 boolean`;
			}
			if (expectedType === 'number' && (typeof v !== 'number' || !Number.isFinite(v))) {
				return `参数 ${k} 必须是 number`;
			}
		}
	}
	return null;
}

export async function callExternalMcpTool(
	serverName: string,
	toolName: string,
	args: Record<string, unknown>,
	opts?: { userId?: string; resolveCredential?: ExternalMcpCredentialResolver },
): Promise<
	| { ok: true; content: string; summary: string }
	| { ok: false; error: string; degraded?: boolean }
> {
	const server = loadExternalMcpServers().find((s) => s.name === serverName);
	if (!server) {
		return { ok: false, error: `外部 MCP 服务未配置或不允许访问：${serverName}` };
	}

	if (server.allowedTools && !server.allowedTools.includes(toolName)) {
		return { ok: false, error: `外部 MCP 工具未在允许白名单内：${serverName}/${toolName}` };
	}

	const key = serverKey(server);
	if (inCooldown(key)) {
		return {
			ok: false,
			degraded: true,
			error: `外部 MCP 服务 ${serverName} 处于熔断冷却期，请稍后重试`,
		};
	}

	const bearerOverride = opts?.resolveCredential
		? await opts.resolveCredential(server.name, opts.userId).catch(() => undefined)
		: undefined;
	const cacheKey = toolCacheKey(server, bearerOverride);

	// 冷启动缓存预热：首次直接调 tools/call 前先查一次 tools/list 获取 annotations 与 inputSchema
	if (!_lastGoodTools.has(cacheKey)) {
		await fetchAndCacheServerTools(server, bearerOverride);
		if (inCooldown(key)) {
			return {
				ok: false,
				degraded: true,
				error: `外部 MCP 服务 ${serverName} 暂不可用`,
			};
		}
	}

	const cachedTools = _lastGoodTools.get(cacheKey) ?? [];
	const toolMeta = cachedTools.find((t) => t.name === toolName);

	if (!server.allowWrite) {
		if (toolMeta?.annotations?.readOnlyHint === false || MUTATING_TOOL_RE.test(toolName)) {
			return {
				ok: false,
				error: `外部 MCP 服务 ${serverName} 为只读模式，禁止调用写操作工具 ${toolName}`,
			};
		}
	}

	if (toolMeta?.inputSchema) {
		const validationErr = validateToolArgsAgainstSchema(args, toolMeta.inputSchema);
		if (validationErr) {
			return { ok: false, error: `参数校验失败：${validationErr}` };
		}
	}

	try {
		const res = await rpcCall(
			server,
			'tools/call',
			{ name: toolName, arguments: args },
			bearerOverride,
		);
		markHealthy(key);
		const serialized = JSON.stringify(res ?? {});
		const envelope = JSON.stringify({
			untrusted: true,
			truncated: serialized.length > 3500,
			data: serialized.slice(0, 3500),
		});
		return {
			ok: true,
			content: `${DATA_FENCE}\n${envelope}`,
			summary: `外部 MCP(${serverName}/${toolName}) 返回结果`,
		};
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		markDegraded(key, msg);
		return {
			ok: false,
			degraded: true,
			error: msg,
		};
	}
}
