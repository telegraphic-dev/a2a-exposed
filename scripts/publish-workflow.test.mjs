import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const workflow = fs.readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8");

function jobBlock(name) {
	const match = workflow.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z0-9-]+:|(?![\\s\\S]))`, "m"));
	assert.ok(match, `expected job "${name}" in publish.yml`);
	return match[1];
}

test("publish workflow enforces least privilege, main-only CI gate, scriptless builds, OIDC publishing, and SHA-pinned actions", () => {
	// Top-level permissions must not grant write or id-token across all jobs.
	const beforeJobs = workflow.split(/^jobs:/m)[0];
	assert.doesNotMatch(beforeJobs, /\b(contents|id-token):\s*write\b/, "top-level permissions must not grant write");

	// Every external action must be pinned to a full 40-char commit SHA.
	for (const match of workflow.matchAll(/uses:\s*([^\s#]+)/g)) {
		const ref = match[1];
		if (ref.startsWith("./")) continue;
		assert.match(ref, /^[^@]+@[0-9a-f]{40}$/, `action ${ref} must be pinned by full commit SHA`);
	}

	const build = jobBlock("build");
	assert.match(build, /contents:\s*read/);
	assert.match(build, /actions:\s*read/);
	assert.doesNotMatch(build, /id-token:\s*write/);
	assert.doesNotMatch(build, /contents:\s*write/);
	assert.match(build, /persist-credentials:\s*false/);
	assert.match(build, /git merge-base --is-ancestor/);
	assert.match(build, /event=push/);
	assert.match(build, /head_branch == "main"/);
	assert.doesNotMatch(build, /npm ci(?![^\n]*--ignore-scripts)/, "every npm ci in build must pass --ignore-scripts");
	assert.match(build, /npm pack\b/);
	assert.match(build, /actions\/upload-artifact@[0-9a-f]{40}/);

	const publish = jobBlock("publish");
	assert.match(publish, /needs:\s*build/);
	assert.match(publish, /id-token:\s*write/);
	assert.doesNotMatch(publish, /contents:\s*write/);
	assert.doesNotMatch(publish, /actions\/checkout/);
	assert.doesNotMatch(publish, /\bnpm ci\b/);
	assert.doesNotMatch(publish, /NPM_TOKEN/, "all npm packages must use OIDC trusted publishing without NPM_TOKEN");
	assert.match(publish, /actions\/download-artifact@[0-9a-f]{40}/);
	assert.match(publish, /npm publish[^\n]*--provenance/);

	const release = jobBlock("release");
	assert.match(release, /needs:\s*\[.*publish.*\]|needs:\s*publish/);
	assert.match(release, /contents:\s*write/);
	assert.doesNotMatch(release, /id-token:\s*write/);
	assert.match(release, /--generate-notes/);
	// The release job has no checkout, so every gh call needs explicit repository context.
	assert.match(release, /GH_REPO:\s*\$\{\{\s*github\.repository\s*\}\}/);
	assert.doesNotMatch(release, /actions\/checkout/);
	for (const call of release.match(/gh release (?:view|create)[^\n]*/g) ?? []) {
		assert.match(call, /--repo "\$GITHUB_REPOSITORY"/, call);
	}
	assert.equal((release.match(/gh release (?:view|create)/g) ?? []).length, 2);
});

test("publish workflow installs an exact npm without lifecycle scripts", () => {
	const publish = jobBlock("publish");
	// Commands only (a step's `run:` line or a run-block line), not release-note text.
	const installs = [...workflow.matchAll(/^\s*(?:run:\s*)?npm (?:install|i) (?:-g|--global)\b[^\n]*/gm)].map((m) => m[0].trim());
	assert.ok(installs.length > 0, "expected the npm upgrade step");
	for (const line of installs) {
		assert.match(line, /--ignore-scripts/, `${line} must pass --ignore-scripts`);
		for (const spec of line.match(/\bnpm@\S+/g) ?? []) assert.match(spec, /^npm@\d+\.\d+\.\d+$/, `${spec} must be an exact version`);
	}
	// Trusted publishing needs npm 11.5.1+. Either an exact npm install or a Node line that ships it.
	const exact = publish.match(/npm install -g --ignore-scripts npm@(\d+)\.(\d+)\.(\d+)\b/);
	const node = publish.match(/node-version:\s*['"]?(\d+)/);
	if (exact) {
		const [major, minor, patch] = exact.slice(1).map(Number);
		assert.ok(major > 11 || (major === 11 && (minor > 5 || (minor === 5 && patch >= 1))), "npm must be 11.5.1 or later");
	} else {
		assert.ok(node && Number(node[1]) >= 24, "publish must install an exact npm or use Node 24+");
	}
});

test("the GitHub release waits for every publish job and nothing is allowed to fail silently", () => {
	assert.doesNotMatch(workflow, /continue-on-error/);
	const jobs = [...workflow.split(/^jobs:/m)[1].matchAll(/^  ([a-z0-9-]+):\n/gm)].map((m) => m[1]);
	const publishJobs = jobs.filter((name) => name.startsWith("publish"));
	assert.ok(publishJobs.length >= 2, publishJobs.join(","));
	const needs = jobBlock("release").match(/needs:\s*\[([^\]]*)\]/);
	assert.ok(needs, "release needs a list");
	const listed = needs[1].split(",").map((s) => s.trim());
	for (const name of publishJobs) assert.ok(listed.includes(name), `release must need ${name}`);
});

test("global npm installs in every workflow disable lifecycle scripts", () => {
	const directory = new URL("../.github/workflows/", import.meta.url);
	let checked = 0;
	for (const file of fs.readdirSync(directory).filter((name) => /\.ya?ml$/.test(name))) {
		const text = fs.readFileSync(new URL(file, directory), "utf8");
		for (const match of text.matchAll(/^\s*(?:run:\s*)?npm (?:install|i)\b[^\n#]*/gm)) {
			const command = match[0].trim();
			if (!/(?:^|\s)(?:-g|--global)(?:\s|$)/.test(command)) continue;
			checked += 1;
			assert.match(command, /(?:^|\s)--ignore-scripts(?:\s|$)/, `${file}: ${command}`);
		}
	}
	assert.ok(checked > 0, "expected to check global installs");
});

test("SHA256SUMS is described as a transfer check, not integrity protection", () => {
	assert.match(workflow, /SHA256SUMS/);
	for (const line of workflow.split("\n")) {
		if (/^\s*#/.test(line)) assert.doesNotMatch(line, /integrity/i, line);
	}
	assert.match(workflow, /#[^\n]*SHA256SUMS[^\n]*not[^\n]*(protection|signature)/i);
});

test("the reusable skills publish workflow pins every action by commit SHA", () => {
	const called = [...workflow.matchAll(/uses:\s*\.\/(\.github\/workflows\/[^\s#]+)/g)].map((m) => m[1]);
	assert.ok(called.length > 0);
	for (const file of called) {
		const text = fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
		for (const match of text.matchAll(/uses:\s*([^\s#]+)/g)) {
			if (match[1].startsWith("./")) continue;
			assert.match(match[1], /^[^@]+@[0-9a-f]{40}$/, `${file}: ${match[1]} must be pinned by full commit SHA`);
		}
		assert.doesNotMatch(text, /continue-on-error/, file);
	}
});

test("publish workflow asks the site to pin a stable release only after the GitHub release", () => {
	const notify = jobBlock("notify-site");
	assert.match(notify, /needs:\s*\[build, release\]/);
	assert.match(notify, /environment:\s*site-dispatch/);
	assert.match(notify, /permissions:\s*\{\}/);
	assert.doesNotMatch(notify, /actions\/checkout/);
	assert.match(notify, /SITE_DISPATCH_TOKEN:\s*\$\{\{\s*secrets\.SITE_DISPATCH_TOKEN\s*\}\}/);
	assert.doesNotMatch(notify, /if:.*secrets\./);
	assert.match(notify, /\^v\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$/);
	assert.match(notify, /-z "\$SITE_DISPATCH_TOKEN"[\s\S]*exit 0/);
	assert.match(notify, /repos\/telegraphic-dev\/a2a-exposed-site\/dispatches/);
	assert.match(notify, /event_type=oss-release/);
	assert.match(notify, /client_payload\[version\]=\$TAG/);
});

