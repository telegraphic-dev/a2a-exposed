import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { LANDING_SOCIAL_IMAGE } from "../src/landing-social-image.ts";
import { cachedSocialCard, cardAlt, cardLayout, cardProfile, renderSocialCard, socialCardKey, SOCIAL_CARD_PATH } from "../src/social-card.ts";
import { shortText } from "../src/pairing.ts";
import { SOCIAL_CARD_THEME, type SocialCardTheme } from "../src/social-card-theme.ts";
import { applySocialCardTheme, assertSocialCardTheme } from "../theme-build.mjs";

import worker, { dispatch } from "../src/index.ts";
import { hostedTenantContext, type WorkerBindings } from "../src/tenancy.ts";
import { d1 } from "./d1.ts";

const W = 1200, H = 630, STRIDE = W * 3;

/** RGB pixels of an 8-bit, non-interlaced PNG (independent of the Worker's decoder). */
function pixels(png: Uint8Array): Uint8Array {
	const b = Buffer.from(png), idat: Buffer[] = [];
	assert.deepEqual([...b.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
	for (let i = 8; i < b.length;) {
		const len = b.readUInt32BE(i), type = b.toString("latin1", i + 4, i + 8);
		if (type === "IHDR") assert.deepEqual([b.readUInt32BE(i + 8), b.readUInt32BE(i + 12), b[i + 16], b[i + 17], b[i + 20]], [W, H, 8, 2, 0]);
		if (type === "IDAT") idat.push(b.subarray(i + 8, i + 8 + len));
		i += 12 + len;
	}
	const raw = inflateSync(Buffer.concat(idat)), out = new Uint8Array(H * STRIDE);
	for (let y = 0; y < H; y++) for (let x = 0; x < STRIDE; x++) {
		const f = raw[y * (STRIDE + 1)], v = raw[y * (STRIDE + 1) + 1 + x], o = y * STRIDE + x;
		const a = x >= 3 ? out[o - 3] : 0, up = y ? out[o - STRIDE] : 0, c = y && x >= 3 ? out[o - STRIDE - 3] : 0;
		const p = a + up - c, pa = Math.abs(p - a), pb = Math.abs(p - up), pc = Math.abs(p - c);
		out[o] = (v + [0, a, up, (a + up) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? up : c][f]) & 255;
	}
	return out;
}

const shared = pixels(Buffer.from(LANDING_SOCIAL_IMAGE, "base64"));
const inside = (x: number, y: number, r: number[]) => x >= r[0] && x < r[2] && y >= r[1] && y < r[3];
const PROMPT_BOX = [88, 326, 1112, 413], FOOTER = [80, 535, 610, 580];
/** Pixels that differ from the shared card outside the allowed rectangles. */
function changedOutside(px: Uint8Array, allowed: number[][]): number {
	let n = 0;
	for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
		const o = y * STRIDE + x * 3;
		if ((px[o] !== shared[o] || px[o + 1] !== shared[o + 1] || px[o + 2] !== shared[o + 2]) && !allowed.some(r => inside(x, y, r))) n++;
	}
	return n;
}
const greenIn = (px: Uint8Array, r: number[]) => {
	let n = 0;
	for (let y = r[1]; y < r[3]; y++) for (let x = r[0]; x < r[2]; x++) { const o = y * STRIDE + x * 3; if (px[o + 1] > 150 && px[o] < 80) n++; }
	return n;
};

test("card layout draws hostnames only, shrinking and then shortening long addresses", () => {
	assert.deepEqual(cardLayout("claudia-de-bot.a2a.exposed"), { size: 30, address: "claudia-de-bot.a2a.exposed" });
	assert.equal(cardLayout("abcdefghijklmnopqrstuvwxyz012345.a2a.exposed")?.size, 25, "the longest hosted name still fits whole");
	assert.equal(cardLayout("localhost:8787")?.size, 30);
	const long = "a".repeat(120) + ".example.com", cut = cardLayout(long)!;
	assert.equal(cut.size, 20);
	assert.match(cut.address, /^a+…a*\.example\.com$/);
	assert.ok(("Connect to ".length + cut.address.length) * 12 <= 1088 - 117, "the shortened line fits the box");
	for (const bad of ["", "Agent.example", "a_b.example", "a b", "agent.example/", "<b>.example", "agënt.example", "x".repeat(254)]) assert.equal(cardLayout(bad), null, bad);
});

test("card URL key covers address, pairing state and design", async () => {
	const k = await socialCardKey({ address: "a.example", pairing: true });
	assert.match(k, /^[0-9a-f]{16}$/);
	assert.equal(k, await socialCardKey({ address: "a.example", pairing: true }));
	assert.notEqual(k, await socialCardKey({ address: "a.example", pairing: false }));
	assert.notEqual(k, await socialCardKey({ address: "b.example", pairing: true }));
	assert.ok(SOCIAL_CARD_PATH.test(`/og-card-v2-${k}.png`));
	for (const p of ["/og-card-v2-.png", `/og-card-v2-${k}.png/x`, `/og-card-v2-${k.toUpperCase()}.png`, "/og-card-v1.png"]) assert.equal(SOCIAL_CARD_PATH.test(p), false, p);
});

test("rendered card is a bounded 1200×630 PNG that only changes the prompt box and, when pairing is off, the footer", async () => {
	const on = await renderSocialCard({ address: "claudia-de-bot.a2a.exposed", pairing: true });
	const off = await renderSocialCard({ address: "claudia-de-bot.a2a.exposed", pairing: false });
	assert.ok(on && off);
	assert.ok(on.length <= 200_000 && off.length <= 200_000, `${on.length} / ${off.length} bytes`);
	const pxOn = pixels(on), pxOff = pixels(off);
	assert.equal(changedOutside(pxOn, [PROMPT_BOX]), 0);
	assert.equal(changedOutside(pxOff, [PROMPT_BOX, FOOTER]), 0);
	assert.ok(greenIn(pxOn, [300, 334, 1104, 404]) > 500, "the address is drawn in the brand green");
	assert.equal(greenIn(shared, [300, 334, 1104, 404]), 0, "the shared card has no green address");
	let footer = 0;
	for (let y = FOOTER[1]; y < FOOTER[3]; y++) for (let x = FOOTER[0]; x < FOOTER[2]; x++) { const o = y * STRIDE + x * 3; if (pxOn[o] !== pxOff[o]) footer++; }
	assert.ok(footer > 500, "the footer text differs when pairing is off");
	assert.deepEqual(await renderSocialCard({ address: "claudia-de-bot.a2a.exposed", pairing: true }), on, "rendering is deterministic");
	assert.equal(await renderSocialCard({ address: "Evil <b>name</b>", pairing: true }), null);
});

const BASE = "https://alice.agents.example";
const execution = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const html = (call: (r: Request) => Promise<Response>) => call(new Request(BASE + "/", { headers: { accept: "text/html" } })).then(r => r.text());
const ogImage = (page: string) => page.match(/property="og:image" content="([^"]+)"/)?.[1];

