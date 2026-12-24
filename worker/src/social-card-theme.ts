/**
 * Look of the social cards: the shared card served at `/og-card-v1.png` and the base the per-agent card
 * (`social-card.ts`) draws its prompt line and footer onto. This module is the built-in a2a.exposed look.
 *
 * `WORKER_SOCIAL_CARD` (a JSON file made by `worker/scripts/social-card-glyphs.py --theme`) replaces this module at
 * `cf build`. See `applySocialCardTheme` in `theme-build.mjs`, which checks every field before it is inlined.
 */
import { LANDING_SOCIAL_IMAGE } from "./landing-social-image.ts";
import { FOOTER_OFF, GLYPH_CHARS, GLYPH_MASKS, GLYPH_PAD, GLYPH_SETS } from "./social-card-glyphs.ts";

export type Rgb = readonly [number, number, number];
export type Rect = { readonly x0: number; readonly y0: number; readonly x1: number; readonly y1: number; readonly fill: Rgb };
export type GlyphSet = { readonly size: number; readonly advance: number; readonly width: number; readonly height: number; readonly top: number };

/** A proportional font as alpha masks. Glyph `i` of `chars` is a `widths[i]`×`height` cell with its origin at (`pad`, `baseline`). */
export type TextFont = {
	readonly chars: string;
	/** In 1/64 px. */
	readonly advances: readonly number[];
	readonly widths: readonly number[];
	readonly height: number;
	readonly pad: number;
	readonly baseline: number;
	/** Base64 zlib: every cell in `chars` order. */
	readonly masks: string;
};

/** Where the owner's picture goes. The region `x, y, width, height` is redrawn from `art`; the picture fills `slot` inside it. */
export type PictureSlot = {
	readonly x: number; readonly y: number; readonly width: number; readonly height: number;
	readonly slot: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
	/** Base64 zlib: the region's RGB rows with the picture area black, then its alpha rows (how much of the picture shows). */
	readonly art: string;
};

/** Optional: a card that also shows who the agent is. Without it, only the address and the footer change. */
export type CardProfile = {
	/** Second heading line, "to <name>.", in place of the one in the image. Shrinks to `minPercent` of its size, then is shortened. */
	readonly name: { readonly clear: Rect; readonly x: number; readonly right: number; readonly baseline: number; readonly minPercent: number; readonly color: Rgb; readonly font: TextFont };
	/** The first paragraph of the description, on at most `lines` lines. */
	readonly description: { readonly x: number; readonly right: number; readonly baseline: number; readonly lineHeight: number; readonly lines: number; readonly color: Rgb; readonly font: TextFont };
	readonly picture: PictureSlot;
};

export type SocialCardTheme = {
	/** Part of every per-agent card URL key: a new design gets new URLs, so caches and social platforms refetch. */
	readonly design: string;
	/** Base64 PNG, 1200×630, 8-bit RGB, not interlaced. Also the shared card. */
	readonly image: string;
	/** Prompt box interior, cleared to `fill` before the line is drawn. */
	readonly box: Rect;
	/** Origin of the prompt line and its last usable column. */
	readonly lineX: number;
	readonly lineRight: number;
	/** "Connect to " colour and address colour. */
	readonly text: Rgb;
	readonly address: Rgb;
	/** Area cleared when pairing is off, then the "turned off" footer mask in `footerColor`. */
	readonly footerClear: Rect;
	readonly footerColor: Rgb;
	readonly glyphs: {
		readonly chars: string;
		/** Monospaced sets, largest first. */
		readonly sets: readonly GlyphSet[];
		readonly pad: number;
		readonly footerOff: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
		/** Base64 zlib: every set's masks in `sets` order, then the footer mask. */
		readonly masks: string;
	};
	readonly profile?: CardProfile;
};

export const SOCIAL_CARD_THEME: SocialCardTheme = {
	design: "v2",
	image: LANDING_SOCIAL_IMAGE,
	box: { x0: 96, y0: 334, x1: 1104, y1: 404, fill: [14, 21, 15] },
	lineX: 117,
	lineRight: 1088,
	text: [230, 237, 231],
	address: [34, 197, 94],
	footerClear: { x0: 84, y0: 540, x1: 600, y1: 576, fill: [10, 15, 10] },
	footerColor: [118, 138, 123],
	glyphs: { chars: GLYPH_CHARS, sets: GLYPH_SETS, pad: GLYPH_PAD, footerOff: FOOTER_OFF, masks: GLYPH_MASKS },
};
