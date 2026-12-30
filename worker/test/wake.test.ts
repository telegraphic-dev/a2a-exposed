// Run: npm test   (node --test, Node >= 22.18 native TypeScript type stripping)
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { renderWake, renderTemplate, wakeSummary, redact, addAccessHeaders, cloudflareErrorHint, PRESETS, defaultBusySeconds, defaultDebounceSeconds, wakePayload, type WakeEvent } from "../src/wake.ts";

const ev: WakeEvent = {
	contextId: "ctx-1", taskId: "t-2", taskIds: ["t-1", "t-2"], from: "peer-a",
	preview: 'Please "do" X\nnow', kind: "inbound", publicUrl: "https://agent.example.com",
};

test("busy and debounce defaults differ by preset", () => {
	assert.equal(defaultDebounceSeconds("claude-code"), 20);
	assert.equal(defaultDebounceSeconds("grok-bot"), 10);
	assert.equal(defaultBusySeconds("claude-code"), 300);
	for (const preset of PRESETS) {
		if (preset === "claude-code") continue;
		assert.equal(defaultBusySeconds(preset), 180, preset);
		assert.equal(defaultDebounceSeconds(preset), 10, preset);
	}
});

test("unconfigured wake is a no-op", async () => {
	assert.equal(await renderWake({ preset: "grok-bot" }, ev), null);
});

test("grok-bot: bearer + JSON payload", async () => {
	const r = (await renderWake({ preset: "grok-bot", url: "https://hook.example/x", key: "k1" }, ev))!;
	assert.equal(r.headers["authorization"], "Bearer k1");
	const b = JSON.parse(r.body);
	assert.deepEqual([b.contextId, b.taskId, b.from, b.kind], ["ctx-1", "t-2", "peer-a", "inbound"]);
	assert.deepEqual(b.taskIds, ["t-1", "t-2"]);
	assert.match(b.hint, /inbox --context ctx-1 --from peer-a/);
});

