import { randomInt } from "node:crypto";
import { hostname } from "node:os";
import { z } from "zod";
import {
	type PeerKanbanInstanceAccessLocalSettings,
	type PeerKanbanInstanceIngressTlsSettings,
	type PersistentKanbanInstanceIdentity,
	peerKanbanInstanceAccessLocalSettingsSchema,
	persistentKanbanInstanceIdentitySchema,
} from "../core/peer-kanban-instance-access-contract";
import { PERSISTENT_KANBAN_INSTANCE_ID_LENGTH } from "../core/peer-kanban-instance-qualified-workspace-id";
import { createPeerKanbanInstanceAccessJsonDocumentStore } from "./peer-kanban-instance-access-json-document-store";

// 持久实例身份：一个数据根一份，首次需要时生成，之后不变。
// 它与每进程一换的 runtime 进程实例 ID / kanbanRuntimeInstanceId 是两回事：后者区分同一数据根上的多个进程，
// 前者让别的机器能稳定地指认「这台机器上的这个 Kanban」。共用数据根的 dev / dogfood 进程共享同一身份。

const INSTANCE_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

function generatePersistentKanbanInstanceId(): string {
	let id = "";
	for (let index = 0; index < PERSISTENT_KANBAN_INSTANCE_ID_LENGTH; index += 1) {
		id += INSTANCE_ID_ALPHABET[randomInt(INSTANCE_ID_ALPHABET.length)];
	}
	return id;
}

function normalizeDisplayName(displayName: string): string {
	const normalized = displayName.replace(/\s+/gu, " ").trim().slice(0, 80);
	if (!normalized) throw new Error("实例显示名不能为空。");
	return normalized;
}

const identityDocumentSchema = z.object({
	schemaVersion: z.literal(1),
	identity: persistentKanbanInstanceIdentitySchema.nullable(),
});

const identityStore = createPeerKanbanInstanceAccessJsonDocumentStore({
	fileName: "persistent-kanban-instance-identity.json",
	schema: identityDocumentSchema,
	createDefault: () => ({ schemaVersion: 1 as const, identity: null }),
	fileMode: 0o644,
});

// 只读：还没生成过身份时返回 null，不顺带创建（给展示用的读路径，例如任务创始来源里的「本机」）。
export async function readPersistentKanbanInstanceIdentityIfAlreadyCreated(): Promise<PersistentKanbanInstanceIdentity | null> {
	return (await identityStore.read()).identity;
}

export async function readOrCreatePersistentKanbanInstanceIdentity(): Promise<PersistentKanbanInstanceIdentity> {
	const existing = (await identityStore.read()).identity;
	if (existing) return existing;
	return await identityStore.mutate((current) => {
		// 两个进程同时首次读取时，后到者在锁内看到先到者写下的身份。
		if (current.identity) return { document: null, result: current.identity };
		const identity: PersistentKanbanInstanceIdentity = {
			persistentKanbanInstanceId: generatePersistentKanbanInstanceId(),
			displayName: normalizeDisplayName(hostname() || "kanban"),
			createdAtEpochMs: Date.now(),
		};
		return { document: { schemaVersion: 1 as const, identity }, result: identity };
	});
}

export async function setPersistentKanbanInstanceDisplayName(
	displayName: string,
): Promise<PersistentKanbanInstanceIdentity> {
	const normalized = normalizeDisplayName(displayName);
	const created = await readOrCreatePersistentKanbanInstanceIdentity();
	return await identityStore.mutate((current) => {
		const identity = { ...(current.identity ?? created), displayName: normalized };
		return { document: { schemaVersion: 1 as const, identity }, result: identity };
	});
}

const settingsDocumentSchema = z.object({
	schemaVersion: z.literal(1),
	settings: peerKanbanInstanceAccessLocalSettingsSchema,
});

const DEFAULT_LOCAL_SETTINGS: PeerKanbanInstanceAccessLocalSettings = {
	acceptsNewTasksFromPeerInstances: false,
	releasesTasksToPeerInstances: false,
	acceptsPeerFileTransfers: false,
	ingressListener: null,
};

const settingsStore = createPeerKanbanInstanceAccessJsonDocumentStore({
	fileName: "peer-kanban-instance-access-local-settings.json",
	schema: settingsDocumentSchema,
	createDefault: () => ({ schemaVersion: 1 as const, settings: DEFAULT_LOCAL_SETTINGS }),
	fileMode: 0o644,
});

export async function readPeerKanbanInstanceAccessLocalSettings(): Promise<PeerKanbanInstanceAccessLocalSettings> {
	return (await settingsStore.read()).settings;
}

export async function updatePeerKanbanInstanceAccessLocalSettings(
	patch: Partial<PeerKanbanInstanceAccessLocalSettings> & {
		ingressListenerTls?: PeerKanbanInstanceIngressTlsSettings;
	},
): Promise<PeerKanbanInstanceAccessLocalSettings> {
	return await settingsStore.mutate((current) => {
		const { ingressListenerTls, ...restPatch } = patch;
		let nextIngressListener =
			restPatch.ingressListener !== undefined ? restPatch.ingressListener : current.settings.ingressListener;
		if (
			restPatch.ingressListener !== undefined &&
			restPatch.ingressListener !== null &&
			restPatch.ingressListener.tls === undefined &&
			current.settings.ingressListener?.tls !== undefined
		) {
			// 在文件锁内原子保留既有 TLS 设置：仅修改 host/port 而省略 tls 时绝不把并发刚启用的 TLS 降级回明文。
			// 如需关闭 TLS，必须显式传入 tls: { mode: "none" }。
			nextIngressListener = {
				...restPatch.ingressListener,
				tls: current.settings.ingressListener.tls,
			};
		} else if (restPatch.ingressListener === undefined && ingressListenerTls !== undefined) {
			if (!current.settings.ingressListener) {
				throw new Error("当前尚未开启对端入口：请同时指定 --ingress-host 与 --ingress-port。");
			}
			nextIngressListener = {
				...current.settings.ingressListener,
				tls: ingressListenerTls,
			};
		}
		const settings = peerKanbanInstanceAccessLocalSettingsSchema.parse({
			...current.settings,
			...restPatch,
			ingressListener: nextIngressListener,
		});
		return { document: { schemaVersion: 1 as const, settings }, result: settings };
	});
}