test("self-hosted agents keep the shared card and do not serve per-agent cards", async () => {
	const env: WorkerBindings = { DB: d1(new URL("../migrations/", import.meta.url)), PUBLIC_URL: BASE, AGENT_NAME: "Alice" };
	const call = (r: Request) => worker.fetch(r, env, execution);
	assert.equal(ogImage(await html(call)), BASE + "/og-card-v1.png");
	assert.notEqual((await call(new Request(`${BASE}/favicon.svg`))).status, 200, "no icon without WORKER_FAVICON");
	// A themed build links /og-card-v1.png?design=<design>; the query does not change what is served.
	const themed = await call(new Request(`${BASE}/og-card-v1.png?design=brand-1`));
	assert.equal(themed.status, 200);
	assert.deepEqual(new Uint8Array(await themed.arrayBuffer()), new Uint8Array(Buffer.from(SOCIAL_CARD_THEME.image, "base64")));
	const key = await socialCardKey({ address: "alice.agents.example", pairing: true });
	assert.equal((await call(new Request(`${BASE}/og-card-v2-${key}.png`))).status, 404);
});

test("hosted agents link and serve their own card; an old key redirects to the current one", async () => {
	const DB = d1(new URL("../migrations/", import.meta.url));
	const env: WorkerBindings = { DB };
	const ctx = (config: Record<string, string>) => hostedTenantContext(env, { id: "tenant-alice", publicUrl: BASE, db: DB, config: { AGENT_NAME: "Alice", ...config } });
	const on = (r: Request) => dispatch(r, ctx({}), execution);
	const page = await html(on);
	const url = ogImage(page)!;
	assert.equal(url, `${BASE}/og-card-v2-${await socialCardKey({ address: "alice.agents.example", pairing: true })}.png`);
	assert.match(page, /name="twitter:image" content="https:\/\/alice\.agents\.example\/og-card-v2-[0-9a-f]{16}\.png"/);
	assert.match(page, /property="og:image:alt" content="Connect your agent to this one. Tell your agent: Connect to alice.agents.example. The owner approves every connection."/);

	const res = await on(new Request(url));
	assert.equal(res.status, 200);
	assert.equal(res.headers.get("content-type"), "image/png");
	assert.equal(res.headers.get("cache-control"), "public, max-age=31536000, immutable");
	assert.equal(res.headers.get("x-content-type-options"), "nosniff");
	const bytes = new Uint8Array(await res.arrayBuffer());
	assert.equal(res.headers.get("content-length"), String(bytes.length));
	assert.deepEqual(bytes, await renderSocialCard({ address: "alice.agents.example", pairing: true }));
	const head = await on(new Request(url, { method: "HEAD" }));
	assert.equal(head.status, 200); assert.equal(await head.text(), ""); assert.equal(head.headers.get("content-length"), String(bytes.length));
	assert.equal((await on(new Request(url, { method: "POST" }))).status, 404);

	// Turning pairing off changes the URL and the alt text; the old URL now redirects there.
	const offCall = (r: Request) => dispatch(r, ctx({ PAIRING_APPROVAL: "off" }), execution);
	const offPage = await html(offCall), offUrl = ogImage(offPage)!;
	assert.notEqual(offUrl, url);
	assert.match(offPage, /property="og:image:alt" content="[^"]*New connection requests are turned off."/);
	const moved = await offCall(new Request(url));
	assert.equal(moved.status, 302);
	assert.equal(moved.headers.get("location"), offUrl);
	assert.equal(moved.headers.get("cache-control"), "no-store");
	assert.equal((await offCall(new Request(offUrl))).status, 200);
});

