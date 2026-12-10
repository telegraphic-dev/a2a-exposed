import { validOwnerPeerTrust, validPeerIncarnation } from "./peer-trust.ts";
import { validPeerWakePolicy } from "./peer-wake-policy.ts";
// Hosted owner RPC allowlist. The caller has checked that the account owns the tenant.
// This list is the only paths that call may run, and it is stricter than
// the owner HTTP API: routes that mint a peer token or return a setup secret are not here.
// PUT /owner/outbound-peers/:alias is the one call that accepts a peer token. handleOwner seals it.
// The response is { ok, alias, hasToken } and the token is not logged.
// GET /owner/export is here only because runOwnerRpc redacts it first.
// POST /owner/mcp/send, reply, mark_working, poll_outbound, and cancel_outbound take a checked argument object. A peer token is not one of those arguments.
// Self-host never calls this.

import { httpRelayEnrollment } from "./http-relay-routing.ts";
import { ID_RE } from "./a2a.ts";
import { credentialIsMasked, previewHeaderPlain, relayWakeTestInput } from "./wake.ts";

/** Account id. Slashes and dots are refused so the value cannot be a path. */
export const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const LABEL = /^[A-Za-z0-9_-]{1,32}$/;
const MCP_LABEL = /^[A-Za-z0-9_-]{1,64}$/;
const ALIAS = /^[A-Za-z0-9_.-]{1,64}$/;
/** Display form WDJB-4827 or the stored form WDJB4827. Vowels and 0/1 are not in a real code. */
const USER_CODE = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-?[2-9]{4}$/i;

/** Peer, MCP, owner, OIDC client secret, setup grant, and relay token prefixes. Keep control/src/core/redact.ts and cli/lib/feedback.mjs in step. */
export const TOKEN_PREFIXES = [
	"a2aow_", "s2a_", "a2amcpr_", "a2amcpc_", "a2amcp_", "a2aot_",
	"a2acs_", "a2asg_", "a2ar_", "a2ah_", "a2ai_", "a2awr_", "a2arr_",
] as const;
const TOKEN_RE = new RegExp(`^(?:${TOKEN_PREFIXES.join("|")})[A-Za-z0-9_-]{20,}$`);
const SETUP_RE = /(?:\?|&)t=[A-Za-z0-9_-]{16,}/;
const USERINFO_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/?\s]*@/i;
/** A non-empty string under one of these keys is a secret, even when it is not a token shape. */
const SECRET_KEYS = new Set([
	"token", "access_token", "refresh_token", "device_code",
	"ownertoken", "owner_token", "secretsenc", "secrets_enc",
	"clientsecret", "client_secret", "pushtoken", "push_token", "authorization",
	"privatekey", "private_key",
]);

/**
 * Header `runOwnerRpc` sets when `actor` is `human`. `handleOwner` honors it only on an in-process call.
 * A request from the network cannot become that decision by sending the header.
 */
export const DASHBOARD_ACTOR_HEADER = "x-a2a-dashboard-actor";

export interface OwnerRpcRequest {
	accountId: string;
	method: string;
	path: string;
	/** Allowlisted query parameters only. */
	query?: Record<string, string>;
	/**
	 * Tool arguments for `POST /owner/mcp/send`, `POST /owner/mcp/reply`, and `POST /owner/mcp/mark_working`,
	 * or `{ url, token }` for `PUT /owner/outbound-peers/:alias`. Any other call refuses a body.
	 */
	body?: unknown;
	/**
	 * Approve or deny after a recent sign-in.
	 * Any other value is refused. Absent keeps the owner HTTP API's actor (`agent` or `owner`).
	 */
	actor?: "human";
}

export interface OwnerRpcResult {
	status: number;
	body: unknown;
	/** Set when `GET /owner/inbox` has another page. The body stays the task array. */
	nextCursor?: string;
}

export interface OwnerRoute {
	method: "GET" | "POST" | "DELETE" | "PUT";
	path: string;
	search: string;
	/** Log name. Ids and codes are not included. */
	name: string;
}

export type OwnerMatch = { ok: true; route: OwnerRoute } | { ok: false; reason: "path" | "query" };

export function accountIdOf(v: unknown): string | null {
	return typeof v === "string" && ACCOUNT_ID_RE.test(v) ? v : null;
}

function segments(path: unknown): string[] | null {
	if (typeof path !== "string" || path.length > 300 || !path.startsWith("/owner/")) return null;
	if (path.includes("%") || path.includes("\\") || path.includes("?") || path.includes("#") || path.includes("//")) return null;
	const seg = path.split("/").filter(Boolean);
	if (seg[0] !== "owner" || seg.some((s) => s === "." || s === "..")) return null;
	return seg;
}

