// Limits that hold something back now (docs/owner-inspection.md, "Reached limits"). Read-only: it reads the counters
// that the limits themselves keep, and counts nothing. No message text, IP address or credential is returned.
import { LIMITS as PAIRING } from "./pairing.ts";
import { LIMITS as VISITORS, messageLimits, VISITOR_COUNT_SQL, type VisitorPolicy } from "./mcp-visitor.ts";
import type { SqlDb } from "./tenancy.ts";
import { WAKE_DUE_SQL } from "./wake-status.ts";

export type LimitCode =
	| "wakes_per_hour"
	| "wake_receiver_busy"
	| "wake_receiver_offline"
	| "requests_per_minute"
	| "pairing_requests_waiting"
	| "pairing_requests_per_hour"
	| "visitor_requests_waiting"
	| "visitors_per_hour"
	| "visitors_full"
	| "visitor_messages_per_hour"
	| "approval_passwords_per_hour";

export interface ReachedLimit {
	code: LimitCode;
	/** The limit. Null for `wake_receiver_busy` (the receiver sets it and does not say) and `wake_receiver_offline`. */
	max: number | null;
	/** When there is room again. Null when that depends on the owner, not on time. */
	resetsAt: string | null;
	/** Wakes held until then. Absent when none is queued: a relay sends one fresh wake once it connects again. */
	waiting?: number;
	/** The peer label the limit applies to. Absent when it applies to everyone. */
	peer?: string;
	/** The MCP client label the limit applies to. */
	client?: string;
}

export interface LimitSettings {
	now: number;
	/** A webhook or relay wake is set. */
	wakes: boolean;
	debounceMs: number;
	/** The relay connector is offline, and the inbox has something to wake the agent for. */
	relayOffline?: boolean;
	/** 0: unlimited. */
	wakesPerHour: number;
	requestsPerMinute: number;
	visitors: VisitorPolicy;
	/** From `planLimits`. `requestsPerMinute` already has it. */
	scale: number;
}

/** Refused requests stay listed this long after their minute, or nobody would ever see them. */
const MINUTES_SHOWN = 5;
/** Rows per limit that can apply to many peers at once. */
const PEERS_MAX = 20;

/** What a hosted plan changes in the limits. Both fields are optional; anything else than a sensible number is ignored. */
export interface PlanLimits {
	/** Multiplies the request, pairing and visitor limits. Password lockouts and per-address limits never change. */
	scale: number;
	/** Hourly wake cap for a preset that has one by default. Null: the preset's own. */
	wakesPerHour: number | null;
}

export function planLimits(limits: Record<string, unknown> | null | undefined): PlanLimits {
	const whole = (v: unknown, max: number) => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= max ? v : null;
	return { scale: whole(limits?.scale, 20) ?? 1, wakesPerHour: whole(limits?.wakesPerHour, 10000) };
}

const iso = (ms: number) => new Date(ms).toISOString();

