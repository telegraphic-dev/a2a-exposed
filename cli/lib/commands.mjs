// Day-to-day commands: inbox / reply / history (owner API) and outbound send / poll.
import fs from "node:fs";
import * as C from "./config.mjs";
import { printPeerFence, sanitizeUntrusted } from "./untrusted.mjs";
import { CLI, ID_RE, checkId, describeHttp, die, fetchCard, httpJson, isoStamp, knownState, newId, pickEndpoint, plainState, randomToken, rpc, textOf } from "./a2a.mjs";

const q = encodeURIComponent;
const out = (obj) => console.log(JSON.stringify(obj, null, 2));
export const baseUrl = () => C.get("A2A_BASE_URL").replace(/\/$/, "");

export async function owner(method, path, body, timeout) {
	const base = baseUrl(), tok = C.get("A2A_OWNER_TOKEN");
	if (!base || !tok) die(`A2A_BASE_URL / A2A_OWNER_TOKEN missing (run \`${CLI} init\` or edit ${C.CONFIG_FILE})`);
	const { status, data } = await httpJson(base + path, { method, body, headers: { authorization: `Bearer ${tok}` }, timeout });
	if (status === 409 && data?.code === "encrypted_reply_required") die("Read inbox --json and use reply --sealed --from LABEL --request-message ID in the original config directory. The sender reads the completed reply by polling.");
	if (status < 200 || status >= 300) die(`worker ${method} ${path} -> ${describeHttp(status, data)}`);
	return data;
}

/** The owner's own pairing ID for an alias at this address, so answers follow that pairing's wake policy. */
export async function outboundPeerId(alias, base) {
	if (!ownerConfigured()) return null;
	try {
		const rows = (await ownerTry("GET", "/owner/outbound-peers")).data;
		if (Array.isArray(rows)) return rows.find(row => row.alias === alias && String(row.url).replace(/\/$/, "") === base.replace(/\/$/, ""))?.peerId || null;
	} catch { /* Optional history cannot prevent a send. Legacy rows use defaults only. */ }
	return null;
}

/** Owner API call that returns { status, data, headers } instead of dying, so callers can explain errors themselves. */
export async function ownerTry(method, path, body, timeout) {
	const base = baseUrl(), tok = C.get("A2A_OWNER_TOKEN");
	if (!base || !tok) die(`A2A_BASE_URL / A2A_OWNER_TOKEN missing (run \`${CLI} init\` or edit ${C.CONFIG_FILE})`);
	return httpJson(base + path, { method, body, headers: { authorization: `Bearer ${tok}` }, ...(timeout ? { timeout } : {}) });
}

function printPush(res) {
	for (const r of (res && res.push) || []) {
		// Older Workers return a full URL. Print only its host, including on that compatibility path.
		let host = r.host || "unknown host";
		if (!r.host && r.url) { try { host = new URL(r.url).host; } catch { /* omit invalid URLs */ } }
		console.error(`push -> ${clean1(r.role || "task push config")} ${clean1(host)} [${clean1(r.fingerprint || "unknown fingerprint")}]: ${r.ok ? "ok" : "FAILED"} (${/^HTTP \d{3}$/.test(r.info) ? r.info : "push request failed"})`);
	}
}

const clean1 = (v) => sanitizeUntrusted(v, { singleLine: true });
// State and timestamp come from peers: print only a known A2A state and an ISO-8601 timestamp.
const printState = (state, timestamp, task = "") => console.log(`${task ? `${task} ` : ""}current state: ${knownState(state) || "unknown"} (${isoStamp(timestamp) || "timestamp unavailable"})`);

function printDelivery(res) {
	const d = res && res.delivery;
	if (!d) return;
	const target = d.target ? clean1(`${d.target.alias ? `${d.target.alias} at ` : ""}${d.target.host}`) : "task storage";
	const http = d.httpStatus ? ` (HTTP ${d.httpStatus})` : "";
	if (d.status === "delivered" && d.method === "push") {
		console.error(`Reply stored. Task callback accepted the update: ${target}${http}. Chat display is unverified.`);
		console.error("The sender can use poll --to <peer> <taskId> with the original task ID.");
		return;
	}
	console.error(`reply -> ${clean1(d.status)} via ${clean1(d.method)}: ${target}${http}`);
	// A stored-only reply does not notify the peer. Say so, with the Worker's next step, so it is not read as sent.
	if (d.status === "stored-only" && typeof d.next === "string" && d.next) console.error(`next: ${clean1(d.next)}`);
}

const readStdin = () => fs.readFileSync(0, "utf8");

// ---------------------------------------------------------------- inbound side
/** Safety ceiling for `inbox`. Past this the command errors instead of returning a short list. */
export const INBOX_MAX_PAGES = 10000;
const WAKE_MODES = ["auto", "always", "never"];
const INTENTS = ["handoff", "blocker", "question", "status", "ack"];

/** Metadata for `message/send`. Both fields stay optional; an omitted field stays off the message. */
export function routingMetadata(wake, intent) {
	const route = routeFields(wake, intent);
	const metadata = {};
	if (route.wake) metadata["a2a.exposed/wake"] = route.wake;
	if (route.intent) metadata["a2a.exposed/intent"] = route.intent;
	return Object.keys(metadata).length ? metadata : undefined;
}

/** Checked optional --wake and --intent, for the owner reply body. Blank or omitted fields are left out. */
export function routeFields(wake, intent) {
	if (wake != null && wake !== "" && !WAKE_MODES.includes(wake)) die(`--wake must be ${WAKE_MODES.join(", ")}`);
	if (intent != null && intent !== "" && !INTENTS.includes(intent)) die(`--intent must be ${INTENTS.join(", ")}`);
	return { ...(wake ? { wake } : {}), ...(intent ? { intent } : {}) };
}

/** Follow inbox cursors until they end. A repeated cursor stops. Past maxPages the command errors. */
export async function followInbox(load, maxPages = INBOX_MAX_PAGES) {
	const rows = [];
	let cursor = "";
	const seen = new Set();
	for (let page = 0; ; page++) {
		if (page >= maxPages) die(`inbox is longer than ${maxPages} pages; refusing to print a partial list`);
		if (cursor && seen.has(cursor)) die(`inbox cursor repeated after ${rows.length} tasks; refusing to print a partial list`);
		if (cursor) seen.add(cursor);
		const got = await load(cursor);
		if (!Array.isArray(got.rows)) die("inbox response is not a list");
		rows.push(...got.rows);
		const next = got.cursor || "";
		if (!next || next === cursor) return rows;
		cursor = next;
	}
}

