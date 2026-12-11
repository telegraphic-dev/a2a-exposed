import { messageEventTarget } from "./message-events.ts";
import { recordPairingOwnership, type PairingOwnershipAttestation } from "./pairing-ownership.ts";
// Optional entrypoint. Used only when the deploy sets TENANCY=host (see cloudflare.config.ts).
// With that set and a TENANT_DO binding, `<name>.<TENANT_DOMAIN>` is looked up in the KV directory and forwarded
// to that name's SQLite Durable Object. The object runs the same inbox as a single deploy (`dispatch` in index.ts)
// against its own database. Anything else — TENANCY unset, or no TENANT_DO binding — calls the single-inbox fetch
// handler on env.DB.
//
// Config is a versioned row pushed into the object (`pushConfig`). It does not travel on the request.
// An object with no row answers 404 and does not create application tables.
//
// Wake debounce and housekeeping run from this object's alarm. The Worker minute cron stays a no-op
// while TENANCY=host, so there is no shared database to flush. A single inbox still uses its minute cron.
// The daily backup cron runs only when BACKUP_BUCKET is bound, and it returns before any flush.
// OpenID Connect approval, when the issuer, client id, client secret, and allowlist are set, uses the same pages.
import { relayFetch } from "./relay-routing.ts";
import { httpRelayObject, httpRelayProfiles } from "./http-relay-routing.ts";
import { DurableObject } from "cloudflare:workers";
import worker, { browserCorsEarly, cronFlush, dispatch, nextCronAt, onWakeWrite, runOwnerRpc } from "./index.ts";
import { accountIdOf, type OwnerRpcRequest, type OwnerRpcResult } from "./owner-rpc.ts";
import { doSqlD1, migrateDo, type SqlStorageLike, type TxRunner } from "./storage.ts";
import { MIGRATIONS } from "./migrations.ts";
import { bookmarkForTime as readBookmark, exportRows, restoreBookmark as applyBookmark, restartAfterResult, toSql, ExportError, type BookmarkStorage } from "./export.ts";
import { hostedDailyBackup } from "./backup.ts";
import { directoryLabel, lookupDirectory, parseDirectoryEntry, parseDirectoryLabel, pinDirectoryRegion, tenantFromHost, tenantRegion, TENANT_NAME, type DirectoryEntry } from "./directory.ts";
import { hostedTenantContext, namespaceForRegion, parseGates, type WorkerBindings, type DataRegion } from "./tenancy.ts";
import { WAKE_SECRET_KEYS, omitSealedSecrets, openWakeSecrets } from "./wake-secrets.ts";
import { SOCIAL_CARD_PATH, cachedSocialCard } from "./social-card.ts";

export { clearDirectoryCache, directoryKey, directoryLabel, lookupDirectory, parseDirectoryEntry, parseDirectoryLabel, pinDirectoryRegion, tenantFromHost, tenantNameFromHost, tenantRegion, TENANT_NAME } from "./directory.ts";
export type { DirectoryEntry };
export { WakeRelay } from "./relay.ts";
export { HttpRelay } from "./http-relay.ts";

const JSON_HDR = { "content-type": "application/json", "cache-control": "no-store" };
const notFound = () => Response.json({ error: "no such agent" }, { status: 404, headers: JSON_HDR });
const unavailable = () => Response.json({ error: "directory unavailable" }, { status: 503, headers: JSON_HDR });
const suspended = () => Response.json({ error: "this agent is suspended" }, { status: 403, headers: JSON_HDR });
const gone = () => Response.json({ error: "this agent is gone" }, { status: 410, headers: JSON_HDR });

const TENANT_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** Versioned config pushed into the object. `secretsEnc` is decrypted into the wake credentials when the context is built. */
export interface TenantConfigPush {
	version: number;
	tenantId: string;
	name: string;
	status: string;
	config?: Record<string, unknown>;
	limits?: Record<string, unknown>;
	approval?: Record<string, unknown>;
	ownerTokenHash?: string | null;
	secretsEnc?: string | null;
	/**
	 * Parent domain when it is not the deployment's first tenant domain; absent or "" otherwise. Set with the
	 * first push and immutable after that, like the tenant id.
	 */
	domain?: string;
}

interface StoredConfig {
	version: number;
	tenantId: string;
	name: string;
	status: string;
	config: Record<string, string | undefined>;
	limits: Record<string, unknown>;
	approval: Record<string, unknown>;
	ownerTokenHash: string | null;
	secretsEnc: string | null;
}

