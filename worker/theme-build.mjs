// Build-time check for WORKER_THEME. The Worker inlines the result in a nonce'd style block and
// does not load a stylesheet, font, or image. Unsafe CSS is refused so the build stops.
// Also checks WORKER_SOCIAL_CARD, the social card theme (see assertSocialCardTheme), and WORKER_FAVICON (assertFavicon).
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const MAX = 16384;

function isHex(char) {
	return char !== undefined && ((char >= "0" && char <= "9") || (char >= "a" && char <= "f") || (char >= "A" && char <= "F"));
}

function isCssSpace(char) {
	return char === " " || char === "\t" || char === "\n" || char === "\r" || char === "\f";
}

function isNewline(char) {
	return char === "\n" || char === "\r" || char === "\f";
}

function consumeNewline(css, i) {
	if (css[i] === "\r" && css[i + 1] === "\n") return i + 2;
	return i + 1;
}

/**
 * One CSS escape at a backslash. A backslash before a newline is not an escape (`newline`);
 * the caller decides whether that pair continues a string or stays in the sheet.
 * @param {string} css
 * @param {number} i index of the backslash
 */
function consumeEscape(css, i) {
	i++;
	if (i >= css.length) return { type: "char", char: "\uFFFD", next: i };
	if (isNewline(css[i])) return { type: "newline", next: i };
	if (isHex(css[i])) {
		let hex = "";
		while (hex.length < 6 && i < css.length && isHex(css[i])) hex += css[i++];
		if (i < css.length && isCssSpace(css[i])) i = isNewline(css[i]) ? consumeNewline(css, i) : i + 1;
		const codePoint = Number.parseInt(hex, 16);
		const surrogate = codePoint >= 0xd800 && codePoint <= 0xdfff;
		const char = codePoint === 0 || surrogate || codePoint > 0x10ffff ? "\uFFFD" : String.fromCodePoint(codePoint);
		return { type: "char", char, next: i };
	}
	return { type: "char", char: css[i], next: i + 1 };
}

/**
 * Stylesheet text with escapes decoded, comments removed, and string contents removed.
 * Markers are recognized on the raw text, so a string cannot pretend to be a comment,
 * and a decoded character is not read again as a quote or a comment.
 * @param {string} css
 */
export function cssForChecks(css) {
	let out = "";
	let i = 0;
	/** @type {"normal" | "comment" | "string"} */
	let mode = "normal";
	let quote = "";
	while (i < css.length) {
		if (mode === "comment") {
			if (css[i] === "*" && css[i + 1] === "/") {
				mode = "normal";
				i += 2;
			} else i++;
			continue;
		}
		if (mode === "string") {
			if (css[i] === "\\") {
				const esc = consumeEscape(css, i);
				i = esc.type === "newline" ? consumeNewline(css, esc.next) : esc.next;
				continue;
			}
			if (isNewline(css[i])) {
				mode = "normal";
				out += "\n";
				i = consumeNewline(css, i);
				continue;
			}
			if (css[i] === quote) {
				mode = "normal";
				out += quote;
				i++;
				continue;
			}
			i++;
			continue;
		}
		if (css[i] === "/" && css[i + 1] === "*") {
			out += " ";
			mode = "comment";
			i += 2;
			continue;
		}
		if (css[i] === '"' || css[i] === "'") {
			quote = css[i];
			out += quote;
			mode = "string";
			i++;
			continue;
		}
		if (css[i] === "\\") {
			const esc = consumeEscape(css, i);
			if (esc.type === "newline") {
				out += "\\";
				i = esc.next;
				continue;
			}
			out += esc.char;
			i = esc.next;
			continue;
		}
		out += css[i++];
	}
	return out;
}

