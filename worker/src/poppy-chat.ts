// Conversations of the Personal Agent Protocol 1.0 (section 8). A personal agent writes for its signed-in user, and this
// agent's inbox answers in its own time. The event list, request ids and state live here. Who may write, delivery to the
// inbox and the Session header are the caller's (index.ts).
import * as A from "./a2a.ts";
import * as V from "./mcp-visitor.ts";
import type { SqlDb } from "./tenancy.ts";

export const PATH = "/poppy/conversations";
export const LIMITS = {
	pageEvents: 100,
	pollMs: 1500,
	replyMs: 120_000, // an agent that hasn't answered by then is not "working" on it any more: the answer comes later
	claimMs: 60_000, // a request still unfinished after this was cut off, and a retry takes it over
	undeliveredPerHour: 60, // requests that store something but reach nobody
	keepMs: 90 * 86_400_000, // an idle conversation is forgotten after 90 days; the inbox keeps its own copy
};
const ID = /^[A-Za-z0-9_-]{1,256}$/;

type Fields = Record<string, any>;
type Handoff = "none" | "pending";
type Conversation = { id: string; account: string; parent_id: string | null; context_id: string | null; handoff: Handoff; responder: "agent" | "human"; closed: number;
	context_json: string; awaiting: number; noticed: number; delivered_ms: number; synced_seq: number; updated_ms: number };

export class ChatError extends Error {
	readonly status: number;
	readonly body: Fields;
	readonly headers: Record<string, string>;
	constructor(status: number, error: string, description = "", extra: Fields = {}, headers: Record<string, string> = {}) {
		super(description || error);
		this.status = status;
		this.body = { error, ...(description ? { error_description: description } : {}), ...extra };
		this.headers = headers;
	}
}
const invalid = (why: string) => new ChatError(400, "invalid_request", why);
const missing = () => new ChatError(404, "conversation_not_found");

export type Host = {
	db: SqlDb;
	/** Who asks: proven by the Session header and the access token. */
	clientId: string; userId: string; account: string;
	/** This agent's name, and whether a person answers. */
	name: string; person: boolean;
	/** The name the user gave when they signed in. */
	visitor: string;
	/** The inbox peer of this visitor, or why the owner has to approve them first. Throws ChatError when they may not write or read. */
	peer(sending: boolean): Promise<{ label: string } | { waiting: string }>;
	/** Store a message in the inbox and return its conversation there. The same message id is stored once, and all messages of
	 *  one conversation go to one inbox conversation, also when the first ones arrive together. */
	deliver(text: string, messageId: string, conversation: { id: string; context_id: string | null }): Promise<string>;
	/** Count a request that stores something without delivering it. False when there were too many. */
	countUndelivered(): Promise<boolean>;
};

const isObject = (v: unknown): v is Fields => !!v && typeof v === "object" && !Array.isArray(v);

/** A checked message as it is recorded: everything the agent sent except the fields only a company sets. */
export function readMessage(v: unknown): Fields {
	if (!isObject(v)) throw invalid("message is required");
	const { id: _id, role: _role, as_of_request: _asOf, author, ...m } = v;
	if (!isObject(author) || typeof author.type !== "string") throw invalid("message.author.type is required");
	const type = author.type === "human" ? "human" : "agent"; // an unknown author is never taken for a person
	if (m.text !== undefined && typeof m.text !== "string") throw invalid("message.text must be a string");
	for (const k of ["data", "context", "extensions"]) if (m[k] !== undefined && !isObject(m[k])) throw invalid(`message.${k} must be an object`);
	if (!m.text && !m.data && !m.context && !m.extensions) throw invalid("a message needs text, data, context or extensions");
	if (m.as_of_cursor !== undefined && (type === "human" || typeof m.as_of_cursor !== "string" || !m.as_of_cursor)) delete m.as_of_cursor;
	return { author: { type }, ...m };
}

/** Fields that are left out keep their value, and null clears one. */
function mergeContext(old: Fields, next: Fields | undefined): Fields {
	return Object.fromEntries(Object.entries({ ...old, ...next }).filter(([, v]) => v !== null));
}

