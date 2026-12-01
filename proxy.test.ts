import { expect, test } from "bun:test";
import {
	hostBypassesProxy,
	isLoopbackUrl,
	matchesNoProxy,
	normalizeProxyUrl,
	resolveEnvProxy,
	resolveProxyFor,
} from "./proxy.ts";

const HOST = "api.telegram.org";
const env = (vars: Record<string, string | undefined>) => vars;

test("https ignores HTTP_PROXY", () => {
	expect(resolveEnvProxy(HOST, env({ HTTP_PROXY: "127.0.0.1:7890" }))).toBeUndefined();
	expect(resolveEnvProxy(HOST, env({ http_proxy: "127.0.0.1:7890" }))).toBeUndefined();
});

test("HTTPS_PROXY / ALL_PROXY are honored and normalized", () => {
	expect(resolveEnvProxy(HOST, env({ HTTPS_PROXY: "127.0.0.1:7890" }))).toBe("http://127.0.0.1:7890");
	expect(resolveEnvProxy(HOST, env({ https_proxy: "http://p:1" }))).toBe("http://p:1");
	expect(resolveEnvProxy(HOST, env({ ALL_PROXY: "socks5://127.0.0.1:1080" }))).toBe("socks5://127.0.0.1:1080");
	// HTTPS_PROXY 优先于 ALL_PROXY
	expect(resolveEnvProxy(HOST, env({ HTTPS_PROXY: "a:1", ALL_PROXY: "b:2" }))).toBe("http://a:1");
});

test("NO_PROXY opts the host out", () => {
	const proxy = { HTTPS_PROXY: "127.0.0.1:7890" };
	expect(resolveEnvProxy(HOST, env({ ...proxy, NO_PROXY: HOST }))).toBeUndefined();
	expect(resolveEnvProxy(HOST, env({ ...proxy, NO_PROXY: "*" }))).toBeUndefined();
	expect(resolveEnvProxy(HOST, env({ ...proxy, NO_PROXY: ".telegram.org" }))).toBeUndefined();
	expect(resolveEnvProxy(HOST, env({ ...proxy, NO_PROXY: "telegram.org" }))).toBeUndefined();
	expect(resolveEnvProxy(HOST, env({ ...proxy, no_proxy: "localhost, api.telegram.org" }))).toBeUndefined();
	// 不相关的条目不会影响代理
	expect(resolveEnvProxy(HOST, env({ ...proxy, NO_PROXY: "localhost,127.0.0.1" }))).toBe("http://127.0.0.1:7890");
	// 后缀必须在标签边界上匹配
	expect(resolveEnvProxy(HOST, env({ ...proxy, NO_PROXY: "elegram.org" }))).toBe("http://127.0.0.1:7890");
});

test("matchesNoProxy handles ports and empty entries", () => {
	expect(matchesNoProxy(HOST, "api.telegram.org:443")).toBe(true);
	expect(matchesNoProxy(HOST, "")).toBe(false);
	expect(hostBypassesProxy(HOST, env({}))).toBe(false);
});

test("normalizeProxyUrl keeps existing schemes", () => {
	expect(normalizeProxyUrl(" http://a:1 ")).toBe("http://a:1");
	expect(normalizeProxyUrl("socks5h://a:1")).toBe("socks5h://a:1");
	expect(normalizeProxyUrl("a:1")).toBe("http://a:1");
});

test("resolveProxyFor: config > env > direct, loopback always direct", () => {
	const proxyEnv = env({ HTTPS_PROXY: "env:1" });
	const url = "https://api.telegram.org";
	expect(resolveProxyFor(url, "127.0.0.1:20808", proxyEnv)).toBe("http://127.0.0.1:20808");
	expect(resolveProxyFor(url, "  ", proxyEnv)).toBe("http://env:1");
	expect(resolveProxyFor(url, undefined, env({}))).toBeUndefined();
	// 配置或环境代理都不影响本机目标
	expect(resolveProxyFor("http://127.0.0.1:8000/v1", "127.0.0.1:20808", proxyEnv)).toBeUndefined();
	expect(resolveProxyFor("http://localhost:8000/v1", undefined, proxyEnv)).toBeUndefined();
	// NO_PROXY 仍然对 Telegram 生效
	expect(resolveProxyFor(url, undefined, env({ HTTPS_PROXY: "env:1", NO_PROXY: "api.telegram.org" }))).toBeUndefined();
});

test("isLoopbackUrl catches local targets only", () => {
	expect(isLoopbackUrl("http://127.0.0.1:8000/v1/audio/transcriptions")).toBe(true);
	expect(isLoopbackUrl("http://127.9.9.9:1/")).toBe(true);
	expect(isLoopbackUrl("http://localhost:8000/v1")).toBe(true);
	expect(isLoopbackUrl("http://[::1]:8000/v1")).toBe(true);
	expect(isLoopbackUrl("https://api.groq.com/openai/v1")).toBe(false);
	expect(isLoopbackUrl("http://localhost.evil.com/")).toBe(false);
	expect(isLoopbackUrl("http://127.0.0.1.nip.io/")).toBe(false);
	expect(isLoopbackUrl("not a url")).toBe(false);
});
