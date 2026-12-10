// An importer uses this entry and nothing under it. A removed route,
// type, or function fails here before a tag.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	CONTROL_MIGRATIONS,
	CONTROL_MIGRATIONS_DIR,
	HTTP_RELAY_PROTOCOL_VERSION,
	HTTP_RELAY_CAPABILITIES,
	INBOX_MIGRATIONS,
	PERMISSION_DELAYS_MS,
	PERMISSION_TRIES,
	PROVISION_TAG_NAME,
	RUN_WORKER_FIRST,
	WAKE_PRESETS,
	WIZARD_STEPS,
	accountAgentLimit,
	cloudflareHostname,
	configFields,
	configuredFreeAgentLimit,
	consentScope,
	createCloudflareAgent,
	createTenant,
	dashboardLinks,
	describeSetupGrant,
	dataPlaneFromEnv,
	deleteCloudflareInbox,
	deleteTenant,
	deliverOutbox,
	fieldsFromForm,
	flushOutbox,
	hashOwnerToken,
	EVENT_REPLAY_WINDOW_S,
	httpsOrigin,
	inboxApprovalBindings,
	inboxEventBindings,
	inboxCanProvision,
	listCloudflareInboxes,
	listTenants,
	newApprovalClient,
	newOwnerToken,
	openCloudflareRefresh,
	openWakeSecrets,
	pairingEventConfig,
	permissionRetryDue,
	REMOVAL_PERMISSION_DELAYS_MS,
	REMOVAL_PERMISSION_WINDOW_MS,
	refreshTokenAfterResponse,
	removalRetryDue,
	pushFromRow,
	readCloudflareInbox,
	readCloudflareInboxById,
	removalItems,
	removalSteps,
	resumeFields,
	rotateOwnerToken,
	runControlMaintenance,
	routes,
	runInboxStep,
	runRemovalStep,
	saveCloudflareGrant,
	saveWakeSettings,
	sealWakeSecrets,
	tenantForAccount,
	tenantNameProblem,
	verifyEventSignature,
	viewInboxWizard,
	wakeHeaderProblem,
	wakeSettingsOf,
	wakeUrlProblem,
	withOutboxLock,
	redact,
	sanitized,
	type ControlEnv,
	type ControlMigration,
	type CoreRoutes,
	type CreateResult,
	type DataPlane,
	type InboxMigration,
	type InboxRow,
	type InboxWizard,
	type PlaneEnv,
	type ProvisionFields,
	type Sql,
} from "../src/core/index.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const probe = `
	const core = await import("@a2a-exposed/control-core");
 if (typeof core.portableMcpSkills?.serve !== "function" || !core.portableMcpSkills.methods.includes("skills/list")) throw new Error("portable Skills export missing");
 const callbacks = await import("@a2a-exposed/control-core/callbacks");
 if (callbacks.CALLBACK_TIMEOUT_MS !== 10000 || typeof callbacks.fetchCheckedCallback !== "function") process.exit(11);
	if (core.RUN_WORKER_FIRST !== true) process.exit(2);
	if (core.routes.tenants !== "/api/v1/tenants" || core.routes.health !== "/health") process.exit(3);
	if (typeof core.createTenant !== "function" || typeof core.runInboxStep !== "function") process.exit(4);
	if (typeof core.runRemovalStep !== "function" || typeof core.cfCall !== "function") process.exit(5);
	if (!Array.isArray(core.CONTROL_MIGRATIONS) || core.CONTROL_MIGRATIONS[0]?.name !== "0001_auth.sql") process.exit(6);
	if (!String(core.CONTROL_MIGRATIONS[0]?.sql).includes("CREATE TABLE")) process.exit(7);
	if (!Array.isArray(core.INBOX_MIGRATIONS) || !core.INBOX_MIGRATIONS[0]?.sql.includes("CREATE TABLE")) process.exit(8);
	if (core.HTTP_RELAY_PROTOCOL_VERSION !== 2 || JSON.stringify(core.HTTP_RELAY_CAPABILITIES) !== JSON.stringify(["http-response-v1", "response-stream-v1"])) process.exit(9);
	if ("HttpRelay" in core || !Object.isFrozen(core.HTTP_RELAY_CAPABILITIES)) process.exit(10);
 if (typeof core.createMcpObservation !== "function" || typeof core.mcpObservationRequest !== "function" || typeof core.mcpTasksNegotiated !== "function") process.exit(11);
