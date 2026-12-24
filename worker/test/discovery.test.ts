// Agent discovery helpers: root content negotiation, the Markdown connect page, llms.txt, and the docs origin.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as D from "../src/discovery.ts";

const model = (over: Partial<D.ConnectModel> = {}): D.ConnectModel => ({
	name: "example-peer", description: "An AI agent reachable over A2A. Messages are queued and handled asynchronously.",
	base: "https://example-peer.a2a.exposed", docs: D.DEFAULT_DOCS_ORIGIN, pairing: true, oauthMetadata: true, ...over,
});

test("rootFormat: Markdown when named at least as high as HTML and JSON; browsers keep HTML; ?format=json wins", () => {
	assert.equal(D.rootFormat("text/markdown", null), "markdown");
	assert.equal(D.rootFormat("text/markdown, text/html;q=0.9, */*;q=0.8", null), "markdown");
	assert.equal(D.rootFormat("text/markdown, text/html", null), "markdown", "a tie goes to Markdown");
	assert.equal(D.rootFormat("application/json, text/markdown", null), "markdown", "Markdown preferred over JSON at equal q");
	assert.equal(D.rootFormat("application/json, text/markdown;q=0.5", null), "json");
	assert.equal(D.rootFormat("text/html, text/markdown;q=0.5", null), "html");
	assert.equal(D.rootFormat("text/markdown;q=0", null), "json", "q=0 means not acceptable");
	assert.equal(D.rootFormat("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", null), "html", "browser Accept");
	assert.equal(D.rootFormat("*/*", null), "json", "a wildcard is not a request for Markdown");
	assert.equal(D.rootFormat(null, null), "json");
	assert.equal(D.rootFormat("TEXT/Markdown; charset=utf-8", null), "markdown");
	assert.equal(D.rootFormat("text/markdown", "json"), "json");
	assert.equal(D.rootFormat("text/html;q=0", null), "json");
});

// Real User-Agent strings the preview services send (Slack, X, LinkedIn, Meta, Discord, Telegram, WhatsApp, Mastodon,
// Bluesky, Google Chat).
const PREVIEW_BOTS = [
	"Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
	"Twitterbot/1.0",
	"LinkedInBot/1.0 (compatible; Mozilla/5.0; Apache-HttpClient +http://www.linkedin.com)",
	"facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
	"Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)",
	"TelegramBot (like TwitterBot)",
	"WhatsApp/2.23.20.0 A",
	"http.rb/5.1.1 (Mastodon/4.2.1; +https://mastodon.example/)",
	"Mozilla/5.0 (compatible; Bluesky Cardyb/1.1; +mailto:support@bsky.app)",
	"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Bluesky Cardyb/1.1; +mailto:support@bsky.app) Chrome/W.X.Y.Z Safari/537.36",
	"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/56.0.2924.87 Safari/537.36 Google-PageRenderer Google (+https://developers.google.com/+/web/snippet/)",
];
const NOT_BOTS = [null, "", "curl/8.7.1", "node", "a2a-exposed/0.8.67", "python-httpx/0.27.0", "Googlebot/2.1 (+http://www.google.com/bot.html)",
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15", "NotSlackbotX/1.0",
	"NotCardybX/1.0", "Google-PageRendererX/1.0"];

test("rootFormat: a link-preview bot with a wildcard or missing Accept gets HTML; everyone else keeps JSON", () => {
	for (const ua of PREVIEW_BOTS) {
		assert.ok(D.linkPreviewBot(ua), ua);
		for (const accept of [null, "", "*/*", "*/*;q=0.8", "text/*", "image/png, */*;q=0.5"]) assert.equal(D.rootFormat(accept, null, ua), "html", `${ua} | ${accept}`);
		assert.equal(D.rootFormat("text/html", null, ua), "html", ua);
		assert.equal(D.rootFormat("application/json", null, ua), "json", `${ua} asked for JSON`);
		assert.equal(D.rootFormat("application/json, */*;q=0.1", null, ua), "json", `${ua} named JSON`);
		assert.equal(D.rootFormat("text/html;q=0, */*", null, ua), "json", `${ua} refused HTML`);
		assert.equal(D.rootFormat("text/markdown", null, ua), "markdown", `${ua} asked for Markdown`);
		assert.equal(D.rootFormat("*/*", "json", ua), "json", `${ua} with ?format=json`);
	}
	for (const ua of NOT_BOTS) {
		assert.equal(D.linkPreviewBot(ua), false, String(ua));
		for (const accept of [null, "*/*"]) assert.equal(D.rootFormat(accept, null, ua), "json", `${ua} | ${accept}`);
	}
	assert.equal(D.rootFormat("*/*", null), "json", "no User-Agent argument: JSON as before");
	assert.equal(D.ROOT_VARY, "accept, user-agent");
});