/** Every open page. Each response clears wakes only for the tasks it returns, so this follows the cursor. */
async function inboxRows(o) {
	return followInbox(async (cursor) => {
		const qs = [];
		if (o.context) qs.push("context=" + q(o.context));
		if (o.from) qs.push("from=" + q(o.from));
		if (o.all) qs.push("all=1");
		if (cursor) qs.push("cursor=" + q(cursor));
		const path = "/owner/inbox" + (qs.length ? "?" + qs.join("&") : "");
		const r = await ownerTry("GET", path);
		if (r.status < 200 || r.status >= 300) die(`worker GET ${path} -> ${describeHttp(r.status, r.data)}`);
		if (!Array.isArray(r.data)) die(`worker GET ${path} -> inbox response is not a list`);
		return { rows: r.data, cursor: r.headers?.get("x-a2a-next-cursor") || "" };
	});
}

export async function peerWakePolicies(p, o) {
 const usage = "List choices: wake peers --json. Set: wake peers --peer-id ID --policy-file FILE [--json]";
 if (p.length !== 1 || Object.keys(o).some(k => !["peer-id", "policy-file", "json"].includes(k))) die(usage);
 if (!!o["peer-id"] !== !!o["policy-file"]) die(`Both --peer-id and --policy-file are required for a change. ${usage}`);
 let policy;
 if (o["policy-file"]) {
  try { policy = JSON.parse(fs.readFileSync(o["policy-file"], "utf8")); } catch { die(`Cannot read a JSON policy object from --policy-file. ${usage}`); }
  const events = ["inbound", "update", "completed", "attention", "empty", "ack"];
  if (!policy || typeof policy !== "object" || Array.isArray(policy) || Object.keys(policy).length !== events.length || !events.every(k => ["wake", "skip", "batch"].includes(policy[k]))) die(`Policy needs all six event classes with wake, skip, or batch. ${usage}`);
 }
 let listed = await ownerTry("GET", "/owner/wake/peers"+(policy ? `?peerId=${q(o["peer-id"])}` : ""));
 if (listed.status !== 200 || !Array.isArray(listed.data?.peers)) die(`Peer wake policies unavailable (HTTP ${listed.status}). Check status --json and the Worker version. ${usage}`);
 if (!policy) {
  const data={...listed.data,peers:[...listed.data.peers]}; const seen=new Set();
  while(listed.data.nextCursor) {
   const cursor=listed.data.nextCursor;
   if(typeof cursor!=="string" || seen.has(cursor) || seen.size>=1000) die("Peer wake pagination did not finish; retry wake peers --json.");
   seen.add(cursor);listed=await ownerTry("GET",`/owner/wake/peers?cursor=${q(cursor)}`);
   if(listed.status!==200 || !Array.isArray(listed.data?.peers)) die("Peer wake pagination failed; retry wake peers --json. No policy changed.");
   data.peers.push(...listed.data.peers);
  }
  data.nextCursor=null;return out(data);
 }
 if (!listed.data.peers.some(p => p.peerId === o["peer-id"])) die(`Pairing ID is unknown or changed. ${usage}`);
 const changed = await ownerTry("PUT", "/owner/wake/peers", { peerId: o["peer-id"], policy });
 if (changed.status !== 200) die(`Policy was not confirmed (HTTP ${changed.status}); read wake peers --json before retrying.`);
 out(changed.data);
}

export async function wakePolicy(p, o) {
 const usage = "wake policy [--json]; wake policy --policy smart|legacy [--json]. List choices with wake policy --json";
 if (p.length !== 1) die(`Unexpected wake policy argument ${JSON.stringify(p[1])}. ${usage}`);
 const unknown = Object.keys(o).find(k => !["policy", "json"].includes(k));
 if (unknown) die(`Unknown wake policy option --${unknown}. ${usage}`);
 if (o.policy !== undefined && !["smart", "legacy"].includes(o.policy)) die(`Unknown wake policy ${JSON.stringify(String(o.policy).slice(0, 80))}. Choose smart or legacy. ${usage}`);
 const checked = r => {
  if (r.status === 404) die("This inbox's Worker does not support wake policy yet. Check status --json, then ask its owner about upgrading. No policy was changed.");
  if (r.status !== 200) die(`Wake policy request failed (HTTP ${r.status}). Check status --json and read the policy again before retrying a change.`);
  return r;
 };
 // Read the saved choice for Undo, and avoid writing when the choice already matches.
 const before = checked(await ownerTry("GET", "/owner/wake/policy"));
 if (!["smart", "legacy"].includes(before.data?.policy)) die("The inbox returned an unrecognized wake policy. Check status --json and ask its owner about the Worker version. No policy was changed.");
 const unchanged = o.policy !== undefined && before.data.policy === o.policy;
 const r = o.policy === undefined || unchanged ? before : checked(await ownerTry("PUT", "/owner/wake/policy", { policy: o.policy }));
 if (o.json) return out(r.data);
 console.log(`${o.policy === undefined ? "" : unchanged ? `No change: policy was already ${o.policy}. ` : "Saved. "}Wake policy: ${r.data.policy}. Global routing preference: ${r.data.mode}.`);
 console.log("Per-pairing owner rules apply independently when supported; inspect wake peers --json. All messages stay in your inbox/history.");
 console.log("Choices: smart (deployment global preference) or legacy (global shadow preference). Sender wake never and duplicates remain quiet; sender always cannot override owner skip/batch rules.");
 if (o.policy !== undefined && !unchanged) console.log(`Undo: wake policy --policy ${before.data.policy}`);
}

