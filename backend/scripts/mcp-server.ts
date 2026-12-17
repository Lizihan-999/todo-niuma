import readline from 'node:readline';
import { getDatabaseUrl, LOCAL_USER_ID } from '../src/db.js';
import { env } from '../src/env.js';
import { handleMcpJsonRpc, type McpJsonRpcRequest } from '../src/mcp/server.js';
import { JsonRepo, PostgresRepo, type TodoRepo } from '../src/repo.js';
import { loadDb } from '../src/store.js';

function selectRepo(): TodoRepo {
	if (env.REPO_MODE !== 'json' && getDatabaseUrl()) {
		return new PostgresRepo();
	}
	loadDb();
	return new JsonRepo();
}

const repo = selectRepo();
const userId = process.env.MCP_USER_ID ?? (repo instanceof PostgresRepo ? LOCAL_USER_ID : 'local');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
	const trimmed = line.trim();
	if (!trimmed) return;
	void (async () => {
		let req: McpJsonRpcRequest;
		try {
			req = JSON.parse(trimmed) as McpJsonRpcRequest;
		} catch {
			process.stdout.write(
				`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`,
			);
			return;
		}
		try {
			const res = await handleMcpJsonRpc(req, {
				repo,
				userId,
				readOnly: process.env.MCP_READ_ONLY === 'on',
			});
			if (res) process.stdout.write(`${JSON.stringify(res)}\n`);
		} catch (err) {
			process.stdout.write(
				`${JSON.stringify({
					jsonrpc: '2.0',
					id: req.id ?? null,
					error: {
						code: -32603,
						message: err instanceof Error ? err.message : 'Internal error',
					},
				})}\n`,
			);
		}
	})();
});
