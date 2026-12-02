import { expect, test } from "bun:test";
import {
	hostBypassesProxy,
	isLoopbackUrl,
	matchesNoProxy,
	normalizeProxyUrl,
	parseProxyList,
	resolveEnvProxy,
	resolveProxyCandidates,
	resolveProxyFor,
	withLoopbackNoProxy,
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
	expect(matchesNoProxy(HOST, "api.telegram.org:443", "443")).toBe(true);
	// Bun 对端口敏感：条目带端口时端口不同就不能绕过
	expect(matchesNoProxy(HOST, "api.telegram.org:9999", "443")).toBe(false);
	expect(matchesNoProxy(HOST, "api.telegram.org", "443")).toBe(true);
	expect(matchesNoProxy(HOST, "")).toBe(false);
	expect(hostBypassesProxy(HOST, env({}))).toBe(false);
});

test("matchesNoProxy keeps IPv6 entries intact", () => {
	expect(matchesNoProxy("[::1]", "::1")).toBe(true);
	expect(matchesNoProxy("[::1]", "[::1]")).toBe(true);
	expect(matchesNoProxy("[::1]", "[::1]:8000", "8000")).toBe(true);
	expect(matchesNoProxy("[::1]", "[::1]:8000", "8001")).toBe(false);
	expect(matchesNoProxy("[2001:db8::5]", "2001:db8::5")).toBe(true);
	expect(matchesNoProxy(HOST, "2001:db8::5")).toBe(false);
});

test("withLoopbackNoProxy keeps user entries, dedupes, never drops them", () => {
	expect(withLoopbackNoProxy({})).toBe("127.0.0.1,localhost,[::1]");
	expect(withLoopbackNoProxy({ NO_PROXY: "corp.example", no_proxy: "corp.example" })).toBe("corp.example,127.0.0.1,localhost,[::1]");
	expect(withLoopbackNoProxy({ NO_PROXY: "a, 127.0.0.1" })).toBe("a,127.0.0.1,localhost,[::1]");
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

test("resolveProxyFor: NO_PROXY wins over the configured proxy (Bun does the same)", () => {
	const url = "https://api.telegram.org";
	expect(resolveProxyFor(url, "127.0.0.1:20808", env({ NO_PROXY: "api.telegram.org" }))).toBeUndefined();
	expect(resolveProxyFor(url, "127.0.0.1:20808", env({ NO_PROXY: "*.telegram.org" }))).toBeUndefined();
	// 端口不匹配的条目不算绕过（Bun 也是这么判的）
	expect(resolveProxyFor(url, "127.0.0.1:20808", env({ NO_PROXY: "api.telegram.org:9999" }))).toBe("http://127.0.0.1:20808");
});

test("resolveProxyFor: socks5 is ignored, not handed to fetch", () => {
	const url = "https://api.telegram.org";
	// 显式传 socks5 给 Bun 会 UnsupportedProxyProtocol；它自己的隐式 ALL_PROXY 是照常直连
	expect(resolveProxyFor(url, "socks5://127.0.0.1:1080", env({}))).toBeUndefined();
	expect(resolveProxyFor(url, undefined, env({ ALL_PROXY: "socks5://127.0.0.1:1080" }))).toBeUndefined();
	expect(resolveProxyFor(url, undefined, env({ HTTPS_PROXY: "socks5h://127.0.0.1:1080" }))).toBeUndefined();
});

test("resolveProxyFor: http targets use HTTP_PROXY, not HTTPS_PROXY", () => {
	const lan = "http://192.168.1.5:8000/v1";
	expect(resolveProxyFor(lan, undefined, env({ HTTPS_PROXY: "env:1" }))).toBeUndefined();
	expect(resolveProxyFor(lan, undefined, env({ HTTP_PROXY: "http:1" }))).toBe("http://http:1");
	expect(resolveProxyFor(lan, undefined, env({ ALL_PROXY: "all:1" }))).toBe("http://all:1");
	expect(resolveProxyFor("https://api.telegram.org", undefined, env({ HTTP_PROXY: "http:1" }))).toBeUndefined();
});

test("matchesNoProxy understands *.suffix and host case", () => {
	expect(matchesNoProxy("API.Telegram.org", "api.telegram.org")).toBe(true);
	expect(matchesNoProxy("api.telegram.org", "*.telegram.org")).toBe(true);
	expect(matchesNoProxy("api.telegram.org", "*.org")).toBe(true);
	expect(matchesNoProxy("api.telegram.org", "*.example.com")).toBe(false);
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

test("parseProxyList splits on commas/spaces, normalizes, dedupes, drops socks", () => {
	expect(parseProxyList(undefined)).toEqual([]);
	expect(parseProxyList("")).toEqual([]);
	expect(parseProxyList("  ")).toEqual([]);
	expect(parseProxyList("http://a:1, http://b:2")).toEqual(["http://a:1", "http://b:2"]);
	expect(parseProxyList("a:1 b:2\ta:1")).toEqual(["http://a:1", "http://b:2"]);
	expect(parseProxyList("socks5://c:3, d:4")).toEqual(["http://d:4"]);
	expect(parseProxyList("http://a:1,, http://a:1")).toEqual(["http://a:1"]);
	expect(parseProxyList("HTTP://A:1")).toEqual(["HTTP://A:1"]);
});

test("resolveProxyCandidates: config ladder then env then direct, deduped", () => {
	const url = "https://api.telegram.org";
	expect(resolveProxyCandidates(url, "a:1, b:2", env({ HTTPS_PROXY: "env:9" }))).toEqual([
		{ url: "http://a:1", source: "config[0]" },
		{ url: "http://b:2", source: "config[1]" },
		{ url: "http://env:9", source: "env" },
		{ source: "direct" },
	]);
	// env 代理与配置重复时不再排进梯子
	expect(resolveProxyCandidates(url, "env:9", env({ HTTPS_PROXY: "env:9" }))).toEqual([
		{ url: "http://env:9", source: "config[0]" },
		{ source: "direct" },
	]);
	// 无配置时 env → direct
	expect(resolveProxyCandidates(url, undefined, env({ HTTPS_PROXY: "env:9" }))).toEqual([
		{ url: "http://env:9", source: "env" },
		{ source: "direct" },
	]);
	// 什么都没有就只剩直连
	expect(resolveProxyCandidates(url, undefined, env({}))).toEqual([{ source: "direct" }]);
});

test("resolveProxyCandidates: NO_PROXY and loopback collapse to direct", () => {
	expect(resolveProxyCandidates("https://api.telegram.org", "a:1", env({ NO_PROXY: "api.telegram.org" }))).toEqual([
		{ source: "direct" },
	]);
	expect(resolveProxyCandidates("http://127.0.0.1:8000/v1", "a:1", env({}))).toEqual([{ source: "direct" }]);
	expect(resolveProxyCandidates("not a url", "a:1", env({}))).toEqual([{ source: "direct" }]);
});

test("resolveProxyCandidates: http targets pick HTTP_PROXY branch", () => {
	expect(resolveProxyCandidates("http://example.com", undefined, env({ HTTP_PROXY: "h:1", HTTPS_PROXY: "s:1" }))).toEqual([
		{ url: "http://h:1", source: "env" },
		{ source: "direct" },
	]);
});
