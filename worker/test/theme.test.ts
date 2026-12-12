// Neutral inbox CSS, and the build-time WORKER_THEME check. Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PAGE_STYLE, pageStyle } from "../src/theme.ts";
import { faviconResponse, landingHeaders, landingPage, pageHeaders, pageShell } from "../src/pairing.ts";
import { applyFavicon, applyLandingTheme, applyWorkerTheme, assertBrand, assertFavicon, assertInlineCss, cssForChecks, landingThemeModule } from "../theme-build.mjs";
import { FAVICON_SVG } from "../src/favicon.ts";

test("the neutral theme is inlined once and loads nothing", () => {
	assert.equal(pageStyle(), PAGE_STYLE);
	assert.equal(PAGE_STYLE.includes("background:#fafafa"), true);
	assert.equal(PAGE_STYLE.includes("background:#1a5fb4"), true);
	assert.doesNotThrow(() => assertInlineCss(PAGE_STYLE));
	const html = pageShell("Inbox", "nonce-1", "<p>Hello</p>");
	assert.equal(html.includes(`<style nonce="nonce-1">\n${PAGE_STYLE}\n</style>`), true);
	assert.equal((html.match(/<style/g) || []).length, 1);
	assert.equal(/<link|<script|<img|url\s*\(|@import/i.test(html), false);
});

test("the page frame puts the heading and content in one main landmark", () => {
	const html = pageShell("Approve <pairing>", "nonce-2", "<p>Code ABCD-1234</p><form method=\"post\"><button>Approve</button></form>");
	assert.equal((html.match(/<main>/g) || []).length, 1);
	assert.equal((html.match(/<\/main>/g) || []).length, 1);
	assert.match(html, /<body><main><h1>Approve &lt;pairing&gt;<\/h1><p>Code ABCD-1234<\/p><form method="post"><button>Approve<\/button><\/form><\/main><\/body><\/html>$/);
	// The style block and its nonce stay in the head, outside the landmark.
	assert.match(html, /<head>[\s\S]*<style nonce="nonce-2">[\s\S]*<\/style><\/head><body><main>/);
	assert.equal((html.match(/<style/g) || []).length, 1);
});

test("WORKER_THEME replaces the module only when the CSS stays inline", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-theme-"));
	const file = path.join(dir, "theme.css");
	const css = "@media (max-width: 40rem) { body { background: #fff; color: \\23 222; } }";
	fs.writeFileSync(file, css);
	const next = applyWorkerTheme("/work/src/theme.ts", file);
	assert.match(next || "", /export const PAGE_STYLE = /);
	assert.match(next || "", /background: #fff/);
	assert.match(next || "", /\\\\23 222/);
	assert.equal(applyWorkerTheme("/work/src/theme.ts", undefined), null);
	assert.equal(applyWorkerTheme("/work/src/index.ts", file), null);

	for (const bad of [
		"",
		"body { background: url(https://example.com/a.png); }",
		"@import 'other.css';",
		"@font-face { font-family: x; }",
		"body { background: red; } </style><script>",
		"body { background: expression(alert(1)); }",
		"a { color: javascript:alert(1); }",
		"body{background:u\\72l(https://example.com/a.png)}",
		"body{background:\\75\\72\\6c(https://example.com/a.png)}",
		"body{background:u\\000072l(https://example.com/a.png)}",
		"@\\69mport \"https://example.com/x.css\"",
		"@\\69 mport \"https://example.com/x.css\"",
		"@\\69\\6d\\70\\6f\\72\\74 \"https://example.com/x.css\"",
		"body{background:url/*x*/(https://example.com/a.png)}",
		"@font\\2d face { font-family: x; }",
		"a{\"/*\";background:url(https://example.com/a.png);content:\"*/\"}",
		"a{content:\"foo\\\"bar\";background:url(https://example.com/a.png)}",
		"a{content:\"foo\\\nbar\";background:url(https://example.com/a.png)}",
		"a{content:\"url(https://example.com/a.png)\nbackground:url(https://example.com/b.png)}",
		"body{background-image:image-set(\"https://example.com/p.png\" 1x)}",
		"body{background-image:image(\"https://example.com/p.png\")}",
		"body{background-image:-webkit-image-set(\"https://example.com/p.png\" 1x)}",
		"body{background-image:image-\\73 et(\"https://example.com/p.png\" 1x)}",
		"body{background-image:\\69mage(\"https://example.com/p.png\")}",
		"body{background-image:image-set/*x*/(\"https://example.com/p.png\" 1x)}",
	]) {
		fs.writeFileSync(file, bad);
		assert.throws(() => applyWorkerTheme("/work/src/theme.ts", file), /WORKER_THEME was refused/);
	}
	for (const ok of [
		"/* url(https://example.com/a.png) */ body { color: red }",
		"a { content: \"url(https://example.com/a.png)\" }",
		"a { content: \"foo\\\nurl(https://example.com/a.png)\" }",
		"body { color: \\3c }",
		"body { background-image: linear-gradient(#fff, #000); }",
		"a { content: \"image-set(https://example.com/p.png)\" }",
	]) {
		fs.writeFileSync(file, ok);
		assert.doesNotThrow(() => applyWorkerTheme("/work/src/theme.ts", file));
	}
	assert.throws(() => applyWorkerTheme("/work/src/theme.ts", path.join(dir, "missing.css")), /could not be read/);
});

test("the resource check decodes escapes and keeps strings and comments closed", () => {
	assert.match(cssForChecks("u\\72l(https://example.com/a.png)"), /url\(https:\/\/example.com\/a.png\)/);
	assert.match(cssForChecks("@\\69 mport \"x.css\""), /@import ""/);
	assert.equal(/url\s*\(/i.test(cssForChecks("/* url(https://example.com/a.png) */ body{color:red}")), false);
	assert.equal(/url\s*\(/i.test(cssForChecks("a{content:\"url(https://example.com/a.png)\"}")), false);
	assert.match(cssForChecks("a{\"/*\";background:url(https://example.com/a.png)}"), /url\(https:\/\/example.com\/a.png\)/);
	assert.match(cssForChecks("color:\\23 222"), /color:#222/);
});

test("the agent page keeps its own look unless WORKER_LANDING_THEME or WORKER_BRAND is set", async () => {
	const { LANDING_STYLE, BRAND } = await import("../src/landing-theme.ts");
	assert.equal(LANDING_STYLE, "");
	assert.equal(BRAND, "");
	const html = landingPage({ name: "Alice", base: "https://alice.example.com", versions: [], skills: [], pairing: true, proxy: false }, "n-1");
	assert.match(html, /<a class="brand" href="https:\/\/a2a\.exposed">a2a\.exposed<span aria-hidden="true">_<\/span><\/a>/);
	assert.equal((html.match(/<style/g) || []).length, 1);
	assert.equal(applyLandingTheme("/work/src/landing-theme.ts", undefined, undefined), null);
});

test("WORKER_LANDING_THEME appends inline CSS and WORKER_BRAND names the header", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "landing-theme-"));
	const file = path.join(dir, "landing.css");
	fs.writeFileSync(file, ":root{--bg:#fdfcfa;color-scheme:light}");
	const next = applyLandingTheme("/work/src/landing-theme.ts", file, "String Phone") || "";
	assert.match(next, /export const LANDING_STYLE = ":root\{--bg:#fdfcfa;color-scheme:light\}";/);
	assert.match(next, /export const BRAND = "String Phone";/);
	assert.match(applyLandingTheme("/work/src/landing-theme.ts", undefined, "String Phone") || "", /LANDING_STYLE = "";/);
	assert.match(applyLandingTheme("/work/src/landing-theme.ts", file, undefined) || "", /BRAND = "";/);
	assert.equal(applyLandingTheme("/work/src/theme.ts", file, "String Phone"), null);
	assert.equal(applyWorkerTheme("/work/src/landing-theme.ts", file), null);
	fs.writeFileSync(file, "body{background:url(https://example.com/a.png)}");
	assert.throws(() => applyLandingTheme("/work/src/landing-theme.ts", file, undefined), /WORKER_LANDING_THEME was refused/);
	assert.throws(() => applyLandingTheme("/work/src/landing-theme.ts", path.join(dir, "missing.css"), undefined), /WORKER_LANDING_THEME could not be read/);
	for (const bad of ["<b>x</b>", "a\nb", "x".repeat(41), "Tom & Jerry", '"quoted"'])
		assert.throws(() => applyLandingTheme("/work/src/landing-theme.ts", undefined, bad), /WORKER_BRAND was refused/);
	assert.equal(assertBrand("  String Phone "), "String Phone");
});

test("a themed module exports the brand and the style", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "landing-theme-"));
	fs.writeFileSync(path.join(dir, "landing-theme.mjs"), landingThemeModule("body{color:#1c1f26}", "String Phone"));
	const mod = await import(path.join(dir, "landing-theme.mjs"));
	assert.equal(mod.BRAND, "String Phone");
	assert.equal(mod.LANDING_STYLE, "body{color:#1c1f26}");
});