function queryRecord(query: unknown): Record<string, string> | null {
	if (query == null) return {};
	if (typeof query !== "object" || Array.isArray(query)) return null;
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(query)) {
		// Inbox cursors are base64url(updated_at, id). An id can be 128 characters, so this is wider than a context id.
		// Inspection cursors also carry a filter binding and asOf, so a cursor may be up to 512 characters.
		if (typeof v !== "string" || v.length > (k === "cursor" ? 512 : 256)) return null;
		out[k] = v;
	}
	return out;
}

function idOk(s: string): boolean {
	return ID_RE.test(s) && s !== "." && s !== "..";
}

function noQuery(q: Record<string, string>): string | null {
	return Object.keys(q).length === 0 ? "" : null;
}

function inboxQuery(q: Record<string, string>): string | null {
	for (const k of Object.keys(q)) if (k !== "context" && k !== "all" && k !== "limit" && k !== "cursor" && k !== "from") return null;
	if (q.context !== undefined && !idOk(q.context)) return null;
	if (q.all !== undefined && q.all !== "1") return null;
	if (q.limit !== undefined && (!/^[1-9]\d{0,2}$/.test(q.limit) || Number(q.limit) > 200)) return null;
	if (q.cursor !== undefined && !/^[A-Za-z0-9_-]{1,256}$/.test(q.cursor)) return null;
	if (q.from !== undefined && !/^[A-Za-z0-9_.-]{1,64}$/.test(q.from)) return null;
	const sp = new URLSearchParams();
	if (q.context) sp.set("context", q.context);
	if (q.all) sp.set("all", "1");
	if (q.limit) sp.set("limit", q.limit);
	if (q.cursor) sp.set("cursor", q.cursor);
	if (q.from) sp.set("from", q.from);
	const s = sp.toString();
	return s ? `?${s}` : "";
}

const INSPECT_STATE = /^(?:submitted|working|input-required|completed|failed|rejected|canceled|open|waiting|terminal|all)$/;
const INSPECT_CURSOR = /^[A-Za-z0-9_-]{1,512}$/;
const PEER_Q = /^[A-Za-z0-9_.-]{1,64}$/;

function limitOk(v: string | undefined): boolean {
	return v === undefined || (/^[1-9]\d{0,2}$/.test(v) && Number(v) <= 200);
}

/** Build the search string in a fixed key order from already checked values. */
function searchOf(q: Record<string, string>, keys: readonly string[]): string {
	const sp = new URLSearchParams();
	for (const k of keys) if (q[k] !== undefined) sp.set(k, q[k]!);
	const s = sp.toString();
	return s ? `?${s}` : "";
}

function historyQuery(q: Record<string, string>): string | null {
	const keys = ["n", "from", "limit", "cursor", "order"] as const;
	for (const k of Object.keys(q)) if (!(keys as readonly string[]).includes(k)) return null;
	if (q.n !== undefined && (!/^[1-9][0-9]{0,3}$/.test(q.n) || Number(q.n) > 1000)) return null;
	if (q.from !== undefined && !PEER_Q.test(q.from)) return null;
	if (!limitOk(q.limit)) return null;
	if (q.cursor !== undefined && !INSPECT_CURSOR.test(q.cursor)) return null;
	if (q.order !== undefined && q.order !== "oldest" && q.order !== "newest") return null;
	if (q.n !== undefined && (q.limit !== undefined || q.cursor !== undefined || q.order !== undefined)) return null;
	return searchOf(q, keys);
}

/** GET /owner/tasks (no id): the read-only inspection list. */
function tasksQuery(q: Record<string, string>): string | null {
	const keys = ["state", "from", "context", "order", "limit", "cursor"] as const;
	for (const k of Object.keys(q)) if (!(keys as readonly string[]).includes(k)) return null;
	if (q.state !== undefined && !INSPECT_STATE.test(q.state)) return null;
	if (q.from !== undefined && !PEER_Q.test(q.from)) return null;
	if (q.context !== undefined && !idOk(q.context)) return null;
	if (q.order !== undefined && q.order !== "oldest" && q.order !== "newest") return null;
	if (!limitOk(q.limit)) return null;
	if (q.cursor !== undefined && !INSPECT_CURSOR.test(q.cursor)) return null;
	return searchOf(q, keys);
}

/** GET /owner/outbound (no id): the read-only outbound list. */
function outboundQuery(q: Record<string, string>): string | null {
	const keys = ["to", "context", "order", "limit", "cursor"] as const;
	for (const k of Object.keys(q)) if (!(keys as readonly string[]).includes(k)) return null;
	if (q.to !== undefined && !PEER_Q.test(q.to)) return null;
	if (q.context !== undefined && !idOk(q.context)) return null;
	if (q.order !== undefined && q.order !== "oldest" && q.order !== "newest") return null;
	if (!limitOk(q.limit)) return null;
	if (q.cursor !== undefined && !INSPECT_CURSOR.test(q.cursor)) return null;
	return searchOf(q, keys);
}

