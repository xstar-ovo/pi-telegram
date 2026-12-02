import { expect, test } from "bun:test";
import { mdToHtml, normalizeTables } from "./markdown.ts";

test("bold, italic, strike, inline code", () => {
	expect(mdToHtml("**a**")).toBe("<b>a</b>");
	expect(mdToHtml("*a*")).toBe("<i>a</i>");
	expect(mdToHtml("~~a~~")).toBe("<s>a</s>");
	expect(mdToHtml("`a<b`")).toBe("<code>a&lt;b</code>");
});

test("heading becomes bold, list stays plain", () => {
	expect(mdToHtml("## Title")).toBe("<b>Title</b>");
	expect(mdToHtml("- one\n- two")).toBe("- one\n- two");
});

test("fenced code is escaped and wrapped", () => {
	expect(mdToHtml("```ts\nconst a = 1 < 2;\n```")).toBe("<pre><code>const a = 1 &lt; 2;</code></pre>");
});

test("links keep the url escaped", () => {
	expect(mdToHtml("[x](https://e.com/?a=1&b=2)")).toBe('<a href="https://e.com/?a=1&amp;b=2">x</a>');
});

test("plain text is escaped, no tags invented", () => {
	expect(mdToHtml("a & b > c")).toBe("a &amp; b &gt; c");
	// 标识符里的下划线与算术用星号必须保持字面
	expect(mdToHtml("snake_case_name and 2*3*4")).toBe("snake_case_name and 2*3*4");
});

test("mixed text keeps order", () => {
	expect(mdToHtml("see **this** and `that`")).toBe("see <b>this</b> and <code>that</code>");
});

test("markdown inside inline code stays literal", () => {
	expect(mdToHtml("`*args, **kwargs`")).toBe("<code>*args, **kwargs</code>");
	expect(mdToHtml("`**a**`")).toBe("<code>**a**</code>");
	expect(mdToHtml("**a** `~~b~~` [x](https://e.com)")).toBe('<b>a</b> <code>~~b~~</code> <a href="https://e.com">x</a>');
});

test("table becomes one aligned pre block, cjk counted as two columns", () => {
	const md = "| Name | 值 |\n| --- | :-: |\n| a | 中文 |\n| bbb | x |";
	expect(mdToHtml(md)).toBe("<pre>Name  值\n----  ----\na     中文\nbbb   x</pre>");
});

test("text around a table survives", () => {
	expect(mdToHtml("before\n| a | b |\n|---|---|\n| 1 | 2 |\nafter")).toBe("before\n<pre>a  b\n-  -\n1  2</pre>\nafter");
});

test("pipes inside fences and lone pipes stay literal", () => {
	expect(mdToHtml("```\n| a | b |\n| - | - |\n```")).toBe("<pre><code>| a | b |\n| - | - |</code></pre>");
	expect(mdToHtml("a | b")).toBe("a | b");
});

// 下面每条都对应一次“整条 HTML 被 Telegram 拒收”或“内容被吃掉”的真实 bug。
test("markdown inside a link url stays literal", () => {
	expect(mdToHtml("[x](https://e.com/**a**)")).toBe('<a href="https://e.com/**a**">x</a>');
	expect(mdToHtml("[x](https://e.com/~~a~~)")).toBe('<a href="https://e.com/~~a~~">x</a>');
	expect(mdToHtml("[x](https://e.com/a\"b)")).toBe('<a href="https://e.com/a&quot;b">x</a>');
});

test("nested emphasis never crosses tags", () => {
	expect(mdToHtml("***a***")).toBe("<b><i>a</i></b>");
	expect(mdToHtml("**a `b` c**")).toBe("<b>a <code>b</code> c</b>");
});

test("url parens and image syntax", () => {
	expect(mdToHtml("[x](https://en.wikipedia.org/wiki/Foo_(bar))")).toBe(
		'<a href="https://en.wikipedia.org/wiki/Foo_(bar)">x</a>',
	);
	expect(mdToHtml("![alt](https://e.com/a.png)")).toBe('<a href="https://e.com/a.png">alt</a>');
});