export async function wakeReceipt(p, o) {
 const listing = p[0] === "receipts";
 const usage = "wake receipts [ID] [--json]; wake receipt ID --stage signature-verified|handler-ran|owner-notified [--json]. List IDs with wake receipts --json";
 if (p.length > 2 || (!listing && !p[1]) || Object.keys(o).some(k => !["json", ...(!listing ? ["stage"] : [])].includes(k))) die(usage);
 if (p[1] && !/^[a-f0-9-]{36}$/.test(p[1])) die(`invalid receipt ID. ${usage}`);
 if (!listing && !["signature-verified", "handler-ran", "owner-notified"].includes(o.stage)) die(`invalid or missing --stage. ${usage}`);
 const r = await ownerTry(listing ? "GET" : "POST", "/owner/wake/receipts" + (p[1] ? "/" + q(p[1]) : ""), listing ? undefined : { stage: o.stage });
 if (r.status === 404) die("this endpoint has no wake receipts support; check its version before reporting. No receipt was recorded.");
 if (r.status === 409) die("receipt unknown or expired; list wake receipts --json. Do not replay an old wake.");
 if (r.status !== 200) die(`wake receipt request failed (HTTP ${r.status}); list wake receipts --json`);
 if (o.json) return out(r.data);
 if (!listing) return console.log(`Recorded ${o.stage} for ${p[1]} as a receiver assertion. This does not complete the task.`);
 for (const row of r.data.receipts || []) {
  console.log(`${clean1(row.id)} task ${clean1(row.taskId)}: HTTP ${clean1(row.httpStatus ?? "unknown")}; expires ${clean1(row.expiresAt)}${row.expired ? " (expired)" : ""}`);
  console.log(`  receiver reports: signature verified ${clean1(row.reports?.signatureVerifiedAt || "unknown")}; handler ran ${clean1(row.reports?.handlerRanAt || "unknown")}; owner notified ${clean1(row.reports?.ownerNotifiedAt || "unknown")}`);
 }
 if (!(r.data.receipts || []).length) console.log("No wake receipt records. Missing reports are unknown.");
 if (r.data.more) console.log("Showing the latest 50 rows. Use wake receipts ID --json for an ID from the received webhook.");
 console.log(r.data.next);
}

export async function wakeStatus(o) {
	const r = await ownerTry("GET", "/owner/wake/status");
	if (r.status === 404) die("this endpoint predates wake status; use wake preview and receiver logs, then ask the owner about upgrading");
	if (r.status !== 200) die(`could not read wake status: ${describeHttp(r.status, r.data)}`);
	if (o.json) return out(r.data);
	const d = r.data;
	console.log(`wake: ${d.configured ? d.transport : "not configured"}; ${d.pendingCount} pending conversation(s)`);
	for (const row of d.pending || []) console.log(`${sanitizeUntrusted(row.peer, { singleLine: true })}/${sanitizeUntrusted(row.contextId, { singleLine: true })}: ${sanitizeUntrusted(row.reason, { singleLine: true })}, eligible from ${sanitizeUntrusted(row.dueAt, { singleLine: true })}${row.reason === "retry" ? `; ${row.attempts} retry attempt(s)` : ""}`);
	if ((d.pending || []).length) console.log("busy = cooling down after the last wake; debounce = batching new messages; retry = retrying an HTTP 429/503 response; offline = the agent's machine did not answer, tried again until it is back.");
	if (d.pendingCount > (d.pending || []).length) console.log(`Showing the first ${(d.pending || []).length} of ${d.pendingCount} pending conversations.`);
	console.log(`last attempt: ${d.lastAttempt ? `${d.lastAttempt.at}, HTTP ${d.lastAttempt.httpStatus ?? "unknown"}` : "unknown"}`);
	console.log(`last receiver acceptance: ${d.lastAccepted?.at || "unknown"}`);
	if (d.lastAttempt && d.lastAttempt.httpStatus === null) console.log("The last attempt has no confirmed HTTP result. Check receiver logs before retrying.");
	else if (d.lastAttempt && (d.lastAttempt.httpStatus < 200 || d.lastAttempt.httpStatus >= 300)) console.log(`The last attempt was not accepted (HTTP ${d.lastAttempt.httpStatus}). See pending eligible times for any scheduled retry; check receiver logs.`);
	console.log(d.next);
}

export async function inbox(o) {
	// A restored archive-only copy must not acknowledge the live inbox; refuse before any request.
	await (await import("./sealed-keys.mjs")).refuseArchiveOnly();
	const rows = await (await import("./sealed-cli.mjs")).openRows(await inboxRows(o), o);
	// pending pairing requests: polling agents get no pairing wake, so the inbox shows them too (not with --context:
	// that is one conversation). An older Worker without pairing: nothing to show.
	let pairing = [];
	let manageUrl = "";
	if (!o.context) {
		try {
			const r = await ownerTry("GET", "/owner/pairing");
			if (r.status === 200 && r.data && Array.isArray(r.data.pending)) {
				pairing = r.data.pending.map((p) => ({ ...p, approval: r.data.mode }));
				if (typeof r.data.manageUrl === "string") manageUrl = r.data.manageUrl;
			}
		} catch { /* unreachable: the inbox call above already worked */ }
	}
	if (o.json) {
		out(rows); // unchanged shape (an array of tasks); pairing requests go to stderr as one JSON line
		if (pairing.length) console.error(JSON.stringify({ pendingPairingRequests: pairing.length, ...(manageUrl ? { manageUrl } : {}), requests: pairing.map(({ userCode, clientName, clientId, verificationUriComplete, expiresAt, approval }) => ({ userCode, clientName: clientName || clientId || null, verificationUriComplete, expiresAt, approval })), instructions: PAIRING_NOTE }));
		return;
	}
	const guidedPeers = new Set();
	if (!rows.length) console.log(pairing.length || o.context ? "(no unhandled tasks)" : "(no unhandled tasks, no pending pairing requests)");
	for (const r of rows) {
		const reply = r.kind === "outbound";
		console.log(`--- ${reply ? "reply" : "task"} ${clean1(r.taskId)}${r.state ? `  [${knownState(r.state)}]` : ""}  from=${clean1(r.from)}  context=${clean1(r.contextId)}${r.updated ? `  at=${isoStamp(r.updated) || "timestamp unavailable"}` : ""}`);
		const fenced = [r.text ?? ""];
		if (r.ownerWait) fenced.push(`peer says (owner wait / ${clean1(r.ownerWait.code)}): ${sanitizeUntrusted(r.ownerWait.note)}`);
		printPeerFence(fenced);
		if (r.locallyOpened === false) console.log(clean1(r.next));
		if (r.encryptedReply === true) console.log(clean1(r.next));
		else if (reply) console.log(`(a reply to a message you sent; read it with \`${CLI} history ${clean1(r.contextId)}\`. Continue with send, not reply.)`);
		if (!guidedPeers.has(r.from) && r.continuation?.kind !== "send" && r.continuation?.next) {
			console.log(`${clean1(r.continuation.next)}${r.continuation.command ? " Command after human approval: " + clean1(r.continuation.command) : ""}`);
			guidedPeers.add(r.from);
		}
		if (r.state) printState(r.state, r.updated);
	}
	if (pairing.length) {
		console.log(`=== ${pairing.length} pending pairing request${pairing.length === 1 ? "" : "s"} (${pairing.some((p) => p.visitor) ? "an agent or a visitor" : "another agent"} asks to connect; ${clean1(pairing[0].approval)} approval)`);
		for (const p of pairing) {
			console.log(`--- code ${clean1(p.userCode)}  ${JSON.stringify(clean1(p.clientName || p.clientId || "(no name)"))} (claimed, untrusted)${p.visitor ? `  visitor in ${JSON.stringify(clean1(p.visitor.app || "an MCP app"))}` : ""}  expires ${clean1(p.expiresAt)}${p.replacesLabel ? `  replaces token "${clean1(p.replacesLabel)}"` : ""}`);
			console.log(`    link: ${clean1(p.verificationUriComplete)}`);
		}
		if (manageUrl) console.log(`    dashboard: ${clean1(manageUrl)}`);
		console.log(PAIRING_NOTE);
	}
}