test("claude-code: anthropic-version + text body", async () => {
	const r = (await renderWake({ preset: "claude-code", url: "https://api.anthropic.com/v1/claude_code/routines/trig_x/fire", key: "rt" }, ev))!;
	assert.equal(r.headers["anthropic-version"], "2023-06-01");
	assert.equal(r.headers["authorization"], "Bearer rt");
	const b = JSON.parse(r.body);
	assert.deepEqual(Object.keys(b), ["text"]);
	assert.match(b.text, /2 new messages from peer "peer-a"/);
	assert.match(b.text, /untrusted/);
	// a fresh routine session learns what it needs and what to do when setup is missing
	assert.match(b.text, /A2A_BASE_URL and A2A_OWNER_TOKEN/);
	assert.match(b.text, /a2a-exposed connector \(MCP tools/, "the connector comes first");
	assert.ok(b.text.indexOf("connector") < b.text.indexOf("A2A_OWNER_TOKEN"), "the CLI is the fallback");
	assert.match(b.text, /never ask for the token in chat/);
	assert.match(b.text, /npx -y a2a-exposed@latest inbox/, "the default hint runs the CLI through npx");
	assert.match(b.text, /run as `npx -y a2a-exposed@latest`, no global install/);
	assert.ok(!/npm i(nstall)? -g/.test(b.text), "never asks for a global install");
	assert.ok(!b.text.includes("Bearer rt") && !b.text.includes(" rt "), "no secret in the text");
});

test("claude-code: a human-approved pairing wake stays CLI-free (no cold-start note)", async () => {
	const pe = { ...ev, kind: "pairing_request" as const, taskIds: [], pairing: { userCode: "WDJB-4827", verificationUriComplete: "https://agent.example.com/device?user_code=WDJB-4827",
		approval: "human" as const, clientName: "Peer", clientId: "", agentCardUrl: "", expiresIn: 600 } };
	const r = (await renderWake({ preset: "claude-code", url: "https://api.anthropic.com/v1/claude_code/routines/trig_x/fire", key: "rt" }, pe))!;
	const b = JSON.parse(r.body);
	assert.match(b.text, /WDJB-4827/);
	assert.ok(!b.text.includes("A2A_OWNER_TOKEN"), "human pairing needs no CLI or owner token");
});

test("openclaw-wake: no peer text, mode now, agentId", async () => {
	const r = (await renderWake({ preset: "openclaw-wake", url: "https://gw/hooks/wake", key: "h", agentId: "ops" }, ev))!;
	const b = JSON.parse(r.body);
	assert.equal(b.mode, "now"); assert.equal(b.agentId, "ops");
	assert.ok(!b.text.includes("Please"), "preview must not be included");
});

test("openclaw-agent: isolated, result delivered to the main chat, idempotency key", async () => {
	const r = (await renderWake({ preset: "openclaw-agent", url: "https://gw/hooks/agent", key: "h" }, ev, { requestId: "rid-1" }))!;
	const b = JSON.parse(r.body);
	assert.equal(b.sessionMode, "isolated"); assert.equal(b.deliver, true); assert.ok(!("channel" in b) && !("to" in b)); assert.equal(b.agentId, "main");
	assert.equal(b.name, "A2A inbox");
	assert.match(b.message, /^A2A endpoint:/);
	assert.equal(r.headers["idempotency-key"], "rid-1");
	assert.ok(b.message.includes("peer-a"));
});

test("hermes: HMAC V2 over '<ts>.<body>' matches node:crypto", async () => {
	const now = 1_760_000_000_000;
	const r = (await renderWake({ preset: "hermes", url: "https://h:8644/webhooks/a2a", hmacSecret: "s3cret" }, ev, { nowMs: now, requestId: "r" }))!;
	const ts = r.headers["X-Webhook-Timestamp"];
	assert.equal(ts, String(now / 1000));
	const expect = createHmac("sha256", "s3cret").update(`${ts}.${r.body}`).digest("hex");
	assert.equal(r.headers["X-Webhook-Signature-V2"], expect);
	assert.equal(r.headers["x-request-id"], "r");
	assert.equal(JSON.parse(r.body).event_type, "a2a_wake");
	assert.equal(r.headers["authorization"], undefined);
});

test("generic: custom header/prefix + template with escaping", async () => {
	const tpl = '{"text":"{{from}}: {{preview}}","ids":{{taskIdsJson}},"raw":{{payload}}}';
	const r = (await renderWake({ preset: "generic", url: "https://n8n/webhook/x", key: "abc", keyHeader: "X-Api-Key", keyPrefix: "" , bodyTemplate: tpl }, ev))!;
	assert.equal(r.headers["x-api-key"], "abc");
	const b = JSON.parse(r.body);
	assert.equal(b.text, 'peer-a: Please "do" X\nnow');
	assert.deepEqual(b.ids, ["t-1", "t-2"]);
	assert.equal(b.raw.contextId, "ctx-1");
});

test("generic: invalid template throws", () => {
	assert.throws(() => renderTemplate('{"a": {{from}} }', ev, "cli"));
});

test("every preset renders valid JSON", async () => {
	for (const p of PRESETS) {
		const r = (await renderWake({ preset: p, url: "https://x/hooks/wh_test", key: "k", hmacSecret: "s" }, ev))!;
		JSON.parse(r.body);
	}
});

test("redact masks credentials", async () => {
	const r = (await renderWake({ preset: "grok-bot", url: "https://hook/x", key: "supersecretkey" }, ev))!;
	assert.ok(!JSON.stringify(redact(r)).includes("supersecretkey"));
});

test("summary for outbound updates points at history", () => {
	assert.match(wakeSummary({ ...ev, kind: "outbound_update" }, "a2a"), /a2a history ctx-1 --from peer-a/);
});

test("generic custom key header is rendered with prefix and redacted in previews", async () => {
	const ev: WakeEvent = { contextId: "c1", taskId: "t1", taskIds: ["t1"], from: "bob", preview: "hi", kind: "inbound", publicUrl: "https://agent.example.com" };
	const req = await renderWake({ preset: "generic", url: "https://hooks.example.com/abc", key: "supersecretvalue", keyHeader: "X-Api-Key", keyPrefix: "" }, ev);
	assert.ok(req);
	assert.equal(req.headers["x-api-key"], "supersecretvalue");
	const red = redact(req);
	assert.ok(!JSON.stringify(red).includes("supersecretvalue"));
});

test("a key header the preview shows in full is not used for the key", async () => {
	const req = (await renderWake({ preset: "generic", url: "https://hooks.example.com/abc", key: "supersecretvalue", keyHeader: "Content-Type", keyPrefix: "" }, ev))!;
	assert.equal(req.headers["authorization"], "supersecretvalue");
	assert.equal(req.headers["content-type"], "application/json");
	assert.equal(redact(req).headers["authorization"], "••••");
	assert.equal(JSON.stringify(redact(req)).includes("supe"), false);
});

test("generic key header is redacted even when its name is not a secret word", async () => {
	const req = (await renderWake({ preset: "generic", url: "https://hooks.example.com/abc", key: "supersecretvalue", keyHeader: "X-Credential", keyPrefix: "" }, ev))!;
	assert.equal(req.headers["x-credential"], "supersecretvalue");
	const red = redact(req);
	assert.equal(red.headers["x-credential"], "••••");
	assert.equal(red.headers["content-type"], "application/json");
	assert.ok(!JSON.stringify(red).includes("supersecretvalue"));
});

// ---------------------------------------------------------------- Cloudflare Access service token (tunnel wakes)
const ACCESS = { accessClientId: "abc123.access", accessClientSecret: "s3cr3t-value-0123456789" };

test("Access service-token headers are added for every preset, next to the preset's own auth", async () => {
	for (const preset of PRESETS) {
		const r = (await renderWake({ preset, url: "https://wake-x.example.com/hooks/wh_test", key: "k1", hmacSecret: "h1", ...ACCESS }, ev))!;
		assert.equal(r.headers["CF-Access-Client-Id"], "abc123.access", preset);
		assert.equal(r.headers["CF-Access-Client-Secret"], "s3cr3t-value-0123456789", preset);
		if (preset === "hermes") assert.ok(r.headers["X-Webhook-Signature-V2"], "hermes keeps its HMAC");
		else if (preset === "openbot") assert.ok(r.headers["x-openbot-signature"], "openbot keeps its HMAC");
		else assert.ok(r.headers["authorization"], `${preset} keeps its bearer`);
	}
});

test("Access headers need both halves; none without them", async () => {
	const none = (await renderWake({ preset: "generic", url: "https://h.example/x" }, ev))!;
	assert.ok(!("CF-Access-Client-Id" in none.headers) && !("CF-Access-Client-Secret" in none.headers));
	assert.deepEqual(addAccessHeaders({}, { accessClientId: "only-id" }), {});
	assert.deepEqual(addAccessHeaders({}, { accessClientSecret: "only-secret" }), {});
});

test("hermes HMAC is computed over the body only, unaffected by Access headers", async () => {
	const a = (await renderWake({ preset: "hermes", url: "https://h.example/webhooks/a2a", hmacSecret: "h1" }, ev, { nowMs: 1e12, requestId: "r" }))!;
	const b = (await renderWake({ preset: "hermes", url: "https://h.example/webhooks/a2a", hmacSecret: "h1", ...ACCESS }, ev, { nowMs: 1e12, requestId: "r" }))!;
	assert.equal(a.headers["X-Webhook-Signature-V2"], b.headers["X-Webhook-Signature-V2"]);
});

test("redact masks both Access headers", async () => {
	const r = redact((await renderWake({ preset: "openclaw-wake", url: "https://wake-x.example.com/hooks/wake", key: "hooks-token", ...ACCESS }, ev))!);
	assert.equal(r.headers["CF-Access-Client-Id"], "••••");
	assert.equal(r.headers["CF-Access-Client-Secret"], "••••");
	assert.equal(r.headers["authorization"], "Bearer ••••");
	assert.ok(!JSON.stringify(r).includes("s3cr3t-value"));
});

test("cloudflareErrorHint explains tunnel / Access failures", () => {
	assert.match(cloudflareErrorHint(530, "<html>... error code: 1033 ...</html>"), /1033.*no running connector/);
	assert.match(cloudflareErrorHint(530, "<title>Error 1033</title>"), /1033/);
	assert.match(cloudflareErrorHint(530, '<script>a={event:"feedback clicked",properties:{errorCode: 1033 }}</script>'), /1033/);
	assert.match(cloudflareErrorHint(403, "Forbidden. You don't have access. cloudflareaccess.com"), /Cloudflare Access/);
	assert.equal(cloudflareErrorHint(500, "boom"), "");
 assert.equal(cloudflareErrorHint(401, "Forbidden. Access denied by receiver"), "");
 assert.match(cloudflareErrorHint(403, "", { accessHeader: true }), /Cloudflare Access/);
 assert.match(cloudflareErrorHint(401, "", { location: "https://team.cloudflareaccess.com/cdn-cgi/access/login" }), /Cloudflare Access/);
	assert.match(cloudflareErrorHint(530, "error code: 1016"), /webhook host failed to resolve/);
	assert.doesNotMatch(cloudflareErrorHint(530, "error code: 1016"), /tunnel hostname/);
	assert.match(cloudflareErrorHint(530, "error code: 1016", { tunnel: true }), /tunnel hostname has no matching DNS record/);
});


// Fixed vector independently generated with Python hashlib/hmac.
test("openbot: envelope and signature cover the exact body and delivery ID", async () => {
	assert.ok(PRESETS.includes("openbot"));
	const req = (await renderWake({ preset: "openbot", url: "https://hooks.example.com/a2a", hmacSecret: "openbot-test-secret", key: "unused-key" }, ev,
		{ nowMs: 1760000000000, requestId: "delivery-1" }))!;
	assert.deepEqual(JSON.parse(req.body), { type: "a2a_wake", occurredAt: "2025-10-09T08:53:20.000Z", data: wakePayload(ev, "npx -y a2a-exposed@latest") });
	assert.equal(req.headers["x-openbot-timestamp"], "1760000000");
	assert.equal(req.headers["x-openbot-delivery-id"], "delivery-1");
	assert.equal(req.headers["x-openbot-signature"], "sha256=8d28056bd4d5f700fd49865a0cc240bd769462d6e75aac4aa15fc7051c3ecc26");
	assert.equal(req.headers["authorization"], undefined);
	assert.equal(req.headers["X-Webhook-Signature-V2"], undefined);
	const preview = redact(req);
	assert.equal(preview.headers["x-openbot-delivery-id"], "delivery-1");
	assert.equal(preview.headers["x-openbot-timestamp"], "1760000000");
	assert.equal(preview.headers["x-openbot-signature"], "••••");
	assert.ok(!JSON.stringify(preview).includes("openbot-test-secret"));
	const unicode = (await renderWake({ preset: "openbot", url: req.url, hmacSecret: "s" }, { ...ev, preview: '雪 "quoted"\ntext' },
		{ nowMs: 1760000000000, requestId: "delivery-2" }))!;
	assert.equal(unicode.headers["x-openbot-signature"], "sha256=" + createHmac("sha256", "s").update(`1760000000.delivery-2.${unicode.body}`).digest("hex"));
});

test("OpenBot refuses unsigned requests; a webhook key or Access credentials cannot replace signing", async () => {
	for (const hmacSecret of [undefined, "", "   "]) {
		await assert.rejects(renderWake({ preset: "openbot", url: "https://hooks.example.com/wake", key: "wrong-auth", ...ACCESS, hmacSecret }, ev), /OpenBot requires WAKE_HMAC_SECRET/);
	}
	assert.equal(await renderWake({ preset: "openbot" }, ev), null);
});

test("OpenBot assigns a fresh delivery ID to every rendered attempt", async () => {
	const cfg = { preset: "openbot", url: "https://hooks.example.com/wake", hmacSecret: "dummy" };
	const first = (await renderWake(cfg, ev))!;
	const second = (await renderWake(cfg, ev))!;
	assert.notEqual(first.headers["x-openbot-delivery-id"], second.headers["x-openbot-delivery-id"]);
});


test("mausbot: Bearer JSON, bounded peer preview, stable delivery identity and masked credentials", async () => {
	const cfg = { preset: "mausbot", url: "https://hooks.example.com/hooks/wh_example", key: "dummy-mausbot-secret" };
	const event = { ...ev, preview: '雪 "quoted"\n'.repeat(100), deliveryId: "wake-1" };
	const first = (await renderWake(cfg, event, { requestId: "attempt-1" }))!;
	const retry = (await renderWake(cfg, event, { requestId: "attempt-2" }))!;
	assert.equal(first.headers.authorization, "Bearer dummy-mausbot-secret");
	assert.equal(first.headers["content-type"], "application/json");
	assert.equal(first.headers["idempotency-key"], "t-2:wake-1");
	assert.equal(retry.headers["idempotency-key"], first.headers["idempotency-key"]);
	assert.deepEqual(JSON.parse(first.body), wakePayload(event, "npx -y a2a-exposed@latest"));
	assert.equal(JSON.parse(first.body).preview.length, 300);
	assert.equal(JSON.parse(first.body).deliveryId, undefined);
	assert.equal(redact(first).headers.authorization, "Bearer ••••");
	assert.ok(!JSON.stringify(redact(first)).includes(cfg.key));
	const update = (await renderWake(cfg, { ...event, kind: "outbound_update", deliveryId: "wake-2" }))!;
	assert.notEqual(update.headers["idempotency-key"], first.headers["idempotency-key"]);
	assert.match(JSON.parse(update.body).hint, /history ctx-1 --from peer-a/);
	const test1 = (await renderWake(cfg, { ...ev, kind: "test", taskId: "none" }))!;
	const test2 = (await renderWake(cfg, { ...ev, kind: "test", taskId: "none" }))!;
	assert.notEqual(test1.headers["idempotency-key"], test2.headers["idempotency-key"], "verification test must not suppress the enabled test");
});

test("mausbot: rejects unsafe URLs, capability credentials and missing Bearer auth without echoing input", async () => {
	for (const url of ["http://example.com/hooks/wh_test", "https://user:secret@example.com/hooks/wh_test", "https://example.com/hooks/wh_test/capability-secret", "https://example.com/hooks/wh_test?secret=dummy", "https://example.com/hooks/wh_test#dummy", "not-a-url", "https://example.com/api"]) {
		await assert.rejects(renderWake({ preset: "mausbot", url, key: "dummy" }, ev), error => error instanceof Error && /MausBot requires an HTTPS/.test(error.message) && !error.message.includes(url));
	}
	for (const key of [undefined, "", "   ", "line\nbreak"]) {
		await assert.rejects(renderWake({ preset: "mausbot", url: "https://example.com/hooks/wh_test", key, hmacSecret: "cannot-replace-bearer" }, ev), /MausBot requires WAKE_WEBHOOK_KEY/);
	}
	assert.equal(await renderWake({ preset: "mausbot" }, ev), null);
});

test("a merged text wake names every task id, bounded", () => {
	const merged = { ...ev, kind: "inbound", taskIds: ["t-1", "t-2", "t-3"], taskId: "t-3" };
	for (const withPreview of [true, false]) {
		const head = wakeSummary(merged, "a2a", withPreview).split("\n")[0];
		assert.match(head, /^A2A endpoint: 3 new messages from peer ".*" \(context .*, tasks t-1, t-2, t-3\)\.$/);
	}
	assert.match(wakeSummary({ ...ev, kind: "inbound", taskIds: ["t-9"], taskId: "t-9" }, "a2a").split("\n")[0], /, task t-9\)\.$/);
	const many = Array.from({ length: 25 }, (_, i) => `t-${i}`);
	const head = wakeSummary({ ...ev, kind: "inbound", taskIds: many, taskId: "t-24" }, "a2a").split("\n")[0];
	assert.match(head, /tasks t-0, .*, t-19 and 5 more\)\.$/);
	assert.equal(head.includes("t-20"), false);
});

