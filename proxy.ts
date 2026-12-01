// HTTPS 目标的代理解析（纯函数；不涉及 fetch 与配置）。
//
// Bun 只把 HTTP_PROXY 应用于 http:// 目标：https:// 请求走 HTTPS_PROXY / ALL_PROXY。
// NO_PROXY 可以让某个主机同时绕开这两者，此时请求直连。

const HTTPS_PROXY_KEYS = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"] as const;
const HTTP_PROXY_KEYS = ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"] as const;

// Bun 只支持 http(s) 代理：socks5 会以 UnsupportedProxyProtocol 让每个请求都失败，
// 而它自己的隐式 ALL_PROXY=socks5 是静默忽略、照常直连。这里对齐成“忽略”，别把桥接打死。
const httpProxy = (value: string | undefined): string | undefined =>
	value && /^https?:\/\//i.test(value) ? value : undefined;

// 回环地址必须直连，否则本地 ASR 的明文 Bearer key 会跟着请求进代理。
// Windows 上 NO_PROXY 与小写 no_proxy 是同一个变量，所以两边都得写，且不能 delete（delete 会连整条规则一起删掉）。
const LOOPBACK_NO_PROXY = ["127.0.0.1", "localhost", "[::1]"];

/** 把回环地址并进 NO_PROXY（保留用户原有条目，去重）。 */
export function withLoopbackNoProxy(env: Record<string, string | undefined>): string {
	const entries = [env.NO_PROXY, env.no_proxy].flatMap((value) => value?.split(/[,\s]+/) ?? []);
	return [...new Set([...entries, ...LOOPBACK_NO_PROXY])].filter(Boolean).join(",");
}

// curl 接受裸的 "127.0.0.1:7890"；Bun 的 proxy 选项要求带协议。
export function normalizeProxyUrl(value: string): string {
	const trimmed = value.trim();
	return /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

// NO_PROXY 条目："*"、"host"、".suffix"、"*.suffix"、"host:port"、IPv6，用逗号或空格分隔。
// Bun 自己认 `*.suffix`，且对端口敏感（`host:9999` 只绕过 9999 端口），这里必须同样处理，
// 否则状态条会显示“直连”而实际请求仍过代理。
const bareHost = (value: string): string => value.replace(/^\[|\]$/g, "");

export function matchesNoProxy(host: string, entry: string, port = ""): boolean {
	const pattern = entry.trim().toLowerCase().replace(/^\*\./, ".");
	if (!pattern) return false;
	if (pattern === "*") return true;
	// 只有 `host:port` / `[v6]:port` 才剥端口：裸的 `::1` 不能被当成端口写法。
	const ported = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(pattern);
	if (ported?.[2] && ported[2] !== port) return false;
	const named = bareHost(ported?.[1] ?? pattern);
	const target = bareHost(host.toLowerCase());
	if (named === target) return true;
	return target.endsWith(named.startsWith(".") ? named : `.${named}`);
}

export function hostBypassesProxy(host: string, env: Record<string, string | undefined>, port = ""): boolean {
	const noProxy = env.NO_PROXY ?? env.no_proxy;
	if (!noProxy) return false;
	return noProxy
		.split(/[,\s]+/)
		.filter(Boolean)
		.some((entry) => matchesNoProxy(host, entry, port));
}

/** 运行时对 `host` 的请求会使用的代理；直连时返回 undefined。 */
export function resolveEnvProxy(
	host: string,
	env: Record<string, string | undefined> = process.env,
	keys: readonly string[] = HTTPS_PROXY_KEYS,
): string | undefined {
	if (hostBypassesProxy(host, env)) return undefined;
	for (const key of keys) {
		const value = env[key]?.trim();
		if (value) return normalizeProxyUrl(value);
	}
	return undefined;
}

// 回环目标绝不能走隧道：别处的代理够不到我们的 127.0.0.1，
// 而明文 http 代理还会在路上暴露 API key。
export function isLoopbackUrl(url: string): boolean {
	try {
		const { hostname } = new URL(url);
		return hostname === "localhost" || hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(hostname);
	} catch {
		return false;
	}
}

/** 实际使用的代理：NO_PROXY > 显式配置 > 环境变量 > 直连；回环地址永远直连。不做任何探测。 */
export function resolveProxyFor(
	url: string,
	configured: string | undefined,
	env: Record<string, string | undefined> = process.env,
): string | undefined {
	if (isLoopbackUrl(url)) return undefined;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return undefined;
	}
	// Bun 对显式 `proxy` 参数也执行自己的 NO_PROXY 判断，所以这里必须让 NO_PROXY 赢，
	// 否则状态条会显示“在用代理”而实际请求已直连。
	const port = parsed.port || (parsed.protocol === "http:" ? "80" : "443");
	if (hostBypassesProxy(parsed.hostname, env, port)) return undefined;
	const explicit = configured?.trim();
	if (explicit) return httpProxy(normalizeProxyUrl(explicit));
	// 与 Bun 的隐式行为对齐：http:// 目标只认 HTTP_PROXY 系列。
	return httpProxy(resolveEnvProxy(parsed.hostname, env, parsed.protocol === "http:" ? HTTP_PROXY_KEYS : HTTPS_PROXY_KEYS));
}