const PAIRING_NOTE = `Tell your human who is asking, the code and the link (details: ${CLI} pair list). Never approve on your own: in human mode the owner approves with the owner token or on the link with the approval password; in agent mode run \`pair approve <code>\` only after they say yes.`;

export const show = async (id) => out(await owner("GET", `/owner/tasks/${q(id)}`));

export async function working(id) {
	printPush(await owner("POST", `/owner/tasks/${q(id)}/working`, {}));
	console.log(`${id} -> working`);
}

export async function reply(id, o) {
 if (o.sealed) return (await import("./sealed-cli.mjs")).sealedReply(id, o);
 if (o.from !== undefined || o["request-message"] !== undefined || fs.existsSync(C.CONFIG_DIR + "/encryption/state.sqlite") ||
     Object.values(C.loadPeers()).some(peer => peer.sealed?.policy === "required"))
  die("Use reply --sealed --from LABEL --request-message ID; find the original request with inbox --json. Use a separate config directory for plaintext replies.");

	const route = routeFields(o.wake, o.intent);
 const hasWait = o["wait-reason"] !== undefined || o["wait-note"] !== undefined;
 if (hasWait && (o.state !== "input-required" || o["wait-reason"] !== "owner-decision" || typeof o["wait-note"] !== "string" || !o["wait-note"].trim() || o["wait-note"].length > 1000))
  die("--wait-reason owner-decision requires --state input-required and --wait-note (1-1000 characters); see reply --help");
	const text = o.text ?? (o.stdin || !process.stdin.isTTY ? readStdin() : undefined);
	if (!text) die("--text or --stdin required");
	const res = await owner("POST", `/owner/tasks/${q(id)}/reply`, {
		...(hasWait ? { waitReason: o["wait-reason"], waitNote: o["wait-note"] } : {}), text, state: o.state, artifact: !!o.artifact, artifactName: o["artifact-name"], force: !!o.force, ...route,
	});
	printPush(res.delivery || res);
	printDelivery(res);
	console.log(`${id} -> ${knownState(o.state) || "unknown"}`);
	console.log(`task state saved: ${knownState(res.task?.status?.state || o.state) || "unknown"} (peers can read it with GetTask even if a push fails)`);
}

export async function history(ctx, o) {
	const qs = new URLSearchParams({ n: String(Number(o.n || 50)) });
	if (o.from) qs.set("from", o.from);
	const rows = await (await import("./sealed-cli.mjs")).openRows(await owner("GET", `/owner/history/${q(ctx)}?${qs}`), o, { historical: true });
	if (o.json) return out(rows);
	const states = new Map();
	const peers = new Map(rows.filter((e) => e.task_id && e.peer).map((e) => [e.task_id, e.peer]));
	for (const e of rows) {
		const tag = [e.event, e.state ? knownState(e.state) : e.role].filter(Boolean).map(clean1).join("/");
		const wait = e.data?.ownerWait;
		const forced = e.data?.forced ? `forced: ${knownState(e.data.previousState) || "unknown"} → ${knownState(e.data.state) || "unknown"}; ` : "";
		const suffix = e.locallyOpened === false || e.encryptedReply === true ? ` ${clean1(e.next)}` : "";
		console.log(`${e.ts ? isoStamp(e.ts) || "timestamp unavailable" : "-"} ${clean1(e.dir || "").padEnd(5)} ${clean1(e.peer || e.from || "-").padEnd(10)} ${clean1(e.task_id || e.taskId || "-")} ${tag}:${forced ? ` ${forced}` : ""}${suffix}`);
		const fenced = [];
		if (e.text) fenced.push(String(e.text).slice(0, 400));
		if (wait) fenced.push(`peer says (owner wait / ${clean1(wait.code)}): ${sanitizeUntrusted(wait.note)}`);
		if (fenced.length) printPeerFence(fenced);
		if (e.currentState?.state || e.state) states.set(`${clean1(e.peer || peers.get(e.task_id) || "-")}/${clean1(e.task_id || "-")}`, e.currentState || { state: e.state, timestamp: e.ts });
	}
	for (const [task, status] of states) printState(status.state, status.timestamp, states.size > 1 ? task : "");
}

export async function contexts() {
	for (const r of await owner("GET", "/owner/contexts")) console.log(`${clean1(r.last)}  ${clean1(r.context_id)}  (${clean1(r.entries)} entries)`);
}