/** What the inbox gets: the words, structured details, and one line on who wrote them and the user's situation. */
export function inboxText(m: Fields, context: Fields, o: { visitor: string; continues?: string | null }): string {
	const { locale, time_zone: zone, user_available: available, ...other } = context;
	const about = [
		m.author.type === "human" ? `Written by ${o.visitor}, not by their agent.` : `Written by the personal agent of ${o.visitor}.`,
		typeof locale === "string" ? `Language: ${locale}.` : "", typeof zone === "string" ? `Time zone: ${zone}.` : "",
		typeof available === "boolean" ? `${o.visitor} ${available ? "can" : "can't"} answer questions right now.` : "",
		Object.keys(other).length ? `Also shared: ${JSON.stringify(other)}` : "",
		o.continues ? `This continues conversation ${o.continues}.` : "",
	].filter(Boolean).join(" ");
	return [m.text, m.data ? `Details: ${JSON.stringify(m.data)}` : "", `[${about}]`].filter(Boolean).join("\n\n");
}

const load = (h: Host, id: string) => h.db.prepare("SELECT * FROM poppy_conversations WHERE id = ?").bind(id).first<Conversation & { client_id: string; user_id: string }>();

/** A conversation of this agent, user and account. Every other one looks as if it didn't exist. */
async function owned(h: Host, id: string): Promise<Conversation> {
	const c = ID.test(id) ? await load(h, id) : null;
	if (!c || c.client_id !== h.clientId || c.user_id !== h.userId || c.account !== h.account) throw missing();
	return c;
}

/** Record an event. A closed conversation gets no more messages, and one source is recorded once. */
function eventStmt(h: Host, conversation: string, type: string, fields: Fields, source: string | null = null, at = A.nowIso()) {
	const id = `evt_${A.newId()}`;
	const body = type === "message" && !fields.message.id ? { message: { id: `msg_${A.newId()}`, ...fields.message } } : fields;
	return h.db.prepare(`INSERT INTO poppy_events (id, conversation_id, source, created_at, body_json)
		SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM poppy_conversations WHERE id = ?2 AND (closed = 0 OR ?6 = 0)) ON CONFLICT DO NOTHING`)
		.bind(id, conversation, source, at, JSON.stringify({ id, type, created_at: at, ...body }), type === "message" ? 1 : 0);
}
const companyMessage = (h: Host, conversation: string, text: string, source: string | null = null) =>
	eventStmt(h, conversation, "message", { message: { role: "company", author: { type: "agent" }, text } }, source);

/** Change the state and record it. Nothing happens when it is already so, or the conversation is closed. */
function stateStmts(h: Host, id: string, handoff: Handoff, responder: string, closed = 0) {
	const event = `evt_${A.newId()}`, at = A.nowIso();
	return [
		h.db.prepare(`INSERT INTO poppy_events (id, conversation_id, created_at, body_json)
			SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM poppy_conversations WHERE id = ?2 AND closed = 0 AND (handoff <> ?5 OR responder <> ?6 OR closed <> ?7))`)
			.bind(event, id, at, JSON.stringify({ id: event, type: "state", created_at: at, handoff, responder, closed: !!closed }), handoff, responder, closed),
		h.db.prepare("UPDATE poppy_conversations SET handoff = ?, responder = ?, closed = ? WHERE id = ? AND EXISTS (SELECT 1 FROM poppy_events WHERE id = ?)").bind(handoff, responder, closed, id, event),
	];
}

const directOf = (h: Host, id: string) => h.db.prepare("SELECT * FROM poppy_conversations WHERE parent_id = ? AND closed = 0").bind(id).first<Conversation>();

