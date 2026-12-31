// A webhook wake that did not reach the agent's machine (asleep, restarting, off the network) stays pending and is
// sent again until the machine is back. Pure decisions only; index.ts owns the stored wake row.

/** A wake is retried for this long after its first failure. The message itself stays in the inbox. */
export const OFFLINE_RETRY_MS = 24 * 3600000;
/** An unconfirmed POST may have run, so it is repeated only a few times. */
export const UNSURE_RETRIES = 3;
const MIN_WAIT_MS = 60000;
const MAX_WAIT_MS = 15 * 60000;

/** offline: the receiver did not get the request. unsure: it may have, and no answer came back. */
export type Outage = "offline" | "unsure";

/** What a pending wake remembers about the outage. `at` is the last attempt, `unsure` the unconfirmed ones in a row. */
export type OfflineState = { since: number; at: number; unsure: number };

/** Gateway, tunnel and edge answers for "nothing is listening there". 504 and 524 come after the request was passed on. */
const OFFLINE_STATUS = new Set([502, 521, 522, 523, 530]);
const UNSURE_STATUS = new Set([504, 524]);
/** Tunnel closed, and tunnel open with nothing listening behind it. ngrok answers the first with HTTP 404. */
const NGROK_OFFLINE = new Set(["ERR_NGROK_3200", "ERR_NGROK_8012"]);
/** These run in their vendor's cloud. No machine of the owner sleeps, and a repeated POST starts another paid session. */
const CLOUD_PRESETS = new Set(["claude-code", "grok-bot"]);

export function outageOfResponse(preset: string, response: Response): Outage | null {
	if (CLOUD_PRESETS.has(preset)) return null;
	if (OFFLINE_STATUS.has(response.status) || (!response.ok && NGROK_OFFLINE.has(response.headers.get("ngrok-error-code") || ""))) return "offline";
	return UNSURE_STATUS.has(response.status) ? "unsure" : null;
}

/** `connected`: false when no connection was made, true when one was, null when the transport does not say. */
export function outageOfError(preset: string, error: unknown, connected: boolean | null): Outage | null {
	if (CLOUD_PRESETS.has(preset)) return null;
	if (connected !== null) return connected ? "unsure" : "offline";
	const name = (error as { name?: unknown } | null)?.name;
	return name === "TimeoutError" || name === "AbortError" ? "unsure" : "offline";
}

/** The state to store and how long to wait, or null when it is time to give up. The wait grows with the outage. */
export function nextOffline(prev: OfflineState | undefined, outage: Outage, now: number): { state: OfflineState; waitMs: number } | null {
	const since = prev?.since ?? now;
	const unsure = outage === "unsure" ? (prev?.unsure ?? 0) + 1 : 0;
	if (now - since >= OFFLINE_RETRY_MS || unsure > UNSURE_RETRIES) return null;
	return { state: { since, at: now, unsure }, waitMs: Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, now - since)) };
}