const CREATE_CONFIG = `CREATE TABLE IF NOT EXISTS tenant_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER NOT NULL,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  config_json TEXT NOT NULL,
  limits_json TEXT NOT NULL,
  approval_json TEXT NOT NULL,
  owner_token_hash TEXT,
  secrets_enc TEXT,
  updated_at TEXT NOT NULL
)`;

function readRow(sql: SqlStorageLike): StoredConfig | null {
	const exists = sql.exec("SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = 'tenant_config'").toArray();
	if (!exists.length) return null;
	const rows = sql.exec("SELECT version, tenant_id, name, status, config_json, limits_json, approval_json, owner_token_hash, secrets_enc FROM tenant_config WHERE id = 1").toArray();
	const r = rows[0];
	if (!r) return null;
	return {
		version: Number(r.version),
		tenantId: String(r.tenant_id),
		name: String(r.name),
		status: String(r.status),
		config: stringRecord(JSON.parse(String(r.config_json || "{}"))),
		limits: objectRecord(JSON.parse(String(r.limits_json || "{}"))),
		approval: objectRecord(JSON.parse(String(r.approval_json || "{}"))),
		ownerTokenHash: r.owner_token_hash == null ? null : String(r.owner_token_hash),
		secretsEnc: r.secrets_enc == null ? null : String(r.secrets_enc),
	};
}

function stringRecord(v: unknown): Record<string, string | undefined> {
	const out: Record<string, string | undefined> = {};
	if (!v || typeof v !== "object" || Array.isArray(v)) return out;
	for (const [k, val] of Object.entries(v)) if (typeof val === "string") out[k] = val;
	return out;
}

function objectRecord(v: unknown): Record<string, unknown> {
	if (!v || typeof v !== "object" || Array.isArray(v)) return {};
	return v as Record<string, unknown>;
}

function requireObject(v: unknown, what: string): Record<string, unknown> {
	if (v == null) return {};
	if (typeof v !== "object" || Array.isArray(v)) throw new Error(`pushConfig: ${what} must be an object`);
	return v as Record<string, unknown>;
}

function checkPush(body: TenantConfigPush): void {
	if (!body || typeof body !== "object") throw new Error("pushConfig: body is required");
	if (typeof body.version !== "number" || !Number.isSafeInteger(body.version) || body.version < 1) throw new Error("pushConfig: version must be an integer >= 1");
	if (typeof body.tenantId !== "string" || !TENANT_ID.test(body.tenantId)) throw new Error("pushConfig: tenantId is invalid");
	if (typeof body.name !== "string" || !TENANT_NAME.test(body.name)) throw new Error("pushConfig: name is invalid");
	if (typeof body.status !== "string" || !/^[a-z]{1,32}$/.test(body.status)) throw new Error("pushConfig: status is invalid");
	if (body.ownerTokenHash != null && body.ownerTokenHash !== "" && !/^[0-9a-fA-F]{64}$/.test(body.ownerTokenHash)) throw new Error("pushConfig: ownerTokenHash must be 64 hex characters");
	if (body.secretsEnc != null && typeof body.secretsEnc !== "string") throw new Error("pushConfig: secretsEnc must be a string");
	if (body.domain != null && body.domain !== "" && (typeof body.domain !== "string" || !parseDirectoryLabel(`${body.name}.${body.domain}`))) throw new Error("pushConfig: domain is invalid");
}

/** Both are required. TENANCY=host alone, or a binding without the flag, stays on env.DB. */
function hostedOn(env: WorkerBindings): env is WorkerBindings & { TENANT_DO: NonNullable<WorkerBindings["TENANT_DO"]> } {
	return env.TENANCY === "host" && !!env.TENANT_DO;
}

function appTables(sql: SqlStorageLike): string[] {
	return sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray()
		.map((r) => String(r.name))
		.filter((n) => !n.startsWith("sqlite_") && !n.startsWith("_cf_"))
		.sort();
}

export class TenantStore extends DurableObject<WorkerBindings> {
	#sql: SqlStorageLike;
	#tx: TxRunner;
	#db: ReturnType<typeof doSqlD1>;
	#row: StoredConfig | null = null;

