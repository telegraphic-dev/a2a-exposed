import type { ControlFetcher } from "./tenancy.ts";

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
