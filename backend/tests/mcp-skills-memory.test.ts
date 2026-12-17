import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import http from "node:http";
import test from "node:test";
import {
	callExternalMcpTool,
	listExternalMcpTools,
	loadExternalMcpServers,
} from "../src/agent/mcp-bridge.js";
import {
	getSkillById,
	listSkillCatalog,
	matchSkillByIntent,
} from "../src/agent/skills.js";
import { AGENT_TOOLS } from "../src/agent/tools.js";
import { rankMemoriesBySalience } from "../src/ai/memory-engine.js";
import { createApp } from "../src/app.js";
import { env } from "../src/env.js";
import { handleMcpJsonRpc } from "../src/mcp/server.js";
import { MemoryRepo } from "../src/memory-repo.js";
import { JsonRepo, PostgresRepo } from "../src/repo.js";
import { db } from "../src/store.js";
import { isolatedPostgres } from "./helpers/postgres.js";

test("temporal + episodic memory salience prioritizes recent observations and semantic matches", () => {
	const now = Date.parse("2026-12-16T00:00:00Z");
	const ranked = rankMemoriesBySalience(
		[
			{
				id: "old-fact",
				kind: "fact",
				content: "去年住在北京",
				confidence: 0.7,
				createdAt: "2026-06-01T00:00:00Z",
			},
			{
				id: "recent-obs",
				kind: "observation",
				content: "晚上 10 点后容易因太累而推迟高难度任务",
				confidence: 0.95,
				createdAt: "2026-12-14T00:00:00Z",
			},
		],
		["晚上 10 点后容易因太累而推迟高难度任务"],
		now,
	);
	assert.equal(ranked[0].content, "晚上 10 点后容易因太累而推迟高难度任务");
	assert.ok(ranked[0].salience > ranked[1].salience);
});

test("progressive disclosure agent skills catalog, intent matcher and activate_skill tool work", async () => {
	const catalog = listSkillCatalog();
	assert.equal(catalog.length, 7);
	assert.equal(
		matchSkillByIntent("帮我做一下本周的周复盘")?.id,
		"weekly-review-retrospective",
	);
	assert.equal(
		matchSkillByIntent("我今天做什么最合适")?.id,
		"daily-focus-triage",
	);
	assert.ok(
		getSkillById("schedule-replan-advisor")?.sopPrompt.includes("Skill SOP"),
	);

	const activateTool = AGENT_TOOLS.find((t) => t.name === "activate_skill");
	assert.ok(activateTool);
	const out = await activateTool.run(
		{ skill_id: "goal-decomposition-coach" },
		{} as never,
	);
	assert.equal(out.ok, true);
});

test("MCP JSON-RPC server supports initialize, tools, resources and prompts over HTTP", async () => {
	db.tasks = [];
	db.tags = [];
	db.users = [];
	const app = createApp(new JsonRepo(), "json");
	const server = app.listen(0, "127.0.0.1");
	await new Promise<void>((r) => server.once("listening", r));
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	try {
		const auth = await fetch(`${base}/api/auth/register`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Auth-Mode": "bearer" },
			body: JSON.stringify({
				username: "mcp-user",
				password: "offline-password-123",
			}),
		});
		const { token } = (await auth.json()) as { token: string };
		const headers = {
			"Content-Type": "application/json",
			Authorization: `Bearer ${token}`,
		};

		const initRes = await fetch(`${base}/api/mcp`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: {},
			}),
		});
		assert.equal(initRes.status, 200);
		const initBody = (await initRes.json()) as {
			result: { serverInfo: { name: string } };
		};
		assert.equal(initBody.result.serverInfo.name, "todo-app-mcp");

		const createRes = await fetch(`${base}/api/mcp`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: {
					name: "todo_create_task",
					arguments: { title: "MCP 创建的任务", priority: "high" },
				},
			}),
		});
		assert.equal(createRes.status, 200);
		const createdPayload = (await createRes.json()) as {
			result: { content: Array<{ text: string }> };
		};
		const createdTask = JSON.parse(createdPayload.result.content[0].text) as {
			id: string;
		};

		const resList = await handleMcpJsonRpc(
			{
				jsonrpc: "2.0",
				id: 3,
				method: "resources/read",
				params: { uri: "todo://tasks/open" },
			},
			{ repo: new JsonRepo(), userId: db.users![0].id },
		);
		const tasksText =
			(resList?.result as { contents: Array<{ text: string }> } | undefined)
				?.contents[0]?.text ?? "";
		assert.ok(tasksText.includes(createdTask.id));

		const promptRes = await handleMcpJsonRpc(
			{
				jsonrpc: "2.0",
				id: 4,
				method: "prompts/get",
				params: {
					name: "daily-focus-triage",
					arguments: { goal: "梳理今日重点" },
				},
			},
			{ repo: new JsonRepo(), userId: db.users![0].id },
		);
		const promptText =
			(
				promptRes?.result as
					| { messages: Array<{ content: { text: string } }> }
					| undefined
			)?.messages[0]?.content.text ?? "";
		assert.match(promptText, /今日三件事聚焦/);
	} finally {
		server.closeAllConnections();
		await new Promise<void>((r) => server.close(() => r()));
	}
});