/** `format=sql` is the only export query. The RPC still calls the JSON handler and redacts before building SQL. */
function exportQuery(q: Record<string, string>): string | null {
	for (const k of Object.keys(q)) if (k !== "format") return null;
	if (q.format === undefined) return "";
	if (q.format !== "sql") return null;
	return "?format=sql";
}

interface RouteDef {
	method: "GET" | "POST" | "DELETE" | "PUT";
	name: string;
	take: (seg: string[]) => boolean;
	search: (q: Record<string, string>) => string | null;
	path: (seg: string[]) => string;
}

const ROUTES: RouteDef[] = [
 { method: "GET", name: "GET /owner/message-events/source", take: s => s.length===3 && s[1]==="message-events" && s[2]==="source", search: noQuery, path: () => "/owner/message-events/source" },
 { method: "GET", name: "GET /owner/message-events/peers", take: s => s.length===3 && s[1]==="message-events" && s[2]==="peers", search: q => Object.keys(q).length===1 && LABEL.test(q.label || "") ? `?label=${encodeURIComponent(q.label!)}` : null, path: () => "/owner/message-events/peers" },
 { method: "GET", name: "GET /owner/message-events/peers/:instance", take: s => s.length===4 && s[1]==="message-events" && s[2]==="peers" && /^[a-f0-9]{32}$/.test(s[3]!), search: noQuery, path: s => `/owner/message-events/peers/${s[3]}` },
 { method: "GET", name: "GET /owner/message-events/replies/:event", take: s => s.length===4 && s[1]==="message-events" && s[2]==="replies" && /^[a-f0-9-]{36}$/.test(s[3]!), search: noQuery, path: s => `/owner/message-events/replies/${s[3]}` },

	{ method: "GET", name: "GET /owner/inbox", take: (s) => s.length === 2 && s[1] === "inbox", search: inboxQuery, path: () => "/owner/inbox" },
	{ method: "GET", name: "GET /owner/summary", take: (s) => s.length === 2 && s[1] === "summary", search: noQuery, path: () => "/owner/summary" },
	{ method: "GET", name: "GET /owner/tasks", take: (s) => s.length === 2 && s[1] === "tasks", search: tasksQuery, path: () => "/owner/tasks" },
	{ method: "GET", name: "GET /owner/outbound", take: (s) => s.length === 2 && s[1] === "outbound", search: outboundQuery, path: () => "/owner/outbound" },
	{ method: "GET", name: "GET /owner/tasks/:id", take: (s) => s.length === 3 && s[1] === "tasks" && idOk(s[2]!), search: noQuery, path: (s) => `/owner/tasks/${s[2]}` },
	{ method: "GET", name: "GET /owner/history/:id", take: (s) => s.length === 3 && s[1] === "history" && idOk(s[2]!), search: historyQuery, path: (s) => `/owner/history/${s[2]}` },
	{ method: "GET", name: "GET /owner/outbound/:id", take: (s) => s.length === 3 && s[1] === "outbound" && idOk(s[2]!), search: noQuery, path: (s) => `/owner/outbound/${s[2]}` },
	{ method: "GET", name: "GET /owner/address", take: (s) => s.length === 2 && s[1] === "address", search: noQuery, path: () => "/owner/address" },
	{ method: "GET", name: "GET /owner/identity", take: (s) => s.length === 2 && s[1] === "identity", search: noQuery, path: () => "/owner/identity" },
	{ method: "POST", name: "POST /owner/peers/announce", take: (s) => s.length === 3 && s[1] === "peers" && s[2] === "announce", search: noQuery, path: () => "/owner/peers/announce" },
	{ method: "PUT", name: "PUT /owner/address-forward", take: (s) => s.length === 2 && s[1] === "address-forward", search: noQuery, path: () => "/owner/address-forward" },
	{ method: "DELETE", name: "DELETE /owner/address-forward", take: (s) => s.length === 2 && s[1] === "address-forward", search: noQuery, path: () => "/owner/address-forward" },
	{ method: "GET", name: "GET /owner/peers", take: (s) => s.length === 2 && s[1] === "peers", search: noQuery, path: () => "/owner/peers" },
 { method: "POST", name: "POST /owner/peers/:label/revoke", take: s => s.length===4 && s[1]==="peers" && LABEL.test(s[2]!) && s[3]==="revoke", search:noQuery,path:s=>`/owner/peers/${s[2]}/revoke` },
	{ method: "DELETE", name: "DELETE /owner/peers/:label", take: (s) => s.length === 3 && s[1] === "peers" && LABEL.test(s[2]!), search: noQuery, path: (s) => `/owner/peers/${s[2]}` },
	{ method: "GET", name: "GET /owner/pairing", take: (s) => s.length === 2 && s[1] === "pairing", search: noQuery, path: () => "/owner/pairing" },
	{ method: "POST", name: "POST /owner/pairing/ownership-attestation", take: (s) => s.length === 3 && s[1] === "pairing" && s[2] === "ownership-attestation", search: noQuery, path: () => "/owner/pairing/ownership-attestation" },
	{ method: "PUT", name: "PUT /owner/peers/:label/trust", take: (s) => s.length === 4 && s[1] === "peers" && /^[A-Za-z0-9_-]{1,32}$/.test(s[2]!) && s[3] === "trust", search: noQuery, path: (s) => `/owner/peers/${s[2]}/trust` },
	{ method: "POST", name: "POST /owner/pairing/:code/approve", take: (s) => s.length === 4 && s[1] === "pairing" && USER_CODE.test(s[2]!) && s[3] === "approve", search: noQuery, path: (s) => `/owner/pairing/${s[2]}/approve` },
	{ method: "POST", name: "POST /owner/pairing/:code/deny", take: (s) => s.length === 4 && s[1] === "pairing" && USER_CODE.test(s[2]!) && s[3] === "deny", search: noQuery, path: (s) => `/owner/pairing/${s[2]}/deny` },
	{ method: "GET", name: "GET /owner/mcp", take: (s) => s.length === 2 && s[1] === "mcp", search: noQuery, path: () => "/owner/mcp" },
	{ method: "DELETE", name: "DELETE /owner/mcp/:label", take: (s) => s.length === 3 && s[1] === "mcp" && MCP_LABEL.test(s[2]!), search: noQuery, path: (s) => `/owner/mcp/${s[2]}` },
	{ method: "POST", name: "POST /owner/mcp/send", take: (s) => s.length === 3 && s[1] === "mcp" && s[2] === "send", search: noQuery, path: () => "/owner/mcp/send" },
	{ method: "POST", name: "POST /owner/mcp/reply", take: (s) => s.length === 3 && s[1] === "mcp" && s[2] === "reply", search: noQuery, path: () => "/owner/mcp/reply" },
	{ method: "POST", name: "POST /owner/mcp/observe_outbound", take: (s) => s.length === 3 && s[1] === "mcp" && s[2] === "observe_outbound", search: noQuery, path: () => "/owner/mcp/observe_outbound" },
	{ method: "POST", name: "POST /owner/mcp/list_outbound", take: (s) => s.length === 3 && s[1] === "mcp" && s[2] === "list_outbound", search: noQuery, path: () => "/owner/mcp/list_outbound" },
	{ method: "POST", name: "POST /owner/mcp/poll_outbound", take: (s) => s.length === 3 && s[1] === "mcp" && s[2] === "poll_outbound", search: noQuery, path: () => "/owner/mcp/poll_outbound" },
	{ method: "POST", name: "POST /owner/mcp/cancel_outbound", take: (s) => s.length === 3 && s[1] === "mcp" && s[2] === "cancel_outbound", search: noQuery, path: () => "/owner/mcp/cancel_outbound" },
	{ method: "POST", name: "POST /owner/mcp/mark_working", take: (s) => s.length === 3 && s[1] === "mcp" && s[2] === "mark_working", search: noQuery, path: () => "/owner/mcp/mark_working" },
	{ method: "POST", name: "POST /owner/mcp/announce_address", take: (s) => s.length === 3 && s[1] === "mcp" && s[2] === "announce_address", search: noQuery, path: () => "/owner/mcp/announce_address" },
	{ method: "GET", name: "GET /owner/outbound-peers", take: (s) => s.length === 2 && s[1] === "outbound-peers", search: noQuery, path: () => "/owner/outbound-peers" },
	{ method: "PUT", name: "PUT /owner/outbound-peers/:alias", take: (s) => s.length === 3 && s[1] === "outbound-peers" && ALIAS.test(s[2]!) && s[2] !== "." && s[2] !== "..", search: noQuery, path: (s) => `/owner/outbound-peers/${s[2]}` },
	{ method: "DELETE", name: "DELETE /owner/outbound-peers/:alias", take: (s) => s.length === 3 && s[1] === "outbound-peers" && ALIAS.test(s[2]!) && s[2] !== "." && s[2] !== "..", search: noQuery, path: (s) => `/owner/outbound-peers/${s[2]}` },
	{ method: "GET", name: "GET /owner/facade", take: (s) => s.length === 2 && s[1] === "facade", search: noQuery, path: () => "/owner/facade" },
	{ method: "POST", name: "POST /owner/facade/verify", take: (s) => s.length === 3 && s[1] === "facade" && s[2] === "verify", search: noQuery, path: () => "/owner/facade/verify" },
	...(["GET", "POST", "DELETE"] as const).map(method => ({ method, name: `${method} /owner/relay/http/:profile`, take: (s: string[]) => s.length === 4 && s[1] === "relay" && s[2] === "http" && (s[3] === "webhook" || s[3] === "a2a"), search: noQuery, path: (s: string[]) => `/owner/relay/http/${s[3]}` })),
	{ method: "GET", name: "GET /owner/upgrade-status", take: (s) => s.length === 2 && s[1] === "upgrade-status", search: noQuery, path: () => "/owner/upgrade-status" },
	{ method: "GET", name: "GET /owner/wake/receipts", take: (s) => (s.length === 3 || s.length === 4 && /^[a-f0-9-]{36}$/.test(s[3]!)) && s[1] === "wake" && s[2] === "receipts", search: noQuery, path: (s) => `/owner/wake/receipts${s[3] ? `/${s[3]}` : ""}` },
	{ method: "GET", name: "GET /owner/wake/status", take: (s) => s.length === 3 && s[1] === "wake" && s[2] === "status", search: noQuery, path: () => "/owner/wake/status" },
	...(["GET", "PUT"] as const).map(method => ({ method, name: `${method} /owner/wake/policy`, take: (s: string[]) => s.length === 3 && s[1] === "wake" && s[2] === "policy", search: noQuery, path: () => "/owner/wake/policy" })),
 ...(["GET", "PUT"] as const).map(method => ({ method, name: `${method} /owner/wake/peers`, take: (s: string[]) => s.length === 3 && s[1] === "wake" && s[2] === "peers", search: method === "PUT" ? noQuery : (q: Record<string,string>) => Object.keys(q).length === 0 ? "" : Object.keys(q).length === 1 && ["cursor","peerId"].includes(Object.keys(q)[0]!) && /^(inbound|outbound):[a-f0-9]{32}$/.test(Object.values(q)[0]!) ? `?${Object.keys(q)[0]}=${encodeURIComponent(Object.values(q)[0]!)}` : null, path: () => "/owner/wake/peers" })),
	{ method: "GET", name: "GET /owner/wake/routing", take: (s) => s.length === 3 && s[1] === "wake" && s[2] === "routing", search: noQuery, path: () => "/owner/wake/routing" },
	...(["GET", "POST", "DELETE"] as const).map(method => ({ method, name: `${method} /owner/wake/relay`, take: (s: string[]) => s.length === 3 && s[1] === "wake" && s[2] === "relay", search: noQuery, path: () => "/owner/wake/relay" })),
	{ method: "GET", name: "GET /owner/wake/preview", take: (s) => s.length === 3 && s[1] === "wake" && s[2] === "preview", search: noQuery, path: () => "/owner/wake/preview" },
	{ method: "POST", name: "POST /owner/wake/test", take: (s) => s.length === 3 && s[1] === "wake" && s[2] === "test", search: noQuery, path: () => "/owner/wake/test" },
	{ method: "GET", name: "GET /owner/contexts", take: (s) => s.length === 2 && s[1] === "contexts", search: noQuery, path: () => "/owner/contexts" },
	{ method: "GET", name: "GET /owner/log", take: (s) => s.length === 2 && s[1] === "log", search: noQuery, path: () => "/owner/log" },
	{ method: "GET", name: "GET /owner/export", take: (s) => s.length === 2 && s[1] === "export", search: exportQuery, path: () => "/owner/export" },
];

