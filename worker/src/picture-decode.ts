// Small decoders for the pictures a social card is drawn from: PNG (any colour type, up to 8 bits, not interlaced) and
// JPEG (Huffman-coded baseline or progressive, 8 bits, grey or YCbCr). Workers have no image decoder of their own.
// Input is untrusted: sizes, scans and every read are bounded, and anything else throws.

/** 8-bit RGB rows. Transparent pixels are blended onto white. */
export type Pixels = { width: number; height: number; rgb: Uint8Array };

const MAX_SIDE = 1200;

export async function decodePicture(bytes: Uint8Array): Promise<Pixels> {
	return bytes[0] === 0x89 ? decodePng(bytes) : decodeJpeg(bytes);
}

function checkSize(width: number, height: number) {
	if (!width || !height || width > MAX_SIDE || height > MAX_SIDE) throw new Error("unsupported picture size");
}

export async function decodePng(png: Uint8Array): Promise<Pixels> {
	const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
	if (png.length < 33 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a || view.getUint32(12) !== 0x49484452) throw new Error("not a PNG");
	const width = view.getUint32(16), height = view.getUint32(20), depth = png[24], type = png[25];
	checkSize(width, height);
	const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type];
	const packed = (type === 0 || type === 3) && (depth === 1 || depth === 2 || depth === 4);
	if (!channels || !(depth === 8 || packed) || png[28] !== 0) throw new Error("unsupported PNG");
	const idat: Uint8Array[] = [];
	let palette: Uint8Array | undefined, transparent: Uint8Array | undefined;
	for (let i = 8; i + 12 <= png.length;) {
		const len = view.getUint32(i), name = view.getUint32(i + 4), data = png.subarray(i + 8, i + 8 + len);
		if (data.length !== len) throw new Error("broken PNG");
		if (name === 0x49444154) idat.push(data); // IDAT
		else if (name === 0x504c5445) palette = data; // PLTE
		else if (name === 0x74524e53) transparent = data; // tRNS
		i += 12 + len;
	}
	const bpp = channels, stride = Math.ceil((width * channels * depth) / 8);
	const raw = await inflate(idat, height * (stride + 1));
	const rows = new Uint8Array(height * stride);
	for (let y = 0; y < height; y++) {
		const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, row = y * stride, up = row - stride;
		for (let x = 0; x < stride; x++) {
			const a = x >= bpp ? rows[row + x - bpp] : 0, b = y ? rows[up + x] : 0, c = y && x >= bpp ? rows[up + x - bpp] : 0;
			let p = raw[src + x];
			if (f === 1) p += a;
			else if (f === 2) p += b;
			else if (f === 3) p += (a + b) >> 1;
			else if (f === 4) { const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); p += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
			rows[row + x] = p;
		}
	}
	if (type === 2 && !transparent) return { width, height, rgb: rows };
	const rgb = new Uint8Array(width * height * 3), max = (1 << depth) - 1;
	const key = transparent && type !== 3 ? Array.from({ length: transparent.length >> 1 }, (_, i) => transparent![i * 2] << 8 | transparent![i * 2 + 1]) : undefined;
	for (let y = 0, o = 0; y < height; y++) for (let x = 0; x < width; x++, o += 3) {
		const i = y * stride;
		let r: number, g: number, b: number, a = 255;
		if (type === 2 || type === 6) {
			const p = i + x * channels;
			r = rows[p]; g = rows[p + 1]; b = rows[p + 2];
			if (type === 6) a = rows[p + 3];
			else if (key && r === key[0] && g === key[1] && b === key[2]) a = 0;
		} else if (type === 4) {
			r = g = b = rows[i + x * 2]; a = rows[i + x * 2 + 1];
		} else {
			const bit = x * depth, v = (rows[i + (bit >> 3)] >> (8 - depth - (bit & 7))) & max;
			if (type === 3) {
				if (!palette || v * 3 + 2 >= palette.length) throw new Error("broken PNG");
				r = palette[v * 3]; g = palette[v * 3 + 1]; b = palette[v * 3 + 2]; a = transparent?.[v] ?? 255;
			} else { r = g = b = v * 255 / max; if (key && v === key[0]) a = 0; }
		}
		rgb[o] = onWhite(r, a); rgb[o + 1] = onWhite(g, a); rgb[o + 2] = onWhite(b, a);
	}
	return { width, height, rgb };
}