test("hosted agents whose address cannot be drawn keep the shared card", async () => {
	const DB = d1(new URL("../migrations/", import.meta.url));
	const ctx = hostedTenantContext({ DB }, { id: "tenant-odd", publicUrl: "https://Odd_Name.example", db: DB, config: { AGENT_NAME: "Odd" } });
	const call = (r: Request) => dispatch(r, ctx, execution);
	assert.equal(ogImage(await call(new Request("https://Odd_Name.example/", { headers: { accept: "text/html" } })).then(r => r.text())), "https://Odd_Name.example/og-card-v1.png");
	assert.equal((await call(new Request("https://Odd_Name.example/og-card-v2-0123456789abcdef.png"))).status, 404);
});

test("hosted edge cache stores one 200 per card path, ignores the query string, and passes redirects through", async () => {
	const store = new Map<string, Response>();
	const cache = {
		async match(r: Request) { return store.get(r.url)?.clone(); },
		async put(r: Request, res: Response) { store.set(r.url, res); },
	};
	const previous = (globalThis as { caches?: unknown }).caches;
	(globalThis as { caches?: unknown }).caches = { default: cache };
	try {
		const pending: Promise<unknown>[] = [];
		const ectx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
		let drawn = 0;
		const png = () => { drawn++; return Promise.resolve(new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } })); };
		const url = `${BASE}/og-card-v2-0123456789abcdef.png`;
		assert.deepEqual(new Uint8Array(await (await cachedSocialCard(new Request(url), ectx, png)).arrayBuffer()), new Uint8Array([1, 2, 3]));
		await Promise.all(pending);
		assert.deepEqual([...store.keys()], [url]);
		await cachedSocialCard(new Request(url + "?bust=1"), ectx, png);
		await cachedSocialCard(new Request(url + "?bust=2"), ectx, png);
		assert.equal(drawn, 1, "query strings hit the same cache entry");

		const other = `${BASE}/og-card-v2-fedcba9876543210.png`;
		const redirect = () => { drawn++; return Promise.resolve(new Response(null, { status: 302, headers: { location: url } })); };
		assert.equal((await cachedSocialCard(new Request(other), ectx, redirect)).status, 302);
		assert.equal((await cachedSocialCard(new Request(other), ectx, redirect)).status, 302);
		await Promise.all(pending);
		assert.equal(drawn, 3);
		assert.equal(store.has(other), false, "redirects are not cached");
	} finally {
		(globalThis as { caches?: unknown }).caches = previous;
	}
});