	constructor(ctx: DurableObjectState, env: WorkerBindings) {
		super(ctx, env);
		const storage = ctx.storage as unknown as { sql: SqlStorageLike; transactionSync: TxRunner };
		this.#sql = storage.sql;
		// Call through `storage` so `this` stays bound. An extracted method throws Illegal invocation.
		this.#tx = (fn) => storage.transactionSync(fn);
		this.#db = doSqlD1(this.#sql, this.#tx);
		// Read only. Migrations run once a config row exists, so a scan that instantiates an object writes nothing.
		ctx.blockConcurrencyWhile(async () => {
			this.#row = readRow(this.#sql);
			if (this.#row) {
				migrateDo(this.#sql, this.#tx, MIGRATIONS);
				// Repair a crash after config commit but before the registration latch was written.
				if (this.#row.config.MESSAGE_EVENT_URL) this.#sql.exec("UPDATE message_event_source SET activated=1 WHERE singleton=1");
			}
			if (this.#row?.status === "active") await this.#enqueueArm(false);
		});
	}

	// Region is persisted before owner enrollment, including unsaved webhook→relay drafts.
	// Its presence survives binding/flag loss and proves relay authority may exist.
	async #relayAuthorityPossible(): Promise<boolean> {
		return !!this.#row && (this.env.WAKE_RELAY_ENABLED === "1" || this.#row.config.WAKE_TRANSPORT === "relay" || await this.ctx.storage.get("wake_relay_region") !== undefined);
	}

	async #httpRelayAuthorityPossible(): Promise<boolean> {
		return !!this.#row && (this.env.HTTP_RELAY_ENABLED === "1" || await this.ctx.storage.get("http_relay_region") !== undefined);
	}

	async #fenceHttpRelay(): Promise<void> {
		if (!await this.#httpRelayAuthorityPossible()) return;
		// Do not gate revocation on HTTP_RELAY_ENABLED: a deployment flag cannot erase authority.
		await this.#tenant(); // pin the region before first use, including unsaved enrollment drafts
		const saved = await this.ctx.storage.get<string>("http_relay_region");
		if (!this.#row || !this.env.HTTP_RELAY || (saved !== "default" && saved !== "eu" && saved !== "fedramp")) throw new Error("HTTP relay lifecycle fence unavailable");
		const region: DataRegion = saved === "default" ? "" : saved;
		for (const profile of httpRelayProfiles) {
			const stub = httpRelayObject(this.env.HTTP_RELAY, "host", this.#row.tenantId, region, profile);
			const response = await stub.fetch(new Request("https://http-relay.internal/disable", { method: "POST" }));
			if (!response.ok) throw new Error("HTTP relay lifecycle fence failed");
		}
	}

	async #fenceRelay(path: "/enable" | "/disable"): Promise<void> {
		// Reactivation never reenables native authority: the owner must explicitly reenroll.
		await this.#fenceHttpRelay();
		if (!await this.#relayAuthorityPossible()) return;
		const tenant = await this.#tenant();
		if (!tenant?.relayNamespace || tenant.relayRegion === undefined) throw new Error("relay lifecycle fence unavailable; restore relay binding, flag and region before retrying");
		const response = await relayFetch(tenant, path, { method: "POST" });
		if (!response.ok) throw new Error("relay lifecycle fence failed");
	}

	/**
	 * Parent domain of this tenant's public URL: the domain control pushed with the agent when the deployment
	 * still lists it, otherwise the first tenant domain (every agent created before there was a second one).
	 */
	async #domain(domains: readonly string[]): Promise<string> {
		const stored = await this.ctx.storage.get<string>("tenant_domain");
		return stored && domains.includes(stored) ? stored : (domains[0] ?? "");
	}

	/** Directory key label of this tenant. */
	async #label(name: string): Promise<string> {
		const stored = await this.ctx.storage.get<string>("tenant_domain");
		return stored ? `${name}.${stored}` : name;
	}

	async #tenant(fallbackOrigin = "") {
		const row = this.#row;
		if (!row) return null;
		const parsed = parseGates(this.env);
		const domain = await this.#domain(parsed.gates.tenantDomains);
		const publicUrl = domain ? `https://${row.name}.${domain}` : (fallbackOrigin || this.env.PUBLIC_URL || "");
		const config = { ...row.config };
		const approval = { ...row.approval };
		// Once a ciphertext is stored, sealed secrets come only from it. Plaintext copies in
		// config_json are ignored, and a blob that cannot be opened fails closed.
		// The OIDC client secret is sealed only once control marks clientSecretRef = "secrets_enc".
		// Legacy rows (before migratePlaintextApprovalSecrets) keep their approval_json secret so an
		// upgrade does not silently disable account sign-in.
		const approvalSealed = approval.clientSecretRef === "secrets_enc";
		if (row.secretsEnc) {
			const opened = await openWakeSecrets(parsed.secretsKey || "", row.tenantId, row.secretsEnc);
			for (const key of WAKE_SECRET_KEYS) {
				if (key === "APPROVAL_OIDC_CLIENT_SECRET") {
					if (!approvalSealed) continue;
					const secret = opened?.[key];
					if (secret) approval.clientSecret = secret;
					else {
						delete approval.clientSecret;
						delete approval.client_secret;
					}
					continue;
				}
				const value = opened?.[key];
				if (value) config[key] = value;
				else delete config[key];
			}
		} else if (approvalSealed) {
			delete approval.clientSecret;
			delete approval.client_secret;
		}
		// Pin the relay to the same immutable directory jurisdiction as its inbox.
		// Keep it independently of the directory so deletion can still revoke after directory removal.
		let relayRegion: DataRegion | undefined;
		if (this.env.WAKE_RELAY_ENABLED === "1" && this.env.WAKE_RELAY) {
			const saved = await this.ctx.storage.get<string>("wake_relay_region");
			if (saved === "default" || saved === "eu" || saved === "fedramp") relayRegion = saved === "default" ? "" : saved;
			else if (this.env.TENANT_DIRECTORY) {
				const entry = parseDirectoryEntry(await this.env.TENANT_DIRECTORY.get(`tenant:${await this.#label(row.name)}`, "json"));
				if (entry?.id === row.tenantId && ["default", "eu", "fedramp"].includes(entry.region)) {
					await this.ctx.storage.put("wake_relay_region", entry.region);
					relayRegion = entry.region === "default" ? "" : entry.region as DataRegion;
				}
			}
		}
		let httpRelayRegion: DataRegion | undefined;
		if (this.env.HTTP_RELAY_ENABLED === "1" && this.env.HTTP_RELAY) {
			let saved = await this.ctx.storage.get<string>("http_relay_region");
			if (saved === undefined && this.env.TENANT_DIRECTORY) {
				const entry = parseDirectoryEntry(await this.env.TENANT_DIRECTORY.get(`tenant:${await this.#label(row.name)}`, "json"));
				if (entry?.id === row.tenantId && ["default", "eu", "fedramp"].includes(entry.region)) {
					saved = entry.region;
					await this.ctx.storage.put("http_relay_region", saved);
				}
			}
			if (saved === "default" || saved === "eu" || saved === "fedramp") httpRelayRegion = saved === "default" ? "" : saved;
		}
		return hostedTenantContext(this.env, {
			httpRelayRegion, relayRegion, configVersion: row.version, id: row.tenantId, db: this.#db, publicUrl, ownerTokenHash: row.ownerTokenHash,
			config, limits: row.limits, approval, status: row.status,
		});
	}

