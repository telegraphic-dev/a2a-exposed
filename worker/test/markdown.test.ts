import test from "node:test";
import assert from "node:assert/strict";
import { markdownHtml, markdownText } from "../src/markdown.ts";
import { esc } from "../src/pairing.ts";

const html = (s: string): string => markdownHtml(s, esc);

test("description Markdown: paragraphs, line breaks, bold, italic and lists", () => {
	assert.equal(html("Hello **big** *small* _world_.\nSecond line\r\n\r\nNext"), "<p>Hello <strong>big</strong> <em>small</em> <em>world</em>.<br>Second line</p><p>Next</p>");
	assert.equal(html("Ask about:\n- **bricks**\n- trains\n  and tracks\n\nThanks"), "<p>Ask about:</p><ul><li><strong>bricks</strong></li><li>trains<br>and tracks</li></ul><p>Thanks</p>");
	assert.equal(html("3. three\n4. four"), '<ol start="3"><li>three</li><li>four</li></ol>');
	assert.equal(html("Closed until\n24. December"), "<p>Closed until<br>24. December</p>");
	assert.equal(html("my_agent_name costs 5 * 3 * 2, \\*really\\*"), "<p>my_agent_name costs 5 * 3 * 2, *really*</p>");
	assert.equal(html(""), "");
});

test("description Markdown: a link shows its real host and passes no ranking", () => {
	const rel = 'rel="nofollow ugc noopener noreferrer"';
	assert.equal(html("[my bank](https://evil.example/login)"), `<p><a href="https://evil.example/login" ${rel}>my bank</a> (evil.example)</p>`);
	assert.equal(html("[https://bank.example](https://evil.example)"), `<p><a href="https://evil.example/" ${rel}>https://bank.example</a> (evil.example)</p>`);
	assert.equal(html("[evil.example.bank.example](https://evil.example)"), `<p><a href="https://evil.example/" ${rel}>evil.example.bank.example</a> (evil.example)</p>`);
	assert.equal(html("[example.com](https://example.com/a)"), `<p><a href="https://example.com/a" ${rel}>example.com</a></p>`);
	assert.equal(html("See https://example.com/a?b=1&c=2."), `<p>See <a href="https://example.com/a?b=1&amp;c=2" ${rel}>https://example.com/a?b=1&amp;c=2</a>.</p>`);
	assert.match(html("https://exаmple.com"), /\(xn--/, "a look-alike host is shown in its ASCII form");
});

test("description Markdown: raw HTML, images, headings, other schemes and credentials stay text", () => {
	for (const s of ["<script>alert(1)</script>", "<img src=x onerror=alert(1)>", "[x](javascript:alert(1))", "[x](http://example.com)", "[x](https://bank.example@evil.example)", "[x](data:text/html,1)"])
		assert.equal(html(s), `<p>${esc(s)}</p>`, s);
	assert.equal(html("# Title"), "<p># Title</p>");
	assert.doesNotMatch(html("![x](https://example.com/x.png)"), /<img/);
	assert.doesNotMatch(html('[x](https://example.com/"onclick="alert(1))'), /<a [^>]*onclick/);
	assert.doesNotMatch(html("[**<b>**](https://example.com)"), /<b>/);
});

test("description Markdown: plain text for previews and summaries", () => {
	const s = "**Vlad** builds:\n\n- [bricks](https://example.com/b)\n- _trains_";
	assert.equal(markdownText(s), "Vlad builds: - bricks - trains");
	assert.equal(markdownText(s, true), "Vlad builds: - bricks (https://example.com/b) - trains");
	assert.equal(markdownText("See https://example.com/a.", true), "See https://example.com/a.");
});

test("description Markdown: hostile input stays cheap", () => {
	const start = performance.now();
	for (const s of ["*a".repeat(5000), "**a".repeat(3300), "[".repeat(10_000), "_a ".repeat(3300), "https://".repeat(1200), "**a ".repeat(100_000)]) html(s);
	assert.ok(performance.now() - start < 2000);
});
