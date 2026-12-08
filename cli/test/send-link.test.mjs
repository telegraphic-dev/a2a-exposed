import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("../bin/a2a-exposed.mjs", import.meta.url));
const stub = fileURLToPath(new URL("./fetch-stub.mjs", import.meta.url));
const peer = "https://peer.example.com";
const card = peer + "/.well-known/agent-card.json";
const rpc = peer + "/rpc";
const link = "https://example.invalid/draft.pdf";
function fixture(t, version = "1.0") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-link-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const log = path.join(dir, "requests");
	const routes = path.join(dir, "routes.json");
	const peers = path.join(dir, "peers.json");
	fs.writeFileSync(peers, JSON.stringify({ paired: { url: peer } }));
	fs.writeFileSync(routes, JSON.stringify({
		[card]: { status: 200, body: version === "1.0"
			? { supportedInterfaces: [{ protocolBinding: "JSONRPC", protocolVersion: version, url: rpc }] }
			: { url: rpc } },
		[rpc]: { status: 200, body: { jsonrpc: "2.0", result: { id: "t1", status: { state: "submitted" } } } },
	}));
	function run(args, input = "") {
		fs.writeFileSync(log, "");
		const result = spawnSync(process.execPath, ["--import", stub, bin, "send", "--to", "paired", ...args], {
			env: { PATH: process.env.PATH, A2A_CONFIG_DIR: dir, A2A_NO_UPDATE_CHECK: "1", A2A_TEST_FETCH_ROUTES: routes, A2A_TEST_FETCH_LOG: log },
			input, encoding: "utf8",
		});
		const requests = fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map(JSON.parse);
		return { ...result, requests };
	}
	return { dir, peers, run };
}

for (const version of ["1.0", "0.3"]) {
	test(version + " ordinary send appends only the supplied reference", t => {
		const { run } = fixture(t, version);
		const original = link.replace("https:", "HTTPS:") + "?page=%2f#p1";
		for (const args of [[], ["--link", original]]) {
			const result = run(args, "Review");
			assert.equal(result.status, 0, result.stderr);
			assert.deepEqual(result.requests.map(r => r.url), [card, rpc]);
			const text = version === "1.0" ? { text: "Review" } : { kind: "text", text: "Review" };
			const file = version === "1.0" ? { url: original } : { kind: "file", file: { uri: original } };
			assert.deepEqual(JSON.parse(result.requests[1].body).params.message.parts, args.length ? [text, file] : [text]);
		}
	});
}

test("invalid, recovery and encrypted link sends reject before transport", t => {
	const { dir, peers, run } = fixture(t);
	function rejects(args, reason) {
		const result = run(args);
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, reason);
		assert.deepEqual(result.requests, []);
	}
	for (const value of ["", "draft.pdf", "http://example.invalid", "https:///draft.pdf", "https://example.invalid/a b", "https://user@example.invalid/file"]) {
		rejects(["--link", value, "--text", "Review"], /absolute HTTPS/);
	}
	rejects(["--link", link, "--link=" + link], /exactly once/);
	rejects(["--link", link], /accompanying text/);
	rejects(["--link", link, "--recover", "m1"], /encrypted and recovery/);
	rejects(["--to", "https://unconfigured.example.com", "--link", link, "--text", "Review"], /configured ordinary peer/);
	fs.writeFileSync(peers, JSON.stringify({ paired: { url: peer, sealed: { policy: "required" } } }));
	rejects(["--link", link, "--text", "Review"], /encrypted and recovery/);
	fs.writeFileSync(peers, JSON.stringify({ paired: { url: peer } }));
	fs.mkdirSync(path.join(dir, "encryption"));
	fs.writeFileSync(path.join(dir, "encryption", "state.sqlite"), "");
	rejects(["--link", link, "--text", "Review"], /encrypted and recovery/);
});
