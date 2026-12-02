import { expect, test } from "bun:test";
import { REQUEST_TIMEOUT_MS, TelegramApiError, TelegramClient, type TelegramFailureKind } from "./client.ts";

const BASE = "https://api.telegram.org";
const TOKEN = "T";

const jsonResponse = (status: number, body: unknown, headers?: Record<string, string>) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...(headers ?? {}) },
	});

const okEnvelope = (result: unknown = { id: 1 }) => jsonResponse(200, { ok: true, result });

const networkError = (code = "ECONNRESET") => Object.assign(new TypeError(`${code}`), { code });

interface Setup {
	fetch?: (url: string, init: RequestInit) => Promise<Response>;
	proxy?: string | (() => string | undefined);
	env?: Record<string, string | undefined>;
}

function makeClient(setup: Setup = {}) {
	const sleeps: number[] = [];
	const calls: Array<{ url: string; init: RequestInit }> = [];
	const proxyOpt = setup.proxy;
	const getProxy = (): string | undefined => (typeof proxyOpt === "function" ? proxyOpt() : proxyOpt);
	const client = new TelegramClient({
		baseUrl: BASE,
		getToken: () => TOKEN,
		getProxy,
		env: setup.env ?? {},
		sleep: (ms) => {
			sleeps.push(ms);
			return Promise.resolve();
		},
		fetchImpl: (url, init) => {
			calls.push({ url, init });
			return (setup.fetch ?? (() => Promise.resolve(okEnvelope())))(url, init);
		},
	});
	return { client, sleeps, calls };
}

const kindOf = (error: unknown): TelegramFailureKind => {
	expect(error).toBeInstanceOf(TelegramApiError);
	return (error as TelegramApiError).kind;
};

test("call() posts to bot<token>/<method> with a JSON body and unwraps result", async () => {
	const { client, calls } = makeClient();
	const result = await client.call<{ id: number }>("getMe", { foo: 1 });
	expect(result).toEqual({ id: 1 });
	expect(calls).toHaveLength(1);
	const first = calls[0]!;
	expect(first.url).toBe(`${BASE}/bot${TOKEN}/getMe`);
	expect(first.init.method).toBe("POST");
	expect(first.init.body).toBe(JSON.stringify({ foo: 1 }));
	// options.token 覆盖默认 token（telegram-setup 验证新 token 时用）
	await client.call("getMe", undefined, { token: "T2" });
	expect(calls[1]!.url).toBe(`${BASE}/botT2/getMe`);
});

test("network errors retry with exponential backoff plus ±25% jitter", async () => {
	const { client, sleeps } = makeClient({ fetch: () => Promise.reject(networkError()) });
	const kind = await client.call("getMe").then(
		() => "no-error" as const,
		(error) => kindOf(error),
	);
	expect(kind).toBe("network");
	expect(sleeps).toHaveLength(3);
	// NETWORK_RETRY_DELAYS_MS = [500, 1000, 2000]，抖动范围 ±25%
	expect(sleeps[0]).toBeGreaterThanOrEqual(375);
	expect(sleeps[0]).toBeLessThanOrEqual(625);
	expect(sleeps[1]).toBeGreaterThanOrEqual(750);
	expect(sleeps[1]).toBeLessThanOrEqual(1250);
	expect(sleeps[2]).toBeGreaterThanOrEqual(1500);
	expect(sleeps[2]).toBeLessThanOrEqual(2500);
});

test("429 waits exactly retry_after (+slack, no jitter) then succeeds", async () => {
	let n = 0;
	const { client, sleeps, calls } = makeClient({
		fetch: () => (n++ === 0 ? Promise.resolve(jsonResponse(429, { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 3 } })) : Promise.resolve(okEnvelope())),
	});
	await client.call("getMe");
	expect(calls).toHaveLength(2);
	expect(sleeps).toEqual([3250]);
});

test("429 without retry_after defaults to 5s", async () => {
	let n = 0;
	const { client, sleeps } = makeClient({
		fetch: () => (n++ === 0 ? Promise.resolve(jsonResponse(429, { ok: false, error_code: 429, description: "Too Many Requests" })) : Promise.resolve(okEnvelope())),
	});
	await client.call("getMe");
	expect(sleeps).toEqual([5250]);
});

test("429 retries at most twice, then throws rate-limit", async () => {
	const { client, sleeps } = makeClient({
		fetch: () => Promise.resolve(jsonResponse(429, { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 1 } })),
	});
	const kind = await client.call("getMe").then(
		() => "no-error" as const,
		(error) => kindOf(error),
	);
	expect(kind).toBe("rate-limit");
	// 首次 + 2 次重试 = 3 次尝试，等待 2 次
	expect(sleeps).toEqual([1250, 1250]);
});

