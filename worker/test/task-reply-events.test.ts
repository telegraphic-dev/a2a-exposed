import { test } from "node:test";
import assert from "node:assert/strict";
import { dispatch, runOwnerRpc } from "../src/index.ts";
import { flushMessageEvents } from "../src/message-events.ts";
import { hostedTenantContext, type WorkerBindings } from "../src/tenancy.ts";
import { nowIso, sha256 } from "../src/a2a.ts";
import { d1 } from "./d1.ts";

const stagingOrigin = "https://events.example.com";
const productionOrigin = "https://a2a.exposed";
const token = "fixture-callback-token";

async function fixture(siteEnv = "staging", pending = 0, origin = siteEnv === "production" ? productionOrigin : stagingOrigin, target = origin) {
	const db = d1(new URL("../migrations/", import.meta.url));
	await db.prepare("CREATE TABLE tenant_config(tenant_id TEXT,version INTEGER,status TEXT)").run();
	await db.prepare("INSERT INTO tenant_config VALUES('tenant-fixture',1,'active')").run();
	await db.prepare("INSERT INTO outbound_peers(alias,url,created_at,updated_at,wake_policy_id) VALUES('remote','https://remote.example',?,?,'binding')").bind(nowIso(),nowIso()).run();
	await db.prepare("INSERT INTO outbound(task_id,context_id,peer,push_token_hash,sent_at,wake_policy_peer_id,wake_context_pending) VALUES('task-one','original-context','remote',?,?,'outbound:binding',?)").bind(await sha256(token),nowIso(),pending).run();
	const events: Record<string,unknown>[] = [];
	const context = hostedTenantContext({
		TENANCY:"host", SITE_ENV:siteEnv, MESSAGE_EVENT_INGRESS_ORIGIN:origin,
		CONTROL_SERVICE:{async fetch(_url: string, init?: RequestInit) {
			events.push(JSON.parse(String(init?.body)));
			return new Response(null,{status:204});
		}},
	} as WorkerBindings,{id:"tenant-fixture",db,publicUrl:"https://inbox.example.com",configVersion:1,config:{
		MESSAGE_EVENT_URL:target+"/api/message-events",MESSAGE_EVENT_SECRET:"fixture-message-event-secret".repeat(2),
	}});
	const background: Promise<unknown>[] = [];
	const ectx = {waitUntil(p: Promise<unknown>) {background.push(p);}};
	const push = (body: unknown, auth = token) => dispatch(new Request(context.PUBLIC_URL+"/push",{
		method:"POST",headers:{authorization:`Bearer ${auth}`},body:JSON.stringify(body),
	}),context,ectx as ExecutionContext);
	const wake = async () => {await Promise.all(background.splice(0));await flushMessageEvents(context);};
	const reply = {task:{id:"task-one",status:{state:"TASK_STATE_COMPLETED",message:{
		role:"ROLE_AGENT",messageId:"reply-one",taskId:"task-one",parts:[{text:"private reply fixture"}],
	}}}};
	return {db,context,ectx,push,wake,reply,events};
}

for (const siteEnv of ["staging", "production"]) {
test(`${siteEnv} emits one metadata-only reply event after commit, even if a callback is replayed`,async()=>{
	const f = await fixture(siteEnv);
	assert.equal((await f.push(f.reply,"wrong-fixture-token")).status,401);
	assert.equal((await f.push({statusUpdate:{taskId:"task-one",status:{state:"working"}}})).status,200);
	assert.equal((await f.db.prepare("SELECT count(*) AS n FROM message_event_replies").first<{n:number}>())?.n,0);
	assert.equal((await f.push(f.reply)).status,200);
	await f.wake();
	assert.equal(f.events.length,1);
	const event=f.events[0]!;
	assert.equal(event.classification,"task_reply");
	assert.equal(event.contextId,"original-context");
	assert.equal(event.messageId,"reply-one");
	assert.equal(JSON.stringify(event).includes("private reply fixture"),false);
	const identity=()=>runOwnerRpc(f.context,f.ectx as ExecutionContext,{
		accountId:"fixture-owner",method:"GET",path:`/owner/message-events/replies/${event.eventId}`,
	});
	assert.equal((await identity()).status,200);
	assert.equal((await f.push(f.reply)).status,200);
	await f.wake();
	assert.equal(f.events.length,1);
	assert.equal((await f.db.prepare("SELECT task_id FROM history WHERE event='push' AND text=?").bind("private reply fixture").first<{task_id:string}>())?.task_id,"task-one");
	await f.db.prepare("DELETE FROM outbound_peers WHERE alias='remote'").run();
	assert.equal((await identity()).status,404);
});
}

test("early callbacks wait for the adopted conversation",async()=>{
	const early = await fixture("staging",1);
	assert.equal((await early.push(early.reply)).status,200);
	await early.wake();
	assert.equal(early.events.length,0);
	await early.db.prepare("UPDATE outbound SET context_id='adopted-context',wake_context_pending=0 WHERE task_id='task-one'").run();
	await early.db.prepare("UPDATE message_event_outbox SET next_ms=0").run();
	await early.wake();
	assert.equal(early.events.length,1);
	assert.equal(early.events[0]?.contextId,"adopted-context");
});

test("reply notices require a supported deployment and matching ingress",async()=>{
	for (const f of [
		await fixture("preview"),
		await fixture("production", 0, stagingOrigin),
		await fixture("production", 0, productionOrigin, stagingOrigin),
	]) {
		assert.equal((await f.push(f.reply)).status,200);
		await f.wake();
		assert.equal(f.events.length,0);
		assert.equal((await f.db.prepare("SELECT count(*) AS n FROM message_event_replies").first<{n:number}>())?.n,0);
	}
});
