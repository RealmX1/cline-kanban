import { z } from "zod";
import type { Recognition } from "./openai";

// OpenVoice 的独立 MLX worker 只在看板主机回环地址接收音频。不要复用云端凭据或跟随重定向。
const endpoint = "http://127.0.0.1:8100/v1";
const models = z.object({ data: z.array(z.object({ id: z.string().min(1).max(160) })).length(1) });

export async function localVoiceModel() {
	try {
		const response = await fetch(`${endpoint}/models`, { redirect: "error", signal: AbortSignal.timeout(2500) });
		if (!response.ok) {
			await response.body?.cancel();
			return null;
		}
		return models.parse(await response.json()).data[0]?.id ?? null;
	} catch {
		return null;
	}
}

export async function transcribeLocal(audio: Blob, keywords: readonly string[], model: string): Promise<Recognition> {
	const body = new FormData();
	body.set("file", audio, "speech.wav");
	body.set("model", model);
	// 不指定单一 language，让 Qwen3-ASR 自动处理混说。
	body.set("prompt", keywords.join("、"));
	try {
		const response = await fetch(`${endpoint}/audio/transcriptions`, {
			method: "POST",
			body,
			redirect: "error",
			signal: AbortSignal.timeout(240000),
		});
		if (!response.ok) {
			await response.body?.cancel();
			return { ok: false, reason: "provider" };
		}
		const result = z.object({ text: z.string() }).safeParse(await response.json());
		if (!result.success) return { ok: false, reason: "provider" };
		const text = result.data.text.trim();
		return text ? { ok: true, text } : { ok: false, reason: "empty" };
	} catch {
		return { ok: false, reason: "network" };
	}
}
