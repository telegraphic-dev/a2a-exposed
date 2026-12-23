import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

test("deployment configuration composes hosted and relay bindings with explicit encryption opt-in", async () => {
	const built = await build({ entryPoints: ["cloudflare.config.ts"], bundle: true, write: false, format: "cjs", platform: "neutral", conditions: ["workerd", "worker", "browser"], plugins: [{ name: "config-contract", setup(b) {
		b.onResolve({ filter: /^\.\/scripts\/check-portable-catalog\.mjs$/ }, () => ({ path: "catalog-check", namespace: "catalog-fixture" }));
		b.onLoad({ filter: /.*/, namespace: "catalog-fixture" }, () => ({ contents: "export const checkPortableCatalog = () => true;", loader: "js" }));
		b.onResolve({ filter: /^cf\/config$/ }, () => ({ path: "config", namespace: "fixture" }));
		b.onResolve({ filter: /^\.\/src\/(index|relay-entry|hosted)\.ts$/ }, a => ({ path: a.path, namespace: "fixture" }));
		b.onLoad({ filter: /.*/, namespace: "fixture" }, a => ({ contents: a.path === "config" ? `export const defineConfig = f => f; export const bindings = new Proxy({}, { get: (_, name) => value => ({binding: name, value}) }); export const exports = {durableObject: value => ({export: 'durableObject',value})}; export const triggers = {scheduled: value => value};` : `export const selected = ${JSON.stringify(a.path)};`, loader: "js" }));
	} }] });
	const config = (env: Record<string, string>) => { const module = { exports: {} as any }; runInNewContext(built.outputFiles[0].text, { module, exports: module.exports, process: { env } }); return module.exports.default({ mode: "production" }).worker; };
	const off = config({}); assert.equal(off.entrypoint.selected, "./src/index.ts"); assert.equal(off.exports, undefined); assert.equal(off.env.HTTP_RELAY, undefined); assert.equal(off.env.HTTP_RELAY_ENABLED, undefined);
	assert.equal(off.env.AGENT_KIND, undefined); assert.equal(config({ A2A_AGENT_KIND: "person" }).env.AGENT_KIND.value, "person");
	const on = config({ A2A_HTTP_RELAY: "1" }); assert.equal(on.entrypoint.selected, "./src/relay-entry.ts"); assert.equal(on.exports.HttpRelay.export, "durableObject"); assert.equal(on.exports.WakeRelay, undefined); assert.equal(on.env.HTTP_RELAY.value.exportName, "HttpRelay"); assert.equal(on.env.HTTP_RELAY_ENABLED.value, "1"); assert.equal(on.compatibilityFlags.join(","), "enable_request_signal"); assert.equal(off.compatibilityFlags, undefined); assert.equal(on.env.WAKE_RELAY, undefined);
	const combined = config({ A2A_HTTP_RELAY: "1", A2A_WAKE_RELAY: "1", TENANCY: "host" }); assert.equal(combined.entrypoint.selected, "./src/hosted.ts"); assert.ok(combined.exports.HttpRelay); assert.ok(combined.exports.WakeRelay); assert.ok(combined.exports.TenantStore);
	const wakeOnly = config({ A2A_WAKE_RELAY: "1" }); assert.equal(wakeOnly.env.HTTP_RELAY, undefined); assert.ok(wakeOnly.exports.WakeRelay);
	for (const value of ["0", "true", "yes"]) assert.equal(config({ A2A_HTTP_RELAY: value }).env.HTTP_RELAY, undefined);
	for (const mode of [{}, { TENANCY: "host" }]) {
		assert.equal(config(mode).env.PAIRING_TRUST_ENABLED, undefined);
		assert.equal(config({ ...mode, PAIRING_TRUST_ENABLED: "1" }).env.PAIRING_TRUST_ENABLED?.value, mode.TENANCY === "host" ? "1" : undefined);
		for (const value of ["0", "true", " 1", "1 "]) assert.equal(config({ ...mode, PAIRING_TRUST_ENABLED: value }).env.PAIRING_TRUST_ENABLED, undefined);
		assert.equal(config(mode).env.A2A_SEALED_ENABLED, undefined);
		assert.equal(config({ ...mode, A2A_SEALED_ENABLED: "0" }).env.A2A_SEALED_ENABLED, undefined);
		assert.equal(config({ ...mode, A2A_SEALED_ENABLED: "1" }).env.A2A_SEALED_ENABLED.value, "1");
		for (const value of ["true", "yes", " 1", "1 "]) assert.throws(() => config({ ...mode, A2A_SEALED_ENABLED: value }), /must be exactly 1.*0\/unset.*owner approval/);
	}
	// Deployment must not trim a malformed registration opt-in into the enabled value.
	for (const mode of [{}, { TENANCY: "host" }]) {
		for (const SITE_ENV of ["", "staging", "production"]) {
			assert.equal(config({ ...mode, SITE_ENV }).env.AGENT_REGISTRATION_ENABLED, undefined);
			assert.equal(config({ ...mode, SITE_ENV, AGENT_REGISTRATION_ENABLED: "1" }).env.AGENT_REGISTRATION_ENABLED.value, "1");
			for (const value of ["0", "true", "True", "TRUE", "on", "ON", " 1", "1 ", "\t1", "1\n", "01"])
				assert.equal(config({ ...mode, SITE_ENV, AGENT_REGISTRATION_ENABLED: value }).env.AGENT_REGISTRATION_ENABLED, undefined, JSON.stringify(value));
		}
	}
	const core = readFileSync("../control/src/core/http-relay-metadata.ts", "utf8"); assert.match(core, /HTTP_RELAY_PROTOCOL_VERSION = 2/); assert.match(core, /response-stream-v1/);
});
