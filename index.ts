import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { homedir } from "node:os";

import type { ImageContent, TextContent } from "@mariozechner/pi-ai";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";

import { REQUEST_TIMEOUT_MS, TRANSFER_TIMEOUT_MS, TelegramApiError, TelegramClient, classifyError, type TelegramCallOptions } from "./client.ts";
import { mdToHtml, normalizeTables } from "./markdown.ts";
import { parseProxyList, resolveProxyFor, withLoopbackNoProxy } from "./proxy.ts";
import { transcribeAudio, type AsrConfig } from "./transcribe.ts";

interface TelegramConfig {
	botToken?: string;
	botUsername?: string;
	botId?: number;
	allowedUserId?: number;
	lastUpdateId?: number;
	autoConnect?: boolean;
	/** 语音/音频转写配置；缺省时音频文件只按路径透传。 */
	asr?: AsrConfig;
	/** 代理候选：逗号/空格分隔多个地址即可组成故障切换梯子；缺省时回退环境变量、再回退直连。 */
	proxy?: string;
}

interface TelegramUser {
	id: number;
	is_bot: boolean;
	first_name: string;
	username?: string;
}

interface TelegramChat {
	id: number;
	type: string;
}

interface TelegramPhotoSize {
	file_id: string;
	file_size?: number;
}

interface TelegramDocument {
	file_id: string;
	file_name?: string;
	mime_type?: string;
	file_size?: number;
}

interface TelegramVideo {
	file_id: string;
	file_name?: string;
	mime_type?: string;
	file_size?: number;
}

interface TelegramAudio {
	file_id: string;
	file_name?: string;
	mime_type?: string;
	file_size?: number;
}

interface TelegramVoice {
	file_id: string;
	mime_type?: string;
	file_size?: number;
}

interface TelegramAnimation {
	file_id: string;
	file_name?: string;
	mime_type?: string;
	file_size?: number;
}

interface TelegramSticker {
	file_id: string;
	emoji?: string;
}

interface TelegramFileInfo {
	file_id: string;
	fileName: string;
	mimeType?: string;
	isImage: boolean;
}

interface TelegramMessage {
	message_id: number;
	chat: TelegramChat;
	from?: TelegramUser;
	text?: string;
	caption?: string;
	media_group_id?: string;
	photo?: TelegramPhotoSize[];
	document?: TelegramDocument;
	video?: TelegramVideo;
	audio?: TelegramAudio;
	voice?: TelegramVoice;
	animation?: TelegramAnimation;
	sticker?: TelegramSticker;
}

interface TelegramUpdate {
	update_id: number;
	message?: TelegramMessage;
	edited_message?: TelegramMessage;
}

interface TelegramGetFileResult {
	file_path: string;
}

interface TelegramSentMessage {
	message_id: number;
}

interface DownloadedTelegramFile {
	path: string;
	fileName: string;
	isImage: boolean;
	mimeType?: string;
	transcript?: string;
}

interface PendingTelegramTurn {
	chatId: number;
	replyToMessageId: number;
	queuedAttachments: QueuedAttachment[];
	content: Array<TextContent | ImageContent>;
	historyText: string;
}

type ActiveTelegramTurn = PendingTelegramTurn;

interface QueuedAttachment {
	path: string;
	fileName: string;
}

interface TelegramPreviewState {
	mode: "draft" | "message";
	draftId?: number;
	messageId?: number;
	pendingText: string;
	lastSentText: string;
	flushTimer?: ReturnType<typeof setTimeout>;
}

interface TelegramMediaGroupState {
	messages: TelegramMessage[];
	flushTimer?: ReturnType<typeof setTimeout>;
}

const CONFIG_PATH = join(homedir(), ".pi", "agent", "telegram.json");
const TEMP_DIR = join(homedir(), ".pi", "agent", "tmp", "telegram");
const TELEGRAM_PREFIX = "[telegram]";
const MAX_MESSAGE_LENGTH = 4096;
const MAX_ATTACHMENTS_PER_TURN = 10;
const MAX_TEXT_CHARS = 8000;
const PREVIEW_THROTTLE_MS = 750;
const TELEGRAM_DRAFT_ID_MAX = 2_147_483_647;
const TELEGRAM_MEDIA_GROUP_DEBOUNCE_MS = 1200;
// `/telegram-proxy` 保存前的一次性验证；不参与选路。
const PROXY_CHECK_URL = "https://api.telegram.org";
const PROXY_CHECK_TIMEOUT_MS = 8000;
const ASR_TIMEOUT_MS = 120_000;
const DEFAULT_ASR_BASE_URL = "https://api.groq.com/openai/v1";
const DEFAULT_ASR_MODEL = "whisper-large-v3-turbo";
// 409（另一个进程轮询、或残留 webhook）连续这么多次才彻底停下。
const MAX_CONFLICT_RETRIES = 5;
// 轮询持续失败时的退避：3s → 6s → 12s → 24s → 封顶 30s（带抖动，见 pollBackoffMs）。
const POLL_RETRY_BASE_MS = 3_000;
const POLL_RETRY_MAX_MS = 30_000;
// 手机输入框 "/" 菜单（setMyCommands）。只放桥接层真正拦截的命令；
// pi TUI 的 /telegram-* 从 Telegram 发出不会生效，不要写进来。
const TELEGRAM_BOT_COMMANDS = [
	{ command: "status", description: "Show session usage and context" },
	{ command: "compact", description: "Compact the conversation" },
	{ command: "stop", description: "Abort the current turn" },
	{ command: "help", description: "List available commands" },
] as const;

const SYSTEM_PROMPT_SUFFIX = `

Telegram bridge extension is active.
- Messages forwarded from Telegram are prefixed with "[telegram]".
- [telegram] messages may include local temp file paths for Telegram attachments. Read those files as needed.
- If a [telegram] user asked for a file or generated artifact, use the telegram_attach tool with the local file path so the extension can send it with your next final reply.
- Do not assume mentioning a local file path in plain text will send it to Telegram. Use telegram_attach.
- Tables must use Markdown syntax (| a | b |). Never draw ASCII/box-drawing tables (┌─┬─┐ or +---+): the bridge renders Markdown tables properly, but hand-drawn boxes misalign on phone screens.`;

function isTelegramPrompt(prompt: string): boolean {
	return prompt.trimStart().startsWith(TELEGRAM_PREFIX);
}

// 轮询持续失败时的退避：指数增长加 ±20% 抖动，封顶 30 秒。
// 不再用固定 3 秒敲打已死的路由（把无谓的重试流量压到最低）。
function pollBackoffMs(failures: number): number {
	const raw = Math.min(POLL_RETRY_BASE_MS * 2 ** Math.max(0, failures - 1), POLL_RETRY_MAX_MS);
	return Math.round(raw * (0.8 + Math.random() * 0.4));
}

function sanitizeFileName(name: string): string {
	return name.replace(/[^a-zA-Z0-9._-]+/g, "_");
}

