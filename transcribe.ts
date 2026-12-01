import { readFile } from "node:fs/promises";
import { basename } from "node:path";

/** Any OpenAI-compatible `/audio/transcriptions` endpoint (OpenAI, Groq, SiliconFlow, local faster-whisper...). */
export interface AsrConfig {
	baseUrl: string;
	apiKey: string;
	model: string;
	/** ISO-639-1 hint, e.g. "zh" for Mandarin. Empty = let the model detect. */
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
	// Keep the extension: Whisper sniffs the container from it.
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
		// OpenAI returns { text }, some gateways wrap it in { result: { text } }.
		const parsed = JSON.parse(raw) as { text?: string; result?: { text?: string } };
		return (parsed.text ?? parsed.result?.text ?? raw).trim();
	} catch {
		return raw.trim();
	}
}