	#arming: Promise<void> = Promise.resolve();

	/** Run alarm updates one at a time, so an earlier read cannot setAlarm over a retry row written later. */
	#enqueueArm(afterRun: boolean): Promise<void> {
		const run = this.#arming.then(() => this.#arm(afterRun), () => this.#arm(afterRun));
		this.#arming = run.then(() => undefined, () => undefined);
		return run;
	}

	#ectx(background?: Promise<unknown>[]): ExecutionContext {
		const ectx = {
			waitUntil: (p: Promise<unknown>) => {
				const settled = Promise.resolve(p).then(() => undefined, () => undefined);
				if (background) background.push(settled);
				// Arm when the task finishes, not when it was scheduled. sendWake inserts the retry before it resolves.
				this.ctx.waitUntil(settled.then(() => this.#enqueueArm(false)));
			},
			passThroughOnException() {},
		} as ExecutionContext;
		// requeueWake calls this in the same turn as the insert, including after the inbox response has returned.
		onWakeWrite(ectx, () => this.#enqueueArm(false));
		return ectx;
	}

	/** One alarm per object. `afterRun` waits a second when work is still due, so a full batch cannot spin. */
	async #arm(afterRun: boolean): Promise<void> {
		const storage = this.ctx.storage as unknown as {
			setAlarm(scheduledTime: number): Promise<void>;
			deleteAlarm(): Promise<void>;
		};
		const row = this.#row;
		try {
			if (!row || row.status !== "active") {
				await storage.deleteAlarm();
				return;
			}
			const tenant = await this.#tenant();
			if (!tenant) return;
			const at = await nextCronAt(tenant);
			if (at == null || !Number.isFinite(at)) {
				await storage.deleteAlarm();
				return;
			}
			const now = Date.now();
			const when = afterRun && at <= now ? now + 1000 : Math.max(at, now);
			await storage.setAlarm(when);
		} catch (e) {
			console.log(JSON.stringify({ ts: new Date().toISOString(), event: "alarm_arm_failed", error: String(e).slice(0, 200) }));
		}
	}

	/** Same flush and deletes as the self-host minute cron, for this tenant only. */
	async alarm(): Promise<void> {
		await this.#runAlarm();
	}

	/**
	 * Run the alarm body now. `alarm` itself is reserved and cannot be called over RPC, so tests use this.
	 */
	async runAlarm(): Promise<void> {
		await this.#runAlarm();
	}

	async #runAlarm(): Promise<void> {
		const tenant = this.#row?.status === "active" ? await this.#tenant() : null;
		if (tenant) {
			try { await cronFlush(tenant, this.#ectx()); }
			catch (e) { console.log(JSON.stringify({ ts: new Date().toISOString(), event: "alarm_failed", error: String(e).slice(0, 200) })); }
		}
		await this.#enqueueArm(true);
	}

	/** When the alarm is set to run, or null. No secrets. */
	async alarmAt(): Promise<number | null> {
		const storage = this.ctx.storage as unknown as { getAlarm(): Promise<number | null> };
		try {
			const at = await storage.getAlarm();
			return typeof at === "number" && Number.isFinite(at) ? at : null;
		} catch {
			return null;
		}
	}

	/**
	 * Control-plane push. A version less than or equal to the stored one is ignored, so a reordered or repeated
	 * push does not roll the row backwards. The first accepted push creates `tenant_config` and then runs migrations.
	 */
	async pushConfig(body: TenantConfigPush): Promise<{ version: number; applied: boolean }> {
		const result = await this.ctx.blockConcurrencyWhile(async () => {
			checkPush(body);
			const deleted = await (this.ctx.storage as unknown as { get(key: string): Promise<unknown> }).get("tenant_deleted");
			// deleteStorage leaves this key after wiping SQL. A later push must not recreate the agent.
			if (deleted != null) return { version: 0, applied: false };
			const current = this.#row ?? readRow(this.#sql);
			if (current && body.version <= current.version) {
				// Recover a fence even when retrying the already-applied active configuration.
				if (await this.ctx.storage.get("wake_relay_fence_pending")) {
					try { await this.#fenceRelay(current.status === "active" ? "/enable" : "/disable"); }
					catch { return { fenceError: "relay lifecycle fence unavailable; restore relay binding, flag and region before retrying" }; }
					await this.ctx.storage.delete("wake_relay_fence_pending");
				}
				// A previous push may have stored this version and then failed while migrating. Catch up; don't rewrite the row.
				migrateDo(this.#sql, this.#tx, MIGRATIONS);
				this.#row = current;
				await this.#enqueueArm(false);
				return { version: current.version, applied: false };
			}
			if (current && current.tenantId !== body.tenantId) throw new Error("pushConfig: tenant identity is immutable");
			const storedDomain = (await this.ctx.storage.get<string>("tenant_domain")) ?? "";
			if (current && storedDomain !== (body.domain || "")) throw new Error("pushConfig: tenant identity is immutable");
			if (!current && body.domain) await this.ctx.storage.put("tenant_domain", body.domain);
			const limits = requireObject(body.limits, "limits");
			const secretsEnc = body.secretsEnc ?? null;
			const rawApproval = requireObject(body.approval, "approval");
			// Keep a legacy plaintext OIDC secret until control migrates it and sets clientSecretRef.
			const approval = rawApproval.clientSecretRef === "secrets_enc"
				? Object.fromEntries(Object.entries(rawApproval).filter(([k]) => k !== "clientSecret" && k !== "client_secret"))
				: rawApproval;
			const storedConfig = omitSealedSecrets(requireObject(body.config, "config"), secretsEnc);
			const next: StoredConfig = {
				version: body.version,
				tenantId: body.tenantId,
				name: body.name,
				status: body.status,
				config: stringRecord(storedConfig),
				limits,
				approval,
				ownerTokenHash: body.ownerTokenHash ? body.ownerTokenHash.toLowerCase() : null,
				secretsEnc,
			};
			// Fence separate relay authority before accepting a suspension/deletion or reactivation.
			if (current && (body.status !== "active" || current.status !== "active" || await this.ctx.storage.get("wake_relay_fence_pending"))) {
				if (await this.#relayAuthorityPossible() || await this.#httpRelayAuthorityPossible()) await this.ctx.storage.put("wake_relay_fence_pending", true);
				try { await this.#fenceRelay(body.status === "active" ? "/enable" : "/disable"); }
				catch { return { fenceError: "relay lifecycle fence unavailable; restore relay binding, flag and region before retrying" }; }
			}
			const now = new Date().toISOString();
			try { this.#tx(() => {
				this.#sql.exec(CREATE_CONFIG);
				this.#sql.exec(
					`INSERT INTO tenant_config (id, version, tenant_id, name, status, config_json, limits_json, approval_json, owner_token_hash, secrets_enc, updated_at)
					 VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT(id) DO UPDATE SET
					   version = excluded.version, tenant_id = excluded.tenant_id, name = excluded.name, status = excluded.status,
					   config_json = excluded.config_json, limits_json = excluded.limits_json, approval_json = excluded.approval_json,
					   owner_token_hash = excluded.owner_token_hash, secrets_enc = excluded.secrets_enc, updated_at = excluded.updated_at`,
					next.version, next.tenantId, next.name, next.status,
					JSON.stringify(storedConfig), JSON.stringify(limits), JSON.stringify(approval),
					next.ownerTokenHash, next.secretsEnc, now,
				);
				if (next.status !== "active" && this.#sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='message_event_outbox'").toArray().length) this.#sql.exec("DELETE FROM message_event_outbox");
			}); } catch { return { fenceError: "tenant config transaction failed; retry the config push" }; }
			try {
				migrateDo(this.#sql, this.#tx, MIGRATIONS);
				if (storedConfig.MESSAGE_EVENT_URL) this.#sql.exec("UPDATE message_event_source SET activated=1 WHERE singleton=1");
			} finally {
				// Remember the row even if a migration throws, so a later request is not stuck on the empty-object 404.
				this.#row = readRow(this.#sql) ?? next;
			}
			await this.ctx.storage.delete("wake_relay_fence_pending");
			await this.#enqueueArm(false);
			return { version: this.#row.version, applied: true };
		});
		// A recoverable deployment error must not break the DO concurrency gate/reset the object.
		if ("fenceError" in result) throw new Error(result.fenceError);
		return result;
	}

	/** No secrets. Tests use this to show a 404 did not create application tables. */
	async storageStatus(): Promise<{ configured: boolean; version: number; tables: string[] }> {
		return { configured: this.#row !== null, version: this.#row?.version ?? 0, tables: appTables(this.#sql) };
	}

	/**
	 * Drop this object's alarm and storage. A second call on an empty object succeeds.
	 * Not an owner HTTP route. Self-host never calls it.
	 */
	async deleteStorage(): Promise<{ deleted: true }> {
		const result = await this.ctx.blockConcurrencyWhile(async () => {
			const storage = this.ctx.storage as unknown as {
				deleteAlarm(): Promise<void>;
				deleteAll(): Promise<void>;
				put(key: string, value: string): Promise<void>;
			};
			const tenantId = this.#row?.tenantId ?? null;
			try { await this.#fenceRelay("/disable"); }
			catch { return { fenceError: "relay lifecycle fence unavailable; restore relay binding, flag and region before retrying" }; }
			await storage.deleteAlarm();
			await storage.deleteAll();
			const left = readRow(this.#sql);
			if (left) throw new Error("deleteStorage: data remains");
			// After SQL is gone. A later pushConfig sees this and does not recreate the agent.
			await storage.put("tenant_deleted", "1");
			this.#row = null;
			console.log(JSON.stringify({ ts: new Date().toISOString(), event: "tenant_storage_deleted", tenant: tenantId }));
			return { deleted: true as const };
		});
		if ("fenceError" in result) throw new Error(result.fenceError);
		return result;
	}

	/** SQL dump of the application tables. Refuses an object that has no config row. */
	async exportSql(): Promise<{ sql: string; exportedAt: string }> {
		return await this.ctx.blockConcurrencyWhile(async () => {
			if (!this.#row) throw new ExportError("exportSql: tenant is not configured");
			const file = await exportRows(this.#db);
			return { sql: toSql(file), exportedAt: file.exportedAt };
		});
	}

	/** Point-in-time bookmark for this object only. The storage method is required; otherwise this throws. */
	async bookmarkForTime(timeMs: number): Promise<{ bookmark: string }> {
		if (!this.#row) throw new ExportError("bookmarkForTime: tenant is not configured");
		return readBookmark(this.ctx.storage as BookmarkStorage, timeMs);
	}

	/**
	 * Schedule `bookmark` and return `{ ok: true }`. The reset is queued for a later turn: `ctx.abort()` here would
	 * fail the RPC before the caller saw that result. An in-flight alarm was for the pre-restore database, so it is not retried.
	 */
	async restoreBookmark(bookmark: string): Promise<{ ok: true; undo?: string }> {
		if (!this.#row) throw new ExportError("restoreBookmark: tenant is not configured");
		// An old bookmark could resurrect revoked source/peer identities. Refuse registered feeds.
  const source = this.#sql.exec("SELECT activated FROM message_event_source WHERE singleton=1").toArray()[0];
  if (source?.activated || this.#row.config.MESSAGE_EVENT_URL) throw new ExportError("restoreBookmark: message event source registered; restore into a new tenant and register a new source instead");
		const tenantId = this.#row.tenantId;
		const out = await applyBookmark(this.ctx.storage as BookmarkStorage, bookmark);
		console.log(JSON.stringify({ ts: new Date().toISOString(), event: "bookmark_restore", tenant: tenantId, undo: out.undo ?? null }));
		restartAfterResult(
			(p) => this.ctx.waitUntil(p),
			() => this.ctx.abort("restore bookmark", { retryAlarm: false }),
			(ms) => scheduler.wait(ms),
		);
		return out;
	}

	/**
	 * Control-plane owner call. The caller has already checked that `accountId` owns this tenant.
	 * The path is an allowlist, the account id is logged, and a response that contains a peer token
	 * or a decrypted secret is withheld. The network owner API is unchanged and still needs the owner token.
	 * An object with no config row answers 404 and writes nothing.
	 */
	async owner(input: OwnerRpcRequest): Promise<OwnerRpcResult> {
		if (input && /^\/owner\/relay\/http\/(webhook|a2a)$/.test(input.path || "") && (input.method === "POST" || input.method === "DELETE")) {
			return this.ctx.blockConcurrencyWhile(async () => {
				try { return await this.#owner(input); }
				catch { return { status: 503, body: { error: "HTTP relay management unavailable" } }; }
			});
		}
		return this.#owner(input);
	}

	/** Private DO RPC. Public inbox routes cannot create ownership attestations. */
	async attestPairingOwner(input: PairingOwnershipAttestation): Promise<boolean> {
		if (this.#row?.status !== "active") return false;
		const tenant = await this.#tenant();
		return tenant ? recordPairingOwnership(tenant, input) : false;
	}

	async #owner(input: OwnerRpcRequest): Promise<OwnerRpcResult> {
		if (!this.#row) {
			const accountId = accountIdOf(input && typeof input === "object" ? (input as { accountId?: unknown }).accountId : undefined);
			if (!accountId) {
				console.log(JSON.stringify({ ts: new Date().toISOString(), event: "owner_rpc_refused", tenant: null, reason: "account" }));
				return { status: 400, body: { error: "accountId is invalid" } };
			}
			console.log(JSON.stringify({ ts: new Date().toISOString(), event: "owner_rpc_refused", tenant: null, accountId, reason: "absent" }));
			return { status: 404, body: { error: "no such agent" } };
		}
		const tenant = await this.#tenant();
		if (!tenant) return { status: 404, body: { error: "no such agent" } };
		return runOwnerRpc(tenant, this.#ectx(), input);
	}

	async fetch(req: Request): Promise<Response> {
		if (/^\/owner\/relay\/http\/(webhook|a2a)$/.test(new URL(req.url).pathname) && (req.method === "POST" || req.method === "DELETE")) {
			// Serialize enrollment with suspend/delete: an old active snapshot cannot reenroll after a fence.
			return this.ctx.blockConcurrencyWhile(async () => {
				try { return await this.#fetch(req); }
				catch { return Response.json({ error: "HTTP relay management unavailable" }, { status: 503 }); }
			});
		}
		return this.#fetch(req);
	}

	async #fetch(req: Request): Promise<Response> {
		const row = this.#row;
		if (!row) return notFound();
		if (row.status !== "active") {
			await this.#enqueueArm(false);
			if (row.status === "suspended") return suspended();
			if (row.status === "deleting") return gone();
			return notFound();
		}
		const tenant = await this.#tenant(new URL(req.url).origin);
		if (!tenant) return notFound();
  // Guarantee a durable recovery alarm BEFORE any opted-in message can commit.
  // No remote polling: this alarm only flushes the local transactional outbox.
  if (req.method === "POST" && ["/", "/a2a", "/a2a/v1"].includes(new URL(req.url).pathname) && messageEventTarget(tenant)) {
   try {
    if (await this.ctx.storage.getAlarm() == null) await this.ctx.storage.setAlarm(Date.now() + 60000);
   } catch { return Response.json({ error: "message event recovery unavailable" }, { status: 503 }); }
  }
		// Do not arm from the rows visible here. sendWake runs in waitUntil and, on 429/503, inserts the retry
		// after this response returns. requeueWake arms in that insert. Arm again when those tasks finish so a
		// quiet tenant is on Retry-After, not the rate-row timer from an earlier read.
		const background: Promise<unknown>[] = [];
		const res = await dispatch(req, tenant, this.#ectx(background));
		if (background.length) {
			const pending = background.slice();
			this.ctx.waitUntil(Promise.allSettled(pending).then(() => this.#enqueueArm(false)));
		}
		return res;
	}
}

function routeStatus(entry: DirectoryEntry): Response | null {
	if (entry.status === "deleted") return notFound();
	if (entry.status === "suspended") return suspended();
	if (entry.status === "deleting") return gone();
	if (entry.status !== "active") return notFound();
	return null;
}

export default {
	async fetch(req: Request<unknown, IncomingRequestCfProperties>, env: WorkerBindings, ectx: ExecutionContext): Promise<Response> {
		if (!hostedOn(env)) return worker.fetch(req, env, ectx);
		const { tenantDomains: domains, browserPlayground, dataRegion } = parseGates(env).gates;
		const earlyResponse = (response: Response) => browserPlayground ? browserCorsEarly(req, response) : response;
		const hit = tenantFromHost(new URL(req.url).hostname, domains);
		if (!hit || !env.TENANT_DIRECTORY) return earlyResponse(notFound());
		// The same name under another tenant domain is a different agent with its own directory key.
		const name = directoryLabel(hit.name, hit.domain, domains);
		const entry = await lookupDirectory(env.TENANT_DIRECTORY, name);
		if (!entry) return earlyResponse(notFound());
		// Pin once, including for a suspended or deleted row, so a later DATA_REGION change cannot move the object.
		const pinned = await pinDirectoryRegion(env.TENANT_DIRECTORY, name, entry, dataRegion);
		if (!pinned) return earlyResponse(unavailable());
		const early = routeStatus(pinned);
		if (early) return earlyResponse(early);
		const region = tenantRegion(pinned);
		const ns = namespaceForRegion(env.TENANT_DO, region);
		// The spike carried the tenant row on this header. Drop it so a client cannot supply config.
		const headers = new Headers(req.headers);
		headers.delete("x-a2a-tenant");
		const forward = () => ns.get(ns.idFromName(entry.id)).fetch(new Request(req, { headers }));
		return req.method === "GET" && SOCIAL_CARD_PATH.test(new URL(req.url).pathname) ? cachedSocialCard(req, ectx, forward) : forward();
	},
	// Self-host cron flushes env.DB. Hosted has no single database; each tenant's alarm runs that flush.
	// The daily backup cron (only present when BACKUP_BUCKET is bound) exports each active tenant and returns.
	async scheduled(controller: ScheduledController, env: WorkerBindings, ectx: ExecutionContext): Promise<void> {
		const backup = await hostedDailyBackup(controller, env);
		if (backup) {
			for (const f of backup.failed) console.log(JSON.stringify({ ts: new Date().toISOString(), event: "backup_failed", tenant: f.tenantId, error: f.error }));
			console.log(JSON.stringify({ ts: new Date().toISOString(), event: "backup_done", written: backup.written.length, skipped: backup.skipped.length, failed: backup.failed.length }));
			return;
		}
		if (!hostedOn(env)) await worker.scheduled(controller, env, ectx);
	},
};