const onWhite = (v: number, a: number) => Math.round((v * a + 255 * (255 - a)) / 255);

/** Exactly `size` inflated bytes. Reading stops there, so a small file cannot expand without limit. */
async function inflate(parts: Uint8Array[], size: number): Promise<Uint8Array> {
	const out = new Uint8Array(size), reader = new Blob(parts).stream().pipeThrough(new DecompressionStream("deflate")).getReader();
	let at = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (at + value.length > size) { await reader.cancel().catch(() => {}); throw new Error("broken PNG"); }
		out.set(value, at);
		at += value.length;
	}
	if (at !== size) throw new Error("broken PNG");
	return out;
}

const ZIGZAG = [0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
	35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63];
/** COS[x * 8 + u] = c(u) / 2 * cos((2x + 1)uπ / 16) */
const COS = Float32Array.from({ length: 64 }, (_, i) => (i & 7 ? 0.5 : Math.SQRT1_2 / 2) * Math.cos(((2 * (i >> 3) + 1) * (i & 7) * Math.PI) / 16));
/** Real files have about ten. A progressive file could otherwise repeat a full pass thousands of times. */
const MAX_SCANS = 64;

type Huffman = { first: Int32Array; last: Int32Array; offset: Int32Array; symbols: Uint8Array };
type Component = { id: number; h: number; v: number; tq: number; across: number; down: number; stride: number; coefficients: Int16Array; pred: number; dc?: Huffman; ac?: Huffman };

