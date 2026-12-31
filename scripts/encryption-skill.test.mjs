// The encryption reference is what an agent follows, so it must match the CLI and Worker, and reach MCP clients.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const skill = read("skills/a2a-exposed/SKILL.md");
const reference = read("skills/a2a-exposed/references/encryption.md");

test("the operate skill triggers on encryption and routes to its reference", () => {
	assert.match(skill.match(/^description: (.*)$/m)[1], /end-to-end encryption/);
	assert.ok(skill.includes("(references/encryption.md)"));
	const catalog = JSON.parse(read("worker/src/mcp-portable-skills-catalog.json"));
	const served = catalog.resources["skill://portable/a2a-exposed/references/encryption.md"];
	assert.equal(Buffer.from(served, "base64").toString("utf8"), reference);
});

test("the encryption reference follows the CLI and Worker", () => {
	const keys = read("cli/lib/sealed-keys.mjs"), sealed = read("cli/lib/sealed-cli.mjs");
	const actions = keys.match(/const actions = \[([^\]]+)\]/)[1].match(/\w+/g);
	const used = [...reference.matchAll(/`?keys ([a-z]+)(?= --|`)/g)].map((match) => match[1]);
	assert.ok(used.length > 8);
	for (const action of used) assert.ok(actions.includes(action), action);
	assert.ok(reference.includes(keys.match(/export const URI = "([^"]+)"/)[1]));
	assert.match(sealed, /1–200000 Unicode characters/);
	assert.match(sealed, /maximum 307072 UTF-8 bytes/);
	assert.match(reference, /200,000 characters and 307,072 bytes/);
	for (const reason of ["encryption_disabled", "peer_keys_missing", "key_missing", "key_lost"])
		assert.ok(sealed.includes(reason) && reference.includes(`\`${reason}\``), reason);
	assert.match(read("worker/src/index.ts"), /preview = sealed \? "\[encrypted message\]"/);
	const deploy = reference.indexOf('--config-dir "$HOME/.config/a2a-exposed" deploy');
	assert.ok(deploy > 0 && deploy < reference.indexOf("keys publish --id"), "deploy uses the saved deployment, before the keys are published");
	assert.match(reference, /--cli-command "npx -y a2a-exposed@latest --config-dir '\$A2A_CONFIG_DIR'"/, "wakes name the encrypted directory");
	assert.doesNotMatch(read("cli/lib/deploy.mjs"), /A2A_SEALED_ENABLED/, "the reference says each deploy needs the setting");
});