/** Bring in what the inbox answered since the last look, and tell whether an answer is still being written. */
async function sync(h: Host, c: Conversation, closing = false): Promise<boolean> {
	if (c.closed) return false;
	const peer = await h.peer(false);
	if (!("label" in peer)) return false;
	if (c.awaiting) await h.db.batch([
		companyMessage(h, c.id, `The owner of ${h.name} approved the connection. Send your message again.`, `approved:${c.updated_ms}`),
		h.db.prepare("UPDATE poppy_conversations SET awaiting = 0 WHERE id = ?").bind(c.id),
	]);
	if (!c.context_id) return false;
	const type = h.person ? "human" : "agent";
	for (let after = c.synced_seq, more = true; more;) {
		const rows = (await h.db.prepare(`SELECT m.seq, m.message_id, m.ts, m.message_json FROM messages m JOIN tasks t ON t.id = m.task_id
			WHERE t.peer = ? AND t.context_id = ? AND m.role <> 'user' AND m.seq > ? ORDER BY m.seq LIMIT ${LIMITS.pageEvents}`).bind(peer.label, c.context_id, after).all<{ seq: number; message_id: string; ts: string; message_json: string }>()).results ?? [];
		for (const r of rows) {
			after = r.seq;
			const text = A.textOf(JSON.parse(r.message_json));
			await h.db.batch([
				...(text && h.person ? stateStmts(h, c.id, "none", "human") : []),
				...(text ? [eventStmt(h, c.id, "message", { message: { role: "company", author: { type, ...(h.person ? { name: h.name } : {}) }, text } }, `inbox:${r.message_id}`, r.ts)] : []),
				h.db.prepare("UPDATE poppy_conversations SET synced_seq = MAX(synced_seq, ?) WHERE id = ?").bind(r.seq, c.id),
			]);
		}
		more = rows.length === LIMITS.pageEvents;
	}
	const tasks = (await h.db.prepare(`SELECT id, status_json, EXISTS (SELECT 1 FROM messages m WHERE m.task_id = tasks.id AND m.role <> 'user') AS answered
		FROM tasks WHERE peer = ? AND context_id = ? ORDER BY created_at DESC LIMIT 50`).bind(peer.label, c.context_id).all<{ id: string; status_json: string; answered: number }>()).results ?? [];
	let open = false;
	for (const t of tasks) {
		const status = V.replyStatus({ status: JSON.parse(t.status_json) });
		if (!V.replied(status)) open = true;
		else if (!t.answered && status !== "question") await companyMessage(h, c.id, `${h.name} closed this message without an answer.`, `ended:${t.id}`).run();
	}
	if (!open) {
		if (c.noticed) await h.db.prepare("UPDATE poppy_conversations SET noticed = 0 WHERE id = ?").bind(c.id).run();
		return false;
	}
	if (closing) return false;
	if (!h.person && Date.now() < c.delivered_ms + LIMITS.replyMs) return true;
	// Someone may take hours to answer. `working` covers only a reply being written, so say that it comes later.
	if (!c.noticed) await h.db.batch([
		companyMessage(h, c.id, `${h.name} received your message and will answer in this conversation. It can take a while: tell your user it was sent, and read the conversation again later.`, `later:${c.delivered_ms}`),
		h.db.prepare("UPDATE poppy_conversations SET noticed = 1 WHERE id = ?").bind(c.id),
	]);
	return false;
}

type Read = { after: number; cursor: string | null; wait: number };

/** `cursor` and `wait` of a request, checked before anything is stored. */
async function readParams(h: Host, conversation: string | null, q: URLSearchParams): Promise<Read> {
	const wait = q.get("wait"), cursor = q.get("cursor");
	if (wait !== null && !/^\d{1,9}$/.test(wait)) throw invalid("wait must be a whole number of seconds");
	let after = 0;
	if (cursor !== null) {
		const at = conversation ? await h.db.prepare("SELECT seq FROM poppy_events WHERE id = ? AND conversation_id = ?").bind(cursor, conversation).first<{ seq: number }>() : null;
		if (!at) throw new ChatError(400, "invalid_cursor");
		after = at.seq;
	}
	return { after, cursor, wait: Math.min(Number(wait || 0), V.LIMITS.waitS) };
}

