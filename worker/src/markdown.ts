/** The Markdown a card description may use on the public page: paragraphs, line breaks, bold, italic, lists and https
 *  links. Everything else (raw HTML, images, headings, code) stays as the text the owner typed. The card itself keeps
 *  the source. Anyone can publish a page on a hosted domain, so a link always shows the host it goes to. */

type Output = {
	text: (s: string) => string;
	strong: (inner: string) => string;
	em: (inner: string) => string;
	link: (inner: string, url: URL, showHost: boolean) => string;
	paragraph: (inner: string) => string;
	list: (items: string[], start: number | undefined) => string; // start: the first number of an ordered list
	blocks: (all: string[]) => string;
};

/** Longer text (an upstream card can carry any length) is shown as typed. This and the bounded repeats below keep matching cheap. */
const MARKDOWN_MAX = 10_000;
const INLINE = new RegExp([
	/\\([!-/:-@[-`{-~])/u, // 1: escaped punctuation
	/(?<!!)\[([^[\]]{1,300})\]\((https:\/\/[^\s()<>"]{1,1000})\)/u, // 2, 3: [label](https://...)
	/(https:\/\/[^\s<>()[\]"*]{0,1000}[^\s<>()[\]"*.,;:!?'])/u, // 4: a bare link, without sentence punctuation
	/\*\*(?=[^\s*])(.{1,1000}?)(?<=\S)\*\*/u, // 5: bold
	/\*(?=[^\s*])([^*]{1,1000})(?<=\S)\*/u, // 6: italic
	/(?<![\p{L}\p{N}_])_(?=[^\s_])([^_]{1,1000})(?<=\S)_(?![\p{L}\p{N}_])/u, // 7: italic, never inside a_name
].map((r) => r.source).join("|"), "gsu");

function linkTarget(raw: string): URL | undefined {
	try {
		const url = new URL(raw);
		return url.protocol === "https:" && !url.username && !url.password ? url : undefined;
	} catch { return undefined; }
}

/** The label already names the real host: "example.com", or an address on it. */
function namesHost(label: string, host: string): boolean {
	const shown = label.trim().toLowerCase().replace(/^https:\/\//, "");
	return shown === host || (shown.startsWith(host) && "/?#".includes(shown[host.length]!));
}

function inline(s: string, out: Output, links = true): string {
	let html = "", last = 0;
	for (const m of s.matchAll(INLINE)) {
		html += out.text(s.slice(last, m.index));
		last = m.index + m[0].length;
		const [, escaped, label, target, bare, strong, star, underscore] = m;
		const em = star ?? underscore;
		if (escaped !== undefined) html += out.text(escaped);
		else if (strong !== undefined) html += out.strong(inline(strong, out, links));
		else if (em !== undefined) html += out.em(inline(em, out, links));
		else {
			const url = links ? linkTarget(target ?? bare!) : undefined;
			const shown = label ?? bare!;
			html += url ? out.link(label === undefined ? out.text(shown) : inline(label, out, false), url, !namesHost(shown, url.host)) : out.text(m[0]);
		}
	}
	return html + out.text(s.slice(last));
}

function render(source: string, out: Output): string {
	const blocks: string[] = [];
	let lines: string[] = [];
	let list: { items: string[]; start: number | undefined } | undefined;
	const flush = (): void => {
		if (lines.length) blocks.push(out.paragraph(inline(lines.join("\n"), out)));
		if (list) blocks.push(out.list(list.items.map((item) => inline(item, out)), list.start));
		lines = [];
		list = undefined;
	};
	for (const line of source.replace(/\r\n?/g, "\n").split("\n")) {
		const text = line.trim();
		const item = /^(?:[-*+]|(\d{1,3})[.)])\s+(\S.*)$/.exec(text);
		const ordered = item?.[1] !== undefined;
		if (!text) flush();
		// A number continues a paragraph unless it is 1, so a wrapped "… in\n24. December" stays text.
		else if (item && (!lines.length || !ordered || item[1] === "1")) {
			if (!list || (list.start !== undefined) !== ordered) {
				flush();
				list = { items: [], start: ordered ? Number(item[1]) : undefined };
			}
			list.items.push(item[2]!);
		} else if (list && /^\s/.test(line)) list.items[list.items.length - 1] += "\n" + text;
		else {
			if (list) flush();
			lines.push(text);
		}
	}
	flush();
	return out.blocks(blocks);
}

/** `esc` escapes text for HTML content and quoted attributes. */
export function markdownHtml(source: string, esc: (s: string) => string): string {
	const text = (s: string): string => esc(s).replaceAll("\n", "<br>");
	if (source.length > MARKDOWN_MAX) return `<p>${text(source)}</p>`;
	return render(source, {
		text,
		strong: (inner) => `<strong>${inner}</strong>`,
		em: (inner) => `<em>${inner}</em>`,
		link: (inner, url, showHost) => `<a href="${esc(url.href)}" rel="nofollow ugc noopener noreferrer">${inner}</a>${showHost ? ` (${esc(url.host)})` : ""}`,
		paragraph: (inner) => `<p>${inner}</p>`,
		list: (items, start) => {
			const body = items.map((item) => `<li>${item}</li>`).join("");
			return start === undefined ? `<ul>${body}</ul>` : `<ol${start === 1 ? "" : ` start="${start}"`}>${body}</ol>`;
		},
		blocks: (all) => all.join(""),
	});
}

/** One line without the marks, for link previews and text summaries. `urls` keeps the address behind each label. */
export function markdownText(source: string, urls = false): string {
	const plain = source.length > MARKDOWN_MAX ? source : render(source, {
		text: (s) => s,
		strong: (inner) => inner,
		em: (inner) => inner,
		link: (inner, url, showHost) => urls && (showHost || !inner.startsWith("https://")) ? `${inner} (${url.href})` : inner,
		paragraph: (inner) => inner,
		list: (items, start) => items.map((item, i) => `${start === undefined ? "-" : `${start + i}.`} ${item}`).join("\n"),
		blocks: (all) => all.join("\n"),
	});
	return plain.replace(/\s+/g, " ").trim();
}