/** Method + path (+ query) on the owner RPC allowlist, or why it is not. */
export function matchOwnerRpc(method: unknown, path: unknown, query: unknown): OwnerMatch {
	if (method !== "GET" && method !== "POST" && method !== "DELETE" && method !== "PUT") return { ok: false, reason: "path" };
	const seg = segments(path);
	if (!seg) return { ok: false, reason: "path" };
	const def = ROUTES.find((r) => r.method === method && r.take(seg));
	if (!def) return { ok: false, reason: "path" };
	const q = queryRecord(query);
	if (!q) return { ok: false, reason: "query" };
	const search = def.search(q);
	if (search === null) return { ok: false, reason: "query" };
	return { ok: true, route: { method, path: def.path(seg), search, name: def.name } };
}

/** Send text cap. The owner HTTP body limit is 1 MiB; this keeps one argument inside that. */
const TEXT_MAX = 100_000;
const REPLY_STATES = new Set(["completed", "input-required", "working", "failed", "rejected"]);

const MCP_ARGS: Record<string, { required: readonly string[]; optional: readonly string[] }> = {
	"POST /owner/mcp/observe_outbound": { required: ["taskId"], optional: ["identity", "mode"] },
	"POST /owner/mcp/list_outbound": { required: [], optional: [] },
	"POST /owner/mcp/send": { required: ["to", "text"], optional: ["contextId", "taskId", "wake", "intent"] },
	"POST /owner/mcp/reply": { required: ["taskId", "text"], optional: ["state", "wake", "intent", "waitReason", "waitNote"] },
	"POST /owner/mcp/poll_outbound": { required: ["taskId"], optional: [] },
	"POST /owner/mcp/cancel_outbound": { required: ["taskId"], optional: [] },
	"POST /owner/mcp/mark_working": { required: ["taskId"], optional: [] },
};

