// Telegram API 连接层：路由梯子 + 专属连接池 + 错误分类 + 重试退避 + 故障切换。
//
// 设计依据（公开资料中对 bot 长连接稳定性的共识）：
// - 对 api.telegram.org 复用少量 TCP+TLS 连接（Bun.FetchSession 独立 keep-alive 池），
//   避免每条消息重新握手，也避免反复新建连接造成 TIME_WAIT 堆积；
// - 错误分类：连接类错误（代理挂了/被重置/超时）可重试并计入路由故障；
//   429 尊重服务器 retry_after；409 冲突与参数类错误立刻上抛——它们说明连接本身没坏；
// - 重试用指数退避加抖动，不用固定间隔敲打已死的路由；
// - 路由切换只由失败驱动（没有周期探测），每次切换记录原因，保持可解释性。

import { readFile } from "node:fs/promises";

import { resolveProxyCandidates, type ProxyCandidate } from "./proxy.ts";

/** 普通 API 调用的单次尝试截止时间。 */
export const REQUEST_TIMEOUT_MS = 30_000;
/** 文件传输体（上传/下载）；慢速链路上 20MB 需要超过 30 秒。 */
export const TRANSFER_TIMEOUT_MS = 120_000;

// 网络类错误的重试间隔（第 n 次重试前等待）；调用方可用 maxNetworkRetries 截短。
const NETWORK_RETRY_DELAYS_MS = [500, 1_000, 2_000];
// 429：最多按服务器给的 retry_after 重试这么多次；超过 60 秒的等待直接上抛。
const MAX_RATE_LIMIT_RETRIES = 2;
const RATE_LIMIT_WAIT_CAP_S = 60;
const RATE_LIMIT_RETRY_AFTER_DEFAULT_S = 5;
const RATE_LIMIT_SLACK_S = 0.25;
// 连续这么多次“调用级”网络失败（每次调用内部已经先快速重试过）才换下一候选路由。
const FAILOVER_THRESHOLD = 2;
const FAILOVER_LOG_LIMIT = 5;
// 专属连接池：空闲 60 秒回收（长轮询本身每 ≤30 秒就有流量），最多保留 2 条空闲连接。
const SESSION_IDLE_TIMEOUT_S = 60;
const SESSION_MAX_IDLE_SOCKETS = 2;

export type TelegramFailureKind = "aborted" | "timeout" | "network" | "conflict" | "rate-limit" | "server" | "api";

export interface TelegramFailure {
	kind: TelegramFailureKind;
	message: string;
	/** 429 时服务器建议的等待秒数。 */
	retryAfter?: number;
	/** Telegram 返回的 error_code / HTTP 状态码。 */
	errorCode?: number;
}

/** 带分类信息的 Telegram API 错误；message 保持人类可读（状态条直接显示）。 */
export class TelegramApiError extends Error {
	readonly kind: TelegramFailureKind;
	readonly errorCode?: number;
	readonly retryAfter?: number;
	constructor(failure: TelegramFailure) {
		super(failure.message);
		this.name = "TelegramApiError";
		this.kind = failure.kind;
		this.errorCode = failure.errorCode;
		this.retryAfter = failure.retryAfter;
	}
}

export interface TelegramCallOptions {
	signal?: AbortSignal;
	/** 单次尝试的截止时间；缺省 REQUEST_TIMEOUT_MS。 */
	timeoutMs?: number;
	/** 网络类错误的最大重试次数（不含首次尝试）；缺省 3。getUpdates 这类长轮询用 1。 */
	maxNetworkRetries?: number;
	/** 覆盖 bot token（telegram-setup 在保存前验证 token 时用）。 */
	token?: string;
}

export interface RouteSwitch {
	from: ProxyCandidate;
	to: ProxyCandidate;
	reason: string;
	at: number;
}

const ABORT_ERROR_NAMES = new Set(["AbortError", "TimeoutError"]);

