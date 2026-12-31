// Dependency-free wake connector. The destination is trusted local configuration.
import fs from "node:fs";
import { randomBytes, createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { owner, baseUrl } from "./commands.mjs";
import { CliError } from "./a2a.mjs";
import { reconnectPolicy, watchSleep, watchReceiver, connectionRefused } from "./relay-reconnect.mjs";
export { reconnectDelay } from "./relay-reconnect.mjs";

const MAX_FRAME = 128 * 1024;
export function localDestination(value) {
	let u;
	try { u = new URL(value); } catch { throw new CliError("invalid URL; check --url or --local-url (values are not shown)"); }
	if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash || !['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname)) throw new CliError("--local-url must be a fixed loopback HTTP(S) URL without credentials, query or fragment");
	return u.href;
}
export function relayEndpoint(value) {
	let u;
	try { u = new URL(value); } catch { throw new CliError("invalid URL; check --url or --local-url (values are not shown)"); }
	if (!['wss:', 'ws:'].includes(u.protocol) || (u.protocol === 'ws:' && !['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname)) || u.username || u.password || u.search || u.hash || u.pathname !== '/relay/connect') throw new CliError("relay URL must be wss://<agent>/relay/connect (ws loopback only for local tests)");
	return u.href;
}
export function protectedToken(file) {
	let fd;
	try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
	catch { throw new CliError("cannot read relay token file; use an existing regular mode-600 file owned by this user (no symlinks)"); }
	try { const stat = fs.fstatSync(fd); if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o077) || stat.size > 1024) throw new CliError("relay token file must be a regular mode-600 file owned by this user"); return fs.readFileSync(fd, "utf8").trim(); }
	catch (e) { if (e instanceof CliError) throw e; throw new CliError("cannot read relay token file; check file ownership and permissions"); }
	finally { fs.closeSync(fd); }
}
export async function runConnector({ url, token, localUrl, signal, onReady = () => {}, onDiagnostic = message => console.error(message), handshakeMs = 10000 }) {
	url = relayEndpoint(url); localUrl = localDestination(localUrl);
	if (!/^a2ar_[A-Za-z0-9_-]{43}$/.test(token || '')) throw new CliError("invalid relay credential; use a protected token file or named environment variable from a fresh enrollment");
	const retry = reconnectPolicy({ name: 'relay', guidance: 'Check --url and run relay status before enrolling again', onDiagnostic });
	while (!signal?.aborted) {
		let permanent, helloReceived = false, handshakeTimeout = false;
		await new Promise(resolve => {
			let ws; const dispatcher = retry.dispatcher();
			try { ws = new WebSocket(url, { protocols: ['a2a-wake-v1', token], dispatcher }); }
			catch { permanent = "relay connection setup failed; check --url and Node 22.18+ support"; resolve(); return; }
			let generation, hello = false, ping, stopSleepWatch, stopReceiverWatch;
			const active = new Map();
			const handshake = setTimeout(() => { handshakeTimeout = true; close(); }, handshakeMs);
			const shutdown = () => close();
			let finished = false;
			const finish = () => { if (finished) return; finished = true; dispatcher.release(); clearTimeout(handshake); clearInterval(ping); stopSleepWatch?.(); stopReceiverWatch?.(); for (const a of active.values()) a.abort(); active.clear(); signal?.removeEventListener('abort', shutdown); resolve(); };
			const close = (code, reason) => {
				if (finished) return;
				// Settle and abort local work even if socket cleanup throws. Never let a
				// cleanup exception escape an event listener (including async message).
				finish();
				try { ws.close(code, reason); }
				catch { try { ws.close(); } catch { /* Already settled; cleanup is best effort. */ } }
			};
			signal?.addEventListener('abort', shutdown, { once: true });
			ws.addEventListener('close', e => { if (!finished && [4001, 4008, 1008].includes(e.code)) permanent = e.code === 4001 ? 'relay connector replaced or revoked; check relay status and enroll again if needed' : 'relay policy rejection; check connector compatibility and relay enrollment'; finish(); });
			ws.addEventListener('error', () => close());
			ws.addEventListener('message', async e => {
				if (finished) return;
				try {
					if (e.data === 'pong') return;
					if (typeof e.data !== 'string' || Buffer.byteLength(e.data) > MAX_FRAME) throw new Error();
					const m = JSON.parse(e.data);
					if (m.v !== 1 || !Number.isSafeInteger(m.generation) || m.generation < 1) throw new Error();
					if (!hello && m.type === 'hello' && Object.keys(m).sort().join(',') === 'generation,type,v') {
						generation = m.generation; hello = true; helloReceived = true; retry.connected(); clearTimeout(handshake);
						// Reconnecting makes the inbox send one fresh wake for whatever arrived during the sleep.
						stopSleepWatch = watchSleep(() => close());
						let pongAt = Date.now();
						ws.addEventListener('message', ev => { if (ev.data === 'pong') pongAt = Date.now(); });
						ping = setInterval(() => { try { if (Date.now() - pongAt > 75000) close(); else if (ws.readyState === WebSocket.OPEN) ws.send('ping'); } catch { close(); } }, 25000);
						onReady({ generation }); return;
					}
					if (!hello || m.generation !== generation || typeof m.id !== 'string' || !/^[0-9a-f-]{36}$/.test(m.id)) throw new Error();
					if (m.type === 'cancel' && Object.keys(m).sort().join(',') === 'generation,id,type,v') { active.get(m.id)?.abort(); return; }
					if (m.type !== 'wake' || Object.keys(m).sort().join(',') !== 'body,deadline,generation,headers,id,type,v' || typeof m.body !== 'string' || Buffer.byteLength(m.body) > 65536 || !Number.isSafeInteger(m.deadline) || active.has(m.id) || !m.headers || Array.isArray(m.headers) || typeof m.headers !== 'object') throw new Error();
					const headers = new Headers(); let headerSize = 0;
					for (const [k, v] of Object.entries(m.headers)) {
						if (typeof v !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(k) || /^(host|connection|upgrade|content-length|transfer-encoding|proxy-.*|sec-.*)$/i.test(k)) throw new Error();
						headerSize += k.length + v.length; if (headerSize > 16384) throw new Error(); headers.set(k, v);
					}
					// Clock skew or a cancelled request still clearing must not kill a healthy socket.
					if (m.deadline <= Date.now() || active.size >= 4) {
						if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ v: 1, type: 'result', id: m.id, generation, status: 0 }));
						return;
					}
					const abort = new AbortController(); active.set(m.id, abort);
					const timeout = setTimeout(() => abort.abort(), Math.min(10000, Math.max(1, m.deadline - Date.now())));
					let status = 0;
					try { const r = await fetch(localUrl, { method: 'POST', headers, body: m.body, redirect: 'manual', signal: abort.signal }); status = r.status; await r.body?.cancel(); }
					catch (error) {
						// Execution may already have happened. Never retry the POST. A refused connection did not run:
						// reconnect when the receiver is listening, so the inbox sends one fresh wake.
						if (!finished && connectionRefused(error)) stopReceiverWatch ??= watchReceiver(localUrl, () => close());
					}
					finally { clearTimeout(timeout); active.delete(m.id); }
					if (!finished && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ v: 1, type: 'result', id: m.id, generation, status }));
				} catch {
					permanent = "relay invalid frame; check Worker/connector compatibility before restarting";
					// Native Node/WHATWG clients allow only 1000 or 3000..4999.
					close(4008, 'invalid relay frame');
				}
			});
			if (signal?.aborted) shutdown();
		});
		if (signal?.aborted) return;
		if (permanent) throw new CliError(permanent);
		if (!helloReceived) retry.failed(handshakeTimeout);
		const delay = retry.delay();
		try { await sleep(delay, undefined, { signal }); } catch { return; }
	}
}