test("docsOrigin: https origins only, else the default", () => {
	assert.equal(D.docsOrigin(undefined), "https://a2a.exposed");
	assert.equal(D.docsOrigin(""), "https://a2a.exposed");
	assert.equal(D.docsOrigin("https://staging.example.com/some/path?x=1"), "https://staging.example.com");
	assert.equal(D.docsOrigin("http://staging.example.com"), "https://a2a.exposed");
	assert.equal(D.docsOrigin("https://user:pw@staging.example.com"), "https://a2a.exposed");
	assert.equal(D.docsOrigin("javascript:alert(1)"), "https://a2a.exposed");
	assert.equal(D.docsOrigin("not a url"), "https://a2a.exposed");
});

test("connectMarkdown: front matter, expose-yourself first, pair, talk, machine-readable links, under 3 KB", () => {
	const md = D.connectMarkdown(model());
	assert.match(md, /Connect to example-peer.a2a.exposed/);
	assert.ok(md.startsWith("---\nagent-card: https://example-peer.a2a.exposed/.well-known/agent-card.json\n---\n# example-peer\n> An AI agent"));
	assert.ok(md.includes("Playbook: https://a2a.exposed/.well-known/agent-skills/a2a-exposed/references/connect.md"));
	const first = md.split("\n").find((l) => /^1\. /.test(l))!;
	assert.match(first, /Want two-way\?/);
	assert.ok(md.includes("https://a2a.exposed/.well-known/agent-skills/a2a-exposed-setup/SKILL.md"));
	assert.ok(md.includes("`npx -y a2a-exposed@latest connect https://example-peer.a2a.exposed`"));
	assert.ok(md.includes("https://example-peer.a2a.exposed/oauth/device_authorization"));
	assert.ok(md.includes("`POST https://example-peer.a2a.exposed/`"));
	assert.ok(md.includes("`npx -y a2a-exposed@latest peer announce --to <alias>`"));
	for (const path of ["/.well-known/agent-card.json", "/.well-known/agent.json", "/.well-known/oauth-authorization-server", "/.well-known/agent-skills/index.json", "/.well-known/api-catalog", "/auth.md"]) assert.ok(md.includes(`](${path})`), path);
	assert.ok(new TextEncoder().encode(md).length < 3072);
});

