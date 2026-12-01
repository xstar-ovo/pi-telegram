import { readFile } from "node:fs/promises";
import { basename } from "node:path";

/** 任意 OpenAI 兼容的 `/audio/transcriptions` 端点（OpenAI、Groq、硅基流动、本地 faster-whisper 等）。 */
export interface AsrConfig {
	baseUrl: string;
	apiKey: string;
	model: string;
	/** ISO-639-1 语言提示，例如中文用 "zh"。留空 = 由模型自行判断。 */
	language?: string;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

function endpoint(baseUrl: string): string {
	const trimmed = baseUrl.replace(/\/+$/, "").replace(/\/audio\/transcriptions$/, "");
	return `${trimmed}/audio/transcriptions`;
}

export async function transcribeAudio(
	filePath: string,
	fileName: string,
	asr: AsrConfig,
	fetchImpl: FetchLike,
	signal?: AbortSignal,
): Promise<string> {
	const buffer = await readFile(filePath);
	const form = new FormData();
	// 保留扩展名：Whisper 靠它判断容器格式。
	form.set("file", new Blob([buffer]), basename(fileName));
	form.set("model", asr.model);
	form.set("response_format", "json");
	if (asr.language) form.set("language", asr.language);

	const response = await fetchImpl(endpoint(asr.baseUrl), {
		method: "POST",
		headers: { authorization: `Bearer ${asr.apiKey}` },
		body: form,
		signal,
	});
	const raw = await response.text();
	if (!response.ok) {
		throw new Error(`ASR request failed (${response.status}): ${raw.slice(0, 300)}`);
	}
	try {
		// OpenAI 直接返回 { text }，部分网关会包成 { result: { text } }。
		const parsed = JSON.parse(raw) as { text?: string; result?: { text?: string } };
		return (parsed.text ?? parsed.result?.text ?? raw).trim();
	} catch {
		return raw.trim();
	}
}
