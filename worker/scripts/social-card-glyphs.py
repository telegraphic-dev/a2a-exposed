#!/usr/bin/env python3
"""Regenerate worker/src/social-card-glyphs.ts, the glyph masks the per-agent social card draws with.

Dev-only. Needs Pillow and the JetBrains Mono (SIL OFL 1.1) Latin WOFF2 files at weights 500 and 700:

  python3 -I worker/scripts/social-card-glyphs.py <dir with jetbrains-mono-latin-{500,700}-normal.woff2>

With --theme it writes a whole card theme for WORKER_SOCIAL_CARD instead (see docs/protocol.md, social preview):

  python3 -I worker/scripts/social-card-glyphs.py --theme <card.config.json> <out.json>

The config names a 1200x630 base PNG, the prompt font (monospaced), the footer font, and where they go; paths are
relative to the config file. Fields: design, image, promptFont, sizes, centerY, box, lineX, lineRight, text,
address, footer {font, size, tracking, x, y, height, text}, footerClear, footerColor. Rectangles are
{x0, y0, x1, y1, fill: [r, g, b]} in pixels (x1 and y1 exclusive); colours are [r, g, b]. Example:

  {"design": "brand-1", "image": "base.png",
   "promptFont": "fonts/jetbrains-mono-latin-700-normal.woff2", "sizes": [30, 25, 20], "centerY": 381,
   "box": {"x0": 100, "y0": 340, "x1": 1100, "y1": 422, "fill": [255, 255, 255]}, "lineX": 117, "lineRight": 1088,
   "text": [28, 31, 38], "address": [47, 85, 132],
   "footer": {"font": "fonts/atkinson-hyperlegible-latin-400-normal.woff2", "size": 20, "tracking": 0,
              "x": 88, "y": 530, "height": 32, "text": "New connection requests are turned off."},
   "footerClear": {"x0": 84, "y0": 526, "x1": 548, "y1": 564, "fill": [253, 252, 250]}, "footerColor": [92, 98, 108]}

Then build with WORKER_SOCIAL_CARD=<out.json> npx cf build in worker/. The box must be one flat colour in the
base image, and "Connect to " plus a shortened address must fit between lineX and lineRight at the smallest size.

Sizes and positions match the shared card (`og-card-v1.png`): the prompt line is 700 at 30px with its origin
at x=117, and the footer is 500 at 17px with 0.75px tracking at (89, 545). Only alpha masks are stored; the
Worker colours them at render time.
"""
import base64, io, json, os, sys, zlib
from PIL import Image, ImageDraw, ImageFont

# Hostname characters, the ellipsis for very long addresses, and the "Connect to " words.
CHARS = "abcdefghijklmnopqrstuvwxyz0123456789.-:…C "
SIZES = (30, 25, 20)  # integer advances (0.6 em): 18, 15 and 12 px
PAD = 4  # ink may overhang the advance box
CENTER_Y = 371.4  # x-height centre of the prompt line; fitted pixel-for-pixel to the shared card
FOOTER_OFF = "New connection requests are turned off."


def glyph_set(font_path, size, center_y=CENTER_Y):
	font = ImageFont.truetype(font_path, size)
	adv = round(font.getlength("a"))
	assert abs(font.getlength("a") - adv) < 1e-6, "advance must be an integer"
	ascent, descent = font.getmetrics()
	height = ascent + descent + 2 * PAD
	width = adv + 2 * PAD
	# Centre the x-height band ("x" ink) on CENTER_Y, like the shared card's line.
	_, top, _, bottom = font.getbbox("x", anchor="ls")
	baseline = PAD + ascent
	top_y = round(center_y - (top + bottom) / 2 - baseline)  # canvas y where the cell's row 0 lands
	masks = bytearray()
	for ch in CHARS:
		cell = Image.new("L", (width, height), 0)
		ImageDraw.Draw(cell).text((PAD, baseline), ch, font=font, fill=255, anchor="ls")
		masks += cell.tobytes()
	return {"size": size, "advance": adv, "width": width, "height": height, "top": top_y, "masks": bytes(masks)}


