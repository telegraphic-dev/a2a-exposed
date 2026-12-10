// Every a2a-exposed flag named in skills/ must appear in --help.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEPLOY_FLAGS } from "../lib/deploy.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(here, "..", "bin", "a2a-exposed.mjs");
const repo = path.resolve(here, "../..");

function walk(dir, out = []) {
	for (const name of fs.readdirSync(dir)) {
		const p = path.join(dir, name);
		if (fs.statSync(p).isDirectory()) walk(p, out);
		else if (name.endsWith(".md")) out.push(p);
	}
	return out;
}

function flagsIn(text) {
	return [...text.matchAll(/(?:^|[\s\[,`"'(])--([a-z][a-z0-9-]*)/g)].map((m) => m[1]);
}

function parserFlags() {
	const known = new Set(DEPLOY_FLAGS);
	const sources = [
		fs.readFileSync(path.join(here, "../lib/main.mjs"), "utf8"),
		fs.readFileSync(BIN, "utf8"),
	];
	for (const src of sources) {
		for (const m of src.matchAll(/--([a-z][a-z0-9-]*)/g)) known.add(m[1]);
		// Option keys in the parseArgs spec. Skip `case "command":`.
		for (const m of src.matchAll(/(?<!case )["']([a-z][a-z0-9-]*)["']\s*:/g)) known.add(m[1]);
	}
	known.add("help");
	known.add("version");
	return known;
}

test("every a2a-exposed flag named in skills/ is in --help", () => {
	const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(A2A_|WAKE_|CF_|CLOUDFLARE_)/.test(k)));
	env.A2A_NO_UPDATE_CHECK = "1";
	env.A2A_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-help-flags-"));
	const help = spawnSync(process.execPath, [BIN, "--help"], { env, encoding: "utf8" });
	fs.rmSync(env.A2A_CONFIG_DIR, { recursive: true, force: true });
	assert.equal(help.status, 0, help.stderr);
	assert.match(help.stdout, /The CLI requires Node 22\.18\+/);
	assert.ok(help.stdout.includes("Self-hosted Worker setup\nThe bundled cf@1.0.0 toolchain requires Node ^22.23.0 || ^24.22.0 || ^26.12.0."));
	assert.ok(help.stdout.includes("mise exec node@22.23.0 -- npx -y a2a-exposed@latest ..."));
	const helpFlags = new Set(flagsIn(help.stdout));
	const accepted = parserFlags();
	// cloudflared uses --token-file; it is not a public CLI flag.
	accepted.delete("token-file");
	const skillText = walk(path.join(repo, "skills")).map((p) => fs.readFileSync(p, "utf8")).join("\n");
	const missing = [...new Set(flagsIn(skillText))].filter((f) => accepted.has(f) && !helpFlags.has(f)).sort();
	assert.deepEqual(missing, [], `skills name flags missing from --help: ${missing.join(", ")}`);
	assert.ok(helpFlags.has("rotate-owner-token"));
	assert.ok(helpFlags.has("skip-install"));
	assert.doesNotMatch(help.stdout, /hosted link (?:create|finish)|CONTROL_URL|CONTROL_TOKEN/);
	assert.match(help.stdout, /claude mcp add --transport http a2a-exposed/);
	const hostedWake = help.stdout.split("  wake preview|test|set --agent")[1].split("  wake prepare --agent")[0];
	assert.doesNotMatch(hostedWake, /--access-client-(?:id|secret)/);
	assert.match(hostedWake, /hosted capabilities --json.*human.*dashboard.*Import your existing tunnel or Create secure link/s);
	const upstream = help.stdout.split("  hosted upstream preview|set|clear|verify")[1].split("  hosted create")[0];
	assert.match(upstream, /--access-client-id-file.*--access-client-id-env/s);
	assert.match(upstream, /--access-client-secret-file.*--access-client-secret-env/s);

});

test("peers help describes the selected operation before accessing a profile", (t) => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-peers-help-"));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	const env = { HOME: home, USERPROFILE: home, A2A_CONFIG_DIR: path.join(home, "profile") };
	for (const [args, expected] of [
		[["--help"], "peers <command> [options]"],
		[["list", "-h"], "peers list [--json | --receiver-label]"],
		[["add", "--token-stdin", "--help"], "peers add <alias> <url>"],
		[["rm", "--help"], "peers rm <alias>"],
		[["sync", "--help"], "peers sync [alias...]"],
		[["unsync", "--help"], "peers unsync <alias>..."],
	]) {
		const result = spawnSync(process.execPath, [BIN, "peers", ...args], { env, encoding: "utf8", timeout: 5000 });
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stderr, "");
		assert.ok(result.stdout.startsWith("Usage: npx -y a2a-exposed@latest " + expected));
		if (args.length === 1) assert.match(result.stdout, /peers unsync/);
		else assert.equal(result.stdout.trim().split("\n").length, 1);
	}
	assert.deepEqual(fs.readdirSync(home), []);
});

test("message inspection help works without a profile or a task or context ID", (t) => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-inspection-help-"));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	const env = { HOME: home, USERPROFILE: home, A2A_CONFIG_DIR: path.join(home, "profile") };
	for (const [command, usage, description] of [
		["inbox", "inbox [--context C] [--from PEER] [--all] [--json] [--allow-os-consent]", /marks returned replies seen/],
		["history", "history <contextId> [--from PEER] [-n COUNT] [--json] [--allow-os-consent]", /default 50/],
		["show", "show <taskId>", /full task as JSON/],
	]) {
		for (const flag of ["--help", "-h"]) {
			const result = spawnSync(process.execPath, [BIN, command, flag], { env, encoding: "utf8", timeout: 5000 });
			assert.equal(result.status, 0, result.stderr);
			assert.equal(result.stderr, "");
			assert.equal(result.stdout.split("\n")[0], "Usage: npx -y a2a-exposed@latest " + usage);
			assert.match(result.stdout, description);
		}
	}
	assert.deepEqual(fs.readdirSync(home), []);
});

test("status help shows both forms before deployment or hosted checks", (t) => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-status-help-"));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	const env = { HOME: home, USERPROFILE: home, A2A_CONFIG_DIR: path.join(home, "profile") };
	let help;
	for (const args of [["--help"], ["-h"], ["--agent", "sample", "--help"],
		["--agent", "sample", "--control-url", "https://control.example", "--json", "-h"]]) {
		const result = spawnSync(process.execPath, [BIN, "status", ...args], { env, encoding: "utf8", timeout: 5000 });
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stderr, "");
		help ??= result.stdout;
		assert.equal(result.stdout, help);
	}
	assert.deepEqual(help.split("\n").slice(0, 2).map(line => line.trim()), [
		"Usage: npx -y a2a-exposed@latest status [--json]",
		"npx -y a2a-exposed@latest status --agent NAME [--control-url URL] [--json]",
	]);
	assert.match(help, /configured deployment/);
	assert.match(help, /saved wake settings/);
	assert.deepEqual(fs.readdirSync(home), []);
});

test("wake help lists inspection commands and explains their selected forms", (t) => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-wake-help-"));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	const env = { HOME: home, USERPROFILE: home, A2A_CONFIG_DIR: path.join(home, "profile") };
	const usage = "Usage: npx -y a2a-exposed@latest wake ";
	for (const [args, expected, details] of [
		[[], "<command> [options]", /status, preview, fingerprint, receipts, policy, peers/],
		[["status", "--json"], "status [--json]", /selected owner config/],
		[["preview"], "preview", /Self-hosted:.*credentials masked/],
		[["preview", "--agent", "sample"], "preview", /wake preview \[--agent NAME\] \[--control-url URL\] \[--json\]/],
		[["fingerprint"], "fingerprint", /exported in this shell/],
		[["receipts", "ID"], "receipts [ID] [--json]", /Missing reports are unknown/],
		[["policy", "--policy"], "policy [--json]", /--policy smart\|legacy/],
		[["peers", "--policy-file", "absent"], "peers [--json]", /--peer-id ID --policy-file FILE/],
	]) {
		for (const flag of ["--help", "-h"]) {
			const result = spawnSync(process.execPath, [BIN, "wake", ...args, flag], { env, encoding: "utf8", timeout: 5000 });
			assert.equal(result.status, 0, result.stderr);
			assert.equal(result.stderr, "");
			assert.equal(result.stdout.split("\n")[0], usage + expected);
			assert.match(result.stdout, details);
		}
	}
	assert.deepEqual(fs.readdirSync(home), []);
});
