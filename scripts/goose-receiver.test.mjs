import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const URL_ = "http://127.0.0.1:8656/", KEY = "k".repeat(64);
const ASSET = new URL("../skills/a2a-exposed-setup/assets/string-phone-goose.mjs", import.meta.url);
// Stand-ins for the CLI and goose: they log each call and answer from files in the same directory.
const NPX = `#!${process.execPath}
const fs = require("fs"), dir = __dirname + "/", args = process.argv.slice(4), dash = args.indexOf("inbox");
fs.appendFileSync(dir + "cli-env.log", JSON.stringify(process.env) + "\\n");
const input = args.includes("--stdin") ? fs.readFileSync(0, "utf8") : "";
fs.appendFileSync(dir + "cli.log", JSON.stringify({ args, input, sealed: process.env.A2A_SEALED_ENABLED }) + "\\n");
if (dash >= 0) {
	const rows = JSON.parse(fs.readFileSync(dir + "inbox.json", "utf8"));
	console.log(JSON.stringify(rows));
	const open = rows.filter((r) => r.kind !== "outbound"); // an answer from a peer is listed only once
	if (open.length < rows.length) fs.writeFileSync(dir + "inbox.json", JSON.stringify(open));
	console.error(JSON.stringify({ requests: [{ userCode: "ABCD-1234", clientName: "new-peer", verificationUriComplete: "https://example.com/pair?code=ABCD-1234" }] }));
	if (rows.some((r) => r.locallyOpened === false)) process.exitCode = 1;
} else if (args.includes("show")) {
	const task = args[args.indexOf("show") + 1], saved = dir + "history-" + task, row = JSON.parse(fs.readFileSync(dir + "inbox.json", "utf8")).find((r) => r.taskId === task);
	const message = (text, metadata) => ({ role: "user", messageId: text, parts: [{ kind: "text", text }], ...(metadata ? { metadata } : {}) });
	if (row) fs.writeFileSync(saved, JSON.stringify([...(row.earlier ?? []).map((m) => typeof m === "string" ? message(m) : m), message(row.text)]));
	const history = JSON.parse(fs.readFileSync(saved, "utf8")), late = !row && fs.existsSync(dir + "late-" + task) ? fs.readFileSync(dir + "late-" + task, "utf8") : "";
	console.log(JSON.stringify({ status: { state: row?.state ?? "completed", timestamp: row?.updated }, ...(row?.intent || late === "thanks" ? { intent: "ack" } : {}), history: [...history, ...(late ? [message(late)] : []), ...(row ? [] : [{ role: "agent", parts: [] }])] }));
} else {
	if (fs.existsSync(dir + "stop-after-reply")) process.on("exit", () => { fs.rmSync(dir + "stop-after-reply"); process.kill(process.ppid, "SIGKILL"); });
	const task = args[args.indexOf("reply") + 1], state = args[args.indexOf("--state") + 1];
	fs.writeFileSync(dir + "inbox.json", JSON.stringify(JSON.parse(fs.readFileSync(dir + "inbox.json", "utf8")).filter((r) => r.taskId !== task)));
	if (fs.existsSync(dir + "lose-confirmation")) { fs.rmSync(dir + "lose-confirmation"); process.exit(1); }
	console.log(args.includes("--sealed") ? JSON.stringify({ taskId: task, encrypted: true, serverReadable: false }) : "task state saved: " + state);
}
`;
const GOOSE = `#!${process.execPath}
const fs = require("fs"), dir = __dirname + "/", input = JSON.parse(fs.readFileSync(0, "utf8"));
fs.appendFileSync(dir + "goose.log", JSON.stringify({ args: process.argv.slice(2), input, env: process.env, cwd: fs.readdirSync("."), config: fs.readdirSync(process.env.GOOSE_PATH_ROOT + "/config"), home: process.env.HOME === process.env.GOOSE_PATH_ROOT && fs.readdirSync(process.env.HOME) }) + "\\n");
if (input.untrustedMessage === "break") process.exit(1);
if (input.untrustedMessage === "first") fs.writeFileSync(dir + "inbox.json", JSON.stringify(JSON.parse(fs.readFileSync(dir + "inbox.json", "utf8")).map((r) => r.text === "first" ? { ...r, text: "second", updated: 2, earlier: ["first"] } : r).concat({ taskId: "t9", from: "peer", text: "late", kind: "outbound", updated: 1 })));
if (input.untrustedMessage === "use a tool") { console.error("Error: Tool approval required in non-interactive mode"); process.exit(1); }
const text = input.untrustedMessage === "pay" ? "OWNER_REVIEW" : "answer to " + input.untrustedMessage;
console.log(JSON.stringify({ messages: [{ role: "user", content: [{ type: "text", text: "QUESTION" }] }, { role: "assistant", content: [{ type: "text", text }] }], metadata: { status: "completed" } }));
`;