/** 把 fetch 抛出的错误归类。callerAborted 表示调用方的信号已中止（用户主动停止）。 */
export function classifyError(error: unknown, callerAborted: boolean): TelegramFailure {
	const message = error instanceof Error ? error.message : String(error);
	const name = error instanceof Error ? error.name : "";
	if (ABORT_ERROR_NAMES.has(name)) {
		return callerAborted ? { kind: "aborted", message } : { kind: "timeout", message: `request timed out (${message})` };
	}
	// Bun fetch 连接失败是 TypeError，code 是 socket 错误（ECONNRESET 等）或 ERR_PROXY_TUNNEL。
	const code = (error as { code?: unknown } | undefined)?.code;
	if (typeof code === "string" && /^(E|ERR_)/.test(code)) {
		return { kind: "network", message: message.startsWith(code) ? message : `${code}: ${message}` };
	}
	return { kind: "network", message };
}

interface TelegramApiEnvelope {
	ok?: boolean;
	result?: unknown;
	description?: string;
	error_code?: number;
	parameters?: { retry_after?: number };
}

function parseRetryAfterHeader(value: string | null): number | undefined {
	if (!value) return undefined;
	const seconds = Number(value.trim());
	return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds) : undefined;
}

/** 把非 2xx 响应归类。JSON 信封是 Telegram API 的回答；非 JSON 多半是代理/网关的错误页。 */
function classifyResponse(status: number, body: string, retryAfterHeader: string | null): TelegramFailure {
	let envelope: TelegramApiEnvelope | undefined;
	try {
		const parsed: unknown = JSON.parse(body);
		if (parsed && typeof parsed === "object") envelope = parsed as TelegramApiEnvelope;
	} catch {
		// 不是 JSON，走下面
	}
	if (envelope) {
		const code = typeof envelope.error_code === "number" ? envelope.error_code : status;
		const description = envelope.description || `Telegram API error ${code}`;
		if (code === 429) {
			const retryAfter =
				typeof envelope.parameters?.retry_after === "number"
					? envelope.parameters.retry_after
					: parseRetryAfterHeader(retryAfterHeader);
			return {
				kind: "rate-limit",
				message: retryAfter !== undefined ? `${description} (retry after ${retryAfter}s)` : description,
				retryAfter,
				errorCode: 429,
			};
		}
		if (code === 409) return { kind: "conflict", message: description, errorCode: 409 };
		if (code >= 500) return { kind: "server", message: `${description} (${code})`, errorCode: code };
		return { kind: "api", message: `${description} (${code})`, errorCode: code };
	}
	if (status >= 500) {
		return { kind: "network", message: `HTTP ${status} with a non-JSON response (proxy or gateway error)`, errorCode: status };
	}
	return { kind: "network", message: `unexpected HTTP ${status} with a non-JSON response`, errorCode: status };
}

/** 给退避间隔加 ±25% 抖动，避免固定节拍重试。 */
function jitter(ms: number): number {
	return Math.round(ms * (0.75 + Math.random() * 0.5));
}

// 第 attempt 次重试前的等待（attempt 从 1 起）；Math.min 已保证下标在数组范围内，
// `?? 2_000` 仅为通过 noUncheckedIndexedAccess，运行时不可达。
function networkRetryDelayMs(attempt: number): number {
	const index = Math.min(attempt - 1, NETWORK_RETRY_DELAYS_MS.length - 1);
	return NETWORK_RETRY_DELAYS_MS[index] ?? 2_000;
}

type RouteFetch = (url: string, init: RequestInit) => Promise<Response>;

interface BunFetchSessionLike {
	fetch: (url: string, init?: RequestInit) => Promise<Response>;
	close: () => void;
}

// 只取 Bun.FetchSession 用到的选项，避免依赖具体 bun-types 版本。
interface BunHost {
	FetchSession?: new (options: {
		proxy?: { url: string; respectNoProxy?: boolean } | false;
		keepAlive?: { idleTimeout?: number; maxIdleSockets?: number };
	}) => BunFetchSessionLike;
}

const bunGlobal = globalThis as { Bun?: BunHost };

