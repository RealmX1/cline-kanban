import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { auxiliaryAiPurposeSchema, auxiliaryAiRouteSchema } from "../core/auxiliary-ai-settings-contract";
import {
	kanbanModelProviderProfileSchema,
	kanbanModelPurposeBindingSchema,
} from "../core/notification-intelligence-settings-contract";
import { lockedFileSystem } from "../fs/locked-file-system";
import {
	credentialEntry,
	effectiveAuxiliaryAiSettings,
	readPersistedSettings,
	settingsPath,
} from "../model-provider-access/kanban-model-provider-settings";
import { getModelProviderApiKeyEnvironmentVariableName } from "../model-provider-access/model-provider-credentials-from-environment";
import { edit, type LocalItem, receive } from "./merge";
import { portable, shareable } from "./preferences";

const providerId = kanbanModelProviderProfileSchema.shape.modelProviderId;
const connection = kanbanModelProviderProfileSchema.omit({ defaultModelId: true, credentialSource: true }).strict();
const valueSchema = z.discriminatedUnion("kind", [
	z.strictObject({
		kind: z.literal("connection"),
		profile: connection.refine((p) => portable(p.baseUrl)),
		key: z.string().min(1).max(8192).nullable(),
	}),
	z.strictObject({ kind: z.literal("model"), provider: providerId, model: z.string().max(200).nullable() }),
	z.strictObject({
		kind: z.literal("route"),
		purpose: z.union([z.literal("shared"), auxiliaryAiPurposeSchema]),
		route: auxiliaryAiRouteSchema.nullable(),
	}),
	z.strictObject({
		kind: z.literal("speech"),
		provider: z.enum(["deepinfra", "alibaba"]),
		binding: kanbanModelPurposeBindingSchema,
	}),
]);
type Value = z.infer<typeof valueSchema>;
export const itemSchema = z.strictObject({
	id: z.uuid(),
	accepted: z.uuid().optional(),
	pending: z.boolean(),
	value: valueSchema.refine((v) => v.kind !== "route" || v.purpose !== "shared" || v.route !== null),
});
export const localItems = z.array(itemSchema.extend({ conflict: itemSchema.optional() }));
type Settings = Awaited<ReturnType<typeof readPersistedSettings>>;
type Cell = LocalItem<Value>;

export function field(v: Value) {
	switch (v.kind) {
		case "connection":
			return `connection/${v.profile.modelProviderId}`;
		case "model":
			return `model/${v.provider}`;
		case "speech":
			return "speech";
		case "route":
			return `route/${v.purpose}`;
	}
}
function relevant(v: Value, allowed: (id: string) => boolean) {
	switch (v.kind) {
		case "connection":
			return allowed(v.profile.modelProviderId);
		case "model":
			return allowed(v.provider);
		case "speech":
			return !v.binding || allowed(v.binding.modelProviderId);
		case "route":
			return [v.route?.preferred, v.route?.fallback].every((b) => !b || allowed(b.modelProviderId));
	}
}

// 从磁盘档案白名单投影，绝不经由会读取环境变量的凭据回退路径。
async function project(settings: Settings, excluded: string[]) {
	const values = new Map<string, Value>();
	const blocked = new Set<string>();
	const allowed = (id: string) => {
		const p = settings.profiles.find((entry) => entry.modelProviderId === id);
		return (
			!excluded.includes(id) &&
			(p ? shareable(p) : !Object.hasOwn(process.env, getModelProviderApiKeyEnvironmentVariableName(id)))
		);
	};
	function add(value: Value) {
		if (relevant(value, allowed)) values.set(field(value), value);
		else blocked.add(field(value));
	}
	for (const p of settings.profiles) {
		if (!allowed(p.modelProviderId)) continue;
		const key = p.credentialReference ? await credentialEntry(p.credentialReference).getPassword() : null;
		if (p.credentialReference && !key) throw new Error("无法读取已保存凭据");
		const { defaultModelId, credentialSource: _, ...profile } = kanbanModelProviderProfileSchema.parse(p);
		add({ kind: "connection", profile, key: key ?? null });
		add({ kind: "model", provider: p.modelProviderId, model: defaultModelId ?? null });
	}
	const ai = effectiveAuxiliaryAiSettings(settings);
	if (ai.sharedRoute.preferred || ai.sharedRoute.fallback || settings.sharedPreferredCleared)
		add({ kind: "route", purpose: "shared", route: ai.sharedRoute });
	for (const purpose of auxiliaryAiPurposeSchema.options) {
		const route = ai.purposeRoutes[purpose];
		if (route !== undefined) add({ kind: "route", purpose, route });
	}
	const { speechProvider, notificationSpeechBinding } = settings.settings;
	if (speechProvider !== "browser")
		add({ kind: "speech", provider: speechProvider, binding: notificationSpeechBinding });
	return { values, allowed, blocked };
}