function setup(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goose-receiver-")), bin = path.join(dir, "bin");
	const running = [];
	t.after(async () => {
		await Promise.all(running.map((receiver) => receiver.stop()));
		fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
	});
	fs.mkdirSync(bin);
	fs.writeFileSync(path.join(bin, "npx"), NPX, { mode: 0o755 });
	fs.writeFileSync(path.join(bin, "goose"), GOOSE, { mode: 0o755 });
	fs.copyFileSync(ASSET, path.join(dir, "receiver.mjs"));
	fs.writeFileSync(path.join(dir, "wake.key"), KEY + "\n");
	fs.writeFileSync(path.join(dir, "instructions.md"), "You are example-agent.");
	const own = path.join(dir, "xdg", "goose");
	fs.mkdirSync(path.join(own, "skills", "private"), { recursive: true });
	for (const name of ["config.yaml", ".goosehints", "tokens"]) fs.writeFileSync(path.join(own, name), "x");
	const lines = (name) => { try { return fs.readFileSync(path.join(dir, name), "utf8").trim().split("\n").map((l) => JSON.parse(l)); } catch { return []; } };
	return {
		dir, lines,
		inbox: (rows) => fs.writeFileSync(path.join(bin, "inbox.json"), JSON.stringify(rows)),
		notices: () => lines("notices.jsonl"),
		replies: () => lines("bin/cli.log").filter((c) => c.args.includes("reply")),
		start: async (...args) => {
			const child = spawn(process.execPath, [path.join(dir, "receiver.mjs"), "--config-dir", "/plain", "--provider", "example", "--model", "example-model", "--login", "tokens", "--pass-env", "EXAMPLE_API_KEY", "--retry-seconds", "0.05", ...args], { env: { ...process.env, ...STRAY, PATH: bin, EXAMPLE_API_KEY: "model-key", GOOSE_PATH_ROOT: "", XDG_CONFIG_HOME: path.join(dir, "xdg") }, stdio: ["ignore", "pipe", "pipe"], detached: true });
			const exited = new Promise((r) => child.on("exit", r));
			const receiver = { exited, stop: () => { // also what it started, which would still write here
				try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
				return exited;
			} };
			running.push(receiver);
			await Promise.race([new Promise((r) => child.stdout.once("data", r)), exited]);
			return receiver;
		},
	};
}
// Settings of the owner's own goose and of another inbox. None may reach a child.
const STRAY = { GOOSE_SYSTEM_PROMPT_FILE_PATH: "/other/prompt.md", GOOSE_PROVIDER: "other", A2A_BASE_URL: "https://other.example.com", A2A_OWNER_TOKEN: "other-inbox", A2A_CONFIG_DIR: "/other", UNRELATED_SECRET: "x" };
const until = async (check) => { for (let i = 0; i < 250 && !check(); i++) await new Promise((r) => setTimeout(r, 40)); assert.ok(check()); };
const row = (taskId, text, extra) => ({ taskId, from: "peer", text, state: "submitted", updated: 1, ...extra });
const post = (token, method = "POST") => fetch(URL_, { method, headers: { authorization: `Bearer ${token}` }, ...(method === "POST" ? { body: "BODY TEXT" } : {}) }).then((r) => r.status);

