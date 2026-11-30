// Proxy resolution for HTTPS targets (pure; no fetch, no config).
//
// Bun applies HTTP_PROXY to http:// targets only: https:// requests use HTTPS_PROXY / ALL_PROXY.
// NO_PROXY can opt a host out of both, which leaves the request going direct.

const HTTPS_PROXY_KEYS = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"] as const;

// curl accepts a bare "127.0.0.1:7890"; Bun's proxy option wants a scheme.
export function normalizeProxyUrl(value: string): string {
	const trimmed = value.trim();
	return /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

// NO_PROXY entries: "*", "host", ".suffix", "host:port" — comma or space separated.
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

/** Proxy the runtime will use for an https request to `host`, or undefined when it goes direct. */
export function resolveEnvProxy(host: string, env: Record<string, string | undefined> = process.env): string | undefined {
	if (hostBypassesProxy(host, env)) return undefined;
	for (const key of HTTPS_PROXY_KEYS) {
		const value = env[key]?.trim();
		if (value) return normalizeProxyUrl(value);
	}
	return undefined;
}

// A loopback target must never be tunnelled: a proxy on another machine cannot reach our 127.0.0.1,
// and a plain http proxy would see the API key in cleartext on the way.
export function isLoopbackUrl(url: string): boolean {
	try {
		const { hostname } = new URL(url);
		return hostname === "localhost" || hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(hostname);
	} catch {
		return false;
	}
}
