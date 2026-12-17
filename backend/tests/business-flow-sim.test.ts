import assert from 'node:assert/strict';
import test from 'node:test';
import { runBusinessFlowSimulation } from '../scripts/sim-business-flow.js';

test('end-to-end business flow simulation over real HTTP + PGlite + PlanService.resume + MCP', async () => {
	const report = await runBusinessFlowSimulation();
	assert.equal(report.turnsCompleted, 6);
	assert.ok(report.chitchatPromptTokens <= 850);
	assert.equal(report.chitchatEmbedCalls, 0);
	assert.equal(report.chitchatRerankCalls, 0);
	assert.equal(report.ragRetrievedChunkFound, true);
	assert.equal(report.planCrashRecovered, true);
	assert.equal(report.planTasksCount, 2);
	assert.equal(report.blockerRecorded, true);
	assert.equal(report.replanDraftCreated, true);
	assert.equal(report.mcpCrossUserIsolated, true);
	assert.equal(report.mcpReadOnlyBlocked, true);
});