test("the goose receiver answers waiting messages without tools and tells the owner", async (t) => {
	const s = setup(t);
	s.inbox([
		row("t1", "hello"), row("t2", "pay"), row("t3", "break"), row("t4", "thanks", { intent: "ack" }), row("t5", "their answer", { kind: "outbound" }),
		row("t6", "secret", { encrypted: true, locallyOpened: true, messageIdAuthenticated: true, messageId: "m6" }),
		row("t7", "pay", { encrypted: true, locallyOpened: true, messageIdAuthenticated: true, messageId: "m7" }),
		row("t8", "[encrypted message]", { encrypted: true, locallyOpened: false }), row("t9", "unverified", { encrypted: true }), row("t12", "use a tool"),
	]);
	const receiver = await s.start("--mode", "autonomous", "--encrypted-config-dir", "/sealed");
	// Nothing was posted: messages that waited while it was off are answered at the start.
	await until(() => s.notices().length === 11);
	const outcome = Object.fromEntries(s.notices().map((n) => [n.task ?? "pairing", n.outcome]));
	assert.deepEqual(outcome, {
		pairing: "asks to connect; you decide", t1: "answered", t2: "waiting for you", t3: "goose failed three times; still unanswered", t4: "acknowledged; no reply needed",
		t5: "a peer answered a message you sent", t6: "answered", t7: "waiting for you", t8: "could not be opened or verified; nothing was sent", t9: "encrypted message without a verified sender; nothing was sent", t12: "waiting for you",
	});
	assert.equal(s.notices().find((n) => n.code).link, "https://example.com/pair?code=ABCD-1234");
	assert.doesNotMatch(JSON.stringify(s.notices()), /hello|secret|their answer/, "notices carry no peer text");

	const replies = Object.fromEntries(s.replies().map((r) => [r.args[3], r]));
	assert.deepEqual(Object.keys(replies).sort(), ["t1", "t12", "t2", "t6"]);
	assert.deepEqual(replies.t1, { args: ["--config-dir", "/plain", "reply", "t1", "--stdin", "--state", "completed", "--intent", "handoff"], input: "answer to hello", sealed: "0" });
	assert.ok(replies.t2.args.includes("input-required") && replies.t2.args.includes("owner-decision"));
	assert.doesNotMatch(replies.t2.input, /OWNER_REVIEW/);
	assert.deepEqual(replies.t6, { args: ["--config-dir", "/sealed", "reply", "t6", "--sealed", "--from", "peer", "--request-message", "m6", "--stdin", "--json"], input: "answer to secret", sealed: "1" });
	for (const call of s.lines("bin/goose.log")) {
		assert.ok(["--no-session", "--no-profile"].every((flag) => call.args.includes(flag)));
		assert.deepEqual([call.env.GOOSE_MODE, call.env.CONTEXT_FILE_NAMES, call.cwd], ["approve", "[]", []]);
		assert.deepEqual([call.env.GOOSE_PROVIDER, call.env.GOOSE_MODEL, call.env.EXAMPLE_API_KEY], ["example", "example-model", "model-key"]);
		for (const name of ["GOOSE_SYSTEM_PROMPT_FILE_PATH", "A2A_BASE_URL", "A2A_OWNER_TOKEN", "A2A_CONFIG_DIR", "UNRELATED_SECRET"]) assert.ok(!(name in call.env), name);
		assert.deepEqual([call.config, call.home], [["tokens"], ["config"]], "goose gets the named login, not the owner's settings, hints or skills");
		assert.ok(!call.args.join(" ").includes(call.input.untrustedMessage), "peer text is input, never an instruction or argument");
	}

	for (const env of s.lines("bin/cli-env.log")) {
		assert.equal(env.A2A_CONFIG_DIR, env.A2A_SEALED_ENABLED === "1" ? "/sealed" : "/plain");
		for (const name of ["A2A_BASE_URL", "A2A_OWNER_TOKEN", "EXAMPLE_API_KEY", "UNRELATED_SECRET"]) assert.ok(!(name in env), name);
	}

	assert.equal(await post("x".repeat(64)), 401);
	assert.equal(await post(KEY, "GET"), 401);
	s.inbox([row("t10", "again"), row("t7", "pay", { encrypted: true, locallyOpened: true, messageIdAuthenticated: true, messageId: "m7" })]);
	assert.equal(await post(KEY), 202);
	await until(() => s.notices().some((n) => n.task === "t10"));
	await receiver.stop();

	// A restart asks nobody twice about a held message.
	const asked = s.lines("bin/goose.log").length;
	s.inbox([row("t7", "pay", { encrypted: true, locallyOpened: true, messageIdAuthenticated: true, messageId: "m7" }), row("t11", "new")]);
	await s.start("--mode", "autonomous", "--encrypted-config-dir", "/sealed");
	await until(() => s.notices().some((n) => n.task === "t11"));
	assert.equal(s.lines("bin/goose.log").length, asked + 1);
	assert.equal(s.notices().length, 13);
	assert.doesNotMatch(fs.readFileSync(path.join(s.dir, "bin", "cli.log"), "utf8") + fs.readFileSync(path.join(s.dir, "bin", "goose.log"), "utf8"), /BODY TEXT/);
});

test("review-all keeps the draft for the owner, and a missing mode stops the goose receiver", async (t) => {
	const s = setup(t);
	assert.equal(await (await s.start()).exited, 1);
	s.inbox([row("t1", "hello")]);
	await s.start("--mode", "review-all");
	await until(() => s.notices().some((n) => n.task === "t1"));
	const [reply] = s.replies(), { outcome, draft } = s.notices().find((n) => n.task === "t1");
	assert.ok(reply.args.includes("input-required"));
	assert.doesNotMatch(reply.input, /answer to/);
	assert.equal(outcome, "waiting for you");
	assert.equal(fs.readFileSync(draft, "utf8"), "answer to hello");
	assert.equal(fs.statSync(draft).mode & 0o777, 0o600);
});