export async function relay(action, o) {
	if (!['create', 'status', 'revoke', 'run'].includes(action)) throw new CliError('usage: relay create|status|revoke|run (see --help)');
	const file = o['token-file'];
	if (action === 'run') {
		if (!o['local-url'] || (!file && !o['token-env']) || (file && o['token-env'])) throw new CliError('relay run requires --local-url and exactly one of --token-file or --token-env');
		const token = file ? protectedToken(file) : process.env[o['token-env']];
		const url = o.url || baseUrl().replace(/^http/, 'ws') + '/relay/connect';
		const stop = new AbortController(); const done = () => stop.abort();
		process.once('SIGINT', done); process.once('SIGTERM', done);
		try { await runConnector({ url, token, localUrl: o['local-url'], signal: stop.signal }); }
		finally { process.removeListener('SIGINT', done); process.removeListener('SIGTERM', done); }
		return;
	}
	if (action === 'create') {
		if (!file) throw new CliError('relay create requires --token-file (credential is never printed)');
		// A hosted inbox refuses an enrollment that does not name its applied config version. Read it before reserving the file.
		const configVersion = o['config-version'] ? Number(o['config-version']) : (await owner('GET', '/owner/wake/relay')).configVersion;
		// Reserve before rotating remote authority; never overwrite a previous credential accidentally.
		let fd;
		try { fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600); }
		catch { throw new CliError("cannot create relay token file; choose a new filename in a writable directory (existing files are never overwritten)"); }
		try { const token = 'a2ar_' + randomBytes(32).toString('base64url'); fs.writeFileSync(fd, token + '\n'); fs.fsyncSync(fd); const result = await owner('POST', '/owner/wake/relay', { credentialHash: createHash('sha256').update(token).digest('hex'), idempotencyKey: randomBytes(24).toString('base64url'), ...(configVersion ? { configVersion } : {}) }); const confirmed = await owner("GET", "/owner/wake/relay"); if (!confirmed.enrolled || confirmed.generation !== result.generation) throw new Error("unconfirmed"); console.log(JSON.stringify({ enrolled: true, generation: result.generation, tokenFile: file })); }
		catch { throw new CliError('relay enrollment unconfirmed; credential file retained. Check relay status before rotating again'); } finally { fs.closeSync(fd); }
		return;
	}
	const current = await owner('GET', '/owner/wake/relay');
	if (action === 'status') return console.log(JSON.stringify(current));
	const result = await owner('DELETE', '/owner/wake/relay', { generation: current.generation });
	const confirmed = await owner('GET', '/owner/wake/relay');
	if (confirmed.enrolled || confirmed.connected || confirmed.generation !== result.generation) throw new CliError('relay revocation unconfirmed; check relay status');
	console.log(JSON.stringify(result));
}