function guessExtensionFromMime(mimeType: string | undefined, fallback: string): string {
	if (!mimeType) return fallback;
	const normalized = mimeType.toLowerCase();
	if (normalized === "image/jpeg") return ".jpg";
	if (normalized === "image/png") return ".png";
	if (normalized === "image/webp") return ".webp";
	if (normalized === "image/gif") return ".gif";
	if (normalized === "audio/ogg") return ".ogg";
	if (normalized === "audio/mpeg") return ".mp3";
	if (normalized === "audio/wav") return ".wav";
	if (normalized === "video/mp4") return ".mp4";
	if (normalized === "application/pdf") return ".pdf";
	return fallback;
}

function guessMediaType(path: string): string | undefined {
	const ext = extname(path).toLowerCase();
	if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
	if (ext === ".png") return "image/png";
	if (ext === ".webp") return "image/webp";
	if (ext === ".gif") return "image/gif";
	return undefined;
}

function isImageMimeType(mimeType: string | undefined): boolean {
	return mimeType?.toLowerCase().startsWith("image/") ?? false;
}

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

function chunkParagraphs(text: string): string[] {
	if (text.length <= MAX_MESSAGE_LENGTH) return [text];

	const normalized = text.replace(/\r\n/g, "\n");
	const paragraphs = normalized.split(/\n\n+/);
	const chunks: string[] = [];
	let current = "";

	const flushCurrent = (): void => {
		if (current.trim().length > 0) chunks.push(current);
		current = "";
	};

	const splitLongBlock = (block: string): string[] => {
		if (block.length <= MAX_MESSAGE_LENGTH) return [block];
		const lines = block.split("\n");
		const lineChunks: string[] = [];
		let lineCurrent = "";
		for (const line of lines) {
			const candidate = lineCurrent.length === 0 ? line : `${lineCurrent}\n${line}`;
			if (candidate.length <= MAX_MESSAGE_LENGTH) {
				lineCurrent = candidate;
				continue;
			}
			if (lineCurrent.length > 0) {
				lineChunks.push(lineCurrent);
				lineCurrent = "";
			}
			if (line.length <= MAX_MESSAGE_LENGTH) {
				lineCurrent = line;
				continue;
			}
			for (let i = 0; i < line.length; i += MAX_MESSAGE_LENGTH) {
				// 按码点切，别把 emoji 的代理对劈成两半（Telegram 会报 UTF-8 错误）。
				lineChunks.push(Array.from(line).slice(i, i + MAX_MESSAGE_LENGTH).join(""));
			}
		}
		if (lineCurrent.length > 0) lineChunks.push(lineCurrent);
		return lineChunks;
	};

	for (const paragraph of paragraphs) {
		if (paragraph.length === 0) continue;
		const parts = splitLongBlock(paragraph);
		for (const part of parts) {
			const candidate = current.length === 0 ? part : `${current}\n\n${part}`;
			if (candidate.length <= MAX_MESSAGE_LENGTH) {
				current = candidate;
			} else {
				flushCurrent();
				current = part;
			}
		}
	}
	flushCurrent();
	return chunks;
}

async function readConfig(): Promise<TelegramConfig> {
	try {
		const content = await readFile(CONFIG_PATH, "utf8");
		const parsed = JSON.parse(content) as TelegramConfig;
		return parsed;
	} catch {
		return {};
	}
}

async function writeConfig(config: TelegramConfig): Promise<void> {
	await mkdir(join(homedir(), ".pi", "agent"), { recursive: true });
	await writeFile(CONFIG_PATH, JSON.stringify(config, null, "\t") + "\n", "utf8");
}

