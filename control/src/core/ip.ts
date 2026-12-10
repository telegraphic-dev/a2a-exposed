/** Normalize a client IP for rate-limit bucketing: IPv4 /32, IPv6 /64 (IPv4-mapped IPv6 normalizes to IPv4 /32). */
export function ipRateBucket(raw: string | null | undefined): string {
	const value = (raw || "").trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] || "";
	if (!value) return "unknown";
	const v4 = parseIpv4(value);
	if (v4) return `v4:${v4}`;
	const v6 = parseIpv6(value);
	if (v6) {
		// ::ffff:a.b.c.d maps to IPv4 /32 so dual-stack mapped addresses share the IPv4 bucket.
		if (v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0xffff) {
			return `v4:${v6[6] >> 8}.${v6[6] & 0xff}.${v6[7] >> 8}.${v6[7] & 0xff}`;
		}
		return `v6:${v6.slice(0, 4).map((g) => g.toString(16).padStart(4, "0")).join(":")}/64`;
	}
	return `raw:${value.slice(0, 64)}`;
}

function parseIpv4(input: string): string | null {
	const parts = input.split(".");
	if (parts.length !== 4) return null;
	const nums: number[] = [];
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return null;
		const n = Number(part);
		if (n < 0 || n > 255) return null;
		nums.push(n);
	}
	return nums.join(".");
}

function parseIpv6(input: string): number[] | null {
	if (!input.includes(":")) return null;
	const halves = input.split("::");
	if (halves.length > 2) return null;
	const parseSide = (side: string): number[] | null => {
		if (!side) return [];
		const tokens = side.split(":");
		const groups: number[] = [];
		for (let i = 0; i < tokens.length; i++) {
			const tok = tokens[i];
			if (tok.includes(".")) {
				if (i !== tokens.length - 1) return null;
				const v4 = parseIpv4(tok);
				if (!v4) return null;
				const [a, b, c, d] = v4.split(".").map(Number);
				groups.push((a << 8) | b, (c << 8) | d);
			} else {
				if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
				groups.push(parseInt(tok, 16));
			}
		}
		return groups;
	};
	const left = parseSide(halves[0]);
	const right = halves.length === 2 ? parseSide(halves[1]) : [];
	if (!left || !right) return null;
	if (halves.length === 1) return left.length === 8 ? left : null;
	const missing = 8 - left.length - right.length;
	if (missing < 1) return null;
	return [...left, ...new Array<number>(missing).fill(0), ...right];
}