function mcpArgOk(key: string, value: string): string | null {
 if (key === "identity") return /^[a-f0-9]{64}$/.test(value) ? null : "identity is invalid";
 if (key === "mode") return value === "authorize" || value === "refresh" ? null : "mode is invalid";
	if (key === "to") return ALIAS.test(value) ? null : "to is invalid";
	if (key === "text") {
		if (!value.trim()) return "text is required";
		if (value.length > TEXT_MAX) return "text is too long";
		return null;
	}
	if (key === "taskId" || key === "contextId") return idOk(value) ? null : `${key} is invalid`;
	if (key === "wake") return value === "auto" || value === "always" || value === "never" ? null : "wake is invalid";
	if (key === "intent") return value === "handoff" || value === "blocker" || value === "question" || value === "status" || value === "ack" ? null : "intent is invalid";
	if (key === "waitReason") return value === "owner-decision" ? null : "waitReason must be owner-decision";
 if (key === "waitNote") return value.trim() && value.length <= 1000 ? null : "waitNote must be 1-1000 characters";
	if (key === "state") return REPLY_STATES.has(value) ? null : "state is invalid";
	return "body is not allowed";
}

const PEER_URL_MAX = 2048;
const PEER_TOKEN_MAX = 4096;

/** `{ url, token }` for a synced outbound peer. `token` may be omitted when the peer takes none. No other keys. */
function outboundPeerBody(body: unknown): { ok: true; value: Record<string, string> } | { ok: false; error: string } {
	if (body == null || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "body must be an object" };
	const keys = Object.keys(body);
	if (keys.length > 2 || keys.some((key) => key !== "url" && key !== "token")) return { ok: false, error: "body is not allowed" };
	const url = (body as Record<string, unknown>).url;
	if (typeof url !== "string" || !url.trim()) return { ok: false, error: "url is required" };
	if (url.length > PEER_URL_MAX) return { ok: false, error: "url is invalid" };
	const value: Record<string, string> = { url };
	if (Object.prototype.hasOwnProperty.call(body, "token")) {
		const token = (body as Record<string, unknown>).token;
		if (typeof token !== "string" || !token || token.length > PEER_TOKEN_MAX) return { ok: false, error: "token is invalid" };
		value.token = token;
	}
	return { ok: true, value };
}