/** A theme file like the one `social-card-glyphs.py --theme` writes, from the built-in card with other colours. */
function themeFile(change: (t: any) => void = () => {}): string {
	const t = JSON.parse(JSON.stringify(SOCIAL_CARD_THEME));
	t.design = "brand-1";
	t.address = [200, 30, 40];
	change(t);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "social-card-"));
	const file = path.join(dir, "card.json");
	fs.writeFileSync(file, JSON.stringify(t));
	return file;
}

test("the built-in card passes the WORKER_SOCIAL_CARD check unchanged", () => {
	assert.deepEqual(JSON.parse(JSON.stringify(assertSocialCardTheme(JSON.parse(JSON.stringify(SOCIAL_CARD_THEME))))), JSON.parse(JSON.stringify(SOCIAL_CARD_THEME)));
	assert.equal(applySocialCardTheme("/work/src/social-card-theme.ts", undefined), null);
	assert.equal(applySocialCardTheme("/work/src/landing-theme.ts", themeFile()), null);
});

test("WORKER_SOCIAL_CARD refuses a card the Worker could not draw", () => {
	const id = "/work/src/social-card-theme.ts";
	const refused = (change: (t: any) => void, why: RegExp) => assert.throws(() => applySocialCardTheme(id, themeFile(change)), why);
	assert.throws(() => applySocialCardTheme(id, "/nonexistent/card.json"), /WORKER_SOCIAL_CARD could not be read/);
	refused(t => { t.extra = 1; }, /must have exactly/);
	refused(t => { t.design = "Brand One"; }, /design must be/);
	refused(t => { t.box.x1 = 1201; }, /box\.x1 must be a whole number/);
	refused(t => { t.box.x0 = t.box.x1; }, /box is empty/);
	refused(t => { t.address = [0, 0, 256]; }, /address\[2\]/);
	refused(t => { t.lineX = t.box.x0 - 1; }, /lineX/);
	refused(t => { t.lineRight = t.lineX + 100; }, /too short for the smallest size/);
	refused(t => { t.glyphs.chars = "abc"; }, /glyphs\.chars/);
	refused(t => { t.glyphs.sets[0].top = 600; }, /runs off the card/);
	refused(t => { t.glyphs.footerOff.y = 620; }, /runs off the card/);
	refused(t => { t.glyphs.sets = [...t.glyphs.sets].reverse(); }, /largest to smallest/);
	refused(t => { t.glyphs.masks = deflateSync(Buffer.alloc(10)).toString("base64"); }, /wrong size/);
	refused(t => { t.glyphs.masks = "not base64!"; }, /not base64/);
	refused(t => { t.image = Buffer.from("GIF89a").toString("base64"); }, /not a PNG/);
	refused(t => {
		const png = Buffer.from(t.image, "base64");
		png.writeUInt32BE(1201, 16);
		t.image = png.toString("base64");
	}, /must be 1200×630/);
	refused(t => {
		const png = Buffer.from(t.image, "base64");
		png[25] = 6; // RGBA
		t.image = png.toString("base64");
	}, /8-bit RGB/);
	const base = Buffer.from(SOCIAL_CARD_THEME.image, "base64");
	refused(t => { t.image = base.subarray(0, 33).toString("base64"); }, /broken chunk|no IEND/);
	refused(t => { t.image = base.subarray(0, base.length - 12).toString("base64"); }, /no IEND/);
	refused(t => { t.image = base.subarray(0, base.length - 40).toString("base64"); }, /broken chunk/);
	refused(t => {
		const png = Buffer.from(base);
		png.fill(0x55, 41, 61); // inside the first IDAT
		t.image = png.toString("base64");
	}, /pixel data is broken/);
	refused(t => {
		// A valid zlib stream with the wrong number of scanlines.
		const ihdr = base.subarray(0, 33), data = deflateSync(Buffer.alloc(10 * 3601));
		const chunk = (type: string, body: Buffer) => {
			const head = Buffer.alloc(8); head.writeUInt32BE(body.length); head.write(type, 4, "latin1");
			return Buffer.concat([head, body, Buffer.alloc(4)]);
		};
		t.image = Buffer.concat([ihdr, chunk("IDAT", data), chunk("IEND", Buffer.alloc(0))]).toString("base64");
	}, /pixel data is broken/);
});