// ---------------------------------------------------------------- inbound peer tokens (one per peer label)
export async function token(action, label, o) {
	if (action === "list") {
		const rows = await owner("GET", "/owner/peers");
		if (o.json) {
			const m = await ownerTry("GET", "/owner/mcp").catch(() => null);
			const grants = m?.status === 200 && Array.isArray(m.data?.grants) ? m.data.grants : [];
			return out([...rows, ...grants.map(g => ({ label: g.label, created_at: g.created_at, revoked_at: g.revoked_at, kind: "mcp", client_name: g.client_name, redirect_host: g.redirect_host, last_used_at: g.last_used_at }))]);
		}
		for (const r of rows) {
			const via = r.source === "pairing" ? `\tvia pairing: code ${clean1(r.user_code || "?")}${r.client_name ? `, ${JSON.stringify(clean1(r.client_name))}` : ""}`
				: r.source === "visitor" ? "\tvisitor over MCP (revoke ends their sign-in)"
				: r.source === "reverse" ? "\tvia reverse pairing (return token; revoke ends the return path)" : "";
			console.log(`${clean1(r.label)}\tcreated=${clean1(r.created_at)}\t${r.revoked_at ? "REVOKED " + clean1(r.revoked_at) : "active"}${via}`);
			if (r.continuation) console.log(`  ${clean1(r.continuation.next)}${r.continuation.command ? " Command after human approval: " + clean1(r.continuation.command) : ""}`);
		}
		// MCP connectors (Worker 0.5+): their own tokens, listed and revoked by label like peer tokens
		const m = await ownerTry("GET", "/owner/mcp").catch(() => null);
		if (m && m.status === 200 && m.data && Array.isArray(m.data.grants))
			for (const g of m.data.grants) {
				if (g.scope === "chat" && g.peer_label) continue; // an approved visitor is in the peer list above
				console.log(`${clean1(g.label)}\tcreated=${clean1(g.created_at)}\t${g.revoked_at ? "REVOKED " + clean1(g.revoked_at) : "active"}\t${g.scope === "chat" ? `visitor ${JSON.stringify(clean1(g.visitor_name || "?"))}, not approved` : "MCP connector"}: ${JSON.stringify(clean1(g.client_name || "?"))} -> ${clean1(g.redirect_host)}${g.last_used_at ? `, last used ${clean1(g.last_used_at)}` : ""}`);
			}
		return;
	}
	if (!label) die("label required");
	if (action === "issue" || action === "rotate") {
		// rotate replaces an existing label's token; a typo must not silently issue a token under a new label
		const res = await owner("POST", "/owner/peers", { label, rotate: action === "rotate" || !!o.rotate, mustExist: action === "rotate" });
		console.log(res.token);
		console.error(`# label=${res.label}  agent card: ${res.card}  (token shown once; hand it to the peer over a private channel)`);
		return;
	}
	if (action === "revoke") {
		const r = await ownerTry("DELETE", `/owner/peers/${q(label)}`);
		// an older Worker answers 200 {"revoked": false} for an unknown label: a typo must never look like success
		if (r.status === 200 && r.data && r.data.revoked === true) {
			if (o.json) return out({ revoked: true, label });
			return console.log(`revoked ${label}: its token gets HTTP 401 from now on`);
		}
		if (r.status === 404) {
			// not a peer token: maybe an MCP connector
			const m = await ownerTry("DELETE", `/owner/mcp/${q(label)}`).catch(() => null);
			if (m && m.status === 200 && m.data && m.data.revoked === true) {
				if (o.json) return out({ revoked: true, label, kind: "mcp" });
				return console.log(`revoked ${label}: that MCP connector gets HTTP 401 from now on (remove it in the client, or reconnect to approve it again)`);
			}
		}
		if (r.status === 404 || (r.status === 200 && r.data && r.data.revoked === false))
			die((r.data && r.data.error) || `no active token with label ${label} (see: ${CLI} token list)`);
		die(`could not revoke ${label}: ${describeHttp(r.status, r.data)}`);
	}
	die(`unknown token action ${action} (issue|list|revoke|rotate)`);
}

// ---------------------------------------------------------------- outbound peers (agents we call)
/** Peer tokens follow the usual rule (the environment overrides config.env). When a peer token is set in both and the
 *  two differ, say so on stderr, naming only the variable (never a value). `justSaved`: the CLI has just written a new
 *  token to config.env (connect, peers add --token-stdin) that the environment value will keep shadowing. */
export function warnPeerTokenEnv(key, justSaved = false) {
	if (!key || !C.envOverridesFile(key)) return false;
	console.error(justSaved
		? `warning: ${key} is set in the environment and overrides the token just saved in ${C.CONFIG_FILE}; the next send or poll would still use the environment value. To use the new token: unset ${key} (in the shell or service that sets it)`
		: `warning: ${key} is set in the environment and overrides the different peer token saved in ${C.CONFIG_FILE}; using the environment value. To use the saved token: unset ${key} (in the shell or service that sets it)`);
	return true;
}

/** A peer's bearer token from the environment or config.env, warning when the environment shadows a different saved one. */
export function peerToken(key) {
	if (!key) return "";
	warnPeerTokenEnv(key);
	return C.get(key);
}

function resolvePeer(to) {
	const peers = C.loadPeers();
	if (peers[to]) {
		const pe = peers[to];
		return [to, pe.url.replace(/\/$/, ""), peerToken(pe.token_env)];
	}
	if (/^https?:\/\//.test(to)) {
		for (const [alias, pe] of Object.entries(peers)) if (pe.url.replace(/\/$/, "") === to.replace(/\/$/, "")) return resolvePeer(alias);
		return [to, to.replace(/\/$/, ""), peerToken("A2A_PEER_TOKEN")];
	}
	die(`unknown peer alias ${JSON.stringify(to)} (see: ${CLI} peers list)`);
}

/** peers sync [alias...]: upload outbound peers (URL + token, encrypted on the Worker with a key derived from the owner
 *  token) so the MCP connector's send / poll_outbound tools can reach them. peers unsync <alias>: remove one. */