// 导入恢复不依赖本机音色、提示词等无关偏好。
export function projectionRevision(settings: Settings, excluded: string[]) {
	const ai = effectiveAuxiliaryAiSettings(settings);
	const included = settings.profiles.filter((p) => !excluded.includes(p.modelProviderId) && shareable(p));
	return createHash("sha256")
		.update(
			JSON.stringify([
				included.map((p) => [kanbanModelProviderProfileSchema.parse(p), p.credentialReference]),
				ai.sharedRoute,
				ai.purposeRoutes,
				settings.settings.notificationSpeechBinding,
			]),
		)
		.digest("hex");
}
async function apply(settings: Settings, changes: Value[], stage: (settings: Settings) => Promise<void>) {
	let committing = false;
	const added: string[] = [],
		retired: string[] = [];
	async function discard(ids: string[]) {
		for (const id of ids)
			await credentialEntry(id)
				.deletePassword()
				.catch(() => undefined);
	}
	try {
		// 先准备所有凭据，任何失败都不动旧引用。
		for (const v of changes) {
			if (v.kind !== "connection") continue;
			const old = settings.profiles.find((p) => p.modelProviderId === v.profile.modelProviderId);
			const reference = v.key ? randomUUID() : undefined;
			if (reference && v.key) {
				await credentialEntry(reference).setPassword(v.key);
				added.push(reference);
				if ((await credentialEntry(reference).getPassword()) !== v.key) throw new Error("钥匙串写入未确认");
			}
			if (old?.credentialReference) retired.push(old.credentialReference);
			settings.profiles = settings.profiles.filter((p) => p !== old);
			settings.profiles.push({
				...v.profile,
				credentialSource: "system_credential_store",
				defaultModelId: old?.defaultModelId,
				credentialReference: reference,
				credentialUpdatedAt: reference ? new Date().toISOString() : undefined,
			});
		}
		for (const v of changes) {
			if (v.kind === "model") {
				const profile = settings.profiles.find((p) => p.modelProviderId === v.provider);
				if (profile) profile.defaultModelId = v.model ?? undefined;
			} else if (v.kind === "route") {
				settings.auxiliaryAi ??= effectiveAuxiliaryAiSettings(settings);
				const ai = settings.auxiliaryAi;
				if (v.purpose === "shared") {
					if (!v.route) throw new Error("无效默认路由");
					ai.sharedRoute = v.route;
					settings.sharedAiRouteChosen = true;
					settings.sharedPreferredCleared = !v.route.preferred;
					settings.taskAssistanceRoutingSettings = {
						preferredModelProviderId: v.route.preferred?.modelProviderId ?? null,
						fallbackModelProviderId: v.route.fallback?.modelProviderId ?? null,
					};
				} else ai.purposeRoutes[v.purpose] = v.route;
			} else if (v.kind === "speech") {
				if (settings.settings.speechProvider !== "browser") settings.settings.speechProvider = v.provider;
				settings.settings.notificationSpeechBinding = v.binding;
			}
		}
		await stage(settings);
		committing = true;
		await lockedFileSystem.writeJsonFileAtomic(settingsPath(), settings, {
			lock: null,
			durable: true,
			fileMode: 0o600,
		});
	} catch (error) {
		if (!committing) await discard(added); // rename 后目录刷盘也可能报错，不回收可能已生效的引用。
		throw error;
	}
	await discard(retired);
}

/** 在设置锁内重读本机更改后才归并。缺项不等于删除，只有显式空值参与删除合并。 */
export async function reconcile(
	items: Cell[],
	remote: z.infer<typeof itemSchema>[],
	excluded: string[],
	resolve?: (items: Map<string, Cell>) => void,
	stage?: (revision: string, items: Cell[]) => Promise<void>,
) {
	return lockedFileSystem.withLock({ path: settingsPath() }, async () => {
		const settings = await readPersistedSettings();
		const { values, allowed, blocked } = await project(settings, excluded);
		const cells = new Map(items.map((item) => [field(item.value), item]));
		for (const [name, value] of values) {
			const cell = cells.get(name);
			if (!isDeepStrictEqual(cell?.value, value)) cells.set(name, edit(cell, value));
		}
		for (const item of remote) {
			const name = field(item.value);
			if (blocked.has(name) || !relevant(item.value, allowed)) continue;
			const current = cells.get(name);
			if (current && !relevant(current.value, allowed)) continue;
			cells.set(name, receive(current, item));
		}
		resolve?.(cells);
		const result = [...cells.values()].filter(
			(item) => !blocked.has(field(item.value)) && relevant(item.value, allowed),
		);
		const changes = result
			.filter(
				(item) =>
					(item.value.kind !== "speech" ||
						settings.settings.speechProvider !== "browser" ||
						!isDeepStrictEqual(item.value.binding, settings.settings.notificationSpeechBinding)) &&
					!isDeepStrictEqual(values.get(field(item.value)), item.value),
			)
			.map((item) => item.value);
		if (changes.length)
			await apply(settings, changes, async (next) => stage?.(projectionRevision(next, excluded), result));
		return result;
	});
}