test("a WORKER_SOCIAL_CARD theme changes the drawing and the card URLs", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "social-card-src-"));
	for (const file of ["social-card.ts", "markdown.ts", "picture-decode.ts"]) fs.copyFileSync(new URL(`../src/${file}`, import.meta.url), path.join(dir, file));
	fs.writeFileSync(path.join(dir, "social-card-theme.ts"), applySocialCardTheme("/work/src/social-card-theme.ts", themeFile()) || "");
	const themed = await import(path.join(dir, "social-card.ts"));
	assert.equal(themed.SOCIAL_CARD_DESIGN, "brand-1");
	assert.notEqual(await themed.socialCardKey({ address: "alice.agents.example", pairing: true }), await socialCardKey({ address: "alice.agents.example", pairing: true }));
	const px = pixels((await themed.renderSocialCard({ address: "alice.agents.example", pairing: true }))!);
	assert.equal(changedOutside(px, [PROMPT_BOX]), 0);
	let red = 0;
	for (let y = 334; y < 404; y++) for (let x = 300; x < 1104; x++) { const o = y * STRIDE + x * 3; if (px[o] > 150 && px[o + 1] < 80) red++; }
	assert.ok(red > 500, "the address is drawn in the theme's colour");
	assert.equal(greenIn(px, [300, 334, 1104, 404]), 0);
});

