// 主路径用 sendRichMessage 原生渲染 Markdown；这里是服务端不支持时的 HTML 兜底。
// 转换顺序：先把“不能被格式化”的片段（行内代码、链接）摘出来，再对剩下的纯文本跑强调正则，
// 最后拼回去。反过来的话 URL 里的 `**` 会变成 <b>，`***a***` 会生成交叉嵌套的标签，
// Telegram 会整条拒收。
// 只要 Telegram 拒收，调用方就退回纯文本（调用方负责；草稿编辑见 index.ts 的 finalizePreview）。

const escapeHtml = (text: string): string =>
	text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// 行内代码：反引号数量必须与闭合的一致，``a`b`` 这种才不会被切坏。
const CODE_SPAN = /(`+)([^`\n]*?)\1/g;
// 链接：URL 允许成对的圆括号（维基百科的 Foo_(bar)），否则链接会被截断。
// 图片语法 `![alt](url)` 的 `!` 直接丢掉（Telegram 的 HTML 模式里没有 <img>）。
const LINK_SPAN = /!?\[([^\]\n]{1,400})\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g;

// 把行内代码换成占位符，后面的强调正则就改不到代码内容了。
function codeSpans(text: string, store: string[]): string {
	return text.replace(CODE_SPAN, (_match, _ticks: string, code: string) => {
		store.push(`<code>${code}</code>`);
		return `\u0000${store.length - 1}\u0000`;
	});
}

// 顺序固定：***x*** 必须先于 **x**，否则剩下的 * 会配到 </b> 上。
function emphasis(text: string): string {
	return text
		.replace(/\*\*\*([^*\n]+?)\*\*\*/g, "<b><i>$1</i></b>")
		.replace(/\*\*([^*\n]+?)\*\*/g, "<b>$1</b>")
		.replace(/~~([^\n]+?)~~/g, "<s>$1</s>")
		.replace(/(^|[^*\w])\*(?=\S)([^*\n]*?\S)\*/g, "$1<i>$2</i>");
}

function inline(segment: string): string {
	const links: string[] = [];
	const codes: string[] = [];
	let out = escapeHtml(segment);
	out = out.replace(LINK_SPAN, (_match, text: string, url: string) => {
		// 链接正文里可能有行内代码，URL 里的 ** / ~~ / * 一律是字面量。
		links.push(`<a href="${url}">${codeSpans(text, codes)}</a>`);
		return `\u0001${links.length - 1}\u0001`;
	});
	out = codeSpans(out, codes);
	out = emphasis(out);
	out = out.replace(/\u0000(\d+)\u0000/g, (match, index: string) => codes[Number(index)] ?? match);
	out = out.replace(/\u0001(\d+)\u0001/g, (match, index: string) => links[Number(index)] ?? match);
	// 标题：整行加粗（Telegram 的 HTML 模式没有 <h1>）。
	return out.replace(/^#{1,6}[ \t]+(.+)$/gm, "<b>$1</b>");
}

// Telegram 的 HTML 模式没有 <table>，所以表格转成一个对齐的 <pre> 块。
// 等宽字体里中日韩字符占两列，因此有 cellWidth（emoji 仍按 1 列算，会偏，但不会崩）。
const WIDE_CHAR = /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6\u3000-\u303E]/;
const cellWidth = (text: string): number => Array.from(text).reduce((n, ch) => n + (WIDE_CHAR.test(ch) ? 2 : 1), 0);
const isSeparator = (line: string): boolean =>
	line.includes("|") && line.includes("-") && /^\s*\|?(\s*:?-+:?\s*\|)*\s*:?-+:?\s*\|?\s*$/.test(line);
// 只认以 | 开头的行：正文里“带 | 的一句 + 紧跟的 ---”不再被误判成表格。
const looksLikeRow = (line: string): boolean => line.trim().startsWith("|");

// 字符画表格（┌─┬─┐，模型偶尔不听话还是会画）：主路径把它当普通文本渲染，
// 手机比例字体下必然错位。兜底路径把连续的制表线包进 <pre>，至少保住等宽对齐。
const BOX_LINE = /^[│┌├└╔╠╚]/;

// 单元格里的 \| 和行内代码里的 | 都不算分隔符。
const splitRow = (line: string): string[] => {
	const codes: string[] = [];
	const masked = line
		.trim()
		.replace(/^\|/, "")
		.replace(/\|$/, "")
		.replace(/`([^`\n]*)`/g, (_match, code: string) => {
			codes.push(code);
			return `\u0000${codes.length - 1}\u0000`;
		});
	return masked
		.split(/(?<!\\)\|/)
		.map((cell) =>
			cell
				.replace(/\\\|/g, "|")
				.replace(/\u0000(\d+)\u0000/g, (_match, index: string) => `\`${codes[Number(index)] ?? ""}\``)
				.trim(),
		);
};

// 单元格里的 Markdown 保持字面（Telegram 的 <pre> 里也不该再有标签），这是刻意的取舍。
function renderTable(header: string[], rows: string[][]): string {
	const cols = Math.max(header.length, ...rows.map((row) => row.length));
	const grid = [header, ...rows].map((row) => Array.from({ length: cols }, (_, i) => row[i] ?? ""));
	const widths = Array.from({ length: cols }, (_, i) => Math.max(...grid.map((row) => cellWidth(row[i] ?? ""))));
	const format = (row: string[]): string =>
		row.map((cell, i) => cell + " ".repeat(Math.max(0, (widths[i] ?? 0) - cellWidth(cell)))).join("  ").trimEnd();
	const ruler = widths.map((w) => "-".repeat(w)).join("  ");
	// shortcut: 宽表格在手机上会换行，用户反馈表格难读时升级为逐行分条或转置渲染；这一步只在 sendRichMessage 失败后才会跑到。
	return `<pre>${escapeHtml([format(grid[0] ?? []), ruler, ...grid.slice(1).map(format)].join("\n"))}</pre>`;
}