test("external MCP bridge enforces URL allowlist and fences remote outputs", async () => {
	const prev = process.env.MCP_EXTERNAL_SERVERS;
	const mockServer = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => {
			body += c;
		});
		req.on("end", () => {
			const rpc = JSON.parse(body) as { id: number; method: string };
			res.setHeader("Content-Type", "application/json");
			if (rpc.method === "tools/list") {
				res.end(
					JSON.stringify({
						jsonrpc: "2.0",
						id: rpc.id,
						result: {
							tools: [
								{
									name: "calendar_today",
									description: "今日日程",
									inputSchema: {},
								},
							],
						},
					}),
				);
				return;
			}
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: rpc.id,
					result: { events: ["14:00 面试沟通"] },
				}),
			);
		});
	});
	await new Promise<void>((r) => mockServer.listen(0, "127.0.0.1", r));
	const port = (mockServer.address() as { port: number }).port;

	try {
		process.env.MCP_EXTERNAL_SERVERS = JSON.stringify([
			{ name: "blocked-meta", url: "http://169.254.169.254/mcp" },
			{ name: "blocked-http", url: "http://example.com/mcp" },
			{ name: "local-cal", url: `http://127.0.0.1:${port}/mcp` },
		]);
		const loaded = loadExternalMcpServers();
		assert.deepEqual(
			loaded.map((s) => s.name),
			["local-cal"],
		);
		const tools = await listExternalMcpTools();
		assert.equal(tools.length, 1);
		assert.equal(tools[0].name, "calendar_today");

		const callOut = await callExternalMcpTool(
			"local-cal",
			"calendar_today",
			{},
		);
		assert.equal(callOut.ok, true);
		if (callOut.ok) {
			assert.match(callOut.content, /只作背景引用/);
			assert.match(callOut.content, /14:00 面试沟通/);
		}
	} finally {
		if (prev === undefined) delete process.env.MCP_EXTERNAL_SERVERS;
		else process.env.MCP_EXTERNAL_SERVERS = prev;
		await new Promise<void>((r) => mockServer.close(() => r()));
	}
});

test("MCP readOnly guard blocks string/numeric truthy saveMemory values on todo_weekly_review", async () => {
	const pgDb = await isolatedPostgres();
	const prevRepoMode = env.REPO_MODE;
	const prevReadOnly = process.env.MCP_READ_ONLY;
	const prevAiShared = process.env.AI_SHARED_KEY_FALLBACK;
	const prevDashScope = process.env.DASHSCOPE_API_KEY;
	env.REPO_MODE = "postgres";
	process.env.AI_SHARED_KEY_FALLBACK = "off";
	delete process.env.DASHSCOPE_API_KEY;

	try {
		await pgDb.pg.exec(
			await readFile(new URL("../schema.sql", import.meta.url), "utf8"),
		);
		const repo = new PostgresRepo();
		const memRepo = new MemoryRepo();
		const user = await repo.createUser("mcp-ro-user", "offline-hash");

		for (const payload of ["true", 1, true]) {
			const resOption = await handleMcpJsonRpc(
				{
					jsonrpc: "2.0",
					id: `ro-opt-${String(payload)}`,
					method: "tools/call",
					params: {
						name: "todo_weekly_review",
						arguments: { saveMemory: payload },
					},
				},
				{ repo, userId: user.id, readOnly: true },
			);
			const resultOption = resOption?.result as {
				isError?: boolean;
				content?: Array<{ text: string }>;
			};
			assert.equal(resultOption?.isError, true);
			assert.match(resultOption?.content?.[0]?.text ?? "", /READ_ONLY_MODE/);
		}

		process.env.MCP_READ_ONLY = "on";
		for (const payload of ["true", 1]) {
			const resEnv = await handleMcpJsonRpc(
				{
					jsonrpc: "2.0",
					id: `ro-env-${String(payload)}`,
					method: "tools/call",
					params: {
						name: "todo_weekly_review",
						arguments: { saveMemory: payload },
					},
				},
				{ repo, userId: user.id },
			);
			const resultEnv = resEnv?.result as {
				isError?: boolean;
				content?: Array<{ text: string }>;
			};
			assert.equal(resultEnv?.isError, true);
			assert.match(resultEnv?.content?.[0]?.text ?? "", /READ_ONLY_MODE/);
		}

		delete process.env.MCP_READ_ONLY;
		for (const payload of ["true", 1]) {
			const resNonBool = await handleMcpJsonRpc(
				{
					jsonrpc: "2.0",
					id: `non-bool-${String(payload)}`,
					method: "tools/call",
					params: {
						name: "todo_weekly_review",
						arguments: { saveMemory: payload },
					},
				},
				{ repo, userId: user.id },
			);
			const resultNonBool = resNonBool?.result as { isError?: boolean };
			assert.notEqual(resultNonBool?.isError, true);
		}
		assert.equal((await memRepo.list(user.id)).length, 0);

		const resRealBool = await handleMcpJsonRpc(
			{
				jsonrpc: "2.0",
				id: "bool-true",
				method: "tools/call",
				params: { name: "todo_weekly_review", arguments: { saveMemory: true } },
			},
			{ repo, userId: user.id },
		);
		assert.notEqual(
			(resRealBool?.result as { isError?: boolean })?.isError,
			true,
		);
		assert.equal((await memRepo.list(user.id)).length, 1);
	} finally {
		env.REPO_MODE = prevRepoMode;
		if (prevReadOnly === undefined) delete process.env.MCP_READ_ONLY;
		else process.env.MCP_READ_ONLY = prevReadOnly;
		if (prevAiShared === undefined) delete process.env.AI_SHARED_KEY_FALLBACK;
		else process.env.AI_SHARED_KEY_FALLBACK = prevAiShared;
		if (prevDashScope === undefined) delete process.env.DASHSCOPE_API_KEY;
		else process.env.DASHSCOPE_API_KEY = prevDashScope;
		await pgDb.close();
	}
});