/** @param {string} css */
export function assertInlineCss(css) {
	if (typeof css !== "string") throw new Error("the theme is not text");
	const text = css.replace(/^\uFEFF/, "");
	if (!text.trim()) throw new Error("the theme is empty");
	if (text.length > MAX) throw new Error("the theme is too long");
	if (/[<>]/.test(text)) throw new Error("the theme has a tag");
	const parsed = cssForChecks(text);
	if (/@import\b/i.test(parsed)) throw new Error("the theme imports a stylesheet");
	if (/@font-face\b/i.test(parsed)) throw new Error("the theme loads a font");
	if (/url\s*\(/i.test(parsed)) throw new Error("the theme loads a url");
	// image() and image-set() take a string as an image source, so the address never appears as url().
	if (/\bimage-set\s*\(/i.test(parsed) || /\bimage\s*\(/i.test(parsed)) throw new Error("the theme loads an image");
	if (/expression\s*\(/i.test(parsed) || /javascript\s*:/i.test(parsed)) throw new Error("the theme has a script");
	if (/-moz-binding\s*:/i.test(parsed) || /behavior\s*:/i.test(parsed)) throw new Error("the theme has a binding");
	return text;
}

/** Module source with the same exports as `src/theme.ts`. */
export function themeModule(css) {
	const safe = assertInlineCss(css);
	return `export const PAGE_STYLE = ${JSON.stringify(safe)};\nexport function pageStyle(): string {\n\treturn PAGE_STYLE;\n}\n`;
}

const MAX_BRAND = 40;

/** Plain-text brand name for the agent page header: one line, printable, at most 40 characters. */
export function assertBrand(value) {
	const text = String(value).trim();
	if (!text) throw new Error("the brand is empty");
	if (text.length > MAX_BRAND) throw new Error("the brand is too long");
	if (/[\u0000-\u001f\u007f<>&"'`]/.test(text)) throw new Error("the brand has a character that is not allowed");
	return text;
}

/** Module source with the same exports as `src/landing-theme.ts`. */
export function landingThemeModule(css, brand) {
	const style = css === undefined ? "" : assertInlineCss(css);
	const name = brand === undefined ? "" : assertBrand(brand);
	return `export const LANDING_STYLE = ${JSON.stringify(style)};\nexport const BRAND = ${JSON.stringify(name)};\n`;
}

/**
 * Replacement for `src/landing-theme.ts` when `file` or `brand` is set. Null leaves the empty module in place.
 * @param {string} id
 * @param {string | undefined} file
 * @param {string | undefined} brand
 */
export function applyLandingTheme(id, file, brand) {
	if (!file && !brand) return null;
	const clean = id.split("?")[0].replaceAll("\\", "/");
	if (!clean.endsWith("/src/landing-theme.ts")) return null;
	let css;
	if (file) {
		try {
			css = fs.readFileSync(path.resolve(file), "utf8");
		} catch {
			throw new Error("WORKER_LANDING_THEME could not be read");
		}
		try {
			assertInlineCss(css);
		} catch (error) {
			const reason = error instanceof Error ? error.message : "the theme was refused";
			throw new Error(`WORKER_LANDING_THEME was refused (${reason})`);
		}
	}
	try {
		return landingThemeModule(css, brand || undefined);
	} catch (error) {
		const reason = error instanceof Error ? error.message : "the brand was refused";
		throw new Error(`WORKER_BRAND was refused (${reason})`);
	}
}

/**
 * Replacement for `src/theme.ts` when `file` is set. Null leaves the neutral module in place.
 * @param {string} id
 * @param {string | undefined} file
 */
export function applyWorkerTheme(id, file) {
	if (!file) return null;
	const clean = id.split("?")[0].replaceAll("\\", "/");
	if (!clean.endsWith("/src/theme.ts")) return null;
	let css;
	try {
		css = fs.readFileSync(path.resolve(file), "utf8");
	} catch {
		throw new Error("WORKER_THEME could not be read");
	}
	try {
		return themeModule(css);
	} catch (error) {
		const reason = error instanceof Error ? error.message : "the theme was refused";
		throw new Error(`WORKER_THEME was refused (${reason})`);
	}
}

// Social card theme (WORKER_SOCIAL_CARD): a JSON file made by scripts/social-card-glyphs.py --theme.
const CARD_W = 1200;
const CARD_H = 630;
const CARD_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789.-:…C ";
const MAX_CARD_IMAGE = 1_500_000;
const MAX_CARD_MASKS = 4_000_000;
const CARD_KEYS = ["design", "image", "box", "lineX", "lineRight", "text", "address", "footerClear", "footerColor", "glyphs"];
const MAX_FONT_CHARS = 1000;

function exactKeys(value, keys, name) {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name} is not an object`);
	const got = Object.keys(value).sort();
	if (got.join() !== [...keys].sort().join()) throw new Error(`${name} must have exactly ${keys.join(", ")}`);
}

function int(value, min, max, name) {
	if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
	return value;
}

function rgb(value, name) {
	if (!Array.isArray(value) || value.length !== 3) throw new Error(`${name} must be [r, g, b]`);
	return value.map((v, i) => int(v, 0, 255, `${name}[${i}]`));
}

function rect(value, name) {
	exactKeys(value, ["x0", "y0", "x1", "y1", "fill"], name);
	const r = { x0: int(value.x0, 0, CARD_W, `${name}.x0`), y0: int(value.y0, 0, CARD_H, `${name}.y0`), x1: int(value.x1, 0, CARD_W, `${name}.x1`), y1: int(value.y1, 0, CARD_H, `${name}.y1`), fill: rgb(value.fill, `${name}.fill`) };
	if (r.x0 >= r.x1 || r.y0 >= r.y1) throw new Error(`${name} is empty`);
	return r;
}

function base64(value, name) {
	if (typeof value !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4) throw new Error(`${name} is not base64`);
	return Buffer.from(value, "base64");
}

/**
 * 1200×630, 8-bit RGB, not interlaced: the only PNG the per-agent card can decode. The chunks must be whole and in
 * order (IHDR first, IDAT, IEND last), and the IDAT data must inflate to exactly 630 scanlines with valid filters.
 */
function cardImage(value) {
	if (typeof value === "string" && value.length > (MAX_CARD_IMAGE * 4) / 3 + 4) throw new Error("image is too large");
	const png = base64(value, "image");
	if (png.length > MAX_CARD_IMAGE) throw new Error("image is too large");
	const sig = [137, 80, 78, 71, 13, 10, 26, 10];
	if (png.length < 33 || sig.some((b, i) => png[i] !== b) || png.toString("latin1", 12, 16) !== "IHDR") throw new Error("image is not a PNG");
	if (png.readUInt32BE(8) !== 13) throw new Error("image is not a PNG");
	if (png.readUInt32BE(16) !== CARD_W || png.readUInt32BE(20) !== CARD_H) throw new Error("image must be 1200×630");
	if (png[24] !== 8 || png[25] !== 2 || png[28] !== 0) throw new Error("image must be 8-bit RGB without interlacing");
	const idat = [];
	let end = false;
	for (let i = 8; i < png.length;) {
		if (end || i + 12 > png.length) throw new Error("image has a broken chunk");
		const len = png.readUInt32BE(i);
		const type = png.toString("latin1", i + 4, i + 8);
		if (i + 12 + len > png.length) throw new Error("image has a broken chunk");
		if (type === "IDAT") idat.push(png.subarray(i + 8, i + 8 + len));
		if (type === "IEND") end = true;
		i += 12 + len;
	}
	if (!end) throw new Error("image has no IEND chunk");
	if (!idat.length) throw new Error("image has no pixel data");
	const stride = CARD_W * 3 + 1;
	let raw;
	try {
		raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: CARD_H * stride });
	} catch {
		throw new Error("image pixel data is broken");
	}
	if (raw.length !== CARD_H * stride) throw new Error("image pixel data is broken");
	for (let y = 0; y < CARD_H; y++) if (raw[y * stride] > 4) throw new Error("image pixel data is broken");
	return value;
}

/** Base64 zlib data that inflates to exactly `size` bytes. */
function masks(value, size, name) {
	if (size > MAX_CARD_MASKS) throw new Error(`${name} would be too large`);
	let raw;
	try {
		raw = zlib.inflateSync(base64(value, name), { maxOutputLength: MAX_CARD_MASKS });
	} catch (error) {
		throw new Error(error instanceof Error && /base64/.test(error.message) ? error.message : `${name} is not zlib data`);
	}
	if (raw.length !== size) throw new Error(`${name} has the wrong size`);
	return value;
}

function textFont(value, name) {
	exactKeys(value, ["chars", "advances", "widths", "height", "pad", "baseline", "masks"], name);
	const chars = typeof value.chars === "string" ? [...value.chars] : [];
	if (!chars.length || chars.length > MAX_FONT_CHARS || new Set(chars).size !== chars.length) throw new Error(`${name}.chars must be up to ${MAX_FONT_CHARS} different characters`);
	// The Worker writes the heading and shortens text with these.
	for (const ch of " to.…") if (!chars.includes(ch)) throw new Error(`${name}.chars must include "${ch}"`);
	const list = (values, min, max, key) => {
		if (!Array.isArray(values) || values.length !== chars.length) throw new Error(`${name}.${key} must have one number for each character`);
		return values.map((v, i) => int(v, min, max, `${name}.${key}[${i}]`));
	};
	const advances = list(value.advances, 0, 200 * 64, "advances"), widths = list(value.widths, 1, 200, "widths");
	const height = int(value.height, 1, 200, `${name}.height`);
	return { chars: value.chars, advances, widths, height, pad: int(value.pad, 0, 16, `${name}.pad`), baseline: int(value.baseline, 0, height, `${name}.baseline`),
		masks: masks(value.masks, widths.reduce((n, w) => n + w, 0) * height, `${name}.masks`) };
}

function area(value, bounds, name) {
	const x = int(value.x, bounds.x, bounds.x + bounds.width - 1, `${name}.x`), y = int(value.y, bounds.y, bounds.y + bounds.height - 1, `${name}.y`);
	return { x, y, width: int(value.width, 1, bounds.x + bounds.width - x, `${name}.width`), height: int(value.height, 1, bounds.y + bounds.height - y, `${name}.height`) };
}

/** The optional name, description and picture. See `CardProfile` in `src/social-card-theme.ts`. */
function cardProfile(value) {
	exactKeys(value, ["name", "description", "picture"], "profile");
	const { name: n, description: d, picture: p } = value;
	/** Room for a few letters, so shortened text is never only an ellipsis. */
	const line = (v, name) => { const x = int(v.x, 0, CARD_W - 200, `${name}.x`); return { x, right: int(v.right, x + 200, CARD_W, `${name}.right`), baseline: int(v.baseline, 1, CARD_H, `${name}.baseline`), color: rgb(v.color, `${name}.color`), font: textFont(v.font, `${name}.font`) }; };
	exactKeys(n, ["clear", "x", "right", "baseline", "minPercent", "color", "font"], "profile.name");
	exactKeys(d, ["x", "right", "baseline", "lineHeight", "lines", "color", "font"], "profile.description");
	exactKeys(p, ["x", "y", "width", "height", "slot", "art"], "profile.picture");
	/** Every line's letters stay on the card. */
	const onCard = (t, name, last = 0) => { if (t.baseline < t.font.baseline || t.baseline + last + t.font.height - t.font.baseline > CARD_H) throw new Error(`${name} runs off the card`); return t; };
	exactKeys(p.slot, ["x", "y", "width", "height"], "profile.picture.slot");
	const region = area(p, { x: 0, y: 0, width: CARD_W, height: CARD_H }, "profile.picture");
	const lineHeight = int(d.lineHeight, 1, 200, "profile.description.lineHeight"), lines = int(d.lines, 1, 6, "profile.description.lines");
	return {
		name: { ...onCard(line(n, "profile.name"), "profile.name"), clear: rect(n.clear, "profile.name.clear"), minPercent: int(n.minPercent, 20, 100, "profile.name.minPercent") },
		description: { ...onCard(line(d, "profile.description"), "profile.description", (lines - 1) * lineHeight), lineHeight, lines },
		picture: { ...region, slot: area(p.slot, region, "profile.picture.slot"), art: masks(p.art, region.width * region.height * 4, "profile.picture.art") },
	};
}

/**
 * Checked social card theme with the same shape as `SOCIAL_CARD_THEME` in `src/social-card-theme.ts`.
 * @param {unknown} theme
 */
export function assertSocialCardTheme(theme) {
	const withProfile = !!theme && typeof theme === "object" && "profile" in theme;
	exactKeys(theme, withProfile ? [...CARD_KEYS, "profile"] : CARD_KEYS, "the card");
	const t = /** @type {Record<string, any>} */ (theme);
	if (typeof t.design !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(t.design)) throw new Error("design must be 1-32 lowercase letters, digits or dashes");
	const box = rect(t.box, "box");
	const lineX = int(t.lineX, box.x0, box.x1, "lineX");
	const lineRight = int(t.lineRight, lineX + 1, box.x1, "lineRight");
	const g = t.glyphs;
	exactKeys(g, ["chars", "sets", "pad", "footerOff", "masks"], "glyphs");
	if (g.chars !== CARD_CHARS) throw new Error("glyphs.chars must be the built-in character list");
	const pad = int(g.pad, 0, 16, "glyphs.pad");
	if (!Array.isArray(g.sets) || g.sets.length < 1 || g.sets.length > 4) throw new Error("glyphs.sets must have 1 to 4 sizes");
	const sets = g.sets.map((s, i) => {
		exactKeys(s, ["size", "advance", "width", "height", "top"], `glyphs.sets[${i}]`);
		return { size: int(s.size, 8, 96, `glyphs.sets[${i}].size`), advance: int(s.advance, 4, 64, `glyphs.sets[${i}].advance`),
			width: int(s.width, 1, 128, `glyphs.sets[${i}].width`), height: int(s.height, 1, 160, `glyphs.sets[${i}].height`), top: int(s.top, 0, CARD_H, `glyphs.sets[${i}].top`) };
	});
	for (const [i, s] of sets.entries()) if (s.top + s.height > CARD_H) throw new Error(`glyphs.sets[${i}] runs off the card`);
	for (let i = 1; i < sets.length; i++) if (sets[i].size >= sets[i - 1].size || sets[i].advance > sets[i - 1].advance) throw new Error("glyphs.sets must go from largest to smallest");
	// The smallest size must fit "Connect to " and a shortened address, as cardLayout assumes.
	if (Math.floor((lineRight - lineX) / sets[sets.length - 1].advance) < "Connect to ".length + 8) throw new Error("the prompt line is too short for the smallest size");
	exactKeys(g.footerOff, ["x", "y", "width", "height"], "glyphs.footerOff");
	const footerOff = { x: int(g.footerOff.x, 0, CARD_W - 1, "glyphs.footerOff.x"), y: int(g.footerOff.y, 0, CARD_H - 1, "glyphs.footerOff.y"),
		width: int(g.footerOff.width, 1, CARD_W, "glyphs.footerOff.width"), height: int(g.footerOff.height, 1, CARD_H, "glyphs.footerOff.height") };
	if (footerOff.x + footerOff.width > CARD_W || footerOff.y + footerOff.height > CARD_H) throw new Error("glyphs.footerOff runs off the card");
	masks(g.masks, sets.reduce((n, s) => n + CARD_CHARS.length * s.width * s.height, 0) + footerOff.width * footerOff.height, "glyphs.masks");
	return { design: t.design, image: cardImage(t.image), box, lineX, lineRight, text: rgb(t.text, "text"), address: rgb(t.address, "address"),
		footerClear: rect(t.footerClear, "footerClear"), footerColor: rgb(t.footerColor, "footerColor"),
		glyphs: { chars: CARD_CHARS, sets, pad, footerOff, masks: g.masks },
		...(withProfile ? { profile: cardProfile(t.profile) } : {}) };
}

/**
 * Replacement for `src/social-card-theme.ts` when `file` is set. Null leaves the built-in card in place.
 * @param {string} id
 * @param {string | undefined} file
 */
export function applySocialCardTheme(id, file) {
	if (!file) return null;
	const clean = id.split("?")[0].replaceAll("\\", "/");
	if (!clean.endsWith("/src/social-card-theme.ts")) return null;
	let theme;
	try {
		theme = JSON.parse(fs.readFileSync(path.resolve(file), "utf8"));
	} catch {
		throw new Error("WORKER_SOCIAL_CARD could not be read");
	}
	try {
		return `export const SOCIAL_CARD_THEME = ${JSON.stringify(assertSocialCardTheme(theme))};\n`;
	} catch (error) {
		const reason = error instanceof Error ? error.message : "the card was refused";
		throw new Error(`WORKER_SOCIAL_CARD was refused (${reason})`);
	}
}

// Page icon (WORKER_FAVICON): one small static SVG, served at /favicon.svg.
const MAX_FAVICON = 16384;

/**
 * Checked SVG for `src/favicon.ts`: one `<svg>` root with drawing only. No script, event handler, link, external or
 * embedded resource, entity, or CSS import, so the icon cannot run code or load anything even when opened directly.
 * @param {string} svg
 */
export function assertFavicon(svg) {
	if (typeof svg !== "string") throw new Error("the icon is not text");
	const text = svg.replace(/^\uFEFF/, "").trim();
	if (!text) throw new Error("the icon is empty");
	if (text.length > MAX_FAVICON) throw new Error("the icon is too large");
	if (!/^(?:<\?xml[^>]*\?>\s*)?<svg[\s>]/.test(text) || !/<\/svg>$/.test(text)) throw new Error("the icon is not one SVG element");
	if (/<!|<\?(?!xml)/.test(text.replace(/^<\?xml[^>]*\?>/, ""))) throw new Error("the icon has a doctype, entity, comment or processing instruction");
	if (/<\s*(script|foreignObject|image|use|a|iframe|object|embed|animate\w*|set|style|feImage)\b/i.test(text)) throw new Error("the icon has an element that is not allowed");
	if (/\son\w+\s*=/i.test(text)) throw new Error("the icon has an event handler");
	if (/\b(?:xlink:)?href\s*=/i.test(text)) throw new Error("the icon has a link");
	if (/url\s*\(|@import|javascript:|data:/i.test(text)) throw new Error("the icon loads a resource");
	if ((text.match(/<svg[\s>]/g) || []).length !== 1) throw new Error("the icon is not one SVG element");
	assertWellFormedSvg(text.replace(/^<\?xml[^>]*\?>\s*/, ""));
	return text;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const XML_TAG = /<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[A-Za-z_:][\w.:-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/y;
const XML_ATTR = /([A-Za-z_:][\w.:-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/g;
const XML_TEXT = /^(?:[^<&]|&(?:amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);)*$/;

/**
 * Walks the icon as XML: every tag closes in order, attributes are quoted and unique, text uses only the
 * predefined entities, and the one root is `<svg>` in the SVG namespace (browsers draw nothing otherwise).
 * Comments, doctypes and CDATA were refused before this runs.
 * @param {string} xml the icon without its XML declaration
 */
function assertWellFormedSvg(xml) {
	const open = [];
	let i = 0, roots = 0;
	while (i < xml.length) {
		const lt = xml.indexOf("<", i);
		const textEnd = lt < 0 ? xml.length : lt;
		const between = xml.slice(i, textEnd);
		if (!XML_TEXT.test(between) || (!open.length && between.trim())) throw new Error("the icon is not well-formed XML");
		if (lt < 0) break;
		XML_TAG.lastIndex = lt;
		const tag = XML_TAG.exec(xml);
		if (!tag) throw new Error("the icon is not well-formed XML");
		const [whole, closing, name, attrs, selfClosing] = tag;
		if (closing) {
			if (attrs || selfClosing || open.pop() !== name) throw new Error("the icon is not well-formed XML");
		} else {
			const seen = new Map();
			for (const [, key, dq, sq] of attrs.matchAll(XML_ATTR)) {
				if (seen.has(key)) throw new Error("the icon is not well-formed XML");
				seen.set(key, dq ?? sq);
			}
			if (!open.length) {
				if (++roots > 1 || name !== "svg" || seen.get("xmlns") !== SVG_NS) throw new Error("the icon is not one SVG element");
			}
			if (!selfClosing) open.push(name);
		}
		i = lt + whole.length;
	}
	if (open.length || roots !== 1) throw new Error("the icon is not well-formed XML");
}

/**
 * Replacement for `src/favicon.ts` when `file` is set. Null leaves pages without an icon.
 * @param {string} id
 * @param {string | undefined} file
 */
export function applyFavicon(id, file) {
	if (!file) return null;
	const clean = id.split("?")[0].replaceAll("\\", "/");
	if (!clean.endsWith("/src/favicon.ts")) return null;
	let svg;
	try {
		svg = fs.readFileSync(path.resolve(file), "utf8");
	} catch {
		throw new Error("WORKER_FAVICON could not be read");
	}
	try {
		return `export const FAVICON_SVG = ${JSON.stringify(assertFavicon(svg))};\n`;
	} catch (error) {
		const reason = error instanceof Error ? error.message : "the icon was refused";
		throw new Error(`WORKER_FAVICON was refused (${reason})`);
	}
}
