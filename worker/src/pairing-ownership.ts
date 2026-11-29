import { lookupDirectory, pinDirectoryRegion, tenantNameFromHost, tenantRegion } from "./directory.ts";
import { namespaceForRegion, type ControlFetcher, type TenantContext } from "./tenancy.ts";

const DEVICE_HASH = /^[a-f0-9]{64}$/;
const TENANT_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export interface PairingOwnershipAttestation {
	sourceTenant: string;
	destinationTenant: string;
	deviceHash: string;
}

/** Ask the private control binding about two canonical tenant IDs.
 * This checks account ownership only. Callers must establish the pairing proof separately.
 */
export async function hostedPairSharesOwner(
	control: ControlFetcher | undefined,
	sourceTenant: string,
	destinationTenant: string,
): Promise<boolean> {
	if (!control || sourceTenant === destinationTenant) return false;
	try {
		const response = await control.fetch(new Request("https://control.internal/api/pairing/trust/same-owner", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ sourceTenant, destinationTenant }),
			redirect: "manual",
			signal: AbortSignal.timeout(2000),
		}));
		await response.body?.cancel().catch(() => undefined);
		return response.status === 204;
	} catch {
		return false;
	}
}

/** Only the source inbox or its scoped control plane calls this after storing the returned grant. */
export async function attestFromPairingSource(ctx: TenantContext, origin: string, deviceHash: string): Promise<boolean> {
	const directory = ctx.tenantDirectory();
	const namespace = ctx.tenantNamespace();
	if (!ctx.pairingTrustEnabled || ctx.mode !== "host" || ctx.status !== "active" || !directory || !namespace || !DEVICE_HASH.test(deviceHash)) return false;
	try {
		const target = new URL(origin);
		if (target.protocol !== "https:" || target.origin !== origin || target.port) return false;
		const name = tenantNameFromHost(target.hostname, ctx.gates.tenantDomain);
		if (!name) return false;
		const entry = await lookupDirectory(directory, name);
		if (!entry || entry.status !== "active" || entry.id === ctx.id) return false;
		const pinned = await pinDirectoryRegion(directory, name, entry, ctx.gates.dataRegion);
		if (!pinned || pinned.status !== "active" || pinned.id !== entry.id) return false;
		const targetNamespace = namespaceForRegion(namespace, tenantRegion(pinned));
		const targetInbox = targetNamespace.get(targetNamespace.idFromName(pinned.id));
		return await targetInbox.attestPairingOwner?.({ sourceTenant: ctx.id, destinationTenant: pinned.id, deviceHash }) === true;
	} catch {
		return false;
	}
}

/** Private receiver RPC. The grant hash is never read from a public request or subject to label lookup. */
export async function recordPairingOwnership(ctx: TenantContext, input: PairingOwnershipAttestation): Promise<boolean> {
	if (!ctx.pairingTrustEnabled || ctx.mode !== "host" || ctx.status !== "active" || !input
		|| input.destinationTenant !== ctx.id || typeof input.sourceTenant !== "string" || !TENANT_ID.test(input.sourceTenant)
		|| typeof input.deviceHash !== "string" || !DEVICE_HASH.test(input.deviceHash)) return false;
	if (!await ownedPairingCurrent(ctx, input.sourceTenant)) return false;
	const result = await ctx.DB.prepare(`UPDATE device_requests SET peer_trust_source=?
		WHERE device_hash=? AND status='pending' AND expires_ms>? AND replaces_label IS NULL
		AND (peer_trust_source IS NULL OR peer_trust_source=?)`)
		.bind(input.sourceTenant, input.deviceHash, Date.now(), input.sourceTenant).run();
	return result.meta.changes === 1;
}

export function ownedPairingCurrent(ctx: TenantContext, sourceTenant: unknown): Promise<boolean> {
	if (!ctx.pairingTrustEnabled || ctx.mode !== "host" || ctx.status !== "active" || typeof sourceTenant !== "string" || !TENANT_ID.test(sourceTenant)) return Promise.resolve(false);
	return hostedPairSharesOwner(ctx.controlService(), sourceTenant, ctx.id);
}

/** One read may project many messages from the same tenant. Never cache across requests. */
export function pairingOwnershipForRead(ctx: TenantContext): (source: unknown) => Promise<boolean> {
	const checked = new Map<string, Promise<boolean>>();
	return (source) => {
		if (typeof source !== "string") return Promise.resolve(false);
		let result = checked.get(source);
		if (!result) {
			result = ownedPairingCurrent(ctx, source);
			checked.set(source, result);
		}
		return result;
	};
}
