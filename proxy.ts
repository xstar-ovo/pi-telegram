// HTTPS 目标的代理解析（纯函数；不涉及 fetch 与配置）。
//
// Bun 只把 HTTP_PROXY 应用于 http:// 目标：https:// 请求走 HTTPS_PROXY / ALL_PROXY。
// NO_PROXY 可以让某个主机同时绕开这两者，此时请求直连。

const HTTPS_PROXY_KEYS = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"] as const;

// curl 接受裸的 "127.0.0.1:7890"；Bun 的 proxy 选项要求带协议。
export function normalizeProxyUrl(value: string): string {
	const trimmed = value.trim();
	return /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

// NO_PROXY 条目："*"、"host"、".suffix"、"host:port"，用逗号或空格分隔。
export function matchesNoProxy(host: string, entry: string): boolean {
	const pattern = entry.toLowerCase().replace(/:\d+$/, "");
	if (!pattern) return false;
	if (pattern === "*") return true;
	if (pattern === host) return true;
	return host.endsWith(pattern.startsWith(".") ? pattern : `.${pattern}`);
}

export function hostBypassesProxy(host: string, env: Record<string, string | undefined>): boolean {
	const noProxy = env.NO_PROXY ?? env.no_proxy;
	if (!noProxy) return false;
	const target = host.toLowerCase();
	return noProxy
		.split(/[,\s]+/)
		.filter(Boolean)
		.some((entry) => matchesNoProxy(target, entry));
}

/** 运行时对 `host` 的 https 请求会使用的代理；直连时返回 undefined。 */
export function resolveEnvProxy(host: string, env: Record<string, string | undefined> = process.env): string | undefined {
	if (hostBypassesProxy(host, env)) return undefined;
	for (const key of HTTPS_PROXY_KEYS) {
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

/** 实际使用的代理：显式配置 > 环境变量 > 直连；回环地址永远直连。不做任何探测。 */
export function resolveProxyFor(
	url: string,
	configured: string | undefined,
	env: Record<string, string | undefined> = process.env,
): string | undefined {
	if (isLoopbackUrl(url)) return undefined;
	const explicit = configured?.trim();
	if (explicit) return normalizeProxyUrl(explicit);
	try {
		return resolveEnvProxy(new URL(url).hostname, env);
	} catch {
		return undefined;
	}
}