`;

const health: "/health" = routes.health;
const tenantsPath: "/api/v1/tenants" = routes.tenants;
const workerFirst: true = RUN_WORKER_FIRST;

function acceptsCore(input: {
	env: ControlEnv;
	db: Sql;
	plane: DataPlane;
	planeEnv: PlaneEnv;
	migration: ControlMigration;
	inboxMigration: InboxMigration;
	wizard: InboxWizard;
	fields: ProvisionFields;
	row: InboxRow;
	result: CreateResult;
	routes: CoreRoutes;
}): void {
	void input;
}
void acceptsCore;

test("this file imports only the control-core entry", () => {
	const source = fs.readFileSync(fileURLToPath(import.meta.url), "utf8");
	const specifiers = [...source.matchAll(/^import\s[^;]*from\s+["']([^"']+)["']/gm)].map((match) => match[1] ?? "");
	assert.deepEqual(specifiers.filter((spec) => !spec.startsWith("node:")), ["../src/core/index.ts"]);
});

test("the entry re-exports tenants, provisioning, routing, env, and migrations", () => {
	const entry = fs.readFileSync(path.join(here, "../src/core/index.ts"), "utf8");
	const specifiers = [...entry.matchAll(/from\s+["']([^"']+)["']/g)].map((match) => match[1] ?? "");
	for (const spec of specifiers) {
		const allowed = spec.startsWith("../tenants/")
			|| spec.startsWith("../provision/")
			|| spec === "../routing.ts"
			|| spec === "../env.ts"
			|| spec === "./sql.ts"
			|| spec === "./migrations.ts"
			|| spec === "./routes.ts"
			|| spec === "./http-relay-metadata.ts"
			|| spec === "./mcp-skills.ts"
			|| spec === "./redact.ts"
			|| spec === "../../../worker/src/task-observation.ts";
		assert.equal(allowed, true, spec);
	}
	assert.equal(workerFirst, true);
	assert.equal(HTTP_RELAY_PROTOCOL_VERSION, 2);
	assert.deepEqual(HTTP_RELAY_CAPABILITIES, ["http-response-v1", "response-stream-v1"]);
	assert.equal(Object.isFrozen(HTTP_RELAY_CAPABILITIES), true);
	assert.equal(health, "/health");
	assert.equal(tenantsPath, "/api/v1/tenants");
	assert.deepEqual(routes, { health: "/health", tenants: "/api/v1/tenants" });
	assert.equal(PROVISION_TAG_NAME, "A2A_PROVISION_TAG");
	assert.equal(PERMISSION_TRIES, 4);
	assert.deepEqual(PERMISSION_DELAYS_MS, [2_000, 4_000, 8_000]);
	assert.equal(REMOVAL_PERMISSION_WINDOW_MS, 90_000);
	assert.deepEqual(REMOVAL_PERMISSION_DELAYS_MS, [2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
	assert.equal(REMOVAL_PERMISSION_DELAYS_MS.reduce((sum, delay) => sum + delay, 0), 90_000);
	assert.equal(removalRetryDue(null), false);
	assert.equal(refreshTokenAfterResponse(undefined, "previous"), "previous");
	assert.equal(refreshTokenAfterResponse("", "previous"), "previous");
	assert.equal(refreshTokenAfterResponse("next", "previous"), "next");
	assert.deepEqual(WIZARD_STEPS, ["grant", "account", "address", "name", "database", "migrations", "upload", "verify"]);
	assert.deepEqual(WAKE_PRESETS, ["grok-bot", "claude-code", "openclaw-wake", "openclaw-agent", "hermes", "openbot", "mausbot", "generic"]);
	assert.equal(CONTROL_MIGRATIONS_DIR, "control/migrations");
	assert.equal(configuredFreeAgentLimit("2"), 2);
	assert.equal(configuredFreeAgentLimit(""), 2);
	assert.equal(tenantNameProblem("ab"), "invalid_name");
	assert.equal(tenantNameProblem("admin"), "reserved_name");
	assert.equal(tenantNameProblem("abcd"), "");
	assert.equal(EVENT_REPLAY_WINDOW_S, 300);

	const functions = [
		accountAgentLimit,
		cloudflareHostname,
		configFields,
		consentScope,
		createCloudflareAgent,
		createTenant,
		dashboardLinks,
		describeSetupGrant,
		dataPlaneFromEnv,
		deleteCloudflareInbox,
		deleteTenant,
		deliverOutbox,
		fieldsFromForm,
		flushOutbox,
		httpsOrigin,
		inboxApprovalBindings,
		inboxEventBindings,
		hashOwnerToken,
		inboxCanProvision,
		listCloudflareInboxes,
		listTenants,
		newApprovalClient,
		newOwnerToken,
		openCloudflareRefresh,
		openWakeSecrets,
		pairingEventConfig,
		permissionRetryDue,
		refreshTokenAfterResponse,
		removalRetryDue,
		pushFromRow,
		readCloudflareInbox,
		readCloudflareInboxById,
		removalItems,
		removalSteps,
		resumeFields,
		rotateOwnerToken,
		runControlMaintenance,
		runInboxStep,
		runRemovalStep,
		saveCloudflareGrant,
		saveWakeSettings,
		sealWakeSecrets,
		tenantForAccount,
		verifyEventSignature,
		viewInboxWizard,
		wakeHeaderProblem,
		wakeSettingsOf,
		wakeUrlProblem,
		withOutboxLock,
		redact,
		sanitized,
	];
	for (const fn of functions) assert.equal(typeof fn, "function");
});

test("control and inbox migrations match the files on disk", () => {
	const controlDir = path.join(repo, "control/migrations");
	const controlNames = fs.readdirSync(controlDir).filter((name) => name.endsWith(".sql")).sort();
	assert.deepEqual(CONTROL_MIGRATIONS.map((migration) => migration.name), controlNames);
	for (const migration of CONTROL_MIGRATIONS) {
		assert.equal(migration.sql, fs.readFileSync(path.join(controlDir, migration.name), "utf8"));
	}
	const inboxDir = path.join(repo, "worker/migrations");
	const inboxNames = fs.readdirSync(inboxDir).filter((name) => name.endsWith(".sql")).sort();
	assert.deepEqual(INBOX_MIGRATIONS.map((migration) => migration.name), inboxNames);
	for (const migration of INBOX_MIGRATIONS) {
		assert.equal(migration.sql, fs.readFileSync(path.join(inboxDir, migration.name), "utf8"));
	}
});

test("the published package loads the entry and hides deep paths", () => {
	const manifest = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8")) as {
		scripts?: { prepare?: string; prepack?: string };
		exports?: { "."?: { types?: string; default?: string } };
	};
	assert.equal(manifest.scripts?.prepare, "node control/scripts/build-core.mjs");
	assert.equal(manifest.scripts?.prepack, "node control/scripts/build-core.mjs");
	assert.equal(manifest.exports?.["."]?.default, "./dist/index.js");
	assert.equal(manifest.exports?.["."]?.types, "./dist/types/control/src/core/index.d.ts");
	fs.rmSync(path.join(repo, "dist"), { recursive: true, force: true });
	const linked = fs.mkdtempSync(path.join(os.tmpdir(), "control-core-file-"));
	fs.writeFileSync(path.join(linked, "package.json"), JSON.stringify({ private: true }));
	try {
		const fromFile = spawnSync("npm", ["install", "--no-audit", "--no-fund", `file:${repo}`], {
			cwd: linked,
			encoding: "utf8",
		});
		assert.equal(fromFile.status, 0, `${fromFile.stderr}\n${fromFile.stdout}`);
		const loaded = spawnSync(process.execPath, ["--input-type=module", "--eval", probe], { cwd: linked, encoding: "utf8" });
		assert.equal(loaded.status, 0, `${loaded.stderr}\n${loaded.stdout}`);
	} finally {
		fs.rmSync(linked, { recursive: true, force: true });
	}
	const packed = spawnSync("npm", ["pack", "--json"], { cwd: repo, encoding: "utf8" });
	assert.equal(packed.status, 0, packed.stderr);
	const info = JSON.parse(packed.stdout) as { filename: string; files: { path: string }[] }[];
	const filename = info[0]?.filename ?? "";
	const tarball = path.join(repo, filename);
	const listed = new Set((info[0]?.files ?? []).map((file) => file.path));
	assert.equal(listed.has("dist/index.js"), true);
 assert.equal(listed.has("dist/callbacks.js"), true);
 assert.equal(listed.has("TUNNELFETCH-LICENSE"), true);
 for (const name of ["ext-tasks", "zod", "mcp-core", "mcp-server"]) assert.equal(listed.has(`dist/licenses/${name}-LICENSE`), true);
	assert.equal(listed.has("dist/types/control/src/core/index.d.ts"), true);
	assert.equal(listed.has("control/migrations/0001_auth.sql"), true);
	assert.equal(listed.has("control/src/core/index.ts"), false);
	assert.equal(listed.has("control/src/views/account.tsx"), false);
	const dest = fs.mkdtempSync(path.join(os.tmpdir(), "control-core-"));
	fs.writeFileSync(path.join(dest, "package.json"), JSON.stringify({ private: true }));
	try {
		const installed = spawnSync("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", tarball], {
			cwd: dest,
			encoding: "utf8",
		});
		assert.equal(installed.status, 0, installed.stderr);
		const ran = spawnSync(process.execPath, ["--input-type=module", "--eval", probe], { cwd: dest, encoding: "utf8" });
		assert.equal(ran.status, 0, `${ran.stderr}\n${ran.stdout}`);
		const consumer = `
 import { fetchCheckedCallback, type CallbackResult } from "@a2a-exposed/control-core/callbacks";
 const callback: Promise<CallbackResult> | null = null; void callback; void fetchCheckedCallback;
			import { CONTROL_MIGRATIONS, RUN_WORKER_FIRST, createTenant, routes, type ControlEnv, type WakeSaveInput } from "@a2a-exposed/control-core";
			const health: "/health" = routes.health;
			const tenantsPath: "/api/v1/tenants" = routes.tenants;
			const workerFirst: true = RUN_WORKER_FIRST;
			const env: ControlEnv = {};
			const wake: WakeSaveInput = { accountId: "owner", name: "sample", url: "https://hooks.example.com/wake", preset: "openbot", keyHeader: "", key: "", hmacSecret: "dummy", expectedVersion: 1 };
			void wake;
			if (CONTROL_MIGRATIONS[0]?.name !== "0001_auth.sql") throw new Error("migrations");
			void health; void tenantsPath; void workerFirst; void env; void createTenant;
		`;
		fs.writeFileSync(path.join(dest, "consumer.mts"), consumer);
		fs.writeFileSync(path.join(dest, "tsconfig.json"), JSON.stringify({
			compilerOptions: {
				target: "es2024",
				lib: ["es2024", "DOM"],
				module: "nodenext",
				moduleResolution: "nodenext",
				strict: true,
				noEmit: true,
				types: [],
				skipLibCheck: true,
			},
			files: ["consumer.mts"],
		}));
		const checked = spawnSync(process.execPath, [
			path.join(repo, "control/node_modules/typescript/bin/tsc"),
			"-p",
			path.join(dest, "tsconfig.json"),
			"--pretty",
			"false",
		], { cwd: dest, encoding: "utf8" });
		assert.equal(checked.status, 0, `${checked.stdout}\n${checked.stderr}`);
		const denied = spawnSync(process.execPath, [
			"--input-type=module",
			"--eval",
			'await import("@a2a-exposed/control-core/control/src/views/account.tsx")',
		], { cwd: dest, encoding: "utf8" });
		assert.equal(denied.status === 0, false);
		assert.match(`${denied.stderr}\n${denied.stdout}`, /ERR_PACKAGE_PATH_NOT_EXPORTED|not defined by ["']exports["']/);
	} finally {
		fs.rmSync(tarball, { force: true });
		fs.rmSync(dest, { recursive: true, force: true });
		fs.rmSync(path.join(repo, "dist"), { recursive: true, force: true });
	}
});