const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path d="M9 24v28h25V24z" fill="#A9BACF" stroke="#1C1F26"/></svg>';

test("pages link no icon and allow no images unless WORKER_FAVICON is set", () => {
	assert.equal(FAVICON_SVG, "");
	assert.equal(faviconResponse("GET"), null);
	assert.equal(pageShell("Inbox", "n", "<p>x</p>").includes('rel="icon"'), false);
	assert.doesNotMatch(pageHeaders("n")["content-security-policy"], /img-src/);
	assert.doesNotMatch(landingHeaders("n")["content-security-policy"], /img-src/);
	assert.equal(applyFavicon("/work/src/favicon.ts", undefined), null);
});

test("WORKER_FAVICON accepts a plain SVG drawing and refuses anything that could run or load", () => {
	assert.equal(assertFavicon(`\uFEFF${ICON}\n`), ICON);
	assert.equal(assertFavicon(`<?xml version="1.0" encoding="UTF-8"?>\n${ICON}`).endsWith("</svg>"), true);
	const bad: [string, RegExp][] = [
		["", /empty/],
		["<div></div>", /not one SVG/],
		[ICON + ICON, /not one SVG/],
		["x".repeat(16385), /too large/],
		[ICON.replace("<path", "<script>alert(1)</script><path"), /not allowed/],
		[ICON.replace("<path", "<foreignObject></foreignObject><path"), /not allowed/],
		[ICON.replace("<path", "<image href=\"https://example.com/a.png\"/><path"), /not allowed/],
		[ICON.replace("<path", "<style>path{fill:red}</style><path"), /not allowed/],
		[ICON.replace("<path", "<animate attributeName=\"x\"/><path"), /not allowed/],
		[ICON.replace("<path ", '<path onload="alert(1)" '), /event handler/],
		[ICON.replace("<path ", '<path xlink:href="#a" '), /link/],
		[ICON.replace('fill="#A9BACF"', 'fill="url(https://example.com/x)"'), /loads a resource/],
		[ICON.replace('fill="#A9BACF"', 'style="fill:url(#g)"'), /loads a resource/],
		['<!DOCTYPE svg [<!ENTITY x "y">]>' + ICON, /not one SVG/],
		[ICON.replace("<path", "<!-- c --><path"), /doctype, entity, comment/],
		['<svg xmlns="http://www.w3.org/2000/svg"><path></svg>', /not well-formed/],
		['<svg xmlns="http://www.w3.org/2000/svg"><g><path/></svg></g>', /not well-formed|not one SVG/],
		['<svg xmlns="http://www.w3.org/2000/svg"><path d=M0/></svg>', /not well-formed/],
		['<svg xmlns="http://www.w3.org/2000/svg"><path d="a" d="b"/></svg>', /not well-formed/],
		['<svg xmlns="http://www.w3.org/2000/svg">&nbsp;</svg>', /not well-formed/],
		['<svg xmlns="http://www.w3.org/2000/svg"/>x</svg>', /not well-formed/],
		['<svg viewBox="0 0 8 8"><path d="M0 0h8"/></svg>', /not one SVG/],
		['<svg xmlns="http://www.w3.org/1999/xhtml"><path d="M0 0h8"/></svg>', /not one SVG/],
	];
	for (const [svg, why] of bad) assert.throws(() => assertFavicon(svg), why, svg.slice(0, 60));
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "favicon-"));
	const file = path.join(dir, "favicon.svg");
	fs.writeFileSync(file, ICON);
	assert.match(applyFavicon("/work/src/favicon.ts", file) || "", /^export const FAVICON_SVG = "<svg /);
	assert.equal(applyFavicon("/work/src/theme.ts", file), null);
	assert.throws(() => applyFavicon("/work/src/favicon.ts", path.join(dir, "missing.svg")), /WORKER_FAVICON could not be read/);
	fs.writeFileSync(file, "<svg><script/></svg>");
	assert.throws(() => applyFavicon("/work/src/favicon.ts", file), /WORKER_FAVICON was refused/);
});

