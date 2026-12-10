// Health, the feedback API, and static assets.
// A database turns on scheduled maintenance: sealing legacy OIDC secrets and, with the data plane, the outbox flush.
import { createApp } from "./app.ts";
import type { ControlEnv } from "./env.ts";
import { runControlMaintenance } from "./tenants/maintenance.ts";

// One map for this isolate. A deploy without D1 still counts feedback posts across requests.
const feedbackLimits = new Map<string, number>();

export default {
	fetch(request: Request, env: ControlEnv, ctx: ExecutionContext) {
		return createApp(env, { memory: feedbackLimits }).fetch(request, env, ctx);
	},
	async scheduled(_controller: ScheduledController, env: ControlEnv): Promise<void> {
		await runControlMaintenance(env);
	},
} satisfies ExportedHandler<ControlEnv>;