/** Error code for a reissue request on a route that is not the owner's explicit announce. */
export const REISSUE_OWNER_ONLY = "reissue_owner_only";
export const REISSUE_OWNER_ONLY_MESSAGE = "reissue is owner-only. The owner runs peer announce --to <alias> --reissue on the CLI or the owner API.";

/**
 * `{ to }` or `{ all: true }` for an address announcement. No token, no private key.
 * Only `POST /owner/peers/announce` (the owner's explicit command) accepts `reissue` with one alias.
 * `POST /owner/mcp/announce_address` refuses `reissue` with code `reissue_owner_only`: an MCP agent cannot revive a revoked return token.
 */
function announceBody(body: unknown, allowReissue: boolean): { ok: true; value: Record<string, string> } | { ok: false; error: string; code?: string } {
	if (body == null || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "body must be an object" };
	const keys = Object.keys(body);
	if (!allowReissue && keys.includes("reissue")) return { ok: false, error: REISSUE_OWNER_ONLY_MESSAGE, code: REISSUE_OWNER_ONLY };
	if (keys.length > 3 || keys.some((key) => key !== "to" && key !== "all" && key !== "reissue")) return { ok: false, error: "body is not allowed" };
	const raw = body as Record<string, unknown>;
	const all = raw.all === true || raw.all === "true";
	const reissue = raw.reissue === true || raw.reissue === "true";
	const to = raw.to;
	if (to !== undefined && (typeof to !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(to))) return { ok: false, error: "to is invalid" };
	if (all === !!to) return { ok: false, error: "pass to (one alias) or all: true" };
	if (reissue && (all || !to)) return { ok: false, error: "reissue needs one alias" };
	const value: Record<string, string> = all ? { all: "true" } : { to: String(to) };
	if (reissue) value.reissue = "true";
	return { ok: true, value };
}

/** `{ cardUrl, hours? }` for the grace forward. The card URL is public. */
function forwardBody(body: unknown): { ok: true; value: Record<string, string> } | { ok: false; error: string } {
	if (body == null || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "body must be an object" };
	const keys = Object.keys(body);
	if (!keys.length || keys.length > 2 || keys.some((key) => key !== "cardUrl" && key !== "hours")) return { ok: false, error: "body is not allowed" };
	const raw = body as Record<string, unknown>;
	if (typeof raw.cardUrl !== "string" || !raw.cardUrl || raw.cardUrl.length > PEER_URL_MAX) return { ok: false, error: "cardUrl is invalid" };
	const value: Record<string, string> = { cardUrl: raw.cardUrl };
	if (raw.hours !== undefined) {
		const hours = typeof raw.hours === "number" ? raw.hours : typeof raw.hours === "string" ? Number(raw.hours) : NaN;
		if (!Number.isInteger(hours) || hours < 1 || hours > 720) return { ok: false, error: "hours is invalid" };
		value.hours = String(hours);
	}
	return { ok: true, value };
}

