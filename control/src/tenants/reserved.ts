/**
 * Host labels that are not tenant names (platform routes, auth/identity endpoints,
 * email/DNS infrastructure, and common overlay subdomains). Personal names stay out of this tree.
 */
export const RESERVED_NAMES = new Set([
	"www", "app", "api", "a2a", "docs", "content", "status", "admin", "mail", "blog",
	"help", "support", "auth", "login", "logout", "signin", "signup", "register",
	"mcp", "oauth", "oauth2", "oidc", "sso", "id", "account", "accounts", "dashboard",
	"security", "mta-sts", "autodiscover", "billing", "hosted", "pricing",
	"agent", "agents", "demo", "cdn", "static", "assets", "media", "files",
	"staging", "prod", "production", "control", "relay", "events", "feedback",
	"well-known", "metrics", "health", "portal", "console", "settings",
	"webhook", "webhooks", "token", "tokens", "internal", "system", "root",
	"postmaster", "hostmaster", "webmaster", "abuse", "smtp", "imap", "pop", "ftp",
	"ns1", "ns2", "legal", "privacy", "terms", "about", "contact", "enterprise",
]);

/** 4–32 characters, the same shape the data-plane directory accepts. */
export const TENANT_NAME = /^[a-z0-9](?:[a-z0-9-]{2,30}[a-z0-9])$/;

/**
 * Extract leftmost DNS labels from hostnames or URLs served by the overlay app so they can
 * be reserved automatically alongside RESERVED_NAMES. When `tenantDomain` is supplied, only
 * direct subdomains of `.<tenantDomain>` are included.
 */
export function reservedLabelsFromHostnames(hostnames: Iterable<string>, tenantDomain?: string): Set<string> {
	const out = new Set<string>();
	const suffix = tenantDomain ? `.${tenantDomain.trim().toLowerCase().replace(/^\.+|\.+$/g, "")}` : "";
	for (const raw of hostnames) {
		const trimmed = (raw || "").trim().toLowerCase();
		if (!trimmed) continue;
		let host = trimmed;
		if (trimmed.includes("://")) {
			try { host = new URL(trimmed).hostname.toLowerCase(); } catch { continue; }
		} else {
			host = trimmed.split("/")[0].split(":")[0].replace(/\.+$/, "");
		}
		if (!host || !host.includes(".")) continue;
		if (suffix) {
			if (!host.endsWith(suffix) || host.length <= suffix.length) continue;
			const sub = host.slice(0, -suffix.length);
			if (!sub.includes(".")) out.add(sub);
		} else {
			const label = host.split(".")[0];
			if (label) out.add(label);
		}
	}
	return out;
}

export function tenantNameProblem(name: string, extraReserved?: Iterable<string>): string {
	const normalized = name.trim().toLowerCase();
	if (!normalized) return "invalid_name";
	if (RESERVED_NAMES.has(normalized)) return "reserved_name";
	if (extraReserved) {
		for (const item of extraReserved) {
			if (item.trim().toLowerCase() === normalized) return "reserved_name";
		}
	}
	if (normalized.startsWith("xn--")) return "reserved_name";
	if (!TENANT_NAME.test(normalized)) return "invalid_name";
	return "";
}
