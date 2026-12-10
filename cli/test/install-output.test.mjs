import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

test("dependency install suppresses warnings and reports a private log on failure", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-install-"));
	try {
		fs.writeFileSync(path.join(dir, "npm"), '#!/bin/sh\necho "npm warning" >&2\nexit "${INSTALL_EXIT:-0}"\n', { mode: 0o700 });
		for (const status of [0, 1]) {
			const code = `import { installDependencies } from ${JSON.stringify(new URL("../lib/deploy.mjs", import.meta.url).href)}; installDependencies(${JSON.stringify(dir)}, { configDir: ${JSON.stringify(dir)} });`;
			const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, PATH: dir + path.delimiter + process.env.PATH, INSTALL_EXIT: String(status) }, encoding: "utf8" });
			assert.equal(result.status, status);
			assert.doesNotMatch(result.stdout + result.stderr, /npm warning/);
			if (status) assert.ok(result.stderr.includes(path.join(dir, "npm-install.log")));
			else assert.equal(result.stderr, "");
			assert.match(fs.readFileSync(path.join(dir, "npm-install.log"), "utf8"), /npm warning/);
			assert.equal(fs.statSync(path.join(dir, "npm-install.log")).mode & 0o777, 0o600);
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("F7 regression: scrubInstallEnv strips secrets and installDependencies runs npm ci --ignore-scripts with scrubbed env", async () => {
	const mod = await import(new URL("../lib/deploy.mjs", import.meta.url).href);
	assert.equal(typeof mod.scrubInstallEnv, "function", "scrubInstallEnv must be exported");
	const scrubbed = mod.scrubInstallEnv({
		PATH: "/usr/bin",
		HOME: "/home/user",
		npm_config_registry: "https://registry.npmjs.org/",
		HTTPS_PROXY: "http://proxy.local:8080",
		NO_PROXY: "localhost",
		CLOUDFLARE_API_TOKEN: "cf-tok",
		CLOUDFLARE_API_KEY: "cf-key",
		OWNER_TOKEN: "own-tok",
		A2A_OWNER_TOKEN: "a2a-own",
		WAKE_WEBHOOK_URL: "https://hook.example/123",
		WAKE_WEBHOOK_KEY: "wake-k",
		UPSTREAM_URL: "https://upstream.internal",
		UPSTREAM_TOKEN: "up-tok",
		EVENT_SECRET: "ev-sec",
		APPROVAL_OIDC_CLIENT_SECRET: "oidc-sec",
		DEPLOY_SECRETS: "ds",
		CUSTOM_API_KEY: "k",
		MY_PASSWORD: "pw",
		OTHER_SECRET_VAR: "s",
		OTHER_TOKEN_VAR: "t",
	});
	assert.equal(scrubbed.PATH, "/usr/bin");
	assert.equal(scrubbed.HOME, "/home/user");
	assert.equal(scrubbed.npm_config_registry, "https://registry.npmjs.org/");
	assert.equal(scrubbed.HTTPS_PROXY, "http://proxy.local:8080");
	assert.equal(scrubbed.NO_PROXY, "localhost");
	for (const k of [
		"CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY", "OWNER_TOKEN", "A2A_OWNER_TOKEN",
		"WAKE_WEBHOOK_URL", "WAKE_WEBHOOK_KEY", "UPSTREAM_URL", "UPSTREAM_TOKEN",
		"EVENT_SECRET", "APPROVAL_OIDC_CLIENT_SECRET", "DEPLOY_SECRETS",
		"CUSTOM_API_KEY", "MY_PASSWORD", "OTHER_SECRET_VAR", "OTHER_TOKEN_VAR",
	]) {
		assert.equal(scrubbed[k], undefined, `${k} must be stripped from npm install env`);
	}

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-install-f7-"));
	try {
		const record = path.join(dir, "invoked.json");
		fs.writeFileSync(
			path.join(dir, "npm"),
			`#!${process.execPath}\nconst fs=require("fs");fs.writeFileSync(${JSON.stringify(record)},JSON.stringify({argv:process.argv.slice(2),env:process.env}));\n`,
			{ mode: 0o700 },
		);
		mod.installDependencies(dir, {
			configDir: dir,
			env: {
				PATH: dir + path.delimiter + process.env.PATH,
				HOME: dir,
				HTTPS_PROXY: "http://proxy.local:8080",
				CLOUDFLARE_API_TOKEN: "secret-cf",
				OWNER_TOKEN: "secret-owner",
				WAKE_WEBHOOK_URL: "https://secret.hook",
				UPSTREAM_URL: "https://secret.upstream",
				APPROVAL_OIDC_CLIENT_SECRET: "secret-oidc",
			},
		});
		const got = JSON.parse(fs.readFileSync(record, "utf8"));
		assert.equal(got.argv[0], "ci", `expected npm ci, got: ${got.argv.join(" ")}`);
		assert.ok(got.argv.includes("--ignore-scripts"), `expected --ignore-scripts, got: ${got.argv.join(" ")}`);
		assert.ok(got.argv.includes("--no-audit"));
		assert.ok(got.argv.includes("--no-fund"));
		assert.equal(got.env.HTTPS_PROXY, "http://proxy.local:8080");
		assert.equal(got.env.CLOUDFLARE_API_TOKEN, undefined);
		assert.equal(got.env.OWNER_TOKEN, undefined);
		assert.equal(got.env.WAKE_WEBHOOK_URL, undefined);
		assert.equal(got.env.UPSTREAM_URL, undefined);
		assert.equal(got.env.APPROVAL_OIDC_CLIENT_SECRET, undefined);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("F7 regression: packed CLI tarball includes worker/package-lock.json", () => {
	const cliDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
	const hadWorker = fs.existsSync(path.join(cliDir, "worker"));
	const hadLicense = fs.existsSync(path.join(cliDir, "LICENSE"));
	try {
		const packed = spawnSync("npm", ["pack", "--dry-run", "--json"], { cwd: cliDir, encoding: "utf8" });
		assert.equal(packed.status, 0, packed.stderr);
		const info = JSON.parse(packed.stdout);
		const files = info[0].files.map((f) => f.path);
		assert.ok(files.includes("worker/package-lock.json"), "packed CLI tarball must include worker/package-lock.json");
	} finally {
		if (!hadWorker) fs.rmSync(path.join(cliDir, "worker"), { recursive: true, force: true });
		if (!hadLicense) fs.rmSync(path.join(cliDir, "LICENSE"), { force: true });
	}
});