/**
 * Body allowed on this owner RPC route.
 * MCP send, reply, mark_working, and announce_address receive a flat object of tool arguments.
 * PUT /owner/outbound-peers/:alias receives `{ url, token }`. The token is sealed before any log line.
 * PUT /owner/address-forward receives `{ cardUrl, hours? }`. POST /owner/peers/announce receives `{ to }` or `{ all: true }`,
 * and `reissue` with one alias. POST /owner/mcp/announce_address refuses `reissue` (code `reissue_owner_only`).
 * The pairing identity private key is not accepted on this RPC.
 * POST /owner/wake/test optionally accepts only a validated, resolved relay draft.
 * Every other route accepts only an absent body.
 */
export function ownerRpcBody(routeName: string, body: unknown): { ok: true; value?: Record<string, unknown> } | { ok: false; error: string; code?: string } {
	if (routeName === "POST /owner/pairing/ownership-attestation") {
		const input = body as Record<string, unknown> | null;
		if (!input || typeof input !== "object" || Object.keys(input).sort().join(",") !== "origin,proof"
			|| typeof input.origin !== "string" || input.origin.length > 256
			|| typeof input.proof !== "string" || !/^[a-f0-9]{64}$/.test(input.proof)) return { ok: false, error: "Invalid ownership attestation" };
		return { ok: true, value: { origin: input.origin, proof: input.proof } };
	}
 if (routeName === "PUT /owner/peers/:label/trust" || (routeName === "POST /owner/pairing/:code/approve" && body != null)) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "Invalid pairing trust input" };
  const b = body as Record<string, unknown>;
  if (routeName === "POST /owner/pairing/:code/approve" && Object.keys(b).length === 0) return { ok: true };
  const update = routeName === "PUT /owner/peers/:label/trust";
  if (!validOwnerPeerTrust(b.peerTrust) || Object.keys(b).sort().join(",") !== (update ? "expectedTrust,peerIncarnation,peerTrust" : "peerTrust")
   || (update && (!validPeerIncarnation(b.peerIncarnation) || !validOwnerPeerTrust(b.expectedTrust))))
   return { ok: false, error: "Select an available trust level from GET /owner/pairing or GET /owner/peers" };
  return { ok: true, value: b };
 }
 if(routeName === "POST /owner/peers/:label/revoke") {
  if(!body || typeof body!=="object" || Array.isArray(body))return {ok:false,error:"expectedIncarnation required; read GET /owner/peers"};
  const b=body as Record<string,unknown>;
  return Object.keys(b).join(",")==="expectedIncarnation" && typeof b.expectedIncarnation==="string" && /^prv1_[a-f0-9]{64}$/.test(b.expectedIncarnation) ? {ok:true,value:{expectedIncarnation:b.expectedIncarnation}} : {ok:false,error:"valid expectedIncarnation required; read GET /owner/peers"};
 }

	if (routeName === "DELETE /owner/relay/http/:profile") {
		if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "generation is invalid" };
		const b = body as Record<string, unknown>;
		return Object.keys(b).join(",") === "generation" && Number.isSafeInteger(b.generation) && Number(b.generation) >= 0 ? { ok: true, value: { generation: b.generation } } : { ok: false, error: "generation is invalid" };
	}
	if (routeName === "POST /owner/relay/http/:profile") return httpRelayEnrollment(body) ? { ok: true, value: { ...body } } : { ok: false, error: "invalid_http_relay_enrollment" };
 if (routeName === "PUT /owner/wake/peers") {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "peerId and policy required; list GET /owner/wake/peers" };
  const b = body as Record<string, unknown>;
  return Object.keys(b).sort().join(",") === "peerId,policy" && typeof b.peerId === "string" && validPeerWakePolicy(b.policy) ? { ok: true, value: b } : { ok: false, error: "peerId and complete policy required; list GET /owner/wake/peers" };
 }
 if (routeName === "PUT /owner/wake/policy") {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "policy must be smart or legacy" };
  const b = body as Record<string, unknown>;
  return Object.keys(b).join(",") === "policy" && (b.policy === "smart" || b.policy === "legacy") ? { ok: true, value: { policy: b.policy } } : { ok: false, error: "policy must be smart or legacy; list wake policy --json" };
 }
	if (routeName === "POST /owner/wake/test" && body != null) {
		const value = relayWakeTestInput(body);
		return value ? { ok: true, value } : { ok: false, error: "invalid" };
	}
	if (routeName === "POST /owner/wake/relay" || routeName === "DELETE /owner/wake/relay") {
		if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "body must be an object" };
		const b = body as Record<string, unknown>;
		const keys = Object.keys(b).sort().join(",");
		if (routeName.startsWith("DELETE")) return keys === "generation" && Number.isSafeInteger(b.generation) && Number(b.generation) >= 0 ? { ok: true, value: { generation: b.generation } } : { ok: false, error: "generation is invalid" };
		if (keys !== "configVersion,credentialHash,idempotencyKey" || typeof b.credentialHash !== "string" || !/^[a-f0-9]{64}$/.test(b.credentialHash) || typeof b.idempotencyKey !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(b.idempotencyKey) || !Number.isSafeInteger(b.configVersion) || Number(b.configVersion) < 1) return { ok: false, error: "enrollment is invalid" };
		return { ok: true, value: { configVersion: b.configVersion, credentialHash: b.credentialHash, idempotencyKey: b.idempotencyKey } };
	}
	if (routeName === "PUT /owner/outbound-peers/:alias") return outboundPeerBody(body);
	if (routeName === "POST /owner/peers/announce") return announceBody(body, true);
	if (routeName === "POST /owner/mcp/announce_address") return announceBody(body, false);
	if (routeName === "PUT /owner/address-forward") return forwardBody(body);
	const spec = MCP_ARGS[routeName];
	if (!spec) {
		if (body !== undefined && body !== null) return { ok: false, error: "this call takes no body" };
		return { ok: true };
	}
	if (body == null || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "body must be an object" };
	const allowed = new Set([...spec.required, ...spec.optional]);
	const keys = Object.keys(body);
	if (keys.length > allowed.size || keys.some((key) => !allowed.has(key))) return { ok: false, error: "body is not allowed" };
	const value: Record<string, string> = {};
	for (const key of spec.required) {
		const item = (body as Record<string, unknown>)[key];
		if (item == null || item === "") return { ok: false, error: `${key} is required` };
		if (typeof item !== "string") return { ok: false, error: `${key} is invalid` };
		const why = mcpArgOk(key, item);
		if (why) return { ok: false, error: why };
		value[key] = item;
	}
	for (const key of spec.optional) {
		if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
		const item = (body as Record<string, unknown>)[key];
		if (typeof item !== "string" || !item) return { ok: false, error: `${key} is invalid` };
		const why = mcpArgOk(key, item);
		if (why) return { ok: false, error: why };
		value[key] = item;
	}
	return { ok: true, value };
}