test("with WORKER_FAVICON, pages link /favicon.svg and their CSP allows same-origin images only", async () => {
	const src = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "favicon-src-")), "src");
	fs.cpSync(new URL("../src", import.meta.url), src, { recursive: true });
	const dir = path.dirname(src);
	fs.writeFileSync(path.join(dir, "favicon.svg"), ICON);
	fs.writeFileSync(path.join(src, "favicon.ts"), applyFavicon(path.join(src, "favicon.ts"), path.join(dir, "favicon.svg")) || "");
	const themed = await import(path.join(src, "pairing.ts"));
	const link = '<link rel="icon" href="/favicon.svg" type="image/svg+xml">';
	assert.ok(themed.pageShell("Inbox", "n", "<p>x</p>").includes(link));
	assert.ok(themed.landingPage({ name: "Alice", base: "https://alice.example.com", versions: [], skills: [], pairing: true, proxy: false }, "n").includes(link));
	for (const csp of [themed.pageHeaders("n")["content-security-policy"], themed.landingHeaders("n")["content-security-policy"]]) {
		assert.match(csp, /^default-src 'none'; img-src 'self'; style-src 'nonce-n';/);
	}
	for (const method of ["GET", "HEAD"]) {
		const res = themed.faviconResponse(method) as Response;
		assert.equal(res.status, 200, method);
		assert.equal(await res.text(), method === "GET" ? ICON : "", method);
		assert.equal(res.headers.get("content-type"), "image/svg+xml; charset=utf-8");
		assert.equal(res.headers.get("cache-control"), "public, max-age=86400");
		assert.equal(res.headers.get("x-content-type-options"), "nosniff");
		assert.equal(res.headers.get("content-security-policy"), "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
	}
	assert.equal(themed.faviconResponse("POST"), null);
});

test("WORKER_BRAND also names the agent page footer credit and links it home", async () => {
	const { servedBy } = await import("../src/pairing.ts");
	assert.equal(servedBy("String Phone", "https://stringphone.dev"), `<p>Served by <a href="https://stringphone.dev">String Phone</a>.</p>`);
	assert.equal(servedBy("<b>", "https://x.test/\"q"), `<p>Served by <a href="https://x.test/&quot;q">&lt;b&gt;</a>.</p>`);
	assert.match(servedBy("", "https://stringphone.dev"), /github\.com\/telegraphic-dev\/a2a-exposed">a2a-exposed</);
});
