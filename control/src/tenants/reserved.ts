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

const LABEL_DOMAIN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * Platform-wide key of an agent: the bare name on the deployment's first tenant domain (`domain` ""), and its
 * host `<name>.<domain>` on any other. A name has no dot, so the first dot ends it. The same name on two domains
 * is two different agents. The data-plane directory key is `tenant:<label>`, and dashboard routes take the label
 * where they took the name.
 */
export function tenantLabel(name: string, domain: string): string {
	return domain ? `${name}.${domain}` : name;
}

/**
 * Name and stored domain ("" for the first tenant domain) of a label, or null when it is malformed. The
 * unreleased `<name>@<domain>` form is read too.
 */
export function parseTenantLabel(label: string): { name: string; domain: string } | null {
	const value = (label || "").trim().toLowerCase();
	const at = value.search(/[.@]/);
	const name = at < 0 ? value : value.slice(0, at);
	const domain = at < 0 ? "" : value.slice(at + 1);
	if (!TENANT_NAME.test(name)) return null;
	if (at >= 0 && !LABEL_DOMAIN.test(domain)) return null;
	return { name, domain };
}

/**
 * Domain to store for a new agent: "" when it is the deployment's first tenant domain (or there is no first
 * domain to compare with), otherwise the chosen domain, normalized.
 */
export function storedTenantDomain(chosen: string | undefined, primary: string | undefined): string {
	const norm = (v: string | undefined) => (v || "").trim().toLowerCase().replace(/^\.+|\.+$/g, "");
	const d = norm(chosen);
	const p = norm(primary);
	return !p || !d || d === p ? "" : d;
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