async function peersRemote(sub, args) {
	if (sub === "unsync") {
		if (!args.length) die("usage: peers unsync <alias>...");
		for (const alias of args) {
			const r = await ownerTry("DELETE", `/owner/outbound-peers/${q(alias)}`);
			if (r.status !== 200) die((r.data && r.data.error) || `could not unsync ${alias}: ${describeHttp(r.status, r.data)}`);
			console.log(`unsynced ${alias}: the connector can no longer send to it`);
		}
		return;
	}
	const all = C.loadPeers();
	const list = args.length ? args : Object.keys(all);
	if (!list.length) die(`no peers to sync: add one first (${CLI} connect <url> or peers add)`);
	if (fs.existsSync(C.CONFIG_DIR + "/encryption/state.sqlite") || list.some(alias => all[alias]?.sealed)) die("Pinned local encryption requires local CLI send; remote MCP cannot hold local keys. No peer was synced.");
	for (const alias of list) {
		const pe = all[alias];
		if (!pe) die(`unknown peer alias ${JSON.stringify(alias)} (see: ${CLI} peers list)`);
		const tok = peerToken(pe.token_env);
		const r = await ownerTry("PUT", `/owner/outbound-peers/${q(alias)}`, { url: pe.url.replace(/\/$/, ""), ...(tok ? { token: tok } : {}) });
		if (r.status === 404) die(`this Worker has no MCP support yet: redeploy (${CLI} deploy) and try again`);
		if (r.status !== 200) die(`could not sync ${alias}: ${(r.data && r.data.error) || describeHttp(r.status, r.data)}`);
		console.log(`synced ${alias}\t${pe.url}\t${tok ? "token stored encrypted on the Worker" : "no token"}`);
	}
	console.error("# the MCP connector's send tool can now reach these peers; re-run after connect / token changes or an owner-token rotation");
}

