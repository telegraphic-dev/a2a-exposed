import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const URL_ = "http://127.0.0.1:8655/";
const until = async (check) => { for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 20)); assert.ok(check()); };

test("the Pi extension wakes the open window only for the saved key and never forwards the body", async (t) => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wake-")), before = process.env.HOME, key = "k".repeat(64);
	t.after(() => { process.env.HOME = before; fs.rmSync(home, { recursive: true, force: true }); });
	process.env.HOME = home;
	const { default: extension } = await import("../skills/a2a-exposed-setup/assets/string-phone-wake.ts");
	const open = (mode) => {
		const on = {}, sent = [], status = [];
		extension({ on: (name, fn) => { on[name] = fn; }, sendUserMessage: (...args) => sent.push(args) });
		on.session_start({}, { mode, ui: { setStatus: (...args) => status.push(args) } });
		return { sent, status, close: () => on.session_shutdown() };
	};
	const post = (token) => fetch(URL_, { method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {}, body: "PEER TEXT" }).then((r) => r.status);

	open("tui").close();
	await assert.rejects(post(key), "without a key file nothing listens");
	fs.mkdirSync(path.join(home, ".config", "a2a-exposed"), { recursive: true });
	fs.writeFileSync(path.join(home, ".config", "a2a-exposed", "pi-wake.key"), key + "\n");
	open("print").close();
	await assert.rejects(post(key), "a one-shot run does not listen");

	const pi = open("tui");
	t.after(() => pi.close());
	await until(() => pi.status.length);
	assert.equal(await post(), 401);
	assert.equal(await post("x".repeat(64)), 401);
	assert.equal((await fetch(URL_, { headers: { authorization: `Bearer ${key}` } })).status, 401);
	assert.equal(pi.sent.length, 0);
	assert.equal(await post(key), 202);
	assert.equal(pi.sent.length, 1);
	assert.match(pi.sent[0][0], /^A2A wake\. Use the a2a-exposed skill/);
	assert.doesNotMatch(pi.sent[0][0], /PEER TEXT/);
	assert.deepEqual(pi.sent[0][1], { deliverAs: "followUp" });
	pi.close();
	await assert.rejects(post(key), "a closed window stops listening");
});