function renderPlain(segment: string): string {
	const lines = segment.split("\n");
	let out = "";
	let plain: string[] = [];
	const push = (chunk: string): void => {
		if (out !== "" && !out.endsWith("\n")) out += "\n";
		out += chunk;
	};
	const flush = (): void => {
		if (plain.length > 0) push(inline(plain.join("\n")));
		plain = [];
	};
	for (let j = 0; j < lines.length; j++) {
		const line = lines[j] ?? "";
		if (looksLikeRow(line) && isSeparator(lines[j + 1] ?? "")) {
			flush();
			const header = splitRow(line);
			const rows: string[][] = [];
			// 列数对不上就结束表格，免得把表格后面的正文吸进来。
			let k = j + 2;
			while (k < lines.length && looksLikeRow(lines[k] ?? "") && splitRow(lines[k] ?? "").length === header.length) {
				rows.push(splitRow(lines[k] ?? ""));
				k++;
			}
			push(renderTable(header, rows));
			j = k - 1;
		} else if (BOX_LINE.test(line.trim())) {
			flush();
			// 连续制表线才算字符画表格；孤零零一条可能是装饰线，保持字面。
			const block: string[] = [];
			let k = j;
			while (k < lines.length && BOX_LINE.test((lines[k] ?? "").trim())) {
				block.push(lines[k] ?? "");
				k++;
			}
			if (block.length >= 2) {
				push(`<pre>${escapeHtml(block.join("\n"))}</pre>`);
			} else {
				plain.push(...block);
			}
			j = k - 1;
		} else {
			plain.push(line);
		}
	}
	flush();
	return out;
}

// ── Telegram rich markdown 的表格规范化 ──
// 实测它的解析器很挑（测试 A2 系列）：表格前必须有空行隔开、必须有 |---| 分隔行，
// 否则整张表按竖线原文渲染（A2a/A2b 失败，A2c/A2d 成功）。模型少打一个空行或
// 分隔行，用户就会看到 | 文字 | 文字 |。发送前把这两处补齐，围栏代码块不动。

function fixTables(text: string): string {
	const lines = text.split("\n");
	const out: string[] = [];
	let i = 0;
	while (i < lines.length) {
		const line = lines[i] ?? "";
		const next = lines[i + 1] ?? "";
		// 整块吸收连续的管道行（列数不齐也保留，渲染端自己会兜底）；
		// 第二行不是分隔行就在表头后面补一行，与上下文隔不开就在表前补空行。
		if (looksLikeRow(line) && looksLikeRow(next)) {
			const block = [line];
			let j = i + 1;
			if (isSeparator(next)) {
				block.push(next);
				j++;
			} else {
				block.push("| " + Array.from({ length: splitRow(line).length }, () => "---").join(" | ") + " |");
			}
			while (j < lines.length && looksLikeRow(lines[j] ?? "")) {
				block.push(lines[j] ?? "");
				j++;
			}
			if (out.length > 0 && (out[out.length - 1] ?? "").trim() !== "") out.push("");
			out.push(...block);
			i = j;
			continue;
		}
		out.push(line);
		i++;
	}
	return out.join("\n");
}

export function normalizeTables(markdown: string): string {
	let out = "";
	let rest = markdown;
	const open = /^(`{3,})[^\n]*\n?/m;
	for (;;) {
		const match = open.exec(rest);
		if (!match) return out + fixTables(rest);
		out += fixTables(rest.slice(0, match.index));
		const bodyStart = match.index + match[0].length;
		const after = rest.slice(bodyStart);
		const close = new RegExp("^`{" + (match[1] ?? "").length + ",}[ \\t]*$", "m").exec(after);
		// 未闭合的围栏：围栏行和正文原样保留，不再向后找表格。
		if (!close) return out + rest.slice(match.index);
		out += rest.slice(match.index, bodyStart + close.index + close[0].length);
		rest = after.slice(close.index + close[0].length);
	}
}

export function mdToHtml(markdown: string): string {
	// 围栏长度可变（```` 用来包住含 ``` 的内容），只有行首的 ``` 才算围栏；
	// 丢掉的只有围栏那一行（含语言标记），正文原样保留。
	let out = "";
	let rest = markdown;
	const open = /^(`{3,})[^\n]*\n?/m;
	for (;;) {
		const match = open.exec(rest);
		if (!match) break;
		const bodyStart = match.index + match[0].length;
		const after = rest.slice(bodyStart);
		const close = new RegExp("^`{" + (match[1] ?? "").length + ",}[ \\t]*$", "m").exec(after);
		const body = close ? after.slice(0, close.index) : after;
		out += renderPlain(rest.slice(0, match.index));
		out += `<pre><code>${escapeHtml(body.replace(/\n$/, ""))}</code></pre>`;
		if (!close) return out.trim();
		rest = after.slice(close.index + close[0].length);
	}
	return (out + renderPlain(rest)).trim();
}
