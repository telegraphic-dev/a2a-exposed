// Secrets in logs and in values returned to a caller. Peer text is untrusted, so a
// normal field is copied through. A value is replaced only when its name is a secret,
// or when a name/value pair names one.

const REDACTED = "[redacted]";

/** Every secret token/code prefix minted across Worker, Control, and CLI. Keep worker/src/owner-rpc.ts and cli/lib/feedback.mjs in step. */
export const SECRET_TOKEN_PREFIXES = [
	"a2aow_",
	"s2a_",
	"a2amcpr_",
	"a2amcpc_",
	"a2amcp_",
	"a2aot_",
	"a2acs_",
	"a2asg_",
	"a2ar_",
	"a2ah_",
	"a2ai_",
	"a2awr_",
	"a2arr_",
] as const;

export const SECRET_TOKEN_RE = new RegExp(`(?:${SECRET_TOKEN_PREFIXES.join("|")})[A-Za-z0-9_-]{20,}`, "g");
const TOKEN_RE = SECRET_TOKEN_RE;
const USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)[^/?\s]*@/gi;
const BEARER_RE = /(bearer\s+)(\S{8,})/gi;
const BASIC_RE = /(basic\s+)(\S+)/gi;
const PEM_RE = /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )?PRIVATE KEY-----|$)/g;
const API_KEY_RE = /(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|\bAKIA[0-9A-Z]{16}\b|\bsk_(?:live|test)_[A-Za-z0-9]{10,}|\brk_(?:live|test)_[A-Za-z0-9]{10,}|\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}|\bxox[baprs]-[A-Za-z0-9-]{10,}|\bAIza[0-9A-Za-z_-]{35}\b)/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const AUTH_RE = /\b((?:proxy-)?authorization)(\s*[:=]\s*)([^\r\n]+)/gi;
// Queries, fragment parameters, and form bodies share name=value encoding.
const QUERY_RE = /(^|[?&#\s])([^?&#\s="'<>]+)(\s*=\s*)("(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|(?:\\(?!["'])|[^&#\s"'<>\\])*)/g;
const HEADER_RE = /\b([A-Za-z][A-Za-z0-9_-]*)([ \t]*:[ \t]*)/g;
const CONFIG_LINE_RE = /^([ \t]*)([A-Z_][A-Z0-9_]*)([ \t]*=[ \t]*)([^\r\n]*)/gm;
const URL_PATH_RE = /(\bhttps?:\/\/[^/?#\s"'<>]+)([^?#\s"'<>]*)/gi;
const QUERY_SECRET = new Set(["key", "sig", "code", "codeverifier"]);
const ASSIGN_RE = /\b([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)/g;

const SECRET_EXACT = new Set([
	"authorization",
	"proxyauthorization",
	"cookie",
	"setcookie",
	"password",
	"passwd",
	"secret",
	"secrets",
	"signature",
	"token",
	"apikey",
	"accesstoken",
	"refreshtoken",
	"idtoken",
	"clientsecret",
	"privatekey",
	"hmacsecret",
	"credential",
	"credentials",
	"bearer",
	"webhookkey",
	"accessclientid",
	"accessclientsecret",
	"xhubsignature256",
]);

const SECRET_SUFFIX = [
	"secrets",
	"signature",
	"authorization",
	"token",
	"secret",
	"password",
	"passwd",
	"credential",
	"credentials",
	"apikey",
	"clientsecret",
	"privatekey",
	"webhookkey",
	"accessclientid",
	"accessclientsecret",
	"cookie",
];

/** Decode form names without allowing malformed escapes to hide adjacent ASCII. */
function parameterName(name: string): string {
	return name.replace(/\+/g, " ").replace(/(?:%[0-9a-f]{2})+/gi, (encoded) => {
		try { return decodeURIComponent(encoded); }
		catch {
			return encoded.replace(/%([0-7][0-9a-f])/gi, (_all, hex: string) => String.fromCharCode(parseInt(hex, 16)));
		}
	});
}

function compactName(name: string): string {
	return name.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** True when this label is a credential, not a normal field such as name, key, url, or preset. */
function secretName(name: string): boolean {
	const compact = compactName(name);
	if (!compact || compact === "key" || compact === "name" || compact === "value" || compact === "id") return false;
	if (SECRET_EXACT.has(compact)) return true;
	return SECRET_SUFFIX.some((suffix) => compact.length > suffix.length && compact.endsWith(suffix));
}

function replaceAll(value: string, pattern: RegExp, replacement: string | ((...args: string[]) => string)): string {
	pattern.lastIndex = 0;
	return value.replace(pattern, replacement as (substring: string, ...args: string[]) => string);
}

/** End index of a single- or double-quoted value, including its closer. `-1` when `start` is not a quote. An unclosed quote runs to the end. */
function quotedValueEnd(text: string, start: number): number {
	const quote = text[start];
	if (quote !== '"' && quote !== "'") return -1;
	for (let i = start + 1; i < text.length; i += 1) {
		if (text[i] === "\\") {
			i += 1;
			continue;
		}
		if (text[i] === quote) return i + 1;
	}
	return text.length;
}

function unquotedValueEnd(text: string, start: number): number {
	let i = start;
	while (i < text.length && !/\s/.test(text[i])) i += 1;
	return i;
}

/** Serialized JSON strings were already inspected as decoded containers. */
function jsonStringSpans(text: string): [number, number][] {
	const strings: [number, number][] = [];
	for (let i = 0; i < text.length; i += 1) {
		if (text[i] !== '"') continue;
		const end = quotedValueEnd(text, i);
		try { JSON.parse(text.slice(i, end)); strings.push([i, end]); }
		catch { /* Malformed strings still need the text scanners. */ }
		i = end - 1;
	}
	return strings;
}

/** Inspect header labels after log prefixes such as Error:, preserving line endings. */
function redactHeaderLines(text: string): string {
	const strings = jsonStringSpans(text);
	const pattern = new RegExp(HEADER_RE.source, "g");
	let out = "";
	let last = 0;
	let match: RegExpExecArray | null;
	while ((match = pattern.exec(text)) !== null) {
		if (!secretName(match[1]) || strings.some(([start, end]) => match!.index >= start && match!.index < end)) continue;
		const start = pattern.lastIndex;
		let end = start;
		while (end < text.length && !/[\r\n]/.test(text[end])) end += 1;
		if (end === start) continue;
		out += text.slice(last, start) + REDACTED;
		last = end;
		pattern.lastIndex = end;
	}
	return out + text.slice(last);
}

/** A secret assignment loses its whole value. */
function redactAssignments(text: string): string {
	const pattern = new RegExp(ASSIGN_RE.source, "g");
	// Parameters were handled as complete name/value pairs; do not reinterpret
	// their names or consume following parameters as part of an assignment.
	const parameters = Array.from(text.matchAll(new RegExp(QUERY_RE.source, "g")));
	let parameter = 0;
	let out = "";
	let last = 0;
	let match: RegExpExecArray | null;
	while ((match = pattern.exec(text)) !== null) {
		while (parameter < parameters.length && parameters[parameter].index + parameters[parameter][0].length <= match.index) parameter += 1;
		if (parameter < parameters.length && parameters[parameter].index <= match.index) continue;
		const name = match[1] ?? "";
		if (!secretName(name)) continue;
		const sep = match[2] ?? "=";
		const valueStart = match.index + match[0].length;
		const quoted = quotedValueEnd(text, valueStart);
		const valueEnd = quoted >= 0 ? quoted : unquotedValueEnd(text, valueStart);
		out += text.slice(last, match.index);
		out += secretName(name) && valueEnd > valueStart ? `${name}${sep}${REDACTED}` : text.slice(match.index, valueEnd);
		last = valueEnd;
		pattern.lastIndex = valueEnd;
	}
	return out + text.slice(last);
}

/** Read one JSON value in log text without stopping at delimiters inside strings. */
function jsonValueEnd(text: string, start: number): number {
	if (text[start] === '"') return quotedValueEnd(text, start);
	if (text[start] === "[" || text[start] === "{") {
		const closers = [text[start] === "[" ? "]" : "}"];
		for (let i = start + 1; i < text.length; i += 1) {
			const char = text[i];
			if (char === '"') i = quotedValueEnd(text, i) - 1;
			else if (char === "[" || char === "{") closers.push(char === "[" ? "]" : "}");
			else if (char === closers[closers.length - 1]) {
				closers.pop();
				if (!closers.length) return i + 1;
			}
		}
		return text.length;
	}
	let end = start;
	while (end < text.length && !/[\s,}\]]/.test(text[end])) end += 1;
	return end;
}

/** Preserve surrounding log text and JSON formatting while removing complete secret values. */
function redactJsonFields(text: string, depth: number, cache: Map<string, string>): string {
	let out = "";
	let last = 0;
	for (let i = 0; i < text.length; i += 1) {
		if (text[i] !== '"') continue;
		const keyEnd = quotedValueEnd(text, i);
		let cursor = keyEnd;
		while (/\s/.test(text[cursor] ?? "") && cursor < text.length) cursor += 1;
		if (text[cursor] === ":") {
			let name: string;
			try { name = JSON.parse(text.slice(i, keyEnd)); }
			catch { i = keyEnd - 1; continue; }
			if (secretName(name)) {
				cursor += 1;
				while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
				const end = jsonValueEnd(text, cursor);
				if (end > cursor) {
					out += text.slice(last, cursor) + JSON.stringify(REDACTED);
					last = end;
					i = end - 1;
					continue;
				}
			}
		}
		// JSON string values may contain another serialized document or URL.
		if (text[cursor] !== ":") {
			try {
				const decoded: string = JSON.parse(text.slice(i, keyEnd));
				const cleaned = redactNested(decoded, depth + 1, cache);
				if (cleaned !== decoded) {
					out += text.slice(last, i) + JSON.stringify(cleaned);
					last = keyEnd;
				}
			} catch { /* Text passes also inspect malformed log strings. */ }
		}
		i = keyEnd - 1;
	}
	return out + text.slice(last);
}

/** Inspect encoded containers, preserving their encoding when unchanged. */
function redactNested(value: string, depth: number, cache = new Map<string, string>()): string {
	// Each recursive span is a failure boundary. Never return untrusted content
	// after a scanner/codec failure: it may still contain credentials. In
	// particular, encodeURIComponent rejects unpaired UTF-16 surrogates.
	try {
		// Fail closed on excessively nested untrusted input, without overflowing.
		if (depth >= 64) return REDACTED;
		// Containers and the encoded-content pass can reach the same text. Share
		// results within this call so repeated encodings do not multiply the work.
		const key = depth + ":" + value;
		const cached = cache.get(key);
		if (cached !== undefined) return cached;
		const text = redactText(value, depth, cache);
		const decoded = parameterName(text);
		let result = text;
		if (decoded !== text) {
			const cleaned = redactNested(decoded, depth + 1, cache);
			if (cleaned !== decoded) result = encodeURIComponent(cleaned);
		}
		cache.set(key, result);
		return result;
	} catch {
		return REDACTED;
	}
}

/** Mask complete standalone environment values, including multiline JSON. */
function redactEnvironmentLines(text: string): string {
	const pattern = new RegExp(CONFIG_LINE_RE.source, "gm");
	let out = "";
	let last = 0;
	let match: RegExpExecArray | null;
	while ((match = pattern.exec(text)) !== null) {
		const [, indent, name, sep, item] = match;
		const structured = item.startsWith("{") || item.startsWith("[");
		const parameterList = /^[^\s<>]*[&#][^?&#\s="'<>]+[ \t]*=/.test(item) && !structured;
		// Quoted values and a trailing empty assignment retain their existing
		// quote/newline-aware scanners. Form lists preserve public parameters.
		if (!secretName(name) || !item || /^["']/.test(item) || parameterList || /\b[A-Za-z_][A-Za-z0-9_]*\s*=\s*$/.test(item)) continue;
		const start = match.index + indent.length + name.length + sep.length;
		const end = structured ? jsonValueEnd(text, start) : pattern.lastIndex;
		out += text.slice(last, start) + REDACTED;
		last = end;
		pattern.lastIndex = end;
	}
	return out + text.slice(last);
}

/** Remove secret text. The words around it stay. */
function redactText(value: string, depth: number, cache: Map<string, string>): string {
	let text = redactJsonFields(value, depth, cache);
	// Remove multiline keys before an assignment can discard their BEGIN marker.
	text = replaceAll(text, PEM_RE, REDACTED);
	text = redactEnvironmentLines(text);
	text = replaceAll(text, JWT_RE, REDACTED);
	text = replaceAll(text, API_KEY_RE, REDACTED);
	text = replaceAll(text, TOKEN_RE, REDACTED);
	text = replaceAll(text, BEARER_RE, `$1${REDACTED}`);
	text = replaceAll(text, BASIC_RE, `$1${REDACTED}`);
	text = redactHeaderLines(text);
	const authStrings = jsonStringSpans(text);
	text = text.replace(AUTH_RE, (all, name: string, sep: string, rest: string, offset: number) => {
		if (authStrings.some(([start, end]) => offset >= start && offset < end)) return all;
		if (rest.trim().length < 8 && !/bearer|basic/i.test(rest)) return `${name}${sep}${rest}`;
		return `${name}${sep}${REDACTED}`;
	});
	text = replaceAll(text, USERINFO_RE, `$1${REDACTED}@`);
	// Known credential paths also occur without an origin in request logs.
	text = text.replace(/(\/webhooks\/)\d+\/[^/?#\s"'<>]+/gi, `$1${REDACTED}/${REDACTED}`)
		.replace(/(\/(?:hooks|webhooks)\/)[^/?#\s"'<>]+/gi, `$1${REDACTED}`)
		.replace(/\/bot[0-9]+:[^/?#\s"'<>]+/gi, `/bot${REDACTED}`);
	text = replaceAll(text, URL_PATH_RE, (_all, origin, path) => origin + path.replace(/\/[^/]{16,}/g, `/${REDACTED}`));
	const cleanParameter = (all: string, sep: string, name: string, assignment: string, item: string): string => {
		let decoded = name;
		// Each decoding step shortens an escaped name; repeated encoding must
		// not turn a credential label into an ordinary container.
		while (true) {
			const next = parameterName(decoded);
			if (next === decoded) break;
			decoded = next;
		}
		let setup = false;
		if (decoded.trim().toLowerCase() === "t") {
			let candidate = item.replace(/^["']|["']$/g, "");
			while (true) {
				const next = parameterName(candidate);
				if (next === candidate) break;
				candidate = next;
			}
			setup = /^[A-Za-z0-9_-]{16,}/.test(candidate);
		}
		if (!item) return all;
		if (!secretName(decoded) && !QUERY_SECRET.has(compactName(decoded)) && !setup) {
			const quote = item[0];
			const wrapped = (quote === '"' || quote === "'") && item.endsWith(quote) && item.length > 1;
			const cleaned = wrapped ? quote + redactNested(item.slice(1, -1), depth + 1, cache) + quote : redactNested(item, depth + 1, cache);
			return `${sep}${name}${assignment}${cleaned}`;
		}
		return `${sep}${name}${assignment}${REDACTED}`;
	};
	const strings = jsonStringSpans(text);
	const parameters = new RegExp(QUERY_RE.source, "g");
	let out = "";
	let last = 0;
	let match: RegExpExecArray | null;
	while ((match = parameters.exec(text)) !== null) {
		// JSON strings have already been inspected as decoded containers. Do
		// not reinterpret their closing quotes as part of a URL credential.
		if (strings.some(([start, end]) => match!.index >= start && match!.index < end)) continue;
		// A quote opens a value only at its start (including a nested URL's
		// assignment). Other quotes are characters in the unquoted value.
		const valueStart = match.index + match[1].length + match[2].length + match[3].length;
		const quoted = quotedValueEnd(text, valueStart);
		let end = quoted >= 0 ? quoted : valueStart;
		while (end < text.length && !/[&#\s<>]/.test(text[end])) {
			if ((text[end] === '"' || text[end] === "'") && (quoted >= 0 || text[end - 1] === "=")) end = quotedValueEnd(text, end);
			else end += 1;
		}
		match[4] = text.slice(valueStart, end);
		match[0] = text.slice(match.index, end);
		parameters.lastIndex = end;
		const cleaned = cleanParameter(match[0], match[1], match[2], match[3], match[4]);
		if (cleaned === match[0]) {
			// An ordinary container is not evidence that its contents are safe.
			// Inspect nested delimiters even when its value ends at a quote.
			parameters.lastIndex = match.index + match[1].length + match[2].length + match[3].length;
			continue;
		}
		out += text.slice(last, match.index) + cleaned;
		last = parameters.lastIndex;
	}
	text = out + text.slice(last);

	text = redactAssignments(text);

	return text;
}

function own(record: Record<string, unknown>, name: string): { key: string; value: unknown } | null {
	for (const key of Object.keys(record)) {
		if (key.toLowerCase() === name) return { key, value: record[key] };
	}
	return null;
}

function pairLabel(record: Record<string, unknown>): string {
	const name = own(record, "name");
	const key = own(record, "key");
	if (name && typeof name.value === "string" && secretName(name.value)) return name.value;
	if (key && typeof key.value === "string" && secretName(key.value)) return key.value;
	return "";
}

function walk(value: unknown, seen: WeakSet<object>): unknown {
	if (typeof value === "string") return redactNested(value, 0);
	if (!value || typeof value !== "object") return value;
	if (seen.has(value)) return REDACTED;
	seen.add(value);
	if (Array.isArray(value)) {
		if (value.length === 2 && typeof value[0] === "string" && secretName(value[0])) return [value[0], REDACTED];
		return value.map((item) => walk(item, seen));
	}
	const proto = Object.getPrototypeOf(value);
	if (value instanceof Error) {
		// Error message, stack, cause and AggregateError.errors are usually
		// non-enumerable. Copy descriptors without retaining raw values or
		// invoking untrusted accessors. Preserve the Error subtype.
		const out = new Error();
		Object.setPrototypeOf(out, proto);
		delete out.stack;
		for (const key of Reflect.ownKeys(value)) {
			const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
			const item = "value" in descriptor && !(typeof key === "string" && secretName(key))
				? walk(descriptor.value, seen) : REDACTED;
			Object.defineProperty(out, key, { value: item, enumerable: descriptor.enumerable, configurable: true, writable: true });
		}
		return out;
	}
	if (value instanceof URL) return redactNested(value.href, 0);
	if (value instanceof URLSearchParams) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of value.entries()) {
			const clean = secretName(k) || QUERY_SECRET.has(compactName(k)) ? REDACTED : redactNested(v, 0);
			if (Object.hasOwn(out, k)) {
				const prev = out[k];
				out[k] = Array.isArray(prev) ? [...prev, clean] : [prev, clean];
			} else out[k] = clean;
		}
		return out;
	}
	if (typeof Headers !== "undefined" && value instanceof Headers) {
		const out: Record<string, unknown> = {};
		value.forEach((v, k) => {
			out[k] = secretName(k) ? REDACTED : redactNested(v, 0);
		});
		return out;
	}
	if (value instanceof Map) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of value.entries()) {
			const key = typeof k === "string" ? k : String(walk(k, seen));
			out[key] = secretName(key) ? REDACTED : walk(v, seen);
		}
		return out;
	}
	if (value instanceof Set) {
		return [...value].map((item) => walk(item, seen));
	}
	if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
	if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return REDACTED;
	if (proto !== Object.prototype && proto !== null) {
		const out: Record<string, unknown> = {};
		let hasData = false;
		for (const key of Object.keys(value)) {
			const desc = Object.getOwnPropertyDescriptor(value, key);
			if (!desc) continue;
			hasData = true;
			if (!("value" in desc) || secretName(key)) {
				out[key] = REDACTED;
			} else {
				out[key] = walk(desc.value, seen);
			}
		}
		return hasData ? out : REDACTED;
	}
	const record = value as Record<string, unknown>;
	const hidden = new Set<string>();
	const valueField = own(record, "value");
	if (valueField && pairLabel(record)) hidden.add(valueField.key);
	const out: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(record)) {
		if (hidden.has(key) || secretName(key)) {
			out[key] = REDACTED;
			continue;
		}
		out[key] = walk(item, seen);
	}
	return out;
}

/**
 * Copy `value` with secrets removed.
 * A `{ name, value }` or `{ key, value }` pair, and a `[name, value]` pair, lose `value`
 * when that name is a secret. A pair whose name is an ordinary field stays.
 */
export function sanitized<T>(value: T): T {
	return walk(value, new WeakSet()) as T;
}

/** Remove secrets from text. An object is copied with {@link sanitized}. */
export function redact(value: string): string;
export function redact(value: unknown): unknown;
export function redact(value: unknown): unknown {
	if (typeof value === "string") return redactNested(value, 0);
	return sanitized(value);
}