test("429 with retry_after > 60s throws immediately", async () => {
	const { client, sleeps, calls } = makeClient({
		fetch: () => Promise.resolve(jsonResponse(429, { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 61 } })),
	});
	const kind = await client.call("getMe").then(
		() => "no-error" as const,
		(error) => kindOf(error),
	);
	expect(kind).toBe("rate-limit");
	expect(sleeps).toEqual([]);
	expect(calls).toHaveLength(1);
});

test("409 conflict and 400 api errors throw immediately without retry", async () => {
	const conflict = makeClient({
		fetch: () => Promise.resolve(jsonResponse(409, { ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request" })),
	});
	const conflictKind = await conflict.client.call("getUpdates").then(
		() => "no-error" as const,
		(error) => kindOf(error),
	);
	expect(conflictKind).toBe("conflict");
	expect(conflict.calls).toHaveLength(1);
	expect(conflict.sleeps).toEqual([]);

	const api = makeClient({
		fetch: () => Promise.resolve(jsonResponse(400, { ok: false, error_code: 400, description: "Bad Request: chat not found" })),
	});
	const apiKind = await api.client.call("sendMessage").then(
		() => "no-error" as const,
		(error) => kindOf(error),
	);
	expect(apiKind).toBe("api");
	expect(api.calls).toHaveLength(1);
	expect(api.sleeps).toEqual([]);
});

test("5xx server errors retry with backoff but never trigger route failover", async () => {
	const { client, sleeps } = makeClient({
		proxy: "a:1, b:2",
		fetch: () => Promise.resolve(jsonResponse(502, { ok: false, error_code: 502, description: "Bad Gateway" })),
	});
	const kind = await client.call("getMe").then(
		() => "no-error" as const,
		(error) => kindOf(error),
	);
	expect(kind).toBe("server");
	expect(sleeps).toHaveLength(3);
	expect(client.activeRoute.source).toBe("config[0]");
});

test("two consecutive call-level network failures switch to the next candidate", async () => {
	const { client } = makeClient({
		proxy: "a:1, b:2",
		fetch: () => Promise.reject(networkError()),
	});
	// maxNetworkRetries:0 → 每次调用一次尝试（长轮询语义）
	await expect(client.call("getMe", undefined, { maxNetworkRetries: 0 })).rejects.toBeInstanceOf(TelegramApiError);
	expect(client.activeRoute.source).toBe("config[0]"); // 第 1 次失败：不切
	await expect(client.call("getMe", undefined, { maxNetworkRetries: 0 })).rejects.toBeInstanceOf(TelegramApiError);
	expect(client.activeRoute.source).toBe("config[1]"); // 第 2 次失败：切到下一个
	const switches = client.switchesDescription();
	expect(switches).toHaveLength(1);
	expect(switches[0]).toContain("http://a:1 → http://b:2");
	expect(switches[0]).toContain("2 consecutive connection failures");
	// proxyDescription 说明最近一次切换原因
	expect(client.proxyDescription()).toContain("switched from http://a:1");
	// 再两次失败：从 config[1] 切到 direct
	await expect(client.call("getMe", undefined, { maxNetworkRetries: 0 })).rejects.toBeInstanceOf(TelegramApiError);
	expect(client.activeRoute.source).toBe("config[1]");
	await expect(client.call("getMe", undefined, { maxNetworkRetries: 0 })).rejects.toBeInstanceOf(TelegramApiError);
	expect(client.activeRoute.url).toBeUndefined();
	expect(client.switchesDescription()).toHaveLength(2);
});

test("single proxy ladder cycles proxy → direct → proxy, never gets stuck", async () => {
	const { client } = makeClient({
		proxy: "a:1",
		fetch: () => Promise.reject(networkError()),
	});
	// 梯子 = [http://a:1, direct]：两次调用级失败后切到直连
	await expect(client.call("getMe", undefined, { maxNetworkRetries: 0 })).rejects.toBeInstanceOf(TelegramApiError);
	expect(client.activeRoute.source).toBe("config[0]");
	await expect(client.call("getMe", undefined, { maxNetworkRetries: 0 })).rejects.toBeInstanceOf(TelegramApiError);
	expect(client.activeRoute.url).toBeUndefined();
	// 直连也连续失败两次 → 循环回代理（不会永久卡死在直连上）
	await expect(client.call("getMe", undefined, { maxNetworkRetries: 0 })).rejects.toBeInstanceOf(TelegramApiError);
	expect(client.activeRoute.url).toBeUndefined();
	await expect(client.call("getMe", undefined, { maxNetworkRetries: 0 })).rejects.toBeInstanceOf(TelegramApiError);
	expect(client.activeRoute.source).toBe("config[0]");
	expect(client.switchesDescription()).toHaveLength(2);
});

test("direct-only ladders never switch", async () => {
	const { client } = makeClient({
		fetch: () => Promise.reject(networkError()),
	});
	for (let i = 0; i < 4; i++) {
		await expect(client.call("getMe", undefined, { maxNetworkRetries: 0 })).rejects.toBeInstanceOf(TelegramApiError);
	}
	expect(client.activeRoute.source).toBe("direct");
	expect(client.switchesDescription()).toHaveLength(0);
});

test("caller abort is not retried and reports kind aborted", async () => {
	const controller = new AbortController();
	controller.abort();
	const { client, sleeps, calls } = makeClient({
		fetch: () => Promise.reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })),
	});
	const kind = await client.call("getMe", undefined, { signal: controller.signal }).then(
		() => "no-error" as const,
		(error) => kindOf(error),
	);
	expect(kind).toBe("aborted");
	expect(calls).toHaveLength(1);
	expect(sleeps).toEqual([]);
});