function stringLeaks(value: string, key: string | null): boolean {
	if (TOKEN_RE.test(value) || SETUP_RE.test(value) || USERINFO_RE.test(value)) return true;
	return key !== null && SECRET_KEYS.has(key.toLowerCase()) && value.length >= 16;
}

/** Claimed display fields. A token-shaped value is blanked so one request cannot withhold the list. */
const CLAIM_KEYS = new Set(["clientname", "client_name", "clientid", "client_id", "agentcardurl", "agent_card_url"]);

function claimLeaks(value: string): boolean {
	return TOKEN_RE.test(value) || SETUP_RE.test(value) || USERINFO_RE.test(value);
}

/**
 * Replace a claimed name, alias, or card that is shaped like a peer token, a setup secret, or URL
 * userinfo with an empty string. Other keys are left for `ownerResponseLeaks`.
 */
export function scrubOwnerClaims(value: unknown, depth = 0): unknown {
	if (value == null || depth > 20) return value;
	if (Array.isArray(value)) return value.map((item) => scrubOwnerClaims(item, depth + 1));
	if (typeof value !== "object") return value;
	const out: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value)) {
		out[key] = typeof item === "string" && CLAIM_KEYS.has(key.toLowerCase()) && claimLeaks(item)
			? ""
			: scrubOwnerClaims(item, depth + 1);
	}
	return out;
}

/** A rendered wake whose credential header was not masked. The header name is the caller's choice. */
function wakePreviewLeaks(value: object): boolean {
	const headers = (value as { method?: unknown; headers?: unknown }).headers;
	if ((value as { method?: unknown }).method !== "POST" || !headers || typeof headers !== "object" || Array.isArray(headers)) return false;
	for (const [k, v] of Object.entries(headers)) {
		if (typeof v !== "string" || previewHeaderPlain(k) || credentialIsMasked(v)) continue;
		return true;
	}
	return false;
}

/** True when a JSON value carries a peer token, a setup secret, a URL userinfo, or a secret field. */
export function ownerResponseLeaks(value: unknown, depth = 0, key: string | null = null): boolean {
	if (depth > 20) return true;
	if (typeof value === "string") return stringLeaks(value, key);
	if (typeof value === "number" || typeof value === "boolean" || value == null) return false;
	if (Array.isArray(value)) return value.some((v) => ownerResponseLeaks(v, depth + 1, null));
	if (typeof value === "object") {
		if (wakePreviewLeaks(value)) return true;
		for (const [k, v] of Object.entries(value)) {
			if (ownerResponseLeaks(v, depth + 1, k)) return true;
		}
		return false;
	}
	return true;
}