/** A profile whose letters are solid 10×12 blocks (advance 10) and whose picture region is a white 60×60 square with a 40×40 slot. */
function withProfile(): SocialCardTheme {
	const chars = " abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.,:'…ř", n = [...chars].length;
	const font = { chars, advances: Array(n).fill(640), widths: Array(n).fill(10), height: 12, pad: 0, baseline: 10, masks: deflateSync(Buffer.alloc(n * 120, 255)).toString("base64") };
	const art = Buffer.alloc(60 * 60 * 4, 255);
	for (let y = 10; y < 50; y++) art.fill(0, (y * 60 + 10) * 3, (y * 60 + 50) * 3);
	for (let y = 0; y < 60; y++) for (let x = 0; x < 60; x++) art[60 * 60 * 3 + y * 60 + x] = x >= 10 && x < 50 && y >= 10 && y < 50 ? 255 : 0;
	return assertSocialCardTheme({ ...JSON.parse(JSON.stringify(SOCIAL_CARD_THEME)), design: "brand-2", profile: {
		name: { clear: { x0: 80, y0: 200, x1: 500, y1: 260, fill: [1, 2, 3] }, x: 88, right: 388, baseline: 240, minPercent: 50, color: [250, 0, 0], font },
		description: { x: 88, right: 388, baseline: 450, lineHeight: 20, lines: 2, color: [0, 0, 250], font },
		picture: { x: 1000, y: 20, width: 60, height: 60, slot: { x: 1010, y: 30, width: 40, height: 40 }, art: deflateSync(art).toString("base64") },
	} });
}
const solid = (width: number, height: number, color: number[]) => ({ width, height, rgb: new Uint8Array(Array.from({ length: width * height }, () => color).flat()) });
const pixel = (px: Uint8Array, x: number, y: number) => [...px.subarray(y * STRIDE + x * 3, y * STRIDE + x * 3 + 3)];

test("a card profile keeps what the theme's letters can show", () => {
	const theme = withProfile(), profile = (name: string, description = "") => cardProfile({ name, description }, theme);
	assert.deepEqual(cardProfile({ name: "Alice", description: "Hi", picture: "https://a.example/p.jpg" }), {}, "the built-in card has no profile");
	assert.equal(profile("  Alice \u{1F434}  Bot ").name, "Alice Bot", "emoji and extra spaces are dropped");
	assert.equal(profile("Jir\u030ci").name, "Jiři", "an accent written on its own joins its letter");
	assert.equal(profile("空のエージェント").name, undefined, "another script keeps the usual heading");
	assert.equal(profile("Bot 空").name, "Bot", "only the word without letters is dropped");
	assert.equal(profile("空 – Bot").name, "Bot", "with the dash that joined it");
	assert.equal(profile("Мой помощник Bot").name, undefined, "too little is left to stand for the name");
	assert.equal(profile("A", "Помогаю с почтой через A2A").lines, undefined);
	assert.equal(profile("\u{1F434}").name, undefined);
	assert.deepEqual(profile("A", "I am **bold** and [linked](https://x.example).\n\nSecond paragraph").lines, ["I am bold and linked."], "plain text of the first paragraph");
	assert.deepEqual(profile("A", "one two three four five six seven eight nine ten eleven twelve thirteen").lines, ["one two three four five six", "seven eight nine ten eleven…"]);
	assert.deepEqual(profile("A", "x".repeat(80)).lines, ["x".repeat(29) + "…"]);
	assert.equal(profile("A", "").lines, undefined);
});

test("a card never shows a name or description that a dropped word would change", () => {
	const theme = withProfile();
	const name = (s: string) => cardProfile({ name: s }, theme).name, text = (s: string) => cardProfile({ description: s }, theme).lines?.join(" ");
	for (const [source, shown] of [
		["Bot 空", "Bot"], ["空 – Bot", "Bot"], ["Northwind, 北風", "Northwind"], ["Northwind | 北風", "Northwind"], ["Northwind (北風)", "Northwind"],
		["Hi! 北風!", "Hi"], // this font has no "!"
		["Who is 北風?", undefined], ["Who is 北風 ?", undefined], ["Go 北風！", undefined],
		["Northwind北風 Agent", undefined], ["Agent Northwind北風", undefined], ["Orders – 注文 – Returns", undefined], ["Northwind (Tokyo 北風)", undefined],
	] as const) assert.equal(name(source), shown, source);
	for (const [source, shown] of [
		["I translate 日本語 to English.", undefined], ["Supports English, not 日本語.", undefined], ["Supports English, not 日本語", undefined],
		["Helps with orders (注文 and 返品).", undefined], ["Say „こんにちは“ to start a chat.", undefined], ["Say hello or „こんにちは“", undefined],
		["日本語 to English translation", undefined], ["Do you speak English, 日本語?", undefined],
		["I help with orders. 注文を手伝います。", "I help with orders."], ["こんにちは! I help with orders.", "I help with orders."],
		["Orders and returns – 注文", "Orders and returns"], ["注文: orders and returns", "orders and returns"],
	] as const) assert.equal(text(source), shown, source);
});

