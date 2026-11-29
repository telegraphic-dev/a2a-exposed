import assert from "node:assert/strict";
import test from "node:test";
import { hostedPairSharesOwner } from "../src/pairing-ownership.ts";
import type { ControlFetcher } from "../src/tenancy.ts";

test("same-owner claims require an explicit success from the private control binding", async () => {
	let calls = 0;
	const control = (status: number): ControlFetcher => ({
		async fetch(input) {
			calls++;
			assert.ok(input instanceof Request);
			assert.equal(input.url, "https://control.internal/api/pairing/trust/same-owner");
			assert.equal(input.method, "POST");
			assert.equal(input.redirect, "manual");
			assert.deepEqual(await input.json(), { sourceTenant: "source-fixture", destinationTenant: "target-fixture" });
			return new Response(null, { status });
		},
	});

	assert.equal(await hostedPairSharesOwner(undefined, "source-fixture", "target-fixture"), false);
	assert.equal(await hostedPairSharesOwner(control(204), "source-fixture", "source-fixture"), false);
	assert.equal(calls, 0);
	for (const status of [204, 200, 302, 404, 503]) {
		assert.equal(await hostedPairSharesOwner(control(status), "source-fixture", "target-fixture"), status === 204);
	}
	assert.equal(calls, 5);
	assert.equal(await hostedPairSharesOwner({ async fetch() { throw new Error("unavailable"); } }, "source-fixture", "target-fixture"), false);
});
