import pg from 'pg';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';

const url = process.env.PLAN_TEST_DATABASE_URL;
const threadId = process.argv[2];
if (!url || !threadId) throw new Error('checkpoint test requires database and thread ID');

const pool = new pg.Pool({ connectionString: url, max: 1 });
try {
	const saver = new PostgresSaver(pool, undefined, { schema: 'agent_runtime' });
	const checkpoint = await saver.getTuple({ configurable: { thread_id: threadId } });
	if (!checkpoint?.checkpoint) throw new Error('checkpoint missing in fresh process');
} finally {
	await pool.end();
}