export async function reachedLimits(db: SqlDb, s: LimitSettings): Promise<ReachedLimit[]> {
	const hour = Math.floor(s.now / 3600000), minute = Math.floor(s.now / 60000);
	const perVisitor = messageLimits(s.visitors, s.scale);
	const [budget, wakes, rates, counters, senders, requests, admitted] = await db.batch([
		db.prepare("SELECT count FROM wake_budget WHERE hour = ?").bind(hour),
		db.prepare(`SELECT SUM(due < ?1) AS held, SUM(offline) AS offline, MIN(CASE WHEN offline THEN due END) AS offline_ms, SUM(retry AND due > ?2) AS retrying, MIN(CASE WHEN retry AND due > ?2 THEN due END) AS retry_ms
			FROM (SELECT COALESCE(json_extract(pending_json, '$.attempts'), 0) > 0 AS retry, json_type(pending_json, '$.offline') IS NOT NULL AS offline, (${WAKE_DUE_SQL.replace("?", "?3")}) AS due FROM wakes WHERE pending_json IS NOT NULL)`)
			.bind((hour + 1) * 3600000, s.now, s.debounceMs),
		db.prepare("SELECT peer, MAX(minute) AS minute FROM rate WHERE minute > ? AND count > ? GROUP BY peer ORDER BY minute DESC, peer LIMIT ?")
			.bind(minute - MINUTES_SHOWN, s.requestsPerMinute, PEERS_MAX),
		db.prepare(`SELECT key, count, expires_ms FROM pairing_rate WHERE expires_ms > ?
			AND key IN ('dev:global', 'pw:global', 'vis:global', 'vis:requests', 'vis:msg') ORDER BY count DESC, key`).bind(s.now),
		db.prepare("SELECT key, count, expires_ms FROM pairing_rate WHERE expires_ms > ? AND key GLOB 'vis:msg:*' AND count >= ? ORDER BY count DESC, key LIMIT ?")
			.bind(s.now, perVisitor.perHour, PEERS_MAX),
		db.prepare("SELECT visitor_grant IS NOT NULL AS visitor, COUNT(*) AS n FROM device_requests WHERE status = 'pending' AND expires_ms > ? GROUP BY 1").bind(s.now),
		db.prepare(`SELECT (${VISITOR_COUNT_SQL}) AS n`).bind(s.now),
	]) as { results?: any[] }[];
	const out: ReachedLimit[] = [];

	const held = wakes?.results?.[0];
	if (s.wakesPerHour && Number(budget?.results?.[0]?.count ?? 0) >= s.wakesPerHour) {
		out.push({ code: "wakes_per_hour", max: s.wakesPerHour, resetsAt: iso((hour + 1) * 3600000), waiting: Number(held?.held ?? 0) });
	}
	if (s.wakes && Number(held?.retrying ?? 0) > 0) {
		out.push({ code: "wake_receiver_busy", max: null, resetsAt: iso(Number(held.retry_ms)), waiting: Number(held.retrying) });
	}
	if (s.wakes && Number(held?.offline ?? 0) > 0) {
		out.push({ code: "wake_receiver_offline", max: null, resetsAt: iso(Number(held.offline_ms)), waiting: Number(held.offline) });
	} else if (s.wakes && s.relayOffline) {
		out.push({ code: "wake_receiver_offline", max: null, resetsAt: null });
	}

	for (const r of rates?.results ?? []) {
		const who = String(r.peer);
		out.push({ code: "requests_per_minute", max: s.requestsPerMinute, resetsAt: iso((Number(r.minute) + 1) * 60000),
			...(who.startsWith("mcp:") ? { client: who.slice(4) } : { peer: who }) });
	}

	const waiting = (visitor: number) => Number(requests?.results?.find((r) => Number(r.visitor) === visitor)?.n ?? 0);
	if (waiting(0) >= PAIRING.maxPending * s.scale) out.push({ code: "pairing_requests_waiting", max: PAIRING.maxPending * s.scale, resetsAt: null });
	if (waiting(1) >= VISITORS.maxPending * s.scale) out.push({ code: "visitor_requests_waiting", max: VISITORS.maxPending * s.scale, resetsAt: null });

	if (s.visitors !== "off" && Number(admitted?.results?.[0]?.n ?? 0) >= perVisitor.maxVisitors) out.push({ code: "visitors_full", max: perVisitor.maxVisitors, resetsAt: null });

	const visitors: ReachedLimit[] = [];
	for (const r of counters?.results ?? []) {
		const key = String(r.key), count = Number(r.count), resetsAt = iso(Number(r.expires_ms));
		if (key === "dev:global" && count >= PAIRING.perHour * s.scale) out.push({ code: "pairing_requests_per_hour", max: PAIRING.perHour * s.scale, resetsAt });
		else if (key === "pw:global" && count >= PAIRING.wrongGlobal) out.push({ code: "approval_passwords_per_hour", max: PAIRING.wrongGlobal, resetsAt });
		else if (s.visitors === "off") continue;
		else if ((key === "vis:global" || key === "vis:requests") && count >= VISITORS.perHour * s.scale) {
			if (!visitors.length) visitors.push({ code: "visitors_per_hour", max: VISITORS.perHour * s.scale, resetsAt });
		} else if (key === "vis:msg" && perVisitor.totalPerHour !== null && count >= perVisitor.totalPerHour) {
			out.push({ code: "visitor_messages_per_hour", max: perVisitor.totalPerHour, resetsAt });
		}
	}
	if (s.visitors !== "off") for (const r of senders?.results ?? []) {
		out.push({ code: "visitor_messages_per_hour", max: perVisitor.perHour, resetsAt: iso(Number(r.expires_ms)), peer: String(r.key).slice(8) });
	}
	return [...out, ...visitors];
}
