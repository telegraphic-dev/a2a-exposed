// Shared reconnect policy for the relay connectors. A machine that sleeps, changes network or starts
// before its network must come back on its own, so only an answer from the inbox can stop a connector.
import net from 'node:net';
import { CliError } from './a2a.mjs';
import { createRelayDispatcher } from './relay-dispatcher.mjs';

const REFUSALS = 3;
/** After the first failures, repeat the diagnostic about once an hour (reconnects wait at most 30 s). */
const REPORT_EVERY = 240;
export const SLEEP_TICK_MS = 5000;
const SLEEP_GAP_MS = 15000;
const RECEIVER_POLL_MS = 5000;

export function reconnectDelay(attempt, random = Math.random) {
	return 500 + Math.floor(random() * (Math.min(30000, 1000 * 2 ** Math.min(attempt, 5)) - 500));
}

/** A complete HTTP answer that says no, rather than an outage. */
const refusal = status => status !== null && status < 500 && status !== 408 && status !== 429;

/**
 * Counts failed handshakes. Three HTTP 401 answers in a row stop the connector: its credential was revoked or
 * replaced. Any other refusal stops it only while it has never connected (a wrong URL, or a relay that is off).
 * Network errors, timeouts and 5xx answers are retried for as long as the process runs.
 */
export function reconnectPolicy({ name, guidance, onDiagnostic }) {
	let status = null, everConnected = false, refused = 0, failures = 0, attempt = 0;
	return {
		dispatcher() { status = null; return createRelayDispatcher(value => { status = value; }); },
		connected() {
			if (failures) onDiagnostic(`${name} connected again`);
			everConnected = true; refused = 0; failures = 0; attempt = 0;
		},
		/** Throws when a restart cannot help without a person. */
		failed(timedOut) {
			failures++;
			const why = timedOut ? 'no answer within the time limit' : status === null ? 'no connection' : `HTTP ${status}`;
			const what = `${name} handshake ${timedOut ? 'timed out' : 'failed'}`;
			refused = refusal(status) && (status === 401 || !everConnected) ? refused + 1 : 0;
			if (refused >= REFUSALS) throw new CliError(`${what} three consecutive times on Node ${process.version} (${why}); ${status === 401 ? 'the inbox refused the connector credential' : 'the inbox refused the connection'}. ${guidance}`);
			if (failures <= REFUSALS || failures % REPORT_EVERY === 0) onDiagnostic(refused ? `${what} (${why}); retrying (${refused}/${REFUSALS}). ${guidance}` : `${what} (${why}); retrying until the network and the inbox are back`);
		},
		delay: () => reconnectDelay(attempt++),
	};
}

/**
 * Calls onWake once when the clock jumps between ticks: the machine slept, or the process was suspended.
 * The socket may look open while its peer dropped it, and frames sent meanwhile are past their deadline.
 */
export function watchSleep(onWake) {
	let last = Date.now();
	const timer = setInterval(() => { const now = Date.now(), gap = now - last; last = now; if (gap > SLEEP_GAP_MS) onWake(); }, SLEEP_TICK_MS);
	return () => clearInterval(timer);
}

/** True only when the local receiver never accepted the connection, so nothing ran. */
export function connectionRefused(error) {
	const cause = error?.cause ?? error;
	return cause?.code === 'ECONNREFUSED';
}

/** Calls onReady once when the fixed loopback receiver accepts TCP connections. Sends nothing. */
export function watchReceiver(localUrl, onReady) {
	const url = new URL(localUrl), port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80), host = url.hostname.replace(/^\[|\]$/g, '');
	let probe, stopped = false;
	const stop = () => { stopped = true; clearInterval(timer); probe?.destroy(); };
	const timer = setInterval(() => {
		probe?.destroy(); probe = net.connect({ port, host });
		probe.on('error', () => {});
		probe.once('connect', () => { if (stopped) return; stop(); onReady(); });
	}, RECEIVER_POLL_MS);
	return stop;
}