export function decodeJpeg(data: Uint8Array): Pixels {
	if (data[0] !== 0xff || data[1] !== 0xd8) throw new Error("not a JPEG");
	const quant: (Uint16Array | undefined)[] = [], dcTables: Huffman[] = [], acTables: Huffman[] = [];
	let width = 0, height = 0, progressive = false, restart = 0, scans = 0, hMax = 1, vMax = 1, components: Component[] = [];
	const word = (i: number) => data[i] << 8 | data[i + 1];

	for (let at = 2; ;) {
		while (at < data.length && data[at] !== 0xff) at++;
		while (data[at] === 0xff) at++;
		if (at >= data.length) break; // no end marker: show what was read
		const marker = data[at++];
		if (marker === 0xd9) break;
		if (marker === 0 || marker === 1 || (marker >= 0xd0 && marker <= 0xd7)) continue;
		const length = word(at), end = at + length;
		if (!(length >= 2) || end > data.length) throw new Error("broken JPEG");
		let p = at + 2;
		if (marker === 0xdb) {
			while (p < end) {
				const info = data[p++], table = new Uint16Array(64);
				for (let i = 0; i < 64; i++) { table[ZIGZAG[i]] = info >> 4 ? word(p) : data[p]; p += info >> 4 ? 2 : 1; }
				quant[info & 15] = table;
			}
		} else if (marker === 0xc4) {
			while (p < end) {
				const info = data[p], counts = data.subarray(p + 1, p + 17), total = counts.reduce((n, c) => n + c, 0);
				(info >> 4 ? acTables : dcTables)[info & 15] = huffman(counts, data.subarray(p + 17, p + 17 + total));
				p += 17 + total;
			}
		} else if (marker === 0xdd) restart = word(p);
		else if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
			if (components.length || data[p] !== 8) throw new Error("unsupported JPEG");
			progressive = marker === 0xc2;
			height = word(p + 1); width = word(p + 3);
			checkSize(width, height);
			const n = data[p + 5];
			if ((n !== 1 && n !== 3) || length < 8 + n * 3) throw new Error("unsupported JPEG");
			for (let i = 0; i < n; i++) {
				const c = p + 6 + i * 3, h = data[c + 1] >> 4, v = data[c + 1] & 15;
				if (h < 1 || h > 4 || v < 1 || v > 4) throw new Error("broken JPEG");
				components.push({ id: data[c], h, v, tq: data[c + 2], across: 0, down: 0, stride: 0, coefficients: new Int16Array(), pred: 0 });
			}
			hMax = Math.max(...components.map(c => c.h)); vMax = Math.max(...components.map(c => c.v));
			for (const c of components) {
				c.across = Math.ceil(Math.ceil((width * c.h) / hMax) / 8);
				c.down = Math.ceil(Math.ceil((height * c.v) / vMax) / 8);
				c.stride = Math.ceil(width / 8 / hMax) * c.h;
				c.coefficients = new Int16Array(64 * c.stride * Math.ceil(height / 8 / vMax) * c.v);
			}
		} else if (marker >= 0xc3 && marker <= 0xcf) throw new Error("unsupported JPEG"); // lossless, hierarchical, arithmetic
		else if (marker === 0xda) {
			if (!components.length || ++scans > MAX_SCANS) throw new Error("broken JPEG");
			const n = data[p++], used: Component[] = [];
			for (let i = 0; i < n; i++, p += 2) {
				const c = components.find(c => c.id === data[p]);
				if (!c || used.includes(c)) throw new Error("broken JPEG");
				c.dc = dcTables[data[p + 1] >> 4]; c.ac = acTables[data[p + 1] & 15];
				used.push(c);
			}
			const from = data[p], to = progressive ? data[p + 1] : 63, high = data[p + 2] >> 4, low = data[p + 2] & 15;
			if (!used.length || to > 63 || from > to || (progressive && (from ? used.length > 1 : to > 0))) throw new Error("broken JPEG");
			at = scan(data, end, used, { progressive, from, to, high: progressive ? high : 0, low: progressive ? low : 0, restart,
				mcus: Math.ceil(width / 8 / hMax) * Math.ceil(height / 8 / vMax), mcusAcross: Math.ceil(width / 8 / hMax) });
			continue;
		}
		at = end;
	}
	if (!scans) throw new Error("broken JPEG");

	const planes = components.map(c => {
		const q = quant[c.tq];
		if (!q) throw new Error("broken JPEG");
		return samples(c, q);
	});
	const rgb = new Uint8Array(width * height * 3), clamp = (v: number) => v < 0 ? 0 : v > 255 ? 255 : v + 0.5 | 0;
	const at = (i: number, x: number, y: number) => {
		const c = components[i];
		return planes[i][(y * c.v / vMax | 0) * c.stride * 8 + (x * c.h / hMax | 0)];
	};
	for (let y = 0, o = 0; y < height; y++) for (let x = 0; x < width; x++, o += 3) {
		const l = at(0, x, y);
		if (components.length === 1) { rgb[o] = rgb[o + 1] = rgb[o + 2] = l; continue; }
		const cb = at(1, x, y) - 128, cr = at(2, x, y) - 128;
		rgb[o] = clamp(l + 1.402 * cr); rgb[o + 1] = clamp(l - 0.344136 * cb - 0.714136 * cr); rgb[o + 2] = clamp(l + 1.772 * cb);
	}
	return { width, height, rgb };
}

function huffman(counts: Uint8Array, symbols: Uint8Array): Huffman {
	const t = { first: new Int32Array(17), last: new Int32Array(17).fill(-1), offset: new Int32Array(17), symbols };
	for (let bits = 1, code = 0, k = 0; bits <= 16; bits++, code <<= 1) {
		const n = counts[bits - 1];
		t.first[bits] = code; t.offset[bits] = k;
		if (n) t.last[bits] = code + n - 1;
		code += n; k += n;
	}
	return t;
}

type Scan = { progressive: boolean; from: number; to: number; high: number; low: number; restart: number; mcus: number; mcusAcross: number };

