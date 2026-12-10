import { sha256 } from "./a2a.ts";
import { directoryLabel, lookupDirectory, pinDirectoryRegion, tenantFromHost, tenantRegion } from "./directory.ts";
import { namespaceForRegion, type ControlFetcher, type TenantContext } from "./tenancy.ts";

const PROOF = /^[a-f0-9]{64}$/;
const TENANT_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export interface PairingOwnershipAttestation {
	sourceTenant: string;
	destinationTenant: string;
	sourceOrigin: string;
	proof: string;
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

/** Separate the private proof from the device hash carried in pairing events. */
export const pairingOwnershipProof = (deviceCode: string): Promise<string> => sha256(`pairing-owner-proof-v1\0${deviceCode}`);

/** Only the source inbox or its scoped control plane calls this after storing the returned grant. */
export async function attestFromPairingSource(ctx: TenantContext, origin: string, proof: string): Promise<boolean> {
	const directory = ctx.tenantDirectory();
	const namespace = ctx.tenantNamespace();
	if (!ctx.pairingTrustEnabled || ctx.mode !== "host" || ctx.status !== "active" || !directory || !namespace || !PROOF.test(proof)) return false;
	try {
		const sourceOrigin = new URL(ctx.PUBLIC_URL).origin;
		const target = new URL(origin);
		if (target.protocol !== "https:" || target.origin !== origin || target.port) return false;
		const hit = tenantFromHost(target.hostname, ctx.gates.tenantDomains);
		if (!hit) return false;
		const name = directoryLabel(hit.name, hit.domain, ctx.gates.tenantDomains);
		const entry = await lookupDirectory(directory, name);
		if (!entry || entry.status !== "active" || entry.id === ctx.id) return false;
		const pinned = await pinDirectoryRegion(directory, name, entry, ctx.gates.dataRegion);
		if (!pinned || pinned.status !== "active" || pinned.id !== entry.id) return false;
		const targetNamespace = namespaceForRegion(namespace, tenantRegion(pinned));
		const targetInbox = targetNamespace.get(targetNamespace.idFromName(pinned.id));
		return await targetInbox.attestPairingOwner?.({ sourceTenant: ctx.id, destinationTenant: pinned.id, sourceOrigin, proof }) === true;
	} catch {
		return false;
	}
}

/** Private receiver RPC. The grant hash is never read from a public request or subject to label lookup. */
export async function recordPairingOwnership(ctx: TenantContext, input: PairingOwnershipAttestation): Promise<boolean> {
	if (!ctx.pairingTrustEnabled || ctx.mode !== "host" || ctx.status !== "active" || !input
		|| input.destinationTenant !== ctx.id || typeof input.sourceTenant !== "string" || !TENANT_ID.test(input.sourceTenant)
		|| typeof input.proof !== "string" || !PROOF.test(input.proof)) return false;
	const pending = await ctx.DB.prepare(`SELECT device_hash, agent_card_url FROM device_requests
		WHERE peer_trust_proof=? AND status='pending' AND expires_ms>? AND replaces_label IS NULL`)
		.bind(input.proof, Date.now()).first<{ device_hash: string; agent_card_url: string | null }>();
	if (!pending?.agent_card_url) return false;
	try {
		const card = new URL(pending.agent_card_url);
		if (card.protocol !== "https:" || card.username || card.password || card.origin !== input.sourceOrigin) return false;
	} catch { return false; }
	if (!await ownedPairingCurrent(ctx, input.sourceTenant)) return false;
	const result = await ctx.DB.prepare(`UPDATE device_requests SET peer_trust_source=?
		WHERE device_hash=? AND agent_card_url=? AND peer_trust_proof=? AND status='pending'
		AND expires_ms>? AND replaces_label IS NULL AND (peer_trust_source IS NULL OR peer_trust_source=?)`)
		.bind(input.sourceTenant, pending.device_hash, pending.agent_card_url, input.proof, Date.now(), input.sourceTenant).run();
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
