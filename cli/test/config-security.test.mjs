import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

test("F16 regression: config dir mode is tightened to 0700 and planted predictable tmp symlinks are not followed", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-cfg-f16-"));
	try {
		const cfgDir = path.join(root, "cfg");
		fs.mkdirSync(cfgDir, { mode: 0o777 });
		fs.chmodSync(cfgDir, 0o777);
		assert.equal(fs.statSync(cfgDir).mode & 0o777, 0o777);

		const canary = path.join(root, "canary.txt");
		fs.writeFileSync(canary, "DO_NOT_OVERWRITE", { mode: 0o600 });

		// Run in a child so the child plants a symlink at `${CONFIG_FILE}.${process.pid}.tmp` right before saveConfig.
		const cfgMod = new URL("../lib/config.mjs", import.meta.url).href;
		const script = `
import fs from "node:fs";
import path from "node:path";
import { CONFIG_FILE, saveConfig } from ${JSON.stringify(cfgMod)};
const predictable = CONFIG_FILE + "." + process.pid + ".tmp";
fs.symlinkSync(${JSON.stringify(canary)}, predictable);
saveConfig({ A2A_OWNER_TOKEN: "secret-f16-value" });
`;
		const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
			env: { ...process.env, A2A_CONFIG_DIR: cfgDir },
			encoding: "utf8",
		});
		assert.equal(res.status, 0, res.stderr);
		assert.equal(fs.statSync(cfgDir).mode & 0o777, 0o700, "pre-existing 0777 config dir must be tightened to 0700");
		assert.equal(fs.readFileSync(canary, "utf8"), "DO_NOT_OVERWRITE", "planted symlink at predictable tmp path must not be followed");
		const cfgFile = path.join(cfgDir, "config.env");
		assert.equal(fs.statSync(cfgFile).mode & 0o777, 0o600);
		assert.match(fs.readFileSync(cfgFile, "utf8"), /A2A_OWNER_TOKEN=secret-f16-value/);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