export default function (pi: ExtensionAPI) {
	// Bun 的隐式 env 代理关不掉：fetch 传 `proxy: undefined` 或空串都仍会让请求过代理。
	// 回环地址只能靠 NO_PROXY 才能真直连（否则本地 ASR 的明文 Bearer key 会被送进代理）。
	// 运行时改这个变量，下一次 fetch 就生效。
	const noProxy = withLoopbackNoProxy(process.env);
	process.env.NO_PROXY = noProxy;
	process.env.no_proxy = noProxy;

	let config: TelegramConfig = {};
	let pollingController: AbortController | undefined;
	let pollingPromise: Promise<void> | undefined;
	let queuedTelegramTurns: PendingTelegramTurn[] = [];
	let activeTelegramTurn: ActiveTelegramTurn | undefined;
	let typingInterval: ReturnType<typeof setInterval> | undefined;
	let currentAbort: (() => void) | undefined;
	let preserveQueuedTurnsAsHistory = false;
	let setupInProgress = false;
	let previewState: TelegramPreviewState | undefined;
	let draftSupport: "unknown" | "supported" | "unsupported" = "unknown";
	let nextDraftId = 0;
	// 最近一次轮询失败原因；成功收到更新才清掉，避免状态条在重试间隙回写成“已连接”。
	let lastPollError: string | undefined;
	const mediaGroups = new Map<string, TelegramMediaGroupState>();

	// 连接层：路由梯子（config → env → direct）、专属 keep-alive 连接池、错误分类、
	// 重试退避、429 尊重、失败驱动的路由切换。切换只由连续失败触发（没有周期探测），
	// 每次切换记录原因——换路有据可查，而不是黑盒。
	const client = new TelegramClient({
		baseUrl: PROXY_CHECK_URL,
		getToken: () => config.botToken,
		getProxy: () => config.proxy,
	});
	let lastUiCtx: ExtensionContext | undefined;
	client.onSwitch((sw) => {
		const from = sw.from.url ?? "direct";
		const to = sw.to.url ?? "direct";
		if (!lastUiCtx) return;
		lastUiCtx.ui.notify(`Telegram route switched: ${from} → ${to} (${sw.reason})`, "warning");
		updateStatus(lastUiCtx);
	});

	// 仅用于 ASR 等非 Telegram 目标的直连式 fetch（连接池、重试与故障切换由 client 负责）。
	// 代理候选只来自显式配置或环境变量：不探测、不扫端口。
	// Bun 的 fetch 支持非标准的 `proxy` 选项；用类型断言让 TS 通过。
	// 除非调用方自带信号，否则每个请求都有硬性截止时间，黑洞连接不会把调用挂死。
	async function proxiedFetch(url: string, init?: RequestInit): Promise<Response> {
		const signal = init?.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS);
		// config.proxy 现在可能是逗号分隔的候选列表，这里取第一项作单选。
		const proxy = resolveProxyFor(url, parseProxyList(config.proxy)[0]);
		if (proxy) return fetch(url, { ...init, signal, proxy } as RequestInit);
		return fetch(url, { ...init, signal });
	}

	// `/telegram-proxy` 保存前的一次性验证：只用于提示，不通也照原样保存，不替用户改选。
	async function checkProxy(proxy: string): Promise<boolean> {
		try {
			await fetch(PROXY_CHECK_URL, { method: "HEAD", proxy, signal: AbortSignal.timeout(PROXY_CHECK_TIMEOUT_MS) } as RequestInit);
			return true;
		} catch {
			return false;
		}
	}

	function allocateDraftId(): number {
		nextDraftId = nextDraftId >= TELEGRAM_DRAFT_ID_MAX ? 1 : nextDraftId + 1;
		return nextDraftId;
	}

	function updateStatus(ctx: ExtensionContext, error?: string): void {
		lastUiCtx = ctx;
		const theme = ctx.ui.theme;
		const label = theme.fg("accent", "telegram");
		if (error) {
			ctx.ui.setStatus("telegram", `${label} ${theme.fg("error", "error")} ${theme.fg("muted", error)}`);
			return;
		}
		if (!config.botToken) {
			ctx.ui.setStatus("telegram", `${label} ${theme.fg("muted", "not configured")}`);
			return;
		}
		if (!pollingPromise) {
			ctx.ui.setStatus("telegram", `${label} ${theme.fg("muted", "disconnected")}`);
			return;
		}
		if (lastPollError) {
			const text = lastPollError.length > 80 ? `${lastPollError.slice(0, 80)}…` : lastPollError;
			ctx.ui.setStatus("telegram", `${label} ${theme.fg("error", "error")} ${theme.fg("muted", text)}`);
			return;
		}
		if (!config.allowedUserId) {
			ctx.ui.setStatus("telegram", `${label} ${theme.fg("warning", "awaiting pairing")}`);
			return;
		}
		if (activeTelegramTurn || queuedTelegramTurns.length > 0) {
			const queued = queuedTelegramTurns.length > 0 ? theme.fg("muted", ` +${queuedTelegramTurns.length} queued`) : "";
			ctx.ui.setStatus("telegram", `${label} ${theme.fg("accent", "processing")}${queued}`);
			return;
		}
		ctx.ui.setStatus("telegram", `${label} ${theme.fg("success", "connected")}`);
	}

	// 以下三个函数是连接层（client.ts）的轻封装：错误分类、重试退避、429 处理、
	// 路由切换都发生在 client 内部，调用方只管成功/失败。
	async function callTelegram<TResponse>(
		method: string,
		body: Record<string, unknown>,
		options?: TelegramCallOptions,
	): Promise<TResponse> {
		return client.call<TResponse>(method, body, options);
	}

	async function callTelegramMultipart<TResponse>(
		method: string,
		fields: Record<string, string>,
		fileField: string,
		filePath: string,
		fileName: string,
		options?: TelegramCallOptions,
	): Promise<TResponse> {
		return client.callMultipart<TResponse>(method, fields, fileField, filePath, fileName, options);
	}

	async function downloadTelegramFile(fileId: string, suggestedName: string): Promise<string> {
		if (!config.botToken) throw new Error("Telegram bot token is not configured");
		const file = await callTelegram<TelegramGetFileResult>("getFile", { file_id: fileId });
		await mkdir(TEMP_DIR, { recursive: true });
		const targetPath = join(TEMP_DIR, `${Date.now()}-${sanitizeFileName(suggestedName)}`);
		const response = await client.fetchBinary(`https://api.telegram.org/file/bot${config.botToken}/${file.file_path}`);
		if (!response.ok) throw new Error(`Failed to download Telegram file: ${response.status}`);
		const arrayBuffer = await response.arrayBuffer();
		await writeFile(targetPath, Buffer.from(arrayBuffer));
		return targetPath;
	}

	function startTypingLoop(ctx: ExtensionContext, chatId?: number): void {
		const targetChatId = chatId ?? activeTelegramTurn?.chatId;
		if (typingInterval || targetChatId === undefined) return;

		const sendTyping = async (): Promise<void> => {
			try {
				await callTelegram("sendChatAction", { chat_id: targetChatId, action: "typing" });
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				updateStatus(ctx, `typing failed: ${message}`);
			}
		};

		void sendTyping();
		typingInterval = setInterval(() => {
			void sendTyping();
		}, 4000);
	}

	function stopTypingLoop(): void {
		if (!typingInterval) return;
		clearInterval(typingInterval);
		typingInterval = undefined;
	}

	function isAssistantMessage(message: AgentMessage): boolean {
		return (message as unknown as { role?: string }).role === "assistant";
	}

	function getMessageText(message: AgentMessage): string {
		const value = message as unknown as Record<string, unknown>;
		const content = Array.isArray(value.content) ? value.content : [];
		return content
			.filter((block): block is { type: string; text?: string } => typeof block === "object" && block !== null && "type" in block)
			.filter((block) => block.type === "text" && typeof block.text === "string")
			.map((block) => block.text as string)
			.join("")
			.trim();
	}

	async function clearPreview(chatId: number): Promise<void> {
		const state = previewState;
		if (!state) return;
		if (state.flushTimer) {
			clearTimeout(state.flushTimer);
			state.flushTimer = undefined;
		}
		previewState = undefined;
		if (state.mode === "draft" && state.draftId !== undefined) {
			try {
				await callTelegram("sendMessageDraft", { chat_id: chatId, draft_id: state.draftId, text: "" });
			} catch {
				// 忽略
			}
		}
	}

	async function flushPreview(chatId: number): Promise<void> {
		const state = previewState;
		if (!state) return;
		state.flushTimer = undefined;
		const text = state.pendingText.trim();
		if (!text || text === state.lastSentText) return;
		const truncated = text.length > MAX_MESSAGE_LENGTH ? text.slice(0, MAX_MESSAGE_LENGTH) : text;

		if (draftSupport !== "unsupported") {
			const draftId = state.draftId ?? allocateDraftId();
			state.draftId = draftId;
			try {
				await callTelegram("sendMessageDraft", { chat_id: chatId, draft_id: draftId, text: truncated });
				draftSupport = "supported";
				state.mode = "draft";
				state.lastSentText = truncated;
				return;
			} catch {
				draftSupport = "unsupported";
			}
		}

		if (state.messageId === undefined) {
			const sent = await callTelegram<TelegramSentMessage>("sendMessage", { chat_id: chatId, text: truncated });
			state.messageId = sent.message_id;
			state.mode = "message";
			state.lastSentText = truncated;
			return;
		}
		await callTelegram("editMessageText", { chat_id: chatId, message_id: state.messageId, text: truncated });
		state.mode = "message";
		state.lastSentText = truncated;
	}

	function schedulePreviewFlush(chatId: number): void {
		if (!previewState || previewState.flushTimer) return;
		previewState.flushTimer = setTimeout(() => {
			void flushPreview(chatId);
		}, PREVIEW_THROTTLE_MS);
	}

	async function finalizePreview(chatId: number): Promise<boolean> {
		const state = previewState;
		if (!state) return false;
		await flushPreview(chatId);
		const finalText = (state.pendingText.trim() || state.lastSentText).trim();
		if (!finalText) {
			await clearPreview(chatId);
			return false;
		}
		if (state.mode === "draft") {
			// 草稿也只走“富文本 → HTML → 纯文本”这一条路；太长就退回分条发送。
			await sendFormatted(chatId, finalText).catch(() => sendTextReply(chatId, 0, finalText));
			await clearPreview(chatId);
			return true;
		}
		previewState = undefined;
		if (state.messageId !== undefined) {
			// 预览是以纯文本流式发出的；轮次结束后重新渲染一次。
			const edit = (payload: Record<string, unknown>) =>
				callTelegram("editMessageText", { chat_id: chatId, message_id: state.messageId, ...payload }).then(
					() => true,
					() => false,
				);
			// rich 不行就退回 HTML：否则这条消息永远停在纯文本的 `**bold**` 上。
			// 发送前先补齐表格（Telegram 解析器要求表格前有空行且有分隔行）。
			if (!(await edit({ rich_message: { markdown: normalizeTables(finalText) } }))) {
				const html = mdToHtml(normalizeTables(finalText));
				if (html.length <= MAX_MESSAGE_LENGTH) await edit({ text: html, parse_mode: "HTML" });
			}
		}
		return state.messageId !== undefined;
	}

	// 长回复分成很多条消息很难读，改为作为单个 .md 文档发送。
	async function sendTextFile(chatId: number, text: string): Promise<void> {
		const filePath = join(TEMP_DIR, `pi-reply-${Date.now()}.md`);
		await mkdir(TEMP_DIR, { recursive: true });
		await writeFile(filePath, text, "utf8");
		try {
			await callTelegramMultipart<TelegramSentMessage>(
				"sendDocument",
				{ chat_id: String(chatId), caption: `Reply is ${text.length} characters long - full text attached.` },
				"document",
				filePath,
				basename(filePath),
			);
		} finally {
			// 上传结果返回即说明 Telegram 已经拿到这些字节。
			await rm(filePath, { force: true });
		}
	}

	// Rich Message 原生渲染标题、列表、表格和代码块；失败退回 HTML，再失败退回纯文本。
	// 两级都先过 normalizeTables：解析器对表格挑刺（前空行 + 分隔行），模型少打就补上。
	async function sendFormatted(chatId: number, text: string): Promise<TelegramSentMessage> {
		try {
			return await callTelegram<TelegramSentMessage>("sendRichMessage", {
				chat_id: chatId,
				rich_message: { markdown: normalizeTables(text) },
			});
		} catch {
			// 服务端不支持时退回 HTML。
		}
		// 转义和标签会让文本变长（`<` 一个变四个），超过 4096 的 HTML 必然 400，直接交给上层分块。
		const html = mdToHtml(normalizeTables(text));
		if (html.length <= MAX_MESSAGE_LENGTH) {
			try {
				return await callTelegram<TelegramSentMessage>("sendMessage", {
					chat_id: chatId,
					text: html,
					parse_mode: "HTML",
				});
			} catch {
				// 标签未闭合等服务端拒收情形
			}
		}
		if (text.length > MAX_MESSAGE_LENGTH) throw new Error("reply too long for a single message");
		return await callTelegram<TelegramSentMessage>("sendMessage", { chat_id: chatId, text });
	}

	async function sendTextReply(chatId: number, _replyToMessageId: number, text: string): Promise<number | undefined> {
		if (text.length > MAX_TEXT_CHARS) {
			try {
				await sendTextFile(chatId, text);
				return undefined;
			} catch {
				// 分块发送总比把文本丢掉好。
			}
		} else {
			try {
				// 整条发送时表格和代码块不会被切坏；分块只是兜底。
				const sent = await sendFormatted(chatId, text);
				return sent.message_id;
			} catch {
				// 走下面的分块路径。
			}
		}
		const chunks = chunkParagraphs(text);
		let lastMessageId: number | undefined;
		for (const chunk of chunks) {
			const sent = await sendFormatted(chatId, chunk);
			lastMessageId = sent.message_id;
		}
		return lastMessageId;
	}

	async function sendQueuedAttachments(turn: ActiveTelegramTurn): Promise<void> {
		for (const attachment of turn.queuedAttachments) {
			try {
				const mediaType = guessMediaType(attachment.path);
				const method = mediaType ? "sendPhoto" : "sendDocument";
				const fieldName = mediaType ? "photo" : "document";
				await callTelegramMultipart<TelegramSentMessage>(
					method,
					{
						chat_id: String(turn.chatId),
					},
					fieldName,
					attachment.path,
					attachment.fileName,
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				await sendTextReply(turn.chatId, turn.replyToMessageId, `Failed to send attachment ${attachment.fileName}: ${message}`);
			}
		}
	}

	function extractAssistantText(messages: AgentMessage[]): { text?: string; stopReason?: string; errorMessage?: string } {
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i] as unknown as Record<string, unknown>;
			if (message.role !== "assistant") continue;
			const stopReason = typeof message.stopReason === "string" ? message.stopReason : undefined;
			const errorMessage = typeof message.errorMessage === "string" ? message.errorMessage : undefined;
			const content = Array.isArray(message.content) ? message.content : [];
			const text = content
				.filter((block): block is { type: string; text?: string } => typeof block === "object" && block !== null && "type" in block)
				.filter((block) => block.type === "text" && typeof block.text === "string")
				.map((block) => block.text as string)
				.join("")
				.trim();
			return { text: text || undefined, stopReason, errorMessage };
		}
		return {};
	}

	function collectTelegramFileInfos(messages: TelegramMessage[]): TelegramFileInfo[] {
		const files: TelegramFileInfo[] = [];
		for (const message of messages) {
			if (Array.isArray(message.photo) && message.photo.length > 0) {
				const photo = [...message.photo].sort((a, b) => (a.file_size ?? 0) - (b.file_size ?? 0)).pop();
				if (photo) {
					files.push({
						file_id: photo.file_id,
						fileName: `photo-${message.message_id}.jpg`,
						mimeType: "image/jpeg",
						isImage: true,
					});
				}
			}
			if (message.document) {
				const fileName = message.document.file_name || `document-${message.message_id}${guessExtensionFromMime(message.document.mime_type, "")}`;
				files.push({
					file_id: message.document.file_id,
					fileName,
					mimeType: message.document.mime_type,
					isImage: isImageMimeType(message.document.mime_type),
				});
			}
			if (message.video) {
				const fileName = message.video.file_name || `video-${message.message_id}${guessExtensionFromMime(message.video.mime_type, ".mp4")}`;
				files.push({
					file_id: message.video.file_id,
					fileName,
					mimeType: message.video.mime_type,
					isImage: false,
				});
			}
			if (message.audio) {
				const fileName = message.audio.file_name || `audio-${message.message_id}${guessExtensionFromMime(message.audio.mime_type, ".mp3")}`;
				files.push({
					file_id: message.audio.file_id,
					fileName,
					mimeType: message.audio.mime_type,
					isImage: false,
				});
			}
			if (message.voice) {
				files.push({
					file_id: message.voice.file_id,
					fileName: `voice-${message.message_id}${guessExtensionFromMime(message.voice.mime_type, ".ogg")}`,
					mimeType: message.voice.mime_type,
					isImage: false,
				});
			}
			if (message.animation) {
				const fileName = message.animation.file_name || `animation-${message.message_id}${guessExtensionFromMime(message.animation.mime_type, ".mp4")}`;
				files.push({
					file_id: message.animation.file_id,
					fileName,
					mimeType: message.animation.mime_type,
					isImage: false,
				});
			}
			if (message.sticker) {
				files.push({
					file_id: message.sticker.file_id,
					fileName: `sticker-${message.message_id}.webp`,
					mimeType: "image/webp",
					isImage: true,
				});
			}
		}
		return files;
	}