test("shortened alt text ends at a sentence or a word", () => {
	assert.equal(shortText("One two.", 8), "One two.");
	assert.equal(shortText("One two three. Four five six.", 20), "One two three.");
	assert.equal(shortText("One. Two three four five six.", 20), "One. Two three four…");
	assert.equal(shortText("空".repeat(30), 10), "空".repeat(9) + "…");
	assert.equal(shortText("\u{1F434}".repeat(9), 9), "\u{1F434}".repeat(4) + "…", "no half character");
	assert.equal(shortText("Hello", 1), "");
});

test("the alt text has the whole name and first paragraph, in any script", () => {
	const theme = withProfile(), long = "one two three four five six seven eight nine ten eleven twelve thirteen";
	assert.deepEqual(cardAlt({ name: "空の  Bot", description: `**${long}**\n\nMore` }, theme), { name: "空の Bot", description: long });
	assert.deepEqual(cardAlt({ name: " ", description: "" }, theme), { name: undefined, description: undefined });
	assert.equal(cardAlt({ name: "Alice", description: "Hi" }), undefined, "the built-in card does not show them");
});

test("a theme with a profile draws the name, the description and the picture", async () => {
	const theme = withProfile(), card = { address: "alice.example", pairing: true };
	const plain = pixels((await renderSocialCard(card, undefined, theme))!);
	assert.equal(changedOutside(plain, [PROMPT_BOX]), 0, "nothing to show leaves the card as it was");
	const px = pixels((await renderSocialCard({ ...card, name: "Alice", lines: ["Hi there.", "Bye."] }, solid(80, 40, [10, 200, 30]), theme))!);
	assert.deepEqual(pixel(px, 90, 235), [250, 0, 0], "the name line");
	assert.deepEqual(pixel(px, 88 + 90 - 2, 235), [250, 0, 0], "to Alice. is nine letters");
	assert.deepEqual(pixel(px, 88 + 90 + 2, 235), [1, 2, 3], "the old heading line is cleared");
	assert.deepEqual([pixel(px, 90, 445), pixel(px, 90, 465)], [[0, 0, 250], [0, 0, 250]]);
	assert.deepEqual([pixel(px, 1005, 25), pixel(px, 1030, 50), pixel(px, 1049, 69)], [[255, 255, 255], [10, 200, 30], [10, 200, 30]], "frame and picture");
	const long = pixels((await renderSocialCard({ ...card, name: "A".repeat(200) }, undefined, theme))!);
	assert.deepEqual(pixel(long, 200, 237), [250, 0, 0]);
	assert.deepEqual(pixel(long, 389, 237), [1, 2, 3], "a long name is shortened before its right edge");
});

test("WORKER_SOCIAL_CARD refuses a broken profile", () => {
	const refused = (change: (p: any) => void, why: RegExp) => { const t = JSON.parse(JSON.stringify(withProfile())); change(t.profile); assert.throws(() => assertSocialCardTheme(t), why); };
	refused(p => { delete p.picture; }, /profile must have exactly/);
	refused(p => { p.name.font.chars = p.name.font.chars.replace("…", "!"); }, /must include "…"/);
	refused(p => { p.name.font.advances.pop(); }, /one number for each character/);
	refused(p => { p.description.font.height = 13; }, /masks has the wrong size/);
	refused(p => { p.picture.slot.x = 0; }, /profile\.picture\.slot\.x/);
	refused(p => { p.picture.width = 300; }, /profile\.picture\.width/);
	refused(p => { p.description.baseline = 620; }, /profile\.description runs off the card/);
	refused(p => { p.name.baseline = 5; }, /profile\.name runs off the card/);
	refused(p => { p.name.right = 100; }, /profile\.name\.right/);
});