/** Reads one scan's coefficients and returns the offset of the marker after it. */
function scan(data: Uint8Array, start: number, used: Component[], s: Scan): number {
	let at = start, held = 0, left = 0, eobRun = 0;
	// Past the data (a marker or the end of the file) every bit is 0, so a truncated picture still ends.
	const bit = () => {
		if (!left) {
			held = 0;
			if (at < data.length && !(data[at] === 0xff && data[at + 1] !== 0)) { held = data[at]; at += held === 0xff ? 2 : 1; }
			left = 8;
		}
		return held >> --left & 1;
	};
	const bits = (n: number) => { let v = 0; while (n-- > 0) v = v << 1 | bit(); return v; };
	const signed = (n: number) => { if (!n) return 0; const v = bits(n); return v < 1 << (n - 1) ? v - (1 << n) + 1 : v; };
	const symbol = (t: Huffman | undefined) => {
		if (!t) throw new Error("broken JPEG");
		for (let n = 1, code = 0; n <= 16; n++) {
			code = code << 1 | bit();
			if (code <= t.last[n]) return t.symbols[t.offset[n] + code - t.first[n]] ?? 0;
		}
		throw new Error("broken JPEG");
	};

	const block = (c: Component, o: number) => {
		const z = c.coefficients;
		let k = s.from;
		if (k === 0) {
			if (s.high) { if (bit()) z[o] |= 1 << s.low; }
			else { c.pred += signed(symbol(c.dc) & 15); z[o] = c.pred * (1 << s.low); }
			k = 1;
		}
		if (k > s.to) return;
		if (!s.high) { // baseline, or the first pass over these coefficients
			if (eobRun) { eobRun--; return; }
			while (k <= s.to) {
				const rs = symbol(c.ac), run = rs >> 4, size = rs & 15;
				if (!size) {
					if (run < 15) { if (s.progressive) eobRun = (1 << run) - 1 + bits(run); return; }
					k += 16;
					continue;
				}
				k += run;
				const v = signed(size);
				if (k <= s.to) z[o + ZIGZAG[k]] = v * (1 << s.low);
				k++;
			}
			return;
		}
		// Refinement: one more bit for each coefficient already set, and new ones of ±1 between them.
		const step = 1 << s.low;
		const refine = (i: number) => { if (bit() && !(Math.abs(z[i]) & step)) z[i] += z[i] > 0 ? step : -step; };
		if (!eobRun) {
			while (k <= s.to) {
				const rs = symbol(c.ac), size = rs & 15;
				let run = rs >> 4, value = 0;
				if (size) value = bit() ? step : -step;
				else if (run < 15) { eobRun = (1 << run) + bits(run); break; }
				for (; k <= s.to; k++) {
					const i = o + ZIGZAG[k];
					if (z[i]) refine(i);
					else if (run-- === 0) { if (value) z[i] = value; k++; break; }
				}
			}
		}
		if (eobRun) {
			for (; k <= s.to; k++) { const i = o + ZIGZAG[k]; if (z[i]) refine(i); }
			eobRun--;
		}
	};

	const single = used.length === 1 ? used[0] : undefined;
	const total = single ? single.across * single.down : s.mcus;
	for (const c of used) c.pred = 0;
	for (let n = 0; n < total; n++) {
		if (s.restart && n && n % s.restart === 0) {
			left = 0; eobRun = 0;
			for (const c of used) c.pred = 0;
			while (at + 1 < data.length && !(data[at] === 0xff && data[at + 1] !== 0 && data[at + 1] !== 0xff)) at++;
			if (data[at + 1] >= 0xd0 && data[at + 1] <= 0xd7) at += 2;
			else break; // the scan ended early
		}
		if (single) block(single, 64 * ((n / single.across | 0) * single.stride + n % single.across));
		else for (const c of used) for (let v = 0; v < c.v; v++) for (let h = 0; h < c.h; h++)
			block(c, 64 * (((n / s.mcusAcross | 0) * c.v + v) * c.stride + n % s.mcusAcross * c.h + h));
	}
	return at;
}

/** Dequantized and transformed 8-bit samples, `stride * 8` to a row. */
function samples(c: Component, q: Uint16Array): Uint8ClampedArray {
	const row = c.stride * 8, out = new Uint8ClampedArray(c.coefficients.length), half = new Float32Array(64);
	for (let b = 0; b * 64 < c.coefficients.length; b++) {
		const o = b * 64, to = (b / c.stride | 0) * 8 * row + b % c.stride * 8;
		for (let v = 0; v < 8; v++) for (let x = 0; x < 8; x++) {
			let sum = 0;
			for (let u = 0; u < 8; u++) { const k = c.coefficients[o + v * 8 + u]; if (k) sum += k * q[v * 8 + u] * COS[x * 8 + u]; }
			half[v * 8 + x] = sum;
		}
		for (let x = 0; x < 8; x++) for (let y = 0; y < 8; y++) {
			let sum = 0;
			for (let v = 0; v < 8; v++) sum += half[v * 8 + x] * COS[y * 8 + v];
			out[to + y * row + x] = sum + 128;
		}
	}
	return out;
}