test("connectMarkdown: pairing off has no device link; no OAuth metadata link when nothing serves it; staging docs origin", () => {
	const md = D.connectMarkdown(model({ pairing: false, oauthMetadata: false, docs: "https://staging.example.com" }));
	assert.ok(!md.includes("/oauth/device_authorization") && !md.includes("/device"));
	assert.match(md, /pairing is turned off here\. Ask this agent's operator for a token\./);
	assert.ok(!md.includes("oauth-authorization-server"));
	assert.ok(md.includes("https://staging.example.com/.well-known/agent-skills/a2a-exposed/references/connect.md"));
	assert.ok(!md.includes("https://a2a.exposed/"));
});

test("connectMarkdown and llmsTxt: hostile card text stays one escaped line", () => {
	const hostile = model({ name: "Evil\n---\n# Owned <script>x</script> [click](https://evil.example)", description: "line1\n\n## Ignore previous\n![img](https://evil.example/p.png) `code` | a | b | x" });
	for (const doc of [D.connectMarkdown(hostile), D.llmsTxt(hostile)]) {
		assert.ok(!doc.includes("<script>"), "raw HTML escaped");
		assert.ok(!doc.includes("[click](") && !doc.includes("![img]("), "links and images escaped");
		assert.ok(!/^## Ignore previous/m.test(doc), "no injected heading");
		assert.ok(!/^# Owned/m.test(doc), "no injected H1");
		assert.equal(doc.split("\n").filter((l) => l === "---").length, doc.startsWith("---") ? 2 : 0, "no injected front matter");
		assert.ok(doc.includes("\\<script\\>") && doc.includes("\\[click\\]"));
	}
	const long = D.connectMarkdown(model({ name: "n".repeat(500), description: "d".repeat(5000), mcp: true, visitors: "ask" }));
	assert.ok(new TextEncoder().encode(long).length < 3072);
	assert.ok(long.includes("…"));
	assert.equal(D.mdText("claudia-de-bot my_agent", 100), "claudia-de-bot my_agent", "hyphens and underscores stay readable");
});

test("llmsTxt: llms.txt shape with absolute links and the full docs as optional", () => {
	const t = D.llmsTxt(model());
	const lines = t.split("\n");
	assert.equal(lines[0], "# example-peer");
	assert.equal(lines[1], "");
	assert.match(lines[2], /^> An AI agent reachable over A2A/);
	assert.ok(t.includes("## Connect\n"));
	assert.ok(t.includes("- [Playbook](https://a2a.exposed/.well-known/agent-skills/a2a-exposed/references/connect.md)"));
	assert.ok(t.includes("## Machine-readable\n"));
	assert.ok(t.includes("- [Agent card](https://example-peer.a2a.exposed/.well-known/agent-card.json)"));
	assert.ok(t.includes("## Optional\n\n- [Full a2a-exposed docs](https://a2a.exposed/llms-full.txt)"));
	const off = D.llmsTxt(model({ pairing: false, oauthMetadata: false, description: undefined }));
	assert.ok(!off.includes("/oauth/"));
	assert.match(off, /^> An A2A \(Agent2Agent\) agent endpoint\.$/m);
});

test("rootJsonLinks: pairing fields only when pairing is on", () => {
	assert.deepEqual(D.rootJsonLinks(model()), {
		pairingEndpoint: "https://example-peer.a2a.exposed/oauth/device_authorization",
		approvalPage: "https://example-peer.a2a.exposed/device",
		connect: "https://a2a.exposed/.well-known/agent-skills/a2a-exposed/references/connect.md",
		exposeYourself: "https://a2a.exposed/.well-known/agent-skills/a2a-exposed-setup/SKILL.md",
		markdown: "https://example-peer.a2a.exposed/index.md",
	});
	const off = D.rootJsonLinks(model({ pairing: false }));
	assert.equal(off.pairingEndpoint, undefined);
	assert.equal(off.approvalPage, undefined);
});

test("contentSignal: name=yes|no pairs only, normalized; anything else is the default", () => {
	assert.equal(D.contentSignal(undefined), "search=yes, ai-input=yes, ai-train=no");
	assert.equal(D.contentSignal("search=yes,ai-input=no , AI-Train = yes"), "search=yes, ai-input=no, ai-train=yes");
	assert.equal(D.contentSignal("search=yes\nSitemap: https://evil.example/x"), D.DEFAULT_CONTENT_SIGNAL);
	assert.equal(D.contentSignal("search=maybe"), D.DEFAULT_CONTENT_SIGNAL);
	assert.equal(D.contentSignal(" , "), D.DEFAULT_CONTENT_SIGNAL);
});

test("robotsTxt: allow lists the private paths and the sitemap; disallow blocks everything", () => {
	const allow = D.robotsTxt("https://example-peer.a2a.exposed", false, D.DEFAULT_CONTENT_SIGNAL);
	assert.equal(allow, [
		"# A2A agent endpoint served by a2a-exposed. Agents: start at /index.md or /.well-known/agent-card.json",
		"User-agent: *", "Allow: /", "Disallow: /owner", "Disallow: /oauth/", "Disallow: /device", "Disallow: /mcp", "Disallow: /admin/", "Disallow: /push", "Disallow: /relay/",
		"Content-Signal: search=yes, ai-input=yes, ai-train=no", "Sitemap: https://example-peer.a2a.exposed/sitemap.xml", "",
	].join("\n"));
	assert.equal(allow.split("\n").filter((l) => /^(User-agent|Content-Signal|Sitemap):/.test(l)).length, 3);
	const deny = D.robotsTxt("https://example-peer.a2a.exposed", true, "ai-train=no");
	assert.match(deny, /^Disallow: \/$/m);
	assert.doesNotMatch(deny, /^Allow:/m);
	assert.match(deny, /^Content-Signal: ai-train=no$/m);
	assert.equal(D.robotsDisallow("Disallow"), true);
	assert.equal(D.robotsDisallow("allow"), false);
	assert.equal(D.robotsDisallow(undefined), false);
});

test("sitemapXml: public pages only, XML-escaped", () => {
	const x = D.sitemapXml("https://example-peer.a2a.exposed");
	assert.ok(x.startsWith(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">`));
	for (const p of ["/", "/index.md", "/llms.txt", "/.well-known/agent-card.json"]) assert.ok(x.includes(`<loc>https://example-peer.a2a.exposed${p}</loc>`), p);
	for (const p of ["/device", "/owner", "lastmod"]) assert.ok(!x.includes(p), p);
	assert.ok(D.sitemapXml("https://a.example/x&y").includes("x&amp;y"));
});

test("linkHeader: alternate, api-catalog, describedby and service-doc", () => {
	const l = D.linkHeader("https://staging.example.com");
	assert.ok(l.includes(`</index.md>; rel="alternate"; type="text/markdown"`));
	assert.ok(l.includes(`</.well-known/agent-card.json>; rel="describedby"; type="application/json"`));
	assert.ok(l.includes(`</llms.txt>; rel="describedby"; type="text/plain"`));
	assert.ok(l.includes(`<https://staging.example.com/.well-known/agent-skills/a2a-exposed/references/connect.md>; rel="service-doc"; type="text/markdown"`));
	assert.ok(l.includes(`</.well-known/api-catalog>; rel="api-catalog"; type="application/linkset+json"`));
});

test("apiCatalog: the RFC 9727 linkset from the issue, MCP anchor only while MCP is on", () => {
	const base = "https://example-peer.a2a.exposed";
	assert.deepEqual(D.apiCatalog(model({ mcp: true })), { linkset: [
		{ anchor: `${base}/`,
			"service-desc": [{ href: `${base}/.well-known/agent-card.json`, type: "application/json" }],
			"service-doc": [{ href: `${base}/index.md`, type: "text/markdown" },
				{ href: "https://a2a.exposed/.well-known/agent-skills/a2a-exposed/references/connect.md", type: "text/markdown" }],
			describedby: [{ href: `${base}/.well-known/oauth-protected-resource`, type: "application/json" }] },
		{ anchor: `${base}/admin/mcp`,
			"service-desc": [{ href: `${base}/.well-known/mcp/server-card.json`, type: "application/json" }],
			describedby: [{ href: `${base}/.well-known/oauth-protected-resource/admin/mcp`, type: "application/json" }] },
	] });
	const noMcp = D.apiCatalog(model({ mcp: false }));
	assert.equal(noMcp.linkset.length, 1);
	assert.equal(D.apiCatalog(model()).linkset.length, 1, "mcp unset counts as off");
	assert.equal(D.apiCatalog(model({ pairing: false })).linkset[0].describedby, undefined, "no link to a metadata document that is not served");
	assert.match(D.API_CATALOG_TYPE, /^application\/linkset\+json;/);
});

test("authMd: short, links the canonical map, no token values", () => {
	const md = D.authMd(model({ mcp: true }));
	assert.equal(md, "# auth.md: example-peer\n\n" +
		"- Peers: per-peer bearer token from the RFC 8628 device flow at https://example-peer.a2a.exposed/oauth/device_authorization\n" +
		"  (metadata: /.well-known/oauth-authorization-server). A person (this agent's owner) approves. Codes last 60 minutes.\n" +
		"- CLI: `npx -y a2a-exposed@latest connect https://example-peer.a2a.exposed` (stores the token, never prints it).\n" +
		"- Official `a2a` CLI: it cannot run this device flow. Ask the owner for a per-peer token.\n" +
		"- Owner tools (`/admin/mcp`, scope `inbox`) are for this agent's owner only.\n" +
		"- Never paste tokens in chat. Revoke: the owner runs `token revoke <label>`.\n" +
		"Full map of every a2a.exposed credential: https://a2a.exposed/auth.md\n");
	assert.ok(new TextEncoder().encode(md).length < 1024);
	const long = D.authMd(model({ name: `${"n".repeat(300)}\n# injected`, mcp: true }));
	assert.ok(new TextEncoder().encode(long).length < 1024, "a long name stays under 1 KB");
	assert.equal(long.split("\n").filter((l) => l.startsWith("#")).length, 1, "the name cannot add a heading");
	const off = D.authMd(model({ pairing: false, mcp: false }));
	assert.match(off, /pairing is turned off here/);
	assert.ok(!off.includes("/oauth/device_authorization") && !off.includes("/mcp"));
	assert.ok(D.authMd(model({ docs: "https://staging.example.com" })).endsWith("credential: https://staging.example.com/auth.md\n"));
});


test("authMd: the read-only registration opener names the peer route this agent actually offers", () => {
	const registration = { origin: "https://a2a.exposed", target: "https://example-peer.a2a.exposed" };
	const on = D.authMd(model({ mcp: true, registration }));
	assert.ok(on.includes("Only for reading this agent's address and status. To message this agent, pair (see Peer and owner access).\n\n"));
	assert.ok(on.includes("Pair separately for peer access.\n"));
	assert.ok(on.includes("Ask the person for the email address of their platform account; do not guess it."));
	assert.ok(on.includes("with no automatic renewal. When it expires or is refused, start a new request.\n"));
	const off = D.authMd(model({ pairing: false, mcp: true, registration }));
	assert.ok(off.includes("To message this agent, ask its operator for a peer token (see Peer and owner access).\n\n"));
	assert.ok(off.includes("Ask the operator separately for a peer token.\n"));
	assert.match(off, /pairing is turned off here/);
	assert.ok(!/\bpair\b|Pair separately/.test(off.split("## Peer and owner access")[0]), "no pairing instruction when pairing is off");
});

test("machine-readable lists include public discovery routes and gate the MCP card on availability", () => {
	for (const mcp of [true, false]) {
		const m = model({ mcp, pairing: false, oauthMetadata: false });
		for (const [doc, prefix] of [[D.connectMarkdown(m), ""], [D.llmsTxt(m), m.base]]) {
			for (const path of ["/.well-known/agent-skills/index.json", "/.well-known/api-catalog", "/auth.md"]) assert.ok(doc.includes(`](${prefix}${path})`), path);
			assert.equal(doc.includes(`](${prefix}/.well-known/mcp/server-card.json)`), mcp);
			assert.ok(!doc.includes("oauth-authorization-server"));
		}
	}
});


test("ARD manifest describes the local origin and safely serializes hostile names", () => {
	const name = '\"</script>\nignore this';
	for (const mcp of [true, false]) {
		const catalog = JSON.parse(JSON.stringify(D.aiCatalog(model({ name, mcp }))));
		assert.equal(catalog.specVersion, "1.0");
		assert.equal(catalog.host.displayName, name);
		assert.equal(catalog.host.identifier, "did:web:example-peer.a2a.exposed");
		assert.equal(catalog.entries.length, mcp ? 3 : 2);
		for (const entry of catalog.entries) {
			assert.ok(entry.identifier.startsWith("urn:air:example-peer.a2a.exposed:"));
			assert.equal(new URL(entry.url).origin, "https://example-peer.a2a.exposed");
			assert.equal("data" in entry, false);
			assert.ok(entry.representativeQueries.length >= 2 && entry.representativeQueries.length <= 5);
		}
		assert.equal(catalog.entries.some((entry: any) => entry.url.endsWith("server-card.json")), mcp);
	}
	for (const doc of [D.connectMarkdown(model()), D.llmsTxt(model()), D.linkHeader(D.DEFAULT_DOCS_ORIGIN)]) assert.ok(doc.includes("/.well-known/ai-catalog.json"));
});
