import { expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { transcribeAudio, type AsrConfig } from "./transcribe.ts";

const asr: AsrConfig = { baseUrl: "http://asr.local/v1", apiKey: "k", model: "whisper", language: "zh" };

async function sampleFile(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "asr-test-"));
	const path = join(dir, "voice.ogg");
	await writeFile(path, Buffer.from("fake-opus"));
	return path;
}

test("posts multipart to the endpoint and reads text", async () => {
	const path = await sampleFile();
	let seen: { url: string; auth: string | null; signal?: AbortSignal } | undefined;
	const signal = AbortSignal.timeout(5000);
	const text = await transcribeAudio(path, "voice.ogg", asr, async (url, init) => {
		seen = {
			url,
			auth: (init?.headers as Record<string, string>).authorization,
			signal: init?.signal as AbortSignal,
		};
		return new Response(JSON.stringify({ text: " 你好 " }));
	}, signal);
	expect(text).toBe("你好");
	expect(seen?.url).toBe("http://asr.local/v1/audio/transcriptions");
	expect(seen?.auth).toBe("Bearer k");
	expect(seen?.signal).toBe(signal);
});

test("a hung ASR server is cut off by the abort signal", async () => {
	const path = await sampleFile();
	// Never answers: the old code had no signal and blocked the poll loop forever.
	const server = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
	try {
		const started = Date.now();
		await expect(
			transcribeAudio(path, "voice.ogg", { ...asr, baseUrl: `http://127.0.0.1:${server.port}/v1` }, fetch, AbortSignal.timeout(150)),
		).rejects.toThrow();
		expect(Date.now() - started).toBeLessThan(3000);
	} finally {
		server.stop(true);
	}
});