test("TimeoutError without caller abort is a retryable timeout", async () => {
	const { client, sleeps } = makeClient({
		fetch: () => Promise.reject(Object.assign(new Error("The operation was timed out"), { name: "TimeoutError" })),
	});
	const kind = await client.call("getMe", undefined, { maxNetworkRetries: 1 }).then(
		() => "no-error" as const,
		(error) => kindOf(error),
	);
	expect(kind).toBe("timeout");
	expect(sleeps).toHaveLength(1);
});

test("route stays sticky when the config ladder changes under it", async () => {
	let proxyConfig = "a:1, b:2";
	const { client } = makeClient({
		proxy: () => proxyConfig,
		fetch: () => Promise.reject(networkError()),
	});
	await expect(client.call("getMe", undefined, { maxNetworkRetries: 0 })).rejects.toBeInstanceOf(TelegramApiError);
	await expect(client.call("getMe", undefined, { maxNetworkRetries: 0 })).rejects.toBeInstanceOf(TelegramApiError);
	expect(client.activeRoute.url).toBe("http://b:2");
	// 配置变了但 b:2 还在梯子上 → 留在原位，不跳回首选
	proxyConfig = "b:2, c:3";
	await expect(client.call("getMe", undefined, { maxNetworkRetries: 0 })).rejects.toBeInstanceOf(TelegramApiError);
	expect(client.activeRoute.url).toBe("http://b:2");
	// resetRoute 显式回到首选
	client.resetRoute();
	expect(client.activeRoute.url).toBe("http://b:2"); // b:2 仍是新梯子的首选
	proxyConfig = "c:3, b:2";
	client.resetRoute();
	expect(client.activeRoute.url).toBe("http://c:3");
});

test("ladderDescription shows config → env → direct", () => {
	const { client } = makeClient({ proxy: "a:1", env: { HTTPS_PROXY: "env:9" } });
	expect(client.ladderDescription()).toBe("http://a:1 (config[0]) → http://env:9 (env) → direct");
});

test("missing token is an immediate api error", async () => {
	const client = new TelegramClient({
		baseUrl: BASE,
		getToken: () => undefined,
		env: {},
	});
	const kind = await client.call("getMe").then(
		() => "no-error" as const,
		(error) => kindOf(error),
	);
	expect(kind).toBe("api");
});

test("non-JSON 5xx responses are treated as proxy/gateway network failures", async () => {
	const { client } = makeClient({
		proxy: "a:1, b:2",
		fetch: () => Promise.resolve(new Response("<html>502 Bad Gateway</html>", { status: 502 })),
	});
	await expect(client.call("getMe", undefined, { maxNetworkRetries: 0 })).rejects.toBeInstanceOf(TelegramApiError);
	await expect(client.call("getMe", undefined, { maxNetworkRetries: 0 })).rejects.toBeInstanceOf(TelegramApiError);
	// 网络类失败 → 计入路由故障并切换
	expect(client.activeRoute.source).toBe("config[1]");
});

test("default timeout is REQUEST_TIMEOUT_MS", () => {
	expect(REQUEST_TIMEOUT_MS).toBe(30_000);
});
