import { ownedPairingCurrent } from "./pairing-ownership.ts";
import type { TenantContext } from "./tenancy.ts";

export type PeerTrust = "owned" | "trusted" | "untrusted";
export const OWNER_TRUST_OPTIONS = ["untrusted", "trusted"] as const;
const TRUST_RANK = { untrusted: 0, trusted: 1, owned: 2 };

export const validOwnerPeerTrust = (value: unknown): value is PeerTrust =>
	value === "untrusted" || value === "trusted" || value === "owned";
export const validPeerIncarnation = (value: unknown): value is string =>
	typeof value === "string" && /^[a-f0-9]{32}$/.test(value);

export function trustFields(ctx: TenantContext, incarnation: unknown, trust: unknown): { peerIncarnation?: string; peerTrust?: PeerTrust } {
	if (!ctx.pairingTrustEnabled) return {};
	return validPeerIncarnation(incarnation)
		? { peerIncarnation: incarnation, peerTrust: validOwnerPeerTrust(trust) ? trust : "untrusted" }
		: { peerTrust: "untrusted" };
}

export async function currentTrustFields(ctx: TenantContext, incarnation: unknown, trust: unknown, source: unknown, recorded: unknown = undefined,
	checkOwner: (source: unknown) => Promise<boolean> = (id) => ownedPairingCurrent(ctx, id)) {
	if (!ctx.pairingTrustEnabled || !validPeerIncarnation(incarnation)) return trustFields(ctx, null, null);
	if (recorded !== undefined && (!validOwnerPeerTrust(recorded) || recorded === "untrusted")) return trustFields(ctx, incarnation, "untrusted");
	let current = validOwnerPeerTrust(trust) ? trust : "untrusted";
	if (current === "owned" && !await checkOwner(source)) current = "untrusted";
	return trustFields(ctx, incarnation, validOwnerPeerTrust(recorded) && TRUST_RANK[recorded] < TRUST_RANK[current] ? recorded : current);
}

export async function readPeerTrust(ctx: TenantContext, label: string, incarnation: unknown, recorded: unknown, checkOwner?: (source: unknown) => Promise<boolean>) {
	if (!ctx.pairingTrustEnabled || !validPeerIncarnation(incarnation)) return trustFields(ctx, null, null);
	if (recorded !== "owned" && recorded !== "trusted") return trustFields(ctx, incarnation, "untrusted");
	const row = await ctx.DB.prepare("SELECT peer_trust, peer_trust_source FROM peers WHERE label=? AND peer_incarnation=? AND source='pairing' AND revoked_at IS NULL")
		.bind(label, incarnation).first<{ peer_trust: string | null; peer_trust_source: string | null }>();
	return currentTrustFields(ctx, incarnation, row?.peer_trust, row?.peer_trust_source, recorded, checkOwner);
}