/** Events after the cursor and the current state. Waits for news; `own` is the event of the request itself, which is none. */
async function readEvents(h: Host, id: string, r: Read, own: string | null = null): Promise<Fields> {
	const until = Date.now() + r.wait * 1000;
	let was = own !== null;
	for (;;) {
		const working = await sync(h, await owned(h, id)), c = await owned(h, id);
		const rows = (await h.db.prepare("SELECT id, source, body_json FROM poppy_events WHERE conversation_id = ? AND seq > ? ORDER BY seq LIMIT ?")
			.bind(id, r.after, LIMITS.pageEvents + 1).all<{ id: string; source: string | null; body_json: string }>()).results ?? [];
		if (rows.some((e) => own === null || e.source !== own) || (was && !working) || Date.now() + LIMITS.pollMs > until) {
			const page = rows.slice(0, LIMITS.pageEvents);
			return { conversation_id: id, events: page.map((e) => JSON.parse(e.body_json)), cursor: page.at(-1)?.id ?? r.cursor, has_more: rows.length > page.length,
				working: working && !c.closed, handoff: c.handoff, responder: c.responder, closed: !!c.closed };
		}
		was = working;
		await new Promise((done) => setTimeout(done, LIMITS.pollMs));
	}
}

/** Deliver a message to the inbox and record it. A message for a visitor the owner hasn't approved is turned back in words. */
async function post(h: Host, c: Conversation, requestId: string, m: Fields, request: Request, o: { continues?: string | null; first?: ReturnType<SqlDb["prepare"]> } = {}): Promise<void> {
	const context = mergeContext(JSON.parse(c.context_json), m.context);
	const said = !!m.text || !!m.data;
	const peer = said ? await h.peer(true) : null;
	const waiting = peer && "waiting" in peer ? peer.waiting : "";
	const text = peer && !waiting ? inboxText(m, context, { visitor: h.visitor || "the user", continues: o.continues }) : "";
	if (text.length > V.LIMITS.maxText) throw invalid(`the message is longer than ${V.LIMITS.maxText} characters`);
	await once(h, request, async (finish) => {
		let contextId: string | null = null;
		// the id names the body, not the text built from it: after a cut-off send the context may have changed
		if (text) contextId = await h.deliver(text, `poppy-${(await A.sha256(`${h.clientId}\0${h.userId}\0${requestId}\0${request.hash}`)).slice(0, 40)}`, c);
		else await count(h);
		const now = Date.now();
		await h.db.batch([
			...(o.first ? [o.first] : []),
			finish,
			eventStmt(h, c.id, "message", { message: { id: requestId, role: "user", ...m } }, `request:${requestId}`),
			...(waiting ? [companyMessage(h, c.id, waiting, `waiting:${requestId}`)] : []),
			h.db.prepare(`UPDATE poppy_conversations SET context_json = ?, updated_ms = ?, context_id = COALESCE(?, context_id), delivered_ms = CASE WHEN ? THEN ? ELSE delivered_ms END,
				awaiting = CASE WHEN ? THEN 1 WHEN ? THEN 0 ELSE awaiting END WHERE id = ?`)
				.bind(JSON.stringify(context), now, contextId, contextId ? 1 : 0, now, waiting ? 1 : 0, contextId ? 1 : 0, c.id),
			// a parent is kept as long as its Direct Conversation is in use
			h.db.prepare("UPDATE poppy_conversations SET updated_ms = ? WHERE id = ?").bind(now, c.parent_id),
		]);
	});
}

async function count(h: Host): Promise<void> {
	if (!(await h.countUndelivered())) throw new ChatError(429, "rate_limited", "Too many requests this hour.", {}, { "retry-after": "3600" });
}

type Request = { id: string; conversation: string; path: string; hash: string };
const OF_REQUEST = "client_id = ? AND user_id = ? AND request_id = ?";

/** The conversation of a finished request, or null when it isn't finished. The same id with another body or address is refused. */
async function finished(h: Host, r: Omit<Request, "conversation">): Promise<string | null> {
	const was = await h.db.prepare(`SELECT conversation_id, path, body_hash, done FROM poppy_requests WHERE ${OF_REQUEST}`).bind(h.clientId, h.userId, r.id)
		.first<{ conversation_id: string; path: string; body_hash: string; done: number }>();
	if (was && (was.path !== r.path || was.body_hash !== r.hash)) throw new ChatError(409, "request_id_conflict");
	return was?.done ? was.conversation_id : null;
}