def footer_mask(font_path, size=17, tracking=0.75, x=89, y=545, height=30, text=FOOTER_OFF, mono=True):
	# Whole-pixel glyph positions with hinting matched the browser-rendered card more closely than supersampling.
	font = ImageFont.truetype(font_path, size)
	if mono:
		adv = font.getlength("a") + tracking
		width = int(len(text) * adv) + 2 * PAD
	else:
		width = int(font.getlength(text) + tracking * len(text)) + 2 * PAD
	img = Image.new("L", (width, height), 0)
	draw = ImageDraw.Draw(img)
	if mono:
		for i, ch in enumerate(text):
			draw.text((PAD + i * adv, 0), ch, font=font, fill=255)
	else:
		pos = PAD
		for ch in text:
			draw.text((pos, 0), ch, font=font, fill=255)
			pos += font.getlength(ch) + tracking
	return {"x": x - PAD, "y": y, "width": width, "height": height, "mask": img.tobytes()}


def theme(config_path, out_path):
	"""Whole social card theme for WORKER_SOCIAL_CARD; the Worker build checks it again."""
	with open(config_path) as f:
		c = json.load(f)
	here = os.path.dirname(os.path.abspath(config_path))
	rel = lambda p: os.path.join(here, p)
	sets = [glyph_set(rel(c["promptFont"]), s, c["centerY"]) for s in c["sizes"]]
	ft = c["footer"]
	footer = footer_mask(rel(ft["font"]), ft["size"], ft.get("tracking", 0), ft["x"], ft["y"], ft["height"], ft.get("text", FOOTER_OFF), mono=False)
	img = Image.open(rel(c["image"])).convert("RGB")
	assert img.size == (1200, 630), "the base image must be 1200x630"
	png = io.BytesIO()
	img.save(png, "PNG", optimize=True)
	blob = b"".join(s["masks"] for s in sets) + footer["mask"]
	out = {
		"design": c["design"],
		"image": base64.b64encode(png.getvalue()).decode(),
		"box": c["box"], "lineX": c["lineX"], "lineRight": c["lineRight"],
		"text": c["text"], "address": c["address"],
		"footerClear": c["footerClear"], "footerColor": c["footerColor"],
		"glyphs": {
			"chars": CHARS,
			"sets": [{k: s[k] for k in ("size", "advance", "width", "height", "top")} for s in sets],
			"pad": PAD,
			"footerOff": {k: footer[k] for k in ("x", "y", "width", "height")},
			"masks": base64.b64encode(zlib.compress(blob, 9)).decode(),
		},
	}
	with open(out_path, "w") as f:
		json.dump(out, f, ensure_ascii=False)
		f.write("\n")
	print(out_path, len(png.getvalue()), "byte image,", len(blob), "bytes of masks raw")


def main():
	if sys.argv[1] == "--theme":
		return theme(sys.argv[2], sys.argv[3])
	fonts = sys.argv[1]
	bold = os.path.join(fonts, "jetbrains-mono-latin-700-normal.woff2")
	medium = os.path.join(fonts, "jetbrains-mono-latin-500-normal.woff2")
	sets = [glyph_set(bold, s) for s in SIZES]
	footer = footer_mask(medium)
	blob = b"".join(s["masks"] for s in sets) + footer["mask"]
	meta = [{k: s[k] for k in ("size", "advance", "width", "height", "top")} for s in sets]
	out = os.path.join(os.path.dirname(__file__), "..", "src", "social-card-glyphs.ts")
	with open(out, "w") as f:
		f.write("// Generated by worker/scripts/social-card-glyphs.py. Do not edit.\n")
		f.write("// Alpha masks rasterized from JetBrains Mono (SIL Open Font License 1.1) for the per-agent social card.\n")
		f.write(f"export const GLYPH_CHARS = {CHARS!r};\n".replace("'", '"').replace("\\u2026", "…"))
		f.write("export const GLYPH_SETS = [\n")
		for m in meta:
			f.write(f"\t{{ size: {m['size']}, advance: {m['advance']}, width: {m['width']}, height: {m['height']}, top: {m['top']} }},\n")
		f.write("] as const;\n")
		f.write(f"export const GLYPH_PAD = {PAD};\n")
		f.write(f"export const FOOTER_OFF = {{ x: {footer['x']}, y: {footer['y']}, width: {footer['width']}, height: {footer['height']} }} as const;\n")
		f.write("/** zlib: every glyph set's masks in GLYPH_SETS order, then the FOOTER_OFF mask. */\n")
		f.write(f'export const GLYPH_MASKS = "{base64.b64encode(zlib.compress(blob, 9)).decode()}";\n')
	print(out, len(blob), "bytes raw")


if __name__ == "__main__":
	main()