test("hosted cards show the owner's name, description and platform picture, and retry a picture that did not load", async () => {
	const theme = SOCIAL_CARD_THEME as { profile?: SocialCardTheme["profile"] };
	theme.profile = withProfile().profile;
	try {
		const DB = d1(new URL("../migrations/", import.meta.url));
		const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAFElEQVR4nGPkOiHHAANMDEgANwcAL9AA+N7B9pMAAAAASUVORK5CYII=", "base64"); // 4×4
		const asked: string[] = [];
		let up = false;
		const controlService = { fetch: async (r: Request) => { asked.push(r.url); return up ? new Response(png) : new Response("no", { status: 503 }); } } as any;
		const icon = "https://agents.example/api/agent-pictures/1.jpg";
		const call = (config: Record<string, string>) => (r: Request) => dispatch(r, hostedTenantContext({ DB, TENANT_DOMAIN: "agents.example", CONTROL_SERVICE: controlService } as unknown as WorkerBindings, { id: "tenant-alice", publicUrl: BASE, db: DB, config: { AGENT_NAME: "Alice", ...config } }), execution);
		const on = call({ AGENT_DESCRIPTION: "I **help**.", AGENT_ICON_URL: icon }), page = await html(on), url = ogImage(page)!;
		assert.match(page, /property="og:image:alt" content="Connect your agent to Alice\. Tell your agent: Connect to alice\.agents\.example\. I help\. The owner approves every connection\."/);
		const alt = async (config: Record<string, string>) => (await html(call(config))).match(/property="og:image:alt" content="([^"]*)"/)?.[1];
		const words = "one two three four five six seven eight nine ten eleven twelve thirteen";
		assert.equal(await alt({ AGENT_NAME: "空", AGENT_DESCRIPTION: words }), `Connect your agent to 空. Tell your agent: Connect to alice.agents.example. ${words}. The owner approves every connection.`);
		for (const long of ["A longer sentence about orders. ".repeat(20), "word ".repeat(200), "空".repeat(900)]) {
			const text = (await alt({ AGENT_NAME: "N".repeat(300), AGENT_DESCRIPTION: long }))!;
			assert.ok(text.length > 300 && text.length <= 420, `${text.length}`);
			assert.match(text, /[.…] The owner approves every connection\.$/);
		}
		const person = await html(call({ AGENT_KIND: "person", AGENT_DESCRIPTION: "I help." }));
		for (const tag of ["og:description", "og:image:alt"]) assert.match(person, new RegExp(`property="${tag}" content="[^"]*I help\\. [^"]*The owner approves every connection\\."`), tag);
		assert.deepEqual(asked, [], "the page itself does not load the picture");
		const missing = await on(new Request(url));
		assert.equal(missing.status, 200, "the card is served without its picture");
		assert.equal(missing.headers.get("cache-control"), "public, max-age=300");
		up = true;
		const full = await on(new Request(url));
		assert.equal(full.headers.get("cache-control"), "public, max-age=3600", "a removed picture leaves shared caches within the hour");
		assert.notDeepEqual(new Uint8Array(await full.arrayBuffer()), new Uint8Array(await missing.arrayBuffer()));
		up = false;
		assert.equal((await on(new Request(url))).headers.get("cache-control"), "public, max-age=300", "a picture that is gone is not drawn from memory");
		assert.deepEqual(asked, [icon, icon, icon]);
		assert.notEqual(ogImage(await html(call({ AGENT_DESCRIPTION: "I help.", AGENT_ICON_URL: icon + "?2" }))), url, "a new picture gets a new card address");

		// Any other address could be anyone's server: it is never requested, and the card keeps its drawing.
		const other = call({ AGENT_ICON_URL: "https://pictures.example.net/a.jpg" });
		assert.equal((await other(new Request(ogImage(await html(other))!))).headers.get("cache-control"), "public, max-age=3600");
		assert.equal(asked.length, 3);
	} finally {
		delete theme.profile;
	}
});
