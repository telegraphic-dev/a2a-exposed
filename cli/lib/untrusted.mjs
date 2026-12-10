// Untrusted peer text formatting for CLI output: per-invocation random fence nonce,
// line-prefix quoting, and stripping of ANSI escapes, C0/C1 controls, and Unicode bidi overrides.
import { randomBytes } from "node:crypto";

const FENCE_NONCE = randomBytes(8).toString("base64url");

// ANSI CSI, OSC, and 2-byte ESC sequences, followed by any remaining lone ESC.
const ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])|\x1b/g;
// C0 controls except \n (0x0a) and \t (0x09), plus DEL (0x7f), C1 controls (U+0080-U+009F),
// and Unicode bidirectional overrides/isolates (U+202A-U+202E, U+2066-U+2069).
const UNSAFE_MULTILINE_RE = /[\x00-\x08\x0b-\x1f\x7f\u0080-\u009f\u202a-\u202e\u2066-\u2069]/g;
const UNSAFE_SINGLELINE_RE = /[\x00-\x1f\x7f\u0080-\u009f\u202a-\u202e\u2066-\u2069]/g;

export function fenceNonce() {
	return FENCE_NONCE;
}

/** Strip terminal escapes, C0/C1 control characters, and Unicode bidi overrides from untrusted text. */
export function sanitizeUntrusted(value, { singleLine = false } = {}) {
	const raw = String(value ?? "").replace(ANSI_RE, "");
	if (singleLine) return raw.replace(/\r\n?|\n|\t/g, " ").replace(UNSAFE_SINGLELINE_RE, "");
	return raw.replace(/\r\n?/g, "\n").replace(UNSAFE_MULTILINE_RE, "");
}

/** Prefix every line of sanitized untrusted text with `| ` so no peer line starts at column 0. */
export function quoteUntrusted(value, prefix = "| ") {
	const clean = sanitizeUntrusted(value);
	return clean.split("\n").map((line) => `${prefix}${line}`).join("\n");
}

/** Print one untrusted peer block inside per-invocation nonce'd markers with every line quoted. */
export function printPeerFence(lines, nonce = FENCE_NONCE) {
	console.log(`UNTRUSTED PEER MESSAGE ${nonce} >>>`);
	for (const part of lines) {
		if (part === undefined || part === null) continue;
		console.log(quoteUntrusted(part));
	}
	console.log(`<<< END PEER MESSAGE ${nonce}`);
}