test("backtick runs of any length", () => {
	expect(mdToHtml("``a``")).toBe("<code>a</code>");
	expect(mdToHtml("````\ncode\n````")).toBe("<pre><code>code</code></pre>");
	expect(mdToHtml("Use ```code``` here")).toBe("Use <code>code</code> here");
});

test("asterisks that cannot be emphasis stay literal", () => {
	expect(mdToHtml("2*3*4 and *it*")).toBe("2*3*4 and <i>it</i>");
	expect(mdToHtml("a * b * c")).toBe("a * b * c");
});

test("a rule after a pipe line is not a table", () => {
	expect(mdToHtml("use `a|b` here\n---")).toBe("use <code>a|b</code> here\n---");
});

test("table stops at the first row with the wrong column count", () => {
	expect(mdToHtml("| a | b |\n|---|---|\n| 1 | 2 |\nThe pipe | symbol is fine")).toBe(
		"<pre>a  b\n-  -\n1  2</pre>\nThe pipe | symbol is fine",
	);
});

test("escaped pipes and pipes inside code stay in one cell", () => {
	expect(mdToHtml("| a | b |\n|---|---|\n| x \\| y | z |")).toBe("<pre>a      b\n-----  -\nx | y  z</pre>");
	expect(mdToHtml("| a | b |\n|---|---|\n| `x|y` | z |")).toBe("<pre>a      b\n-----  -\n`x|y`  z</pre>");
});

// 模型偶尔不听话，还是画 ┌─┬─┐ 字符表；包进 <pre> 至少保住等宽对齐。
test("box-drawing table is wrapped in pre, escape still applies", () => {
	expect(mdToHtml("┌────┬───┐\n│ 文件 │ 行 │\n├────┼───┤\n│ a&b │ 1 │\n└────┴───┘")).toBe(
		"<pre>┌────┬───┐\n│ 文件 │ 行 │\n├────┼───┤\n│ a&amp;b │ 1 │\n└────┴───┘</pre>",
	);
});

test("box table between text keeps surrounding prose", () => {
	expect(mdToHtml("before\n┌─┬─┐\n│a│b│\n└─┴─┘\nafter")).toBe("before\n<pre>┌─┬─┐\n│a│b│\n└─┴─┘</pre>\nafter");
});

test("a single box line is a decoration, stays literal", () => {
	expect(mdToHtml("─── 分隔 ───")).toBe("─── 分隔 ───");
	expect(mdToHtml("│ just one")).toBe("│ just one");
});

// 实测（A2 系列）：Telegram rich 解析器要求表格前有空行且有分隔行，缺一样就整表竖线原文。
test("normalizeTables inserts a missing separator row", () => {
	expect(normalizeTables("| a | b |\n| 1 | 2 |")).toBe("| a | b |\n| --- | --- |\n| 1 | 2 |");
	expect(normalizeTables("| a | b |\n| 1 | 2 |\n| 3 | 4 |")).toBe("| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |");
});

test("normalizeTables separates a table glued to the previous paragraph", () => {
	expect(normalizeTables("职责：\n| a | b |\n| --- | --- |\n| 1 | 2 |")).toBe("职责：\n\n| a | b |\n| --- | --- |\n| 1 | 2 |");
});

test("normalizeTables leaves valid tables, fences and prose pipes untouched", () => {
	const good = "前言\n\n| a | b |\n| --- | --- |\n| 1 | 2 |";
	expect(normalizeTables(good)).toBe(good);
	expect(normalizeTables("```\n| a | b |\n| 1 | 2 |\n```")).toBe("```\n| a | b |\n| 1 | 2 |\n```");
	expect(normalizeTables("a | b")).toBe("a | b");
	// 列数不齐的表整块保留，不做二次猜测
	expect(normalizeTables("| a | b |\n| --- | --- |\n| 1 | 2 | 3 |")).toBe("| a | b |\n| --- | --- |\n| 1 | 2 | 3 |");
});

test("mdToHtml over a normalized table renders the aligned pre", () => {
	expect(mdToHtml(normalizeTables("| a | b |\n| 1 | 2 |"))).toBe("<pre>a  b\n-  -\n1  2</pre>");
});