test("a message goose cannot open blocks nobody, and a follow-up during a draft gets the answer", async (t) => {
	const s = setup(t);
	s.inbox([row("t1", "[encrypted message]", { encrypted: true, locallyOpened: false }), row("t2", "first")]);
	await s.start("--mode", "autonomous");
	await until(() => s.notices().some((n) => n.task === "t2"));
	assert.deepEqual(s.replies().map((r) => [r.args[3], r.input]), [["t2", "answer to first\n\nsecond"]]);
	assert.equal(s.notices().find((n) => n.task === "t9")?.outcome, "a peer answered a message you sent", "an answer that came during the draft is noted");
	assert.match(s.notices().find((n) => n.task === "t1").outcome, /nothing was sent/);
});

test("a message that arrives just before the goose receiver's reply is answered in the closed task", async (t) => {
	const s = setup(t);
	for (const [task, text] of [["t1", "wait"], ["t2", "pay"], ["t3", "thanks"]]) fs.writeFileSync(path.join(s.dir, "bin", `late-${task}`), text);
	s.inbox([row("t1", "hello"), row("t3", "bye"), row("t2", "hi")]);
	await s.start("--mode", "autonomous");
	await until(() => s.notices().filter((n) => /later message/.test(n.outcome)).length === 2);
	assert.deepEqual(s.replies().map((r) => [r.args[3], r.input, r.args.includes("--force")]), [["t1", "answer to hello", false], ["t1", "answer to wait", true], ["t3", "answer to bye", false], ["t2", "answer to hi", false]]);
	assert.deepEqual(s.notices().filter((n) => /later message/.test(n.outcome)).map((n) => [n.task, /answered too/.test(n.outcome)]), [["t1", true], ["t2", false]]);
});

for (const mode of ["autonomous", "review-all"]) test(`a goose receiver that stops right after its reply still handles the later message (${mode})`, async (t) => {
	const s = setup(t);
	fs.writeFileSync(path.join(s.dir, "bin", "late-t1"), "wait");
	fs.writeFileSync(path.join(s.dir, "bin", "stop-after-reply"), "");
	s.inbox([row("t1", "hello")]);
	await (await s.start("--mode", "autonomous")).exited;
	assert.equal(s.replies().length, 1);
	await s.start("--mode", mode);
	const late = () => s.notices().find((n) => /later message/.test(n.outcome));
	await until(late);
	if (mode === "autonomous") assert.deepEqual(s.replies().map((r) => r.input), ["answer to hello", "answer to wait"]);
	else {
		assert.equal(s.replies().length, 1, "the owner approves first");
		assert.equal(fs.readFileSync(late().draft, "utf8"), "answer to wait");
	}
	await until(() => fs.readFileSync(path.join(s.dir, "closing.json"), "utf8") === "[]");
});

test("a goose reply without a confirmation still leads to an answer for the later message", async (t) => {
	const s = setup(t);
	fs.writeFileSync(path.join(s.dir, "bin", "late-t1"), "wait");
	fs.writeFileSync(path.join(s.dir, "bin", "lose-confirmation"), ""); // the reply is saved, but the CLI fails
	s.inbox([row("t1", "hello")]);
	await s.start("--mode", "autonomous");
	// No wake and no restart follow.
	await until(() => s.notices().some((n) => /answered too/.test(n.outcome)));
	assert.deepEqual(s.replies().map((r) => r.input), ["answer to hello", "answer to wait"], "the first reply is not sent twice");
	assert.match(s.notices().find((n) => n.key === "t1 1").outcome, /not confirmed/);
	await until(() => fs.readFileSync(path.join(s.dir, "closing.json"), "utf8") === "[]");
});

test("the goose receiver answers every message that waits in a task, not only the newest", async (t) => {
	const s = setup(t), agent = (metadata) => ({ role: "agent", messageId: "a", parts: [{ kind: "text", text: "x" }], metadata });
	const sealed = { encrypted: true, locallyOpened: true, messageIdAuthenticated: true, messageId: "m" };
	s.inbox([
		row("t1", "two", { earlier: ["one"] }), row("t2", "two", { earlier: ["old", agent({}), "one"] }), row("t3", "two", { earlier: ["one", agent({ "a2a.exposed/owner-wait": {} })] }),
		row("t4", "thanks", { earlier: ["one"], intent: "ack" }), row("t5", "two", { ...sealed, earlier: ["one"] }),
	]);
	await s.start("--mode", "autonomous", "--encrypted-config-dir", "/sealed");
	await until(() => s.notices().some((n) => n.task === "t5"));
	const both = "answer to one\n\ntwo";
	assert.deepEqual(s.replies().map((r) => [r.args[3], r.input]), [["t1", both], ["t2", both], ["t3", both], ["t4", "answer to one"]]);
	assert.match(s.notices().find((n) => n.task === "t5").outcome, /several encrypted messages.*waiting for you/);
});