/** Do the work of a request once. Its id is claimed before anything else changes, so of several requests with one id only one
 *  gets to work. `work` stores `finish` together with its own changes. A refused or cut-off request can be sent again. */
async function once(h: Host, r: Request, work: (finish: ReturnType<SqlDb["prepare"]>) => Promise<void>): Promise<void> {
	const now = Date.now(), key = [h.clientId, h.userId, r.id];
	const claim = await h.db.prepare(`INSERT INTO poppy_requests (client_id, user_id, request_id, conversation_id, path, body_hash, claimed_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
		ON CONFLICT DO UPDATE SET claimed_ms = excluded.claimed_ms WHERE done = 0 AND path = excluded.path AND body_hash = excluded.body_hash AND claimed_ms < ?8`)
		.bind(...key, r.conversation, r.path, r.hash, now, now - LIMITS.claimMs).run();
	if (claim.meta.changes !== 1) {
		if (await finished(h, r)) return;
		throw new ChatError(503, "temporarily_unavailable", "this request is still being handled; send it again", {}, { "retry-after": "2" });
	}
	try { await work(h.db.prepare(`UPDATE poppy_requests SET done = 1 WHERE ${OF_REQUEST}`).bind(...key)); }
	catch (e) {
		await h.db.prepare(`UPDATE poppy_requests SET claimed_ms = 0 WHERE ${OF_REQUEST} AND done = 0 AND claimed_ms = ?`).bind(...key, now).run();
		throw e;
	}
}

/** End a conversation, and the Direct Conversation that is open on it. */
function closeStmts(h: Host, c: Conversation) {
	return [...(c.parent_id ? [eventStmt(h, c.parent_id, "direct_closed", { conversation_id: c.id }, `closed:${c.id}`)] : []), ...stateStmts(h, c.id, "none", c.responder, 1)];
}

