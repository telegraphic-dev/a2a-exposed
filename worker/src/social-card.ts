// Per-agent social card: the shared 1200×630 card with this agent's address in the prompt box and, when new
// connection requests are off, the matching footer. A theme with a `profile` also shows the owner's picture, the
// agent's name in the heading and the start of its description. No image library: the shared PNG is inflated with the
// platform DecompressionStream, glyph masks are blended in, and the result is deflated again.
//
// The address must be a plain hostname; any other keeps the shared card. A long address is drawn smaller, then
// shortened in the middle. Name and description use the theme's own letters; words in another script are left out at
// the start or end, else the whole text is, so the card never shows empty boxes. Rendering costs tens of milliseconds of CPU, so hosted.ts serves the response
// through cachedSocialCard (below) by its content-addressed URL.
import { markdownText } from "./markdown.ts";
import { decodePicture, decodePng, type Pixels } from "./picture-decode.ts";
import { type GlyphSet, type PictureSlot, type Rect, type Rgb, SOCIAL_CARD_THEME, type SocialCardTheme, type TextFont } from "./social-card-theme.ts";

const T = SOCIAL_CARD_THEME;
/** Bump the theme's design when the drawing changes, so cached cards and social-platform copies are replaced. */
export const SOCIAL_CARD_DESIGN = T.design;
const W = 1200, H = 630, BPP = 3, STRIDE = W * BPP;
const PREFIX = "Connect to ";
const HOST = /^[a-z0-9.:-]+$/;

export type CardText = { size: number; address: string };

/** The prompt line layout: the largest size that fits, else the smallest with a middle ellipsis. Null if not drawable. */
export function cardLayout(address: string, theme: SocialCardTheme = T): CardText | null {
	if (!address || address.length > 253 || !HOST.test(address)) return null;
	const { sets } = theme.glyphs;
	const room = (s: GlyphSet) => Math.floor((theme.lineRight - theme.lineX) / s.advance) - PREFIX.length;
	for (const s of sets) if (address.length <= room(s)) return { size: s.size, address };
	const n = room(sets[sets.length - 1]) - 1;
	const head = Math.ceil(n / 2), tail = n - head;
	return { size: sets[sets.length - 1].size, address: `${address.slice(0, head)}…${address.slice(-tail)}` };
}

/** What one card shows. `name`, `lines` and `picture` are set only when the theme draws them (see `cardProfile`). */
export type CardContent = { address: string; pairing: boolean; name?: string; lines?: string[]; picture?: string };

/** Short content hash for the image URL: the same content and design always give the same URL. */
export async function socialCardKey(c: CardContent): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(contentKey(c)));
	return [...new Uint8Array(digest).slice(0, 8)].map(b => b.toString(16).padStart(2, "0")).join("");
}

function contentKey(c: CardContent): string {
	const profile = c.name || c.lines?.length || c.picture ? `\n${JSON.stringify([c.name ?? "", c.lines ?? [], c.picture ?? ""])}` : "";
	return `${SOCIAL_CARD_DESIGN}\n${c.address}\n${c.pairing ? 1 : 0}${profile}`;
}

/** The profile parts this theme can draw: the name, the first paragraph of the description on a few lines, the picture URL. */
export function cardProfile(input: { name?: string; description?: string; picture?: string }, theme: SocialCardTheme = T): Pick<CardContent, "name" | "lines" | "picture"> {
	const p = theme.profile;
	if (!p) return {};
	const text = drawable(p.description.font, firstParagraph(input.description ?? ""), true);
	return { name: drawable(p.name.font, input.name ?? ""), lines: text ? wrap(p.description.font, text, p.description.right - p.description.x, p.description.lines) : undefined, picture: input.picture };
}

/** What the card says about the agent, in full: the alt text is not limited to the theme's letters or line widths. Undefined when the theme shows no profile. */
export function cardAlt(input: { name?: string; description?: string }, theme: SocialCardTheme = T): { name?: string; description?: string } | undefined {
	return theme.profile && { name: input.name?.replace(/\s+/g, " ").trim() || undefined, description: firstParagraph(input.description ?? "") || undefined };
}

/** The first paragraph of Markdown as one line of plain text. */
function firstParagraph(source: string): string {
	return markdownText(source.replace(/\r\n?/g, "\n").trim().split(/\n[ \t]*\n/, 1)[0]);
}

