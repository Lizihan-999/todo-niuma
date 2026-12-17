import { collectOperationalMetrics } from '../src/observability.js';
import { getQuotaLimits } from '../src/ai/quota.js';

async function main() {
	const metrics = await collectOperationalMetrics();
	const limits = getQuotaLimits();
	console.log(
		JSON.stringify(
			{
				report: 'todo-app-ops-report',
				limits,
				metrics,
			},
			null,
			2,
		),
	);
}

void main();