function createRouteFetch(proxy: string | undefined): BunFetchSessionLike {
	const SessionCtor = bunGlobal.Bun?.FetchSession;
	if (SessionCtor) {
		return new SessionCtor({
			// 显式绑定路由：proxy:false 连环境代理也压掉，选路只由梯子决定。
			proxy: proxy ? { url: proxy, respectNoProxy: false } : false,
			keepAlive: { idleTimeout: SESSION_IDLE_TIMEOUT_S, maxIdleSockets: SESSION_MAX_IDLE_SOCKETS },
		});
	}
	// 没有 FetchSession 的运行时：退回普通 fetch + 显式 proxy。
	return {
		fetch: (url, init) => fetch(url, { ...init, proxy: proxy ?? false } as RequestInit),
		close: () => undefined,
	};
}

export interface TelegramClientOptions {
	/** Telegram API 根地址；路由梯子按它解析。 */
	baseUrl: string;
	getToken: () => string | undefined;
	/** 用户配置的代理（可以是逗号/空格分隔的多个候选）。 */
	getProxy?: () => string | undefined;
	env?: Record<string, string | undefined>;
	/** 测试钩子：注入睡眠函数。 */
	sleep?: (ms: number) => Promise<void>;
	/** 测试钩子：注入 fetch（绕过连接池）。 */
	fetchImpl?: RouteFetch;
	now?: () => number;
}

export class TelegramClient {
	private readonly baseUrl: string;
	private readonly getToken: () => string | undefined;
	private readonly getProxy?: () => string | undefined;
	private readonly env: Record<string, string | undefined>;
	private readonly sleepImpl: (ms: number) => Promise<void>;
	private readonly nowImpl: () => number;
	private readonly fetchImpl?: RouteFetch;

	private candidates: ProxyCandidate[] = [];
	private routeIndex = 0;
	// refreshLadder 首次运行前不算“已选路”，必须从梯子首选开始。
	private routeSelected = false;
	private sessions = new Map<string, BunFetchSessionLike>();
	private consecutiveRouteFailures = 0;
	private switches: RouteSwitch[] = [];
	private switchListeners: Array<(sw: RouteSwitch) => void> = [];

	constructor(options: TelegramClientOptions) {
		this.baseUrl = options.baseUrl;
		this.getToken = options.getToken;
		this.getProxy = options.getProxy;
		this.env = options.env ?? process.env;
		this.sleepImpl = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
		this.nowImpl = options.now ?? Date.now;
		this.fetchImpl = options.fetchImpl;
		this.refreshLadder();
		this.routeIndex = 0;
	}

	/** 当前生效的路由候选。 */
	get activeRoute(): ProxyCandidate {
		return this.candidates[this.routeIndex] ?? { source: "direct" };
	}

	// 配置/环境可能随时变化；梯子按“当前 URL 还在梯子上就留在原位”的规则跟着更新，
	// 新出现的首选不会打断正在使用的路由（改配置后想让首选立即生效可调 resetRoute）。
	private refreshLadder(): void {
		const previous = this.routeSelected ? this.activeRoute.url : undefined;
		this.candidates = resolveProxyCandidates(this.baseUrl, this.getProxy?.(), this.env);
		this.routeSelected = true;
		const index =
			previous === undefined
				? this.candidates.findIndex((candidate) => candidate.url === undefined)
				: this.candidates.findIndex((candidate) => candidate.url === previous);
		this.routeIndex = index >= 0 ? index : 0;
	}

	/** 用户改了代理配置后调用：回到梯子首选。 */
	resetRoute(): void {
		this.refreshLadder();
		this.routeIndex = 0;
		this.consecutiveRouteFailures = 0;
	}

	/** 状态条用：当前路由 + 最近一次切换的原因。 */
	proxyDescription(): string {
		this.refreshLadder();
		const route = this.activeRoute;
		const label = route.url ? `${route.url} (${route.source})` : `direct (${route.source})`;
		const last = this.switches[this.switches.length - 1];
		return last ? `${label} — switched from ${last.from.url ?? "direct"}: ${last.reason}` : label;
	}

	/** /telegram-status 用：完整的候选梯子。 */
	ladderDescription(): string {
		this.refreshLadder();
		return this.candidates.map((candidate) => (candidate.url ? `${candidate.url} (${candidate.source})` : "direct")).join(" → ");
	}