const SEPARATOR = ",;:–—|/·•&+、，；：-";
const LEADING_SEPARATORS = new RegExp(`^[\\s${SEPARATOR}]+`), TRAILING_SEPARATORS = new RegExp(`[\\s${SEPARATOR}]+$`);
const CLOSERS = "[)\\]\"'”’“»]*";
const SENTENCE_END = new RegExp(`[.!?…。！？]${CLOSERS}$`), QUESTION_OR_CALL = new RegExp(`[!?！？]${CLOSERS}$`);

/** Every bracket and quote opened in the text is closed in it too. */
function balanced(text: string): boolean {
	const count = (re: RegExp) => text.match(re)?.length ?? 0;
	return count(/\(/g) === count(/\)/g) && count(/\[/g) === count(/\]/g) && count(/["„“”«»]/g) % 2 === 0;
}

/**
 * One line of text in the font's own characters, or undefined when it cannot be shown without changing what it says.
 * Emoji and rare signs are dropped. Words with a letter the font lacks are dropped only at the start or end, with the
 * separators that joined them. No text at all when such a word is in the middle, is partly drawable, or is one of more
 * than half of the words, or when the cut takes a closing "?" or "!" or splits brackets or quotes. `prose` (the
 * description) is cut only at a separator or between sentences, so no half sentence is left.
 */
function drawable(font: TextFont, source: string, prose = false): string | undefined {
	const has = glyphIndex(font);
	const words = source.slice(0, 2000).normalize("NFC").trim().split(/\s+/).map(text => {
		const chars = [...text], letters = chars.filter(ch => /[\p{L}\p{N}]/u.test(ch));
		const missing = chars.some(ch => !has.has(ch) && /[\p{L}\p{N}\p{M}]/u.test(ch) && !/[\ufe00-\ufe0f\u20e3]/.test(ch));
		return { text, out: chars.filter(ch => has.has(ch)).join(""), missing, word: letters.length > 0, partly: missing && letters.some(ch => has.has(ch)) };
	});
	const shown = (part: typeof words) => part.map(w => w.out).filter(Boolean).join(" ");
	const missing = words.filter(w => w.missing).length;
	let out = shown(words);
	if (missing) {
		if (missing * 2 > words.filter(w => w.word).length || words.some(w => w.partly)) return undefined;
		const readable = (w: typeof words[number]) => w.word && !w.missing;
		let from = words.findIndex(readable), to = words.findLastIndex(readable) + 1;
		if (words.slice(from, to).some(w => w.missing)) return undefined;
		// Signs before the first or after the last readable word go only together with a dropped word on that side.
		if (!words.slice(0, from).some(w => w.missing)) from = 0;
		if (!words.slice(to).some(w => w.missing)) to = words.length;
		const source = (part: typeof words) => part.map(w => w.text).join(" ");
		const before = source(words.slice(0, from)), kept = source(words.slice(from, to)), after = source(words.slice(to));
		if (!balanced(before) || !balanced(after)) return undefined;
		if (after && !SENTENCE_END.test(kept)) {
			if (QUESTION_OR_CALL.test(after)) return undefined;
			if (prose && !TRAILING_SEPARATORS.test(kept) && !LEADING_SEPARATORS.test(after)) return undefined;
		}
		if (prose && before && !SENTENCE_END.test(before) && !TRAILING_SEPARATORS.test(before)) return undefined;
		out = shown(words.slice(from, to));
		if (before) out = out.replace(LEADING_SEPARATORS, "");
		if (after) out = out.replace(TRAILING_SEPARATORS, "");
	}
	return /[\p{L}\p{N}]/u.test(out) ? out : undefined;
}

const indexes = new WeakMap<TextFont, Map<string, number>>();
function glyphIndex(font: TextFont): Map<string, number> {
	let index = indexes.get(font);
	if (!index) indexes.set(font, index = new Map([...font.chars].map((ch, i) => [ch, i])));
	return index;
}

/** Width in pixels. Advances are stored in 1/64 px. */
function measure(font: TextFont, text: string): number {
	const index = glyphIndex(font);
	let w = 0;
	for (const ch of text) w += font.advances[index.get(ch)!];
	return w / 64;
}

/** `text` shortened to `room` pixels with an ellipsis, after a whole word unless that loses half of what fits. */
function shorten(font: TextFont, text: string, room: number): string {
	const chars = [...text];
	while (chars.length && measure(font, chars.join("").trimEnd() + "…") > room) chars.pop();
	const cut = chars.join(""), word = text[cut.length] === " " ? cut.length : cut.lastIndexOf(" ");
	return (word > cut.length / 2 ? cut.slice(0, word) : cut).replace(/[\s.,;:!?(–—-]+$/, "") + "…";
}

function wrap(font: TextFont, text: string, room: number, max: number): string[] {
	const lines: string[] = [], words = text.split(" ");
	let line = "";
	while (words.length) {
		const next = line ? `${line} ${words[0]}` : words[0];
		if (measure(font, next) <= room) { line = next; words.shift(); }
		else if (lines.length === max - 1) return [...lines, shorten(font, [line, ...words].filter(Boolean).join(" "), room)];
		else if (line) { lines.push(line); line = ""; }
		else return [...lines, shorten(font, words[0], room)]; // one word wider than the card
	}
	return line ? [...lines, line] : lines;
}

export const SOCIAL_CARD_PATH = /^\/og-card-v2-([0-9a-f]{16})\.png$/;

async function pipe(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
	return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}

function b64(s: string): Uint8Array {
	return Uint8Array.from(atob(s), c => c.charCodeAt(0));
}

/** Decoded theme assets, kept for the isolate. A failed decode is not kept, so the next request tries again. */
const assets = new Map<string, Promise<Uint8Array>>();
function asset(source: string, decode: (bytes: Uint8Array) => Promise<Uint8Array>): Promise<Uint8Array> {
	let made = assets.get(source);
	if (!made) {
		made = decode(b64(source));
		made.catch(() => assets.delete(source));
		assets.set(source, made);
	}
	return made;
}
const inflated = (source: string) => asset(source, bytes => pipe(bytes, new DecompressionStream("deflate")));
const baseCard = (source: string) => asset(source, async bytes => {
	const { width, height, rgb } = await decodePng(bytes);
	if (width !== W || height !== H) throw new Error("unexpected base card format");
	return rgb;
});

function concat(parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let o = 0;
	for (const p of parts) { out.set(p, o); o += p.length; }
	return out;
}

function fill(px: Uint8Array, r: Rect) {
	for (let y = r.y0; y < r.y1; y++) for (let x = r.x0; x < r.x1; x++) px.set(r.fill, y * STRIDE + x * BPP);
}

/** Blend an alpha mask in one colour onto the pixels, clipped to the canvas. */
function blend(px: Uint8Array, mask: Uint8Array, offset: number, w: number, h: number, x0: number, y0: number, rgb: Rgb) {
	for (let y = 0; y < h; y++) {
		const cy = y0 + y;
		if (cy < 0 || cy >= H) continue;
		for (let x = 0; x < w; x++) {
			const a = mask[offset + y * w + x], cx = x0 + x;
			if (!a || cx < 0 || cx >= W) continue;
			const i = cy * STRIDE + cx * BPP;
			for (let k = 0; k < 3; k++) px[i + k] = (px[i + k] * (255 - a) + rgb[k] * a + 127) / 255 | 0;
		}
	}
}

const CRC = (() => {
	const t = new Uint32Array(256);
	for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
	return t;
})();

function chunk(type: string, data: Uint8Array): Uint8Array {
	const out = new Uint8Array(12 + data.length), view = new DataView(out.buffer);
	view.setUint32(0, data.length);
	for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
	out.set(data, 8);
	let c = 0xffffffff;
	for (let i = 4; i < 8 + data.length; i++) c = CRC[(c ^ out[i]) & 0xff] ^ (c >>> 8);
	view.setUint32(8 + data.length, (c ^ 0xffffffff) >>> 0);
	return out;
}

/** PNG with the Sub filter on every row: cheap, and the flat card areas compress to runs. */
async function encode(px: Uint8Array): Promise<Uint8Array> {
	const raw = new Uint8Array(H * (STRIDE + 1));
	for (let y = 0; y < H; y++) {
		const o = y * (STRIDE + 1), row = y * STRIDE;
		raw[o] = 1;
		for (let x = 0; x < STRIDE; x++) raw[o + 1 + x] = px[row + x] - (x >= BPP ? px[row + x - BPP] : 0);
	}
	const ihdr = new Uint8Array(13), v = new DataView(ihdr.buffer);
	v.setUint32(0, W); v.setUint32(4, H); ihdr[8] = 8; ihdr[9] = 2;
	return concat([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr),
		chunk("IDAT", await pipe(raw, new CompressionStream("deflate"))), chunk("IEND", new Uint8Array())]);
}

/** Text in a proportional font with its origin at (x, baseline), scaled down by `scale` (at most 1). */
async function drawText(px: Uint8Array, font: TextFont, text: string, x: number, baseline: number, color: Rgb, scale = 1) {
	const masks = await inflated(font.masks), index = glyphIndex(font), h = font.height;
	const w = Math.ceil(measure(font, text)) + 2 * font.pad + Math.max(...font.widths);
	const line = new Uint8Array(w * h), offsets: number[] = [];
	font.widths.reduce((o, cell, i) => { offsets[i] = o; return o + cell * h; }, 0);
	let pen = 0;
	for (const ch of text) {
		const g = index.get(ch)!, cell = font.widths[g], left = Math.round(pen / 64);
		for (let gy = 0; gy < h; gy++) for (let gx = 0; gx < cell; gx++) {
			const a = masks[offsets[g] + gy * cell + gx], i = gy * w + left + gx;
			if (a > line[i]) line[i] = a;
		}
		pen += font.advances[g];
	}
	const left = Math.round(x - font.pad * scale), top = Math.round(baseline - font.baseline * scale);
	if (scale === 1) return blend(px, line, 0, w, h, left, top, color);
	const sw = Math.floor(w * scale), sh = Math.floor(h * scale);
	blend(px, resize(line, w, h, 1, { x: 0, y: 0, width: sw / scale, height: sh / scale }, sw, sh), 0, sw, sh, left, top, color);
}

/** Area-averaged `width`×`height` copy of the source rectangle `from`. */
function resize(src: Uint8Array, sw: number, sh: number, channels: number, from: { x: number; y: number; width: number; height: number }, width: number, height: number): Uint8Array {
	/** For each target pixel: the source pixels it covers and how much of each. */
	const spans = (start: number, size: number, target: number, limit: number) => Array.from({ length: target }, (_, i) => {
		const a = start + (i * size) / target, b = start + ((i + 1) * size) / target, out: [number, number][] = [];
		for (let s = Math.floor(a); s < b; s++) out.push([Math.min(limit - 1, Math.max(0, s)), (Math.min(b, s + 1) - Math.max(a, s)) / (b - a)]);
		return out;
	});
	const xs = spans(from.x, from.width, width, sw), ys = spans(from.y, from.height, height, sh), out = new Uint8Array(width * height * channels);
	for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) for (let k = 0; k < channels; k++) {
		let v = 0;
		for (const [sy, wy] of ys[y]) for (const [sx, wx] of xs[x]) v += src[(sy * sw + sx) * channels + k] * wy * wx;
		out[(y * width + x) * channels + k] = Math.round(v);
	}
	return out;
}

/** Replace the slot's area with its drawing (frame and all) and let the picture, cropped to the slot's shape, show through. */
async function drawPicture(px: Uint8Array, p: PictureSlot, picture: Pixels) {
	const art = await inflated(p.art), alpha = p.width * p.height * BPP, { slot } = p;
	const fit = Math.min(picture.width / slot.width, picture.height / slot.height), width = slot.width * fit, height = slot.height * fit;
	const scaled = resize(picture.rgb, picture.width, picture.height, BPP, { x: (picture.width - width) / 2, y: (picture.height - height) / 2, width, height }, slot.width, slot.height);
	for (let y = 0; y < p.height; y++) for (let x = 0; x < p.width; x++) {
		const i = y * p.width + x, to = (p.y + y) * STRIDE + (p.x + x) * BPP, sx = p.x + x - slot.x, sy = p.y + y - slot.y;
		const a = sx >= 0 && sy >= 0 && sx < slot.width && sy < slot.height ? art[alpha + i] : 0;
		for (let k = 0; k < BPP; k++) px[to + k] = Math.min(255, art[i * BPP + k] + (a ? Math.round((scaled[(sy * slot.width + sx) * BPP + k] * a) / 255) : 0));
	}
}

const rendered = new Map<string, Promise<Uint8Array | null>>();

/**
 * renderSocialCard, memoized per isolate for a few cards so concurrent cache misses draw once.
 * `complete` is false when the card has a picture that could not be loaded or read: the card is drawn without it, and
 * the caller must let caches ask again.
 */
export async function socialCardPng(content: CardContent, load: (url: string) => Promise<Uint8Array>): Promise<{ png: Uint8Array | null; complete: boolean }> {
	const key = contentKey(content);
	let png = rendered.get(key);
	if (!png) {
		png = (async () => renderSocialCard(content, content.picture ? await decodePicture(await load(content.picture)) : undefined))();
		png.catch(() => rendered.delete(key));
		if (rendered.size >= 8) rendered.delete(rendered.keys().next().value!);
		rendered.set(key, png);
	}
	// The picture behind an address can go away, so a card with one is shared only while it is being drawn.
	if (content.picture) { const drop = () => { if (rendered.get(key) === png) rendered.delete(key); }; png.then(drop, drop); }
	try {
		return { png: await png, complete: true };
	} catch (error) {
		if (!content.picture) throw error;
		return { png: await renderSocialCard(content), complete: false };
	}
}

/** The per-agent card as PNG bytes, or null when the address cannot be drawn (the caller serves the shared card). */
export async function renderSocialCard(content: CardContent, picture?: Pixels, theme: SocialCardTheme = T): Promise<Uint8Array | null> {
	const layout = cardLayout(content.address, theme);
	if (!layout) return null;
	const { chars, sets, pad, footerOff, masks: packed } = theme.glyphs;
	const [base, masks] = await Promise.all([baseCard(theme.image), inflated(packed)]);
	const px = base.slice();
	fill(px, theme.box);
	let offset = 0;
	for (const s of sets) {
		const cell = s.width * s.height;
		if (s.size === layout.size) {
			const line = PREFIX + layout.address;
			for (let i = 0; i < line.length; i++) {
				const g = chars.indexOf(line[i]);
				if (g < 0) return null;
				blend(px, masks, offset + g * cell, s.width, s.height, theme.lineX + i * s.advance - pad, s.top, i < PREFIX.length ? theme.text : theme.address);
			}
		}
		offset += chars.length * cell;
	}
	if (!content.pairing) {
		fill(px, theme.footerClear);
		blend(px, masks, offset, footerOff.width, footerOff.height, footerOff.x, footerOff.y, theme.footerColor);
	}
	const p = theme.profile;
	if (p && picture) await drawPicture(px, p.picture, picture); // first: a long name may run into the redrawn region
	if (p && content.name) {
		const { font, x, right, baseline, clear, color } = p.name, room = right - x, smallest = p.name.minPercent / 100;
		let line = `to ${content.name}${/[.!?…]$/.test(content.name) ? "" : "."}`;
		if (measure(font, line) * smallest > room) line = shorten(font, `to ${content.name}`, room / smallest);
		fill(px, clear);
		await drawText(px, font, line, x, baseline, color, Math.min(1, room / measure(font, line)));
	}
	if (p && content.lines) for (const [i, line] of content.lines.slice(0, p.description.lines).entries())
		await drawText(px, p.description.font, line, p.description.x, p.description.baseline + i * p.description.lineHeight, p.description.color);
	return encode(px);
}

/**
 * Per-agent social cards are drawn in the tenant object (hosted.ts forwards there) and are content-addressed, so
 * each data centre keeps one copy. The key drops the query string, so `?x=` cannot force another drawing. Only a
 * 200 is stored; a redirect for an old key and every error pass through uncached. hosted.ts calls this after the
 * directory status check, so suspended and deleted agents are refused before the cache.
 */
export async function cachedSocialCard(req: Request, ectx: ExecutionContext, forward: () => Promise<Response>): Promise<Response> {
	const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
	if (!cache) return forward();
	const url = new URL(req.url);
	const key = new Request(url.origin + url.pathname);
	const hit = await cache.match(key).catch(() => undefined);
	if (hit) return hit;
	const res = await forward();
	if (res.status === 200 && res.headers.get("content-type") === "image/png") ectx.waitUntil(cache.put(key, res.clone()).catch(() => {}));
	return res;
}