function isAudioFile(file: DownloadedTelegramFile): boolean {
	if (file.mimeType?.toLowerCase().startsWith("audio/")) return true;
	return /\.(ogg|oga|opus|mp3|m4a|wav|flac|aac)$/i.test(file.fileName);
}

	async function buildTelegramFiles(messages: TelegramMessage[], ctx: ExtensionContext): Promise<DownloadedTelegramFile[]> {
		const downloaded: DownloadedTelegramFile[] = [];
		for (const file of collectTelegramFileInfos(messages)) {
			const path = await downloadTelegramFile(file.file_id, file.fileName);
			const saved: DownloadedTelegramFile = { path, fileName: file.fileName, isImage: file.isImage, mimeType: file.mimeType };
			if (config.asr && isAudioFile(saved)) {
				try {
					// 转写不能拖住轮询：会话关闭或超过 ASR_TIMEOUT_MS 就中止。
					const deadline = AbortSignal.timeout(ASR_TIMEOUT_MS);
					const signal = pollingController ? AbortSignal.any([pollingController.signal, deadline]) : deadline;
					saved.transcript = await transcribeAudio(path, saved.fileName, config.asr, proxiedFetch, signal);
				} catch (error) {
					// 尽力而为：本轮仍按文件路径继续，但要说明失败原因。
					const reason = error instanceof Error ? error.message : String(error);
					ctx.ui.notify(
						`Telegram ASR failed for ${saved.fileName}: ${reason}. Sending the file path instead of a transcript.`,
						"warning",
					);
				}
			}
			downloaded.push(saved);
		}
		return downloaded;
	}

	async function promptForConfig(ctx: ExtensionContext): Promise<void> {
		if (!ctx.hasUI || setupInProgress) return;
		setupInProgress = true;
		try {
			const token = await ctx.ui.input("Telegram bot token", "123456:ABCDEF...");
			if (!token) return;

			const nextConfig: TelegramConfig = { ...config, botToken: token.trim(), autoConnect: true };
			try {
				// 保存前先验证 token：走连接层（同样的路由梯子与重试），不用裸 fetch。
				const me = await client.call<TelegramUser>("getMe", undefined, { token: nextConfig.botToken, maxNetworkRetries: 2 });
				nextConfig.botId = me.id;
				nextConfig.botUsername = me.username;
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`Invalid Telegram bot token: ${reason}`, "error");
				return;
			}

			config = nextConfig;
			await writeConfig(config);
			ctx.ui.notify(`Telegram bot connected: @${config.botUsername ?? "unknown"}`, "info");
			ctx.ui.notify("Send /start to your bot in Telegram to pair this extension with your account.", "info");
			await startPolling(ctx);
			updateStatus(ctx);
		} finally {
			setupInProgress = false;
		}
	}

	async function stopPolling(): Promise<void> {
		stopTypingLoop();
		lastPollError = undefined;
		const controller = pollingController;
		const promise = pollingPromise;
		controller?.abort();
		if (pollingController === controller) pollingController = undefined;
		await promise?.catch(() => undefined);
		// 等待期间可能已有新的轮询占用了这个位置，不要把它清掉。
		if (pollingPromise === promise) pollingPromise = undefined;
		// 关掉连接层的 keep-alive 池：断开期间不留半开的隧道与空闲 socket。
		client.close();
	}

	function formatTelegramHistoryText(rawText: string, files: DownloadedTelegramFile[]): string {
		let summary = rawText.length > 0 ? rawText : "(no text)";
		if (files.length > 0) {
			summary += `\nAttachments:`;
			for (const file of files) {
				summary += `\n- ${file.path}`;
			}
		}
		for (const file of files) {
			if (!file.transcript) continue;
			summary += `\nTranscript of ${file.path}:\n${file.transcript}`;
		}
		return summary;
	}

	async function createTelegramTurn(
		messages: TelegramMessage[],
		ctx: ExtensionContext,
		historyTurns: PendingTelegramTurn[] = [],
	): Promise<PendingTelegramTurn> {
		const firstMessage = messages[0];
		if (!firstMessage) throw new Error("Missing Telegram message for turn creation");
		const rawText = messages.map((message) => (message.text || message.caption || "").trim()).filter(Boolean).join("\n\n");
		const files = await buildTelegramFiles(messages, ctx);
		const content: Array<TextContent | ImageContent> = [];
		let prompt = `${TELEGRAM_PREFIX}`;

		if (historyTurns.length > 0) {
			prompt += `\n\nEarlier Telegram messages arrived after an aborted turn. Treat them as prior user messages, in order:`;
			for (const [index, turn] of historyTurns.entries()) {
				prompt += `\n\n${index + 1}. ${turn.historyText}`;
			}
			prompt += `\n\nCurrent Telegram message:`;
		}

		if (rawText.length > 0) {
			prompt += historyTurns.length > 0 ? `\n${rawText}` : ` ${rawText}`;
		}
		if (files.length > 0) {
			prompt += `\n\nTelegram attachments were saved locally:`;
			for (const file of files) {
				prompt += `\n- ${file.path}`;
			}
		}
		for (const file of files) {
			if (!file.transcript) continue;
			prompt += `\n\nTranscription of the voice message ${file.path}:\n${file.transcript}`;
		}
		content.push({ type: "text", text: prompt });

		for (const file of files) {
			if (!file.isImage) continue;
			const mediaType = file.mimeType || guessMediaType(file.path);
			if (!mediaType) continue;
			const buffer = await readFile(file.path);
			content.push({
				type: "image",
				data: buffer.toString("base64"),
				mimeType: mediaType,
			});
		}

		return {
			chatId: firstMessage.chat.id,
			replyToMessageId: firstMessage.message_id,
			queuedAttachments: [],
			content,
			historyText: formatTelegramHistoryText(rawText, files),
		};
	}

	async function dispatchAuthorizedTelegramMessages(messages: TelegramMessage[], ctx: ExtensionContext): Promise<void> {
		const firstMessage = messages[0];
		if (!firstMessage) return;
		const rawText = messages.map((message) => (message.text || message.caption || "").trim()).find((text) => text.length > 0) || "";
		const lower = rawText.toLowerCase();

		if (lower === "stop" || lower === "/stop") {
			if (currentAbort) {
				if (queuedTelegramTurns.length > 0) {
					preserveQueuedTurnsAsHistory = true;
				}
				currentAbort();
				updateStatus(ctx);
				await sendTextReply(firstMessage.chat.id, firstMessage.message_id, "Aborted current turn.");
			} else {
				await sendTextReply(firstMessage.chat.id, firstMessage.message_id, "No active turn.");
			}
			return;
		}

		if (lower === "/compact") {
			if (!ctx.isIdle()) {
				await sendTextReply(firstMessage.chat.id, firstMessage.message_id, "Cannot compact while pi is busy. Send \"stop\" first.");
				return;
			}
			ctx.compact({
				onComplete: () => {
					void sendTextReply(firstMessage.chat.id, firstMessage.message_id, "Compaction completed.");
				},
				onError: (error) => {
					const message = error instanceof Error ? error.message : String(error);
					void sendTextReply(firstMessage.chat.id, firstMessage.message_id, `Compaction failed: ${message}`);
				},
			});
			await sendTextReply(firstMessage.chat.id, firstMessage.message_id, "Compaction started.");
			return;
		}

		if (lower === "/status") {
			let totalInput = 0;
			let totalOutput = 0;
			let totalCacheRead = 0;
			let totalCacheWrite = 0;
			let totalCost = 0;

			for (const entry of ctx.sessionManager.getEntries()) {
				if (entry.type !== "message" || entry.message.role !== "assistant") continue;
				totalInput += entry.message.usage.input;
				totalOutput += entry.message.usage.output;
				totalCacheRead += entry.message.usage.cacheRead;
				totalCacheWrite += entry.message.usage.cacheWrite;
				totalCost += entry.message.usage.cost.total;
			}

			const usage = ctx.getContextUsage();
			const lines: string[] = [];
			if (ctx.model) {
				lines.push(`Model: ${ctx.model.provider}/${ctx.model.id}`);
			}
			const tokenParts: string[] = [];
			if (totalInput) tokenParts.push(`↑${formatTokens(totalInput)}`);
			if (totalOutput) tokenParts.push(`↓${formatTokens(totalOutput)}`);
			if (totalCacheRead) tokenParts.push(`R${formatTokens(totalCacheRead)}`);
			if (totalCacheWrite) tokenParts.push(`W${formatTokens(totalCacheWrite)}`);
			if (tokenParts.length > 0) {
				lines.push(`Usage: ${tokenParts.join(" ")}`);
			}
			const usingSubscription = ctx.model ? ctx.modelRegistry.isUsingOAuth(ctx.model) : false;
			if (totalCost || usingSubscription) {
				lines.push(`Cost: $${totalCost.toFixed(3)}${usingSubscription ? " (sub)" : ""}`);
			}
			if (usage) {
				const contextWindow = usage.contextWindow ?? ctx.model?.contextWindow ?? 0;
				const percent = usage.percent !== null ? `${usage.percent.toFixed(1)}%` : "?";
				lines.push(`Context: ${percent}/${formatTokens(contextWindow)}`);
			} else {
				lines.push("Context: unknown");
			}
			if (lines.length === 0) {
				lines.push("No usage data yet.");
			}
			await sendTextReply(firstMessage.chat.id, firstMessage.message_id, lines.join("\n"));
			return;
		}

		if (lower === "/help" || lower === "/start") {
			await sendTextReply(
				firstMessage.chat.id,
				firstMessage.message_id,
				`Send me a message and I will forward it to pi. Commands: /status, /compact, /stop, /help. Tap / in Telegram to open the command menu.`,
			);
			if (config.allowedUserId === undefined && firstMessage.from) {
				config.allowedUserId = firstMessage.from.id;
				await writeConfig(config);
				updateStatus(ctx);
			}
			return;
		}

		const historyTurns = preserveQueuedTurnsAsHistory ? queuedTelegramTurns.splice(0) : [];
		preserveQueuedTurnsAsHistory = false;
		const turn = await createTelegramTurn(messages, ctx, historyTurns);
		queuedTelegramTurns.push(turn);
		if (ctx.isIdle()) {
			startTypingLoop(ctx, turn.chatId);
			updateStatus(ctx);
			pi.sendUserMessage(turn.content);
		}
	}

	async function handleAuthorizedTelegramMessage(message: TelegramMessage, ctx: ExtensionContext): Promise<void> {
		if (message.media_group_id) {
			const key = `${message.chat.id}:${message.media_group_id}`;
			const existing = mediaGroups.get(key) ?? { messages: [] };
			existing.messages.push(message);
			if (existing.flushTimer) clearTimeout(existing.flushTimer);
			existing.flushTimer = setTimeout(() => {
				const state = mediaGroups.get(key);
				mediaGroups.delete(key);
				if (!state) return;
				void dispatchAuthorizedTelegramMessages(state.messages, ctx);
			}, TELEGRAM_MEDIA_GROUP_DEBOUNCE_MS);
			mediaGroups.set(key, existing);
			return;
		}

		await dispatchAuthorizedTelegramMessages([message], ctx);
	}

	async function handleUpdate(update: TelegramUpdate, ctx: ExtensionContext): Promise<void> {
		const message = update.message || update.edited_message;
		if (!message || message.chat.type !== "private" || !message.from || message.from.is_bot) return;

		if (config.allowedUserId === undefined) {
			config.allowedUserId = message.from.id;
			await writeConfig(config);
			updateStatus(ctx);
			await sendTextReply(message.chat.id, message.message_id, "Telegram bridge paired with this account.");
		}

		if (message.from.id !== config.allowedUserId) {
			await sendTextReply(message.chat.id, message.message_id, "This bot is not authorized for your account.");
			return;
		}

		await handleAuthorizedTelegramMessage(message, ctx);
	}

	async function pollLoop(ctx: ExtensionContext, signal: AbortSignal): Promise<void> {
		if (!config.botToken) return;

		try {
			await callTelegram("deleteWebhook", { drop_pending_updates: false }, { signal, timeoutMs: REQUEST_TIMEOUT_MS, maxNetworkRetries: 1 });
		} catch {
			// 忽略
		}

		if (config.lastUpdateId === undefined) {
			try {
				const updates = await callTelegram<TelegramUpdate[]>(
					"getUpdates",
					{ offset: -1, limit: 1, timeout: 0 },
					{ signal, timeoutMs: REQUEST_TIMEOUT_MS, maxNetworkRetries: 1 },
				);
				const last = updates.at(-1);
				if (last) {
					config.lastUpdateId = last.update_id;
					await writeConfig(config);
				}
			} catch {
				// 忽略
			}
		}

		let conflicts = 0;
		let consecutiveFailures = 0;
		while (!signal.aborted) {
			try {
				const getUpdatesArgs = {
					offset: config.lastUpdateId !== undefined ? config.lastUpdateId + 1 : undefined,
					limit: 10,
					timeout: 30,
					allowed_updates: ["message", "edited_message"],
				};
				// 30 秒 long poll 加余量；没有它，静默的隧道会把轮询永远挂住。
				// 瞬时抖动（代理换节点/连接被重置）由连接层在 500ms 后重试一次吸收；
				// 长轮询只重试一次，别在死路由上把恢复窗口拖太长。
				const updates = await callTelegram<TelegramUpdate[]>("getUpdates", getUpdatesArgs, {
					signal,
					timeoutMs: 2 * REQUEST_TIMEOUT_MS,
					maxNetworkRetries: 1,
				});
				conflicts = 0;
				consecutiveFailures = 0;
				lastPollError = undefined;
				for (const update of updates) {
					config.lastUpdateId = update.update_id;
					await writeConfig(config);
					await handleUpdate(update, ctx);
				}
			} catch (error) {
				if (signal.aborted) return;
				const failure = error instanceof TelegramApiError ? error : new TelegramApiError(classifyError(error, signal.aborted));
				if (failure.kind === "aborted") return;
				const message = failure.message;
				if (failure.kind === "conflict" || message.startsWith("Conflict") || message.includes("terminated by other getUpdates")) {
					// 409 有两个来源：另一个进程在轮询（上次被中途抛弃的 long poll 也算），
					// 或上一个 webhook 没清干净。两者都可能自行消失，所以先退避重试，
					// 连续多次拿不到才真的让开。
					conflicts++;
					lastPollError = message;
					if (conflicts >= MAX_CONFLICT_RETRIES) {
						ctx.ui.notify("Telegram: this bot token is polled by another process. Polling stopped here.", "warning");
						return;
					}
					updateStatus(ctx);
					await new Promise((resolve) => setTimeout(resolve, 2000 * conflicts));
					try {
						await callTelegram("deleteWebhook", { drop_pending_updates: false }, { signal, timeoutMs: REQUEST_TIMEOUT_MS, maxNetworkRetries: 0 });
					} catch {
						// 忽略：下一次 getUpdates 会再报
					}
					continue;
				}
				consecutiveFailures++;
				lastPollError = message;
				updateStatus(ctx);
				// 指数退避加抖动：3s → 6s → 12s → 24s → 封顶 30s；别用固定间隔敲打已死的路由。
				// 路由切换（如有）由连接层独立触发，通知走 client.onSwitch。
				await new Promise((resolve) => setTimeout(resolve, pollBackoffMs(consecutiveFailures)));
			}
		}
	}

	// 把命令菜单注册到 Telegram（手机输入框 "/" 和菜单按钮都读这份列表）。
	// 尽力而为：失败只提示一次，不影响轮询。
	async function syncCommandMenu(): Promise<void> {
		if (!config.botToken) return;
		try {
			await callTelegram("setMyCommands", { commands: TELEGRAM_BOT_COMMANDS });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			lastUiCtx?.ui.notify(`Telegram command menu sync failed: ${message}`, "warning");
		}
	}

	async function startPolling(ctx: ExtensionContext): Promise<void> {
		// 同步占位：两个调用在这里重叠会各自起一个 pollLoop（其中一个收到 409），
		// 随后互相清掉对方的清理逻辑，留下一个谁都停不掉的循环。
		if (!config.botToken || pollingController) return;
		const controller = new AbortController();
		pollingController = controller;
		pollingPromise = (async () => {
			await pollLoop(ctx, controller.signal);
		})().finally(() => {
			// 只由属主清理；更新的循环会保留自己的引用。
			if (pollingController !== controller) return;
			pollingController = undefined;
			pollingPromise = undefined;
			updateStatus(ctx);
		});
		// 命令菜单是账号级配置，注册一次即可；失败不影响轮询。
		void syncCommandMenu();
		updateStatus(ctx);
	}

	pi.registerTool({
		name: "telegram_attach",
		label: "Telegram Attach",
		description: "Queue one or more local files to be sent with the next Telegram reply.",
		promptSnippet: "Queue local files to be sent with the next Telegram reply.",
		promptGuidelines: [
			"When handling a [telegram] message and the user asked for a file or generated artifact, call telegram_attach with the local path instead of only mentioning the path in text.",
		],
		parameters: Type.Object({
			paths: Type.Array(Type.String({ description: "Local file path to attach" }), { minItems: 1, maxItems: MAX_ATTACHMENTS_PER_TURN }),
		}),
		async execute(_toolCallId, params) {
			if (!activeTelegramTurn) {
				throw new Error("telegram_attach can only be used while replying to an active Telegram turn");
			}
			const added: string[] = [];
			for (const inputPath of params.paths) {
				const stats = await stat(inputPath);
				if (!stats.isFile()) {
					throw new Error(`Not a file: ${inputPath}`);
				}
				if (activeTelegramTurn.queuedAttachments.length >= MAX_ATTACHMENTS_PER_TURN) {
					throw new Error(`Attachment limit reached (${MAX_ATTACHMENTS_PER_TURN})`);
				}
				activeTelegramTurn.queuedAttachments.push({ path: inputPath, fileName: basename(inputPath) });
				added.push(inputPath);
			}
			return {
				content: [{ type: "text", text: `Queued ${added.length} Telegram attachment(s).` }],
				details: { paths: added },
			};
		},
	});

	pi.registerCommand("telegram-setup", {
		description: "Configure Telegram bot token",
		handler: async (_args, ctx) => {
			await promptForConfig(ctx);
		},
	});

	pi.registerCommand("telegram-status", {
		description: "Show Telegram bridge status",
		handler: async (_args, ctx) => {
			const status = [
				`bot: ${config.botUsername ? `@${config.botUsername}` : "not configured"}`,
				`allowed user: ${config.allowedUserId ?? "not paired"}`,
				`polling: ${pollingPromise ? "running" : "stopped"}`,
				`routes: ${client.ladderDescription()}`,
				`active proxy: ${client.proxyDescription()}`,
				...client.switchesDescription(),
				`asr: ${config.asr ? `${config.asr.model} @ ${config.asr.baseUrl}` : "off"}`,
				`active telegram turn: ${activeTelegramTurn ? "yes" : "no"}`,
				`queued telegram turns: ${queuedTelegramTurns.length}`,
				`auto-connect: ${config.autoConnect === false ? "off" : "on"}`,
			].filter(Boolean);
			ctx.ui.notify(status.join(" | "), "info");
		},
	});

	pi.registerCommand("telegram-asr", {
		description: "Configure voice message transcription (OpenAI-compatible ASR endpoint)",
		handler: async (_args, ctx) => {
			const baseUrl = await ctx.ui.input("ASR base URL", config.asr?.baseUrl ?? DEFAULT_ASR_BASE_URL);
			if (baseUrl === undefined) return;
			const apiKey = await ctx.ui.input("ASR API key", "empty = keep current");
			if (apiKey === undefined) return;
			const model = await ctx.ui.input("ASR model", config.asr?.model ?? "whisper-large-v3-turbo");
			if (model === undefined) return;
			const language = await ctx.ui.input("Language hint (empty = auto)", config.asr?.language ?? "e.g. zh");
			if (language === undefined) return;
			config.asr = {
				baseUrl: baseUrl.trim() || config.asr?.baseUrl || DEFAULT_ASR_BASE_URL,
				apiKey: apiKey.trim() || config.asr?.apiKey || "",
				model: model.trim() || config.asr?.model || DEFAULT_ASR_MODEL,
				language: language?.trim() || undefined,
			};
			await writeConfig(config);
			ctx.ui.notify(`Telegram ASR: ${config.asr.model} @ ${config.asr.baseUrl} (lang: ${config.asr.language ?? "auto"})`, "info");
		},
	});

	pi.registerCommand("telegram-proxy", {
		description: "Set the proxy(es) used for Telegram (comma/space separated ladder, empty = direct)",
		handler: async (_args, ctx) => {
			const current = config.proxy ? parseProxyList(config.proxy).join(", ") : "";
			const input = await ctx.ui.input(
				"Proxy ladder (first = preferred; empty = no proxy)",
				current || "e.g. http://127.0.0.1:7890, http://127.0.0.1:7891",
			);
			if (input === undefined) return;
			const candidates = parseProxyList(input);
			if (candidates.length === 0) {
				delete config.proxy;
				client.resetRoute();
				await writeConfig(config);
				ctx.ui.notify(`Telegram proxy cleared: ${client.proxyDescription()}`, "info");
				return;
			}
			// Bun 只支持 http(s) 代理；socks 存进去只会让桥接永久报 UnsupportedProxyProtocol。
			const bad = candidates.filter((candidate) => !/^https?:\/\//i.test(candidate));
			if (bad.length > 0) {
				ctx.ui.notify(`Telegram proxies must be http(s) URLs, got: ${bad.join(", ")}`, "error");
				return;
			}
			// 先验证再保存，但结果只用来提示：不通也照原样写入，不自动改选别的地址。
			// 候选的真正试错交给运行时的路由梯子（连续失败自动切下一个，见 client.ts）。
			const checks = await Promise.all(candidates.map(async (candidate) => `${candidate}${(await checkProxy(candidate)) ? "" : " (unreachable)"}`));
			const unreachable = checks.filter((entry) => entry.includes("(unreachable)"));
			config.proxy = candidates.join(", ");
			client.resetRoute();
			await writeConfig(config);
			if (unreachable.length === candidates.length) {
				ctx.ui.notify(`Telegram proxy ladder saved but none reachable right now: ${checks.join(", ")}`, "warning");
			} else if (unreachable.length > 0) {
				ctx.ui.notify(`Telegram proxy ladder: ${checks.join(", ")} — unreachable ones still saved as fallbacks`, "warning");
			} else {
				ctx.ui.notify(`Telegram proxy ladder: ${checks.join(", ")}`, "info");
			}
		},
	});

	pi.registerCommand("telegram-connect", {
		description: "Start the Telegram bridge in this pi session",
		handler: async (_args, ctx) => {
			config = await readConfig();
			if (config.autoConnect === false) {
				config.autoConnect = true;
				await writeConfig(config);
			}
			if (!config.botToken) {
				await promptForConfig(ctx);
				return;
			}
			await startPolling(ctx);
			updateStatus(ctx);
		},
	});

	pi.registerCommand("telegram-disconnect", {
		description: "Stop the Telegram bridge in this pi session",
		handler: async (_args, ctx) => {
			config.autoConnect = false;
			await writeConfig(config);
			await stopPolling();
			updateStatus(ctx);
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		config = await readConfig();
		await mkdir(TEMP_DIR, { recursive: true });
		updateStatus(ctx);
		// 无界面会话没有 UI，且执行过 `/telegram-disconnect` 后要重新连接才恢复。
		if (ctx.hasUI && config.botToken && config.autoConnect !== false) {
			await startPolling(ctx);
		}
	});

	pi.on("session_shutdown", async (_event, _ctx) => {
		queuedTelegramTurns = [];
		for (const state of mediaGroups.values()) {
			if (state.flushTimer) clearTimeout(state.flushTimer);
		}
		mediaGroups.clear();
		if (activeTelegramTurn) {
			await clearPreview(activeTelegramTurn.chatId);
		}
		activeTelegramTurn = undefined;
		currentAbort = undefined;
		preserveQueuedTurnsAsHistory = false;
		await stopPolling();
	});

	pi.on("before_agent_start", async (event) => {
		const suffix = isTelegramPrompt(event.prompt)
			? `${SYSTEM_PROMPT_SUFFIX}\n- The current user message came from Telegram.`
			: SYSTEM_PROMPT_SUFFIX;
		return {
			systemPrompt: event.systemPrompt + suffix,
		};
	});

	pi.on("agent_start", async (_event, ctx) => {
		currentAbort = () => ctx.abort();
		if (!activeTelegramTurn && queuedTelegramTurns.length > 0) {
			const nextTurn = queuedTelegramTurns.shift();
			if (nextTurn) {
				activeTelegramTurn = { ...nextTurn };
				previewState = { mode: draftSupport === "unsupported" ? "message" : "draft", pendingText: "", lastSentText: "" };
				startTypingLoop(ctx);
			}
		}
		updateStatus(ctx);
	});

	pi.on("message_start", async (event, _ctx) => {
		if (!activeTelegramTurn || !isAssistantMessage(event.message)) return;
		if (previewState && (previewState.pendingText.trim().length > 0 || previewState.lastSentText.trim().length > 0)) {
			await finalizePreview(activeTelegramTurn.chatId);
		}
		previewState = { mode: draftSupport === "unsupported" ? "message" : "draft", pendingText: "", lastSentText: "" };
	});

	pi.on("message_update", async (event, _ctx) => {
		if (!activeTelegramTurn || !isAssistantMessage(event.message)) return;
		if (!previewState) {
			previewState = { mode: draftSupport === "unsupported" ? "message" : "draft", pendingText: "", lastSentText: "" };
		}
		previewState.pendingText = getMessageText(event.message);
		schedulePreviewFlush(activeTelegramTurn.chatId);
	});

	pi.on("agent_end", async (event, ctx) => {
		const turn = activeTelegramTurn;
		currentAbort = undefined;
		stopTypingLoop();
		activeTelegramTurn = undefined;
		updateStatus(ctx);
		if (!turn) return;

		const assistant = extractAssistantText(event.messages);
		if (assistant.stopReason === "aborted") {
			await clearPreview(turn.chatId);
			return;
		}
		if (assistant.stopReason === "error") {
			await clearPreview(turn.chatId);
			await sendTextReply(turn.chatId, turn.replyToMessageId, assistant.errorMessage || "Telegram bridge: pi failed while processing the request.");
			return;
		}

		const finalText = assistant.text;
		if (previewState) {
			previewState.pendingText = finalText ?? previewState.pendingText;
		}

		if (finalText && finalText.length <= MAX_MESSAGE_LENGTH) {
			const finalized = await finalizePreview(turn.chatId);
			if (!finalized && turn.queuedAttachments.length > 0 && !finalText) {
				await sendTextReply(turn.chatId, turn.replyToMessageId, "Attached requested file(s).");
			}
		} else {
			await clearPreview(turn.chatId);
			if (finalText) {
				await sendTextReply(turn.chatId, turn.replyToMessageId, finalText);
			} else if (turn.queuedAttachments.length > 0) {
				await sendTextReply(turn.chatId, turn.replyToMessageId, "Attached requested file(s).");
			}
		}

		await sendQueuedAttachments(turn);

		if (queuedTelegramTurns.length > 0) {
			dispatchQueuedTurn(ctx);
		}
	});

	// 队列只在 agent_end 里派发；pi 尚未空闲或 sendUserMessage 抛错时，这一轮会永远
	// 卡在队首（轮询看着正常、bot 却不回话），因此失败后退避重试几次。
	function dispatchQueuedTurn(ctx: ExtensionContext, attempt = 0): void {
		if (preserveQueuedTurnsAsHistory) return;
		const nextTurn = queuedTelegramTurns[0];
		if (!nextTurn) return;
		// 首次直接发（与 agent_end 同步执行，此时 isIdle 可能还没翻转）；
		// 重试时才等空闲，避免把消息发进正在跑的轮次。
		if (attempt > 0 && !ctx.isIdle()) {
			if (attempt < 20) setTimeout(() => dispatchQueuedTurn(ctx, attempt + 1), 500);
			return;
		}
		startTypingLoop(ctx, nextTurn.chatId);
		updateStatus(ctx);
		try {
			pi.sendUserMessage(nextTurn.content);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			if (attempt >= 20) {
				ctx.ui.notify(`Telegram: could not hand the queued message to pi: ${reason}`, "error");
				return;
			}
			setTimeout(() => dispatchQueuedTurn(ctx, attempt + 1), 500);
		}
	}
}