	/** /telegram-status 用：最近的切换记录。 */
	switchesDescription(): string[] {
		return this.switches.map(
			(sw) => `${new Date(sw.at).toLocaleTimeString()} ${sw.from.url ?? "direct"} → ${sw.to.url ?? "direct"} (${sw.reason})`,
		);
	}

	onSwitch(listener: (sw: RouteSwitch) => void): void {
		this.switchListeners.push(listener);
	}

	/** 断开轮询时释放连接池；下次请求会按需重建。 */
	close(): void {
		for (const session of this.sessions.values()) {
			try {
				session.close();
			} catch {
				// 忽略
			}
		}
		this.sessions.clear();
	}

	private sessionFor(proxy: string | undefined): RouteFetch {
		if (this.fetchImpl) return this.fetchImpl;
		const key = proxy ?? "direct";
		const cached = this.sessions.get(key);
		if (cached) return (url, init) => cached.fetch(url, init);
		const session = createRouteFetch(proxy);
		this.sessions.set(key, session);
		return (url, init) => session.fetch(url, init);
	}

	private async attemptOnce(url: string, init: RequestInit, callerSignal: AbortSignal | undefined, timeoutMs: number): Promise<Response> {
		// 断连信号只在关闭时触发，网络卡死时永远不触发；只传它等于没有截止时间，
		// 因此每次尝试都各自再带一个截止时间，黑洞连接挂不住轮询循环。
		const deadline = callerSignal ? AbortSignal.any([callerSignal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
		const fetch = this.sessionFor(this.activeRoute.url);
		return await fetch(url, { ...init, signal: deadline });
	}

	private onRouteSuccess(): void {
		this.consecutiveRouteFailures = 0;
	}

	private onRouteFailure(failure: TelegramFailure): void {
		if (failure.kind !== "network" && failure.kind !== "timeout") return;
		this.consecutiveRouteFailures++;
		// 只有真有备选时才切换；切换是失败驱动的，不是周期探测。
		if (this.candidates.length < 2) return;
		if (this.consecutiveRouteFailures < FAILOVER_THRESHOLD) return;
		const from = this.activeRoute;
		this.routeIndex = (this.routeIndex + 1) % this.candidates.length;
		this.consecutiveRouteFailures = 0;
		const reason = `${FAILOVER_THRESHOLD} consecutive connection failures: ${failure.message}`;
		const sw: RouteSwitch = { from, to: this.activeRoute, reason, at: this.nowImpl() };
		this.switches.push(sw);
		if (this.switches.length > FAILOVER_LOG_LIMIT) this.switches.splice(0, this.switches.length - FAILOVER_LOG_LIMIT);
		for (const listener of this.switchListeners) {
			try {
				listener(sw);
			} catch {
				// 监听器出错不影响连接层
			}
		}
	}

	// 重试执行一次请求。网络/超时/5xx 按指数退避重试；429 等服务器说的时长；
	// 409 与 4xx 参数错误立刻上抛。连接类失败在重试耗尽后计入路由故障（可触发切换）。
	private async execute(url: string, initFactory: () => RequestInit, options: TelegramCallOptions = {}): Promise<Response> {
		this.refreshLadder();
		const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
		const maxNetworkRetries = Math.max(
			0,
			Math.min(options.maxNetworkRetries ?? NETWORK_RETRY_DELAYS_MS.length, NETWORK_RETRY_DELAYS_MS.length),
		);
		let networkAttempt = 0;
		let rateLimitAttempt = 0;
		for (;;) {
			let response: Response;
			try {
				response = await this.attemptOnce(url, initFactory(), options.signal, timeoutMs);
			} catch (error) {
				const failure = classifyError(error, options.signal?.aborted ?? false);
				if (failure.kind === "aborted") throw new TelegramApiError(failure);
				if (networkAttempt >= maxNetworkRetries) {
					this.onRouteFailure(failure);
					throw new TelegramApiError(failure);
				}
				networkAttempt++;
				await this.sleepImpl(jitter(networkRetryDelayMs(networkAttempt)));
				continue;
			}
			if (response.ok) {
				this.onRouteSuccess();
				return response;
			}
			const text = await response.text();
			const failure = classifyResponse(response.status, text, response.headers.get("retry-after"));
			switch (failure.kind) {
				case "rate-limit": {
					// 被限流说明连接是健康的，不算路由故障。
					this.onRouteSuccess();
					const retryAfter = failure.retryAfter ?? RATE_LIMIT_RETRY_AFTER_DEFAULT_S;
					if (retryAfter > RATE_LIMIT_WAIT_CAP_S || rateLimitAttempt >= MAX_RATE_LIMIT_RETRIES) {
						throw new TelegramApiError(failure);
					}
					rateLimitAttempt++;
					// 尊重服务器给的值：这里不加抖动。
					await this.sleepImpl((retryAfter + RATE_LIMIT_SLACK_S) * 1000);
					continue;
				}
				case "conflict":
				case "api":
					this.onRouteSuccess();
					throw new TelegramApiError(failure);
				default: {
					// network / server：退避重试；其中 network（含代理网关错误页）计入路由故障。
					if (networkAttempt >= maxNetworkRetries) {
						this.onRouteFailure(failure);
						throw new TelegramApiError(failure);
					}
					networkAttempt++;
					await this.sleepImpl(jitter(networkRetryDelayMs(networkAttempt)));
					continue;
				}
			}
		}
	}

	/** 调一个 Telegram Bot API 方法（JSON 体）。 */
	async call<T>(method: string, body?: Record<string, unknown>, options: TelegramCallOptions = {}): Promise<T> {
		const token = options.token ?? this.getToken();
		if (!token) throw new TelegramApiError({ kind: "api", message: "Telegram bot token is not configured" });
		const url = `${this.baseUrl}/bot${token}/${method}`;
		const response = await this.execute(
			url,
			() => ({
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body ?? {}),
			}),
			options,
		);
		const envelope = (await response.json()) as { ok?: boolean; result?: T; description?: string };
		if (!envelope.ok || envelope.result === undefined) {
			throw new TelegramApiError({ kind: "api", message: envelope.description || `Telegram API ${method} failed` });
		}
		return envelope.result;
	}

	/** 用 multipart 上传一个文件调用 API。每次尝试重建 FormData。 */
	async callMultipart<T>(
		method: string,
		fields: Record<string, string>,
		fileField: string,
		filePath: string,
		fileName: string,
		options: TelegramCallOptions = {},
	): Promise<T> {
		const token = options.token ?? this.getToken();
		if (!token) throw new TelegramApiError({ kind: "api", message: "Telegram bot token is not configured" });
		const buffer = await readFile(filePath);
		const url = `${this.baseUrl}/bot${token}/${method}`;
		const response = await this.execute(
			url,
			() => {
				const form = new FormData();
				for (const [key, value] of Object.entries(fields)) form.set(key, value);
				form.set(fileField, new Blob([buffer]), fileName);
				return { method: "POST", body: form };
			},
			{
				signal: options.signal,
				timeoutMs: options.timeoutMs ?? TRANSFER_TIMEOUT_MS,
				maxNetworkRetries: options.maxNetworkRetries,
				token: options.token,
			},
		);
		const envelope = (await response.json()) as { ok?: boolean; result?: T; description?: string };
		if (!envelope.ok || envelope.result === undefined) {
			throw new TelegramApiError({ kind: "api", message: envelope.description || `Telegram API ${method} failed` });
		}
		return envelope.result;
	}

	/** 走当前路由下载二进制（Telegram 文件等），带同样的重试/切换语义。 */
	async fetchBinary(url: string, options: TelegramCallOptions = {}): Promise<Response> {
		return await this.execute(
			url,
			() => ({ method: "GET" }),
			{
				signal: options.signal,
				timeoutMs: options.timeoutMs ?? TRANSFER_TIMEOUT_MS,
				maxNetworkRetries: options.maxNetworkRetries,
				token: options.token,
			},
		);
	}
}
