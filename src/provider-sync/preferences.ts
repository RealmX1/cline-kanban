import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { KanbanModelProviderProfile } from "../core/notification-intelligence-settings-contract";
import { getRuntimeHomePath } from "../state/runtime-home-path";

export const modelOverrides = z.record(z.string().regex(/^[a-z0-9-]{1,80}$/u), z.string().trim().min(1).max(200));
export function devicePath() {
	return join(process.env.KANBAN_NOTIFICATION_ARCHIVE_TEST_ROOT ?? getRuntimeHomePath(), "provider-sync.json");
}

// 请求路径只需要本机偏好，不解密同步数据，也不依赖中转机可用。
export async function withLocalModel(provider: string, model?: string | null) {
	try {
		const data = JSON.parse(await readFile(devicePath(), "utf8"));
		if (data.version === 1 && Object.hasOwn(data.models, provider))
			return modelOverrides.parse(data.models)[provider];
	} catch {
		// 同步状态错误由设置页报告。没有可读的覆盖时仍使用原配置。
	}
	return model;
}

export function portable(url?: string) {
	if (!url) return true;
	const parsed = URL.parse(url);
	return Boolean(
		parsed &&
			parsed.protocol === "https:" &&
			!parsed.username &&
			!parsed.password &&
			!parsed.search &&
			!parsed.hash &&
			!/^(localhost|127\..+|\[::1\])\.?$/iu.test(parsed.hostname),
	);
}

export function shareable(profile: KanbanModelProviderProfile) {
	return profile.credentialSource === "system_credential_store" && portable(profile.baseUrl);
}
