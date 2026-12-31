import { resolveKanbanProviderAccess } from "../model-provider-access/kanban-model-provider-settings";
import { startRequest } from "../provider-sync/usage";

export const model = "gpt-transcribe";
export const estimatedUsd = (seconds: number) => (seconds * 0.0045) / 60;

export type Recognition =
	| { ok: true; text: string }
	| { ok: false; reason: "configuration" | "denied" | "limited" | "network" | "provider" | "empty"; status?: number };

export async function transcribeOpenAi(audio: Blob, keywords: readonly string[], seconds = 0): Promise<Recognition> {
	const access = await resolveKanbanProviderAccess("openai", process.env, model).catch(() => null);
	if (
		!access ||
		access.profile.providerProtocol !== "openai_compatible" ||
		(access.profile.adapterId && access.profile.adapterId !== "openai") ||
		access.profile.baseUrl?.replace(/\/+$/u, "") !== "https://api.openai.com/v1"
	)
		return { ok: false, reason: "configuration" };
	const body = new FormData();
	body.set("file", audio, "speech.wav");
	body.set("model", model);
	for (const keyword of keywords) body.append("keywords[]", keyword);
	body.append("languages[]", "zh");
	body.append("languages[]", "en");
	const finish =
		access.profile.credentialSource === "system_credential_store"
			? startRequest(access.profile.modelProviderId, access.apiKey, "recognition", seconds)
			: undefined;
	let success = false;
	try {
		const response = await fetch("https://api.openai.com/v1/audio/transcriptions", {
			method: "POST",
			redirect: "error",
			headers: { Authorization: `Bearer ${access.apiKey}` },
			body,
			signal: AbortSignal.timeout(240_000),
		});
		if (!response.ok) {
			const status = response.status;
			await response.body?.cancel();
			return {
				ok: false,
				status,
				reason: status === 401 || status === 403 ? "denied" : status === 429 ? "limited" : "provider",
			};
		}
		const result: unknown = await response.json();
		if (!result || typeof result !== "object" || !("text" in result) || typeof result.text !== "string")
			return { ok: false, reason: "provider" };
		const text = result.text.trim();
		success = !!text;
		return text ? { ok: true, text } : { ok: false, reason: "empty" };
	} catch {
		return { ok: false, reason: "network" };
	} finally {
		finish?.(success);
	}
}
