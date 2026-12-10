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