test("all standard wake renderers carry actionable batch references without internal generations", async () => {
 const batch = {...ev, batched:[{peer:'peer-b',context_id:'ctx-b',task_id:'task-b',kind:'outbound_update',generation:'private-generation'}]};
 for(const preset of PRESETS) {
  const req=await renderWake({preset,url:preset==='mausbot'?'https://hook.example/hooks/wh_test':'https://hook.example/wake',key:'dummy-key',hmacSecret:'dummy-signing'},batch);
  assert.ok(req,preset);
  const body=JSON.parse(req.body);
  const text=JSON.stringify(body);
  assert.match(text,/ctx-b/,preset);assert.match(text,/peer-b/,preset);assert.doesNotMatch(text,/private-generation/,preset);
  if(['claude-code','openclaw-wake','openclaw-agent'].includes(preset)) assert.match(text,/history ctx-b --from peer-b/,preset);
  else {const data=body.data||body;assert.equal(data.batched[0].kind,'outbound_update');assert.match(data.hint,/ inbox$/);}
 }
});

test("the signed wake attributes trust to the trigger and each mixed batch item", async () => {
	const signingSecret = "fixture-signing-secret";
	const owned = { ...ev, peerTrust: "owned", peerIncarnation: "prv1_owned", intent: "handoff" } satisfies WakeEvent;
	const batch = {
		...owned,
		batched: [
			{ peer: "peer-a", context_id: "ctx-a", task_id: "task-a", kind: "inbound", peerTrust: "trusted", peerIncarnation: "prv1_trusted", intent: "status" },
			{ peer: "client", context_id: "ctx-b", task_id: "task-b", kind: "inbound", peerTrust: "untrusted", peerIncarnation: "prv1_untrusted" },
			{ peer: "legacy", context_id: "ctx-c", task_id: "task-c", kind: "inbound" },
		],
	} satisfies WakeEvent;
	const wake = await renderWake(
		{ preset: "openbot", url: "https://hooks.example.com/a2a", hmacSecret: signingSecret },
		batch, { nowMs: 1760000000000, requestId: "delivery" },
	);
	assert.ok(wake);
	const { data } = JSON.parse(wake.body);
	assert.equal(data.peerTrust, undefined);
	assert.equal(data.peerIncarnation, undefined);
	assert.equal(data.intent, undefined);
	assert.deepEqual(data.trigger, {
		peer: owned.from, contextId: owned.contextId, taskId: owned.taskId, taskIds: owned.taskIds, kind: owned.kind,
		peerTrust: "owned", peerIncarnation: "prv1_owned", intent: "handoff",
	});
	assert.deepEqual(data.batched.map((item: { peerTrust?: string; peerIncarnation?: string }) => [item.peerTrust, item.peerIncarnation]), [
		["trusted", "prv1_trusted"], ["untrusted", "prv1_untrusted"], [undefined, undefined],
	]);
	assert.deepEqual(data.batched.map((item: { intent?: string }) => item.intent), ["status", undefined, undefined]);
	const signature = `sha256=${createHmac("sha256", signingSecret).update(`1760000000.delivery.${wake.body}`).digest("hex")}`;
	assert.equal(wake.headers["x-openbot-signature"], signature);
	assert.equal(wakePayload(owned, "a2a").peerTrust, "owned");
	assert.equal(wakePayload({ ...owned, peerIncarnation: undefined }, "a2a").peerTrust, undefined);
});