export async function peers(sub, args, o) {
	if (o["receiver-label"] && (sub !== "list" || o.json)) die("--receiver-label requires peers list in text mode");
	if (sub === "sync" || sub === "unsync") return peersRemote(sub, args);
	const all = C.loadPeers();
	if (sub === "add") {
		const [alias, url] = args;
		if (!alias || !url) die("usage: peers add <alias> <url> [--token-env VAR | --token-stdin]");
		if (!/^https?:\/\//.test(url)) die("URL must be http(s)");
		const tokenEnv = o["token-env"] || C.peerTokenVar(alias);
		// token_stored is always recorded (true/false); entries without it come from an older CLI (see `peers rm`)
		all[alias] = { url: url.replace(/\/$/, ""), token_env: tokenEnv, token_stored: false };
		if (o["token-stdin"]) {
			const t = readStdin().trim();
			if (!t) die("no token on stdin");
			C.saveConfig({ [tokenEnv]: t });
			all[alias].token_stored = true; // written to config.env by us: `peers rm` removes it again
			warnPeerTokenEnv(tokenEnv, true);
		} else if (warnPeerTokenEnv(tokenEnv)) { /* both set and different: warned */ }
		else if (!C.get(tokenEnv)) console.error(`note: no token stored; set ${tokenEnv} in the environment or ${C.CONFIG_FILE} (or re-run with --token-stdin)`);
		C.savePeers(all);
		return console.log(`peer ${alias} -> ${all[alias].url}`);
	}
	if (sub === "rm") {
		const [alias] = args;
		if (!alias) die("usage: peers rm <alias>");
		const pe = all[alias];
		// Tokens the CLI stored in config.env go with the peer: the default PEER_<ALIAS>_TOKEN, a variable stored
		// with --token-stdin (token_stored: true), and, for entries written by an older CLI (no token_stored
		// field), whatever --token-env variable they reference, since that CLI stored --token-stdin tokens there
		// too. Never a variable another peer still uses, never the CLI's own settings, and only from config.env
		// (CLI-owned): a value that lives only in the process environment is the user's and stays.
		const vars = new Set([C.peerTokenVar(alias)]);
		if (pe && pe.token_env && (pe.token_stored === true || !("token_stored" in pe))) vars.add(pe.token_env);
		delete all[alias];
		const inUse = new Set(Object.values(all).map((x) => x.token_env));
		const reserved = (k) => /^(A2A_|CLOUDFLARE_|WAKE_|CF_PROFILE$)/.test(k);
		const drop = [...vars].filter((k) => !inUse.has(k) && !reserved(k) && k in C.fileConfig());
		if (!pe && !drop.length) die(`unknown peer alias ${JSON.stringify(alias)} (see: ${CLI} peers list)`);
		if (pe) C.savePeers(all);
		if (drop.length) C.saveConfig(Object.fromEntries(drop.map((k) => [k, null])));
		return console.log(`removed ${alias}${drop.length ? ` (and ${drop.join(", ")} from ${C.CONFIG_FILE})` : ""}`);
	}
	const { peerSafety, formatSafetyEmoji } = await import("./sealed-keys.mjs");
 const comparisons = Object.fromEntries(await Promise.all(Object.entries(all).map(async ([alias, v]) => [alias, await peerSafety(alias, v)])));
 if (o.json) return out(Object.entries(all).map(([alias, v]) => ({ alias, url: v.url, token_env: v.token_env || null, token_set: !!(v.token_env && C.get(v.token_env)), pinned: v.sealed?.policy === "required", ...comparisons[alias] })));
	for (const [k, v] of Object.entries(all)) {
		if (v.sealed?.policy === "required") console.log(`Safety emoji: ${formatSafetyEmoji(comparisons[k].safety_emoji)}\n${comparisons[k].comparison_guidance}\nFull safety code: ${comparisons[k].safety_code || "(unavailable)"}`);
		const te = v.token_env || "";
		warnPeerTokenEnv(te);
		console.log(`${sanitizeUntrusted(k, { singleLine: true })}\t${sanitizeUntrusted(v.url, { singleLine: true })}\ttoken_env=${te || "-"}\t${te && C.get(te) ? "(set)" : "(missing)"}`);
		const label = v.paired?.label;
		if (o["receiver-label"] && typeof label === "string" && ID_RE.test(label))
			console.log(`  Receiver-reported label for you: ${sanitizeUntrusted(label, { singleLine: true })} (identity unverified)`);
	}
}

const ownerConfigured = () => !!(baseUrl() && C.get("A2A_OWNER_TOKEN"));

// Outbound delivery works with just a peer token unless --push is requested.
// Persistence failures must not hide successful delivery (and invite a duplicate send).
async function persistOutbound(method, path, body, action) {
	if (!ownerConfigured()) return false;
	try { await owner(method, path, body); return true; }
	catch { console.error(`warning: could not ${action} to the worker`); return false; }
}

async function logHistory(ctx, entry) {
	await persistOutbound("POST", "/owner/history", { contextId: ctx, ...entry }, "log history");
}

export async function send(o) {
 // --recover never falls through to an ordinary send: the encrypted path refuses it there.
 if (o.recover !== undefined || fs.existsSync(C.CONFIG_DIR + "/encryption/state.sqlite") || Object.values(C.loadPeers()).some(p => p.sealed?.policy === "required")) {
		if (o.link !== undefined) die("--link requires ordinary send; encrypted and recovery sends do not accept it");
		return (await import("./sealed-cli.mjs")).send(o);
	}
	if (!o.to) die("--to required");
	// The callback authenticates against the token saved through the owner API.
	if (o.push && !ownerConfigured()) die("--push needs A2A_BASE_URL and A2A_OWNER_TOKEN (your Worker); configure both or omit --push and poll instead");
	let linkText;
	if (o.link !== undefined) {
		if (o.link.length !== 1) die("supply --link exactly once");
		const [link] = o.link;
		const parsed = URL.parse(link);
		if (!/^https:\/\/[^/?#]/i.test(link) || /[\s\\\x00-\x1f\x7f]/u.test(link) ||
			/%(?![0-9a-f]{2})/i.test(link) || !parsed || parsed.username || parsed.password)
			die("--link requires an absolute HTTPS URL without embedded credentials");
		linkText = o.text ?? readStdin();
		if (!linkText.trim()) die("--link requires accompanying text");
	}
	const [alias, base, tok] = resolvePeer(o.to);
	if (o.link !== undefined) {
		const peers = C.loadPeers();
		if (!Object.hasOwn(peers, alias) || peers[alias].sealed)
			die("--link requires a configured ordinary peer");
	}
	const card = await fetchCard(base);
	const [url, version] = pickEndpoint(base, card, o.proto);
	const text = linkText ?? o.text ?? readStdin();
	const v1 = version.startsWith("1");
	const msg = { messageId: newId(), role: v1 ? "ROLE_USER" : "user", parts: v1 ? [{ text }] : [{ kind: "text", text }] };
	if (o.link !== undefined) {
		const [link] = o.link;
		msg.parts.push(v1 ? { url: link } : { kind: "file", file: { uri: link } });
	}
	if (!v1) msg.kind = "message";
	if (o.context) msg.contextId = checkId(o.context, "contextId");
	if (o.task) msg.taskId = checkId(o.task, "taskId");
	const metadata = routingMetadata(o.wake, o.intent);
	if (metadata) msg.metadata = metadata;
	const conf = v1 ? { returnImmediately: true } : { blocking: false };
	let pushToken = null;
	if (o.push) {
		pushToken = randomToken(24);
		conf[v1 ? "taskPushNotificationConfig" : "pushNotificationConfig"] = { url: baseUrl() + "/push", token: pushToken };
	}
 const peerId = await outboundPeerId(alias, base);
	const res = await rpc(url, version, tok, "message/send", "SendMessage", { message: msg, configuration: conf }, { alias: C.loadPeers()[alias] ? alias : null, base });
	// Preserve the peer's wire format after validating the ID used for tracking.
	const obj = res && typeof res === "object" && ("task" in res || "message" in res) ? res.task || res.message : res;
	const isTask = obj && typeof obj === "object" && "status" in obj;
	const ctx = (obj && obj.contextId) || o.context || newId();
	const tid = isTask ? obj.id : null;
	if (isTask && (typeof tid !== "string" || !ID_RE.test(tid)))
		die("The peer returned an invalid task ID. The message may have been delivered; do not resend.");
	out(obj);
	await logHistory(ctx, { dir: "out", peer: alias, taskId: tid, role: "user", state: isTask ? plainState(obj) : null, text, data: { messageId: msg.messageId, endpoint: url, protocol: version } });
	if (tid) {
		const saved = await persistOutbound("POST", "/owner/outbound", { taskId: tid, contextId: ctx, peer: alias, peerId, endpoint: url, protocol: version, pushToken, task: obj }, "save outbound task");
		if (o.push && !saved) console.error(`warning: push updates cannot authenticate because the outbound task token could not be saved; use ${CLI} poll --to ${alias} ${tid} instead; the message was delivered, do not resend`);
	}
	else if (obj && obj.parts) await logHistory(ctx, { dir: "in", peer: alias, role: "agent", event: "direct_message", text: textOf(obj) });
	// --json keeps stdout and stderr machine-readable: the task JSON is the whole result.
	if (tid && !o.json) console.error(`# task ${clean1(tid)}: ${plainState(obj) || "unknown"}  (check: ${CLI} poll --to ${alias} ${clean1(tid)})`);
}

/**
 * The sent-task record poll and cancel may use with the --to peer's token (#461, #485). A record for another
 * peer, or an endpoint off this peer's origin, is refused before any request. A record that names no peer
 * (or "?") is not used: the peer's own card endpoint is used, and nothing is written back to that record.
 */
function recordedFor(rec, alias, base, tid) {
	// The Worker stores "?" when a sender named no peer; that record names nobody.
	const peer = rec.peer && rec.peer !== "?" ? rec.peer : "";
	if (rec.endpoint && peer && peer !== alias) die(`task ${tid} was sent to peer ${JSON.stringify(String(rec.peer))}, not ${JSON.stringify(alias)}; pass --to with that peer. Nothing was sent.`);
	const recorded = rec.endpoint && peer === alias ? rec : null;
	if (recorded) {
		let same = false;
		try { same = new URL(recorded.endpoint).origin === new URL(base).origin; } catch { same = false; }
		if (!same) die(`the recorded endpoint for task ${tid} is not on ${alias}'s address, so its token is not sent there. Nothing was sent.`);
	}
	return recorded;
}

function checkPeerTaskResponse(response, taskId) {
	if ((response?.task ?? response)?.id !== taskId)
		die("The peer returned a different task ID or no task ID.");
}

export async function poll(taskId, o) {
 if (fs.existsSync(C.CONFIG_DIR + "/encryption/state.sqlite") || Object.values(C.loadPeers()).some(p => p.sealed?.policy === "required")) {
  const result = await (await import("./sealed-cli.mjs")).recovery(taskId, o, { poll: true });
  if (result.rows.some(row => !row.locallyOpened)) process.exitCode = 1;
  return;
 }
	if (!o.to) die("--to required");
	const [alias, base, tok] = resolvePeer(o.to);
	const tid = checkId(taskId, "taskId");
	let rec = {};
	if (ownerConfigured()) {
		try { rec = await owner("GET", `/owner/outbound/${q(tid)}`); } catch { rec = {}; }
	}
	const recorded = recordedFor(rec, alias, base, tid);
	const [url, version] = recorded ? [recorded.endpoint, recorded.protocol || "0.3"] : pickEndpoint(base, await fetchCard(base), o.proto);
	const res = await rpc(url, version, tok, "tasks/get", "GetTask", { id: tid }, { alias: C.loadPeers()[alias] ? alias : null, base });
	checkPeerTaskResponse(res, tid);
	out(res);
	if (recorded) {
		await persistOutbound("PUT", `/owner/outbound/${q(tid)}`, { task: res }, "update outbound task");
		let txt = textOf((res.status || {}).message || {});
		const arts = (res.artifacts || []).map((x) => textOf(x)).join("\n");
		if (arts && arts !== txt) txt = (txt ? txt + "\n" : "") + arts;
		await logHistory(recorded.contextId, { dir: "in", peer: alias, taskId: tid, event: "poll", state: plainState(res), text: txt, data: { ...(ownerWaitOf(res) ? { ownerWait: ownerWaitOf(res) } : {}), ...(res?.metadata?.["a2a.exposed/wake-receipt"] ? { wakeReceipt: res.metadata["a2a.exposed/wake-receipt"] } : {}) } });
	}
	if (!o.json) console.error(`# task ${tid}: ${plainState(res) || "unknown"}`);
}

/** Ask the peer to cancel a task you sent. Same endpoint and history record as poll; the peer can refuse. */
export async function cancel(taskId, o) {
	if (!o.to) die("--to required");
	const [alias, base, tok] = resolvePeer(o.to);
	if (C.loadPeers()[alias]?.sealed) die("cancel is not available for a peer with pinned encryption keys yet; use poll --to ALIAS to read the task state. Nothing was sent.");
	const tid = checkId(taskId, "taskId");
	let rec = {};
	if (ownerConfigured()) {
		try { rec = await owner("GET", `/owner/outbound/${q(tid)}`); } catch { rec = {}; }
	}
	const recorded = recordedFor(rec, alias, base, tid);
	const [url, version] = recorded ? [recorded.endpoint, recorded.protocol || "0.3"] : pickEndpoint(base, await fetchCard(base), o.proto);
	const res = await rpc(url, version, tok, "tasks/cancel", "CancelTask", { id: tid }, { alias: C.loadPeers()[alias] ? alias : null, base });
	checkPeerTaskResponse(res, tid);
	out(res);
	if (recorded) {
		await persistOutbound("PUT", `/owner/outbound/${q(tid)}`, { task: res }, "update outbound task");
		await logHistory(recorded.contextId, { dir: "in", peer: alias, taskId: tid, event: "cancel", state: plainState(res), text: textOf((res.status || {}).message || {}) });
	}
	if (!o.json) console.error(`# task ${tid}: ${plainState(res) || "unknown"}${plainState(res) === "canceled" ? "" : " (the peer did not cancel it)"}`);
}

export async function outbound(id, o = {}) {
 if (fs.existsSync(C.CONFIG_DIR + "/encryption/state.sqlite") || Object.values(C.loadPeers()).some(p => p.sealed?.policy === "required")) {
  const result = await (await import("./sealed-cli.mjs")).recovery(id, o);
  if (result.rows.some(row => !row.locallyOpened)) process.exitCode = 1;
  return;
 }
 out(await owner("GET", `/owner/outbound/${q(id)}`));
}

// ---------------------------------------------------------------- export
/** JSON dump on stdout. `--sql` prints the same tables as SQL text. */
export async function exportInbox(o) {
	const path = o.sql ? "/owner/export?format=sql" : "/owner/export";
	const data = await owner("GET", path, undefined, 120000);
	if (o.sql) return console.log(typeof data === "string" ? data.replace(/\n$/, "") : JSON.stringify(data));
	return out(data);
}

function ownerWaitOf(task) {
 const value = task?.status?.message?.metadata?.["a2a.exposed/owner-wait"];
 return plainState(task) === "input-required" && value?.code === "owner-decision" && typeof value.note === "string" && value.note.trim() && value.note.length <= 1000 ? { code: value.code, note: value.note } : undefined;
}

/** Current pairings, all pages, read-only. Null when this Worker cannot list them. */
async function pairingListing() {
	try {
		const result = await ownerTry("GET", "/owner/peers");
		return result.status === 200 && Array.isArray(result.data) ? result.data : null;
	} catch {
		return null;
	}
}

export async function trustCheck(p, o) {
	const usage = "trust check --policy FILE [--input FILE] [--json]; input is inbox --json output or one wake body on stdin";
	if (p.length !== 1 || p[0] !== "check" || Object.keys(o).some((k) => !["policy", "input", "json"].includes(k))) die(usage);
	if (!o.policy) die(`--policy FILE is required. ${usage}`);
	const T = await import("./peer-trust.mjs");
	const read = (file, what) => {
		if (file === undefined && process.stdin.isTTY) die(`No ${what} on stdin. ${usage}`);
		let raw;
		try { raw = file === undefined ? readStdin() : fs.readFileSync(file, "utf8"); } catch { die(`Cannot read the ${what}. ${usage}`); }
		try { return JSON.parse(raw); } catch { die(`The ${what} is not JSON. ${usage}`); }
	};
	let policy;
	try { policy = T.parsePolicy(read(o.policy, "policy file")); } catch (e) { if (e instanceof T.PolicyError) die(`Policy rejected: ${e.message}. Nothing was run.`); throw e; }
	const input = read(o.input, "input");
	let items;
	try { items = T.itemsFrom(input); } catch (e) { if (e instanceof T.PolicyError) die(`Input rejected: ${e.message}. ${usage}`); throw e; }
	// Only elevated items need the authoritative read; untrusted work never waits on it.
	const peers = items.some((i) => i.recordedTrust !== "untrusted") ? await pairingListing() : [];
	const result = T.decide(policy, input, peers);
	if (o.json) return out(result);
	// Item fields come from the input file: one sanitized line each.
	for (const d of result.items) console.log(`${d.action === "run" ? "RUN   " : "TRIAGE"} ${clean1(d.workflow)} ${clean1(d.kind)} task=${clean1(d.taskId ?? "-")} context=${clean1(d.contextId ?? "-")} from=${clean1(d.from ?? "-")} trust=${clean1(d.effectiveTrust)}${d.pairingVerified ? " (verified)" : ""}: ${clean1(d.reason)}`);
	if (!result.items.length) console.log("(no work items)");
	console.log(result.next);
}