/** POST {endpoint}: start a conversation, or a Direct Conversation with parent_conversation_id. */
async function start(h: Host, id: string, body: Fields, hash: string): Promise<string> {
	let parent: Conversation | null = null;
	if (body.parent_conversation_id !== undefined) {
		if (typeof body.parent_conversation_id !== "string") throw invalid("parent_conversation_id must be a string");
		parent = await owned(h, body.parent_conversation_id);
		if (parent.closed) throw new ChatError(409, "conversation_closed");
		if (parent.parent_id) throw invalid("the parent is a Direct Conversation itself");
	}
	// this agent never asks for the user with a user_requested event, so there is none to accept
	if (body.user_requested_event_id !== undefined) throw invalid("user_requested_event_id names no user_requested event of the parent");
	const m = readMessage(body.message);
	const conversation = `cnv_${(await A.sha256(`${h.clientId}\0${h.userId}\0${h.account}\0${id}`)).slice(0, 40)}`;
	const open = async () => new ChatError(409, "direct_conversation_open", "", { conversation_id: (await directOf(h, parent!.id))?.id });
	const direct = parent && await directOf(h, parent.id);
	if (direct && direct.id !== conversation) throw await open();
	const create = () => h.db.prepare("INSERT INTO poppy_conversations (id, client_id, user_id, account, parent_id, updated_ms) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
		.bind(conversation, h.clientId, h.userId, h.account, parent?.id ?? null, Date.now());
	const made = await create().run();
	const c = await load(h, conversation);
	if (!c) throw await open(); // another request opened one meanwhile
	// `create` again: a refused request with the same id may have removed the conversation meanwhile
	try { await post(h, c, id, m, { id, conversation, path: PATH, hash }, { continues: parent?.context_id, first: create() }); }
	catch (e) {
		if (made.meta.changes) await h.db.prepare("DELETE FROM poppy_conversations WHERE id = ? AND NOT EXISTS (SELECT 1 FROM poppy_events WHERE conversation_id = ?)").bind(conversation, conversation).run();
		throw e;
	}
	if (parent) await eventStmt(h, parent.id, "direct_opened", { conversation_id: conversation }, `opened:${conversation}`).run();
	return conversation;
}

/** One request to the conversation endpoint. `path` starts with PATH. */
export async function handle(h: Host, method: string, path: string, query: URLSearchParams, readJson: () => Promise<unknown>): Promise<{ status: number; body: Fields }> {
	await h.peer(false); // someone the owner removed reads and changes nothing, closed conversations included
	const [id, ...rest] = path.slice(PATH.length).split("/").slice(1), action = rest.join("/");
	if (id !== undefined && action === "events") {
		if (method !== "GET") throw new ChatError(405, "method_not_allowed", "", {}, { allow: "GET" });
		const c = await owned(h, id);
		return { status: 200, body: await readEvents(h, c.id, await readParams(h, c.id, query)) };
	}
	if (id !== undefined && !["messages", "handoff", "handoff/cancel", "close"].includes(action)) throw new ChatError(404, "not_found");
	if (method !== "POST") throw new ChatError(405, "method_not_allowed", "", {}, { allow: "POST" });
	const c = id === undefined ? null : await owned(h, id);
	let body: unknown;
	try { body = await readJson(); } catch (e) { if (e instanceof SyntaxError) throw invalid("the body must be JSON"); throw e; }
	if (!isObject(body) || typeof body.id !== "string" || !ID.test(body.id)) throw invalid("id is required: 1 to 256 letters, digits, - or _");
	const status = c ? 202 : 201, hash = await A.sha256(JSON.stringify(body));
	const answer = async (conversation: string, read: Read) => ({ status, body: query.has("wait") ? await readEvents(h, conversation, read, `request:${body.id}`) : { conversation_id: conversation } });
	const before = await finished(h, { id: body.id, path, hash });
	if (before) {
		await owned(h, before);
		return await answer(before, await readParams(h, before, query));
	}
	const read = await readParams(h, c?.id ?? null, query);
	if (!c) return await answer(await start(h, body.id, body, hash), read);
	const request: Request = { id: body.id, conversation: c.id, path, hash };
	if (action === "close") {
		const direct = await directOf(h, c.id);
		// an answer that came since the last read is recorded first: a closed conversation takes no more
		for (const open of [direct, c]) if (open) await sync(h, open, true);
		await once(h, request, async (finish) => { await h.db.batch([finish, ...(direct ? closeStmts(h, direct) : []), ...closeStmts(h, c)]); });
		return await answer(c.id, read);
	}
	if (c.closed) throw new ChatError(409, "conversation_closed");
	const direct = await directOf(h, c.id);
	if (direct) throw new ChatError(409, "direct_conversation_open", "", { conversation_id: direct.id });
	if (action === "messages") await post(h, c, body.id, readMessage(body.message), request);
	else await once(h, request, async (finish) => {
		await count(h);
		const steps = [finish];
		if (action === "handoff/cancel") { if (c.handoff === "pending") steps.push(...stateStmts(h, c.id, "none", c.responder)); }
		else if (c.handoff === "none" && c.responder === "agent") {
			steps.push(...stateStmts(h, c.id, "pending", "agent"));
			// at a person's address the inbox itself is the way to them; elsewhere there is no one to hand over to
			if (!h.person) steps.push(...stateStmts(h, c.id, "none", "agent"), companyMessage(h, c.id, `No person can take over here. ${h.name} is an AI agent and keeps answering in this conversation.`, `handoff:${body.id}`));
		}
		await h.db.batch(steps);
	});
	return await answer(c.id, read);
}

/** Statements that forget conversations: those idle for too long, or those of one inbox conversation. */
export function forgetStmts(db: SqlDb, which: { idleBefore: number } | { contextId: string }) {
	const [where, value] = "contextId" in which ? ["context_id = ?", which.contextId] : ["updated_ms < ?", which.idleBefore];
	return [
		...["poppy_events", "poppy_requests"].map((t) => db.prepare(`DELETE FROM ${t} WHERE conversation_id IN (SELECT id FROM poppy_conversations WHERE ${where})`).bind(value)),
		db.prepare(`DELETE FROM poppy_conversations WHERE ${where}`).bind(value),
		...("idleBefore" in which ? [db.prepare("DELETE FROM poppy_requests WHERE done = 0 AND claimed_ms < ?").bind(which.idleBefore)] : []), // refused ones may have no conversation
	];
}
