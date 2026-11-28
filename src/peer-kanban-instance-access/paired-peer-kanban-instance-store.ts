import { z } from "zod";
import {
	type PairedPeerKanbanInstanceSummary,
	persistentKanbanInstanceIdSchema,
} from "../core/peer-kanban-instance-access-contract";
import { createPeerKanbanInstanceAccessJsonDocumentStore } from "./peer-kanban-instance-access-json-document-store";

// 来访实例侧：本机已配对、可以拨出去访问的所属实例。文档含令牌明文，权限 0600，
// 令牌只在本模块内向出站请求暴露，任何对外视图（CLI、tRPC、日志）都只给 summary。

const pairedPeerRecordSchema = z.object({
	persistentKanbanInstanceId: persistentKanbanInstanceIdSchema,
	displayName: z.string(),
	ingressBaseUrl: z.string(),
	grantId: z.string(),
	accessToken: z.string().min(32),
	addedAtEpochMs: z.number(),
});
export type PairedPeerKanbanInstanceRecordWithAccessToken = z.infer<typeof pairedPeerRecordSchema>;

const pairedPeerDocumentSchema = z.object({
	schemaVersion: z.literal(1),
	peers: z.array(pairedPeerRecordSchema),
});

const pairedPeerStore = createPeerKanbanInstanceAccessJsonDocumentStore({
	fileName: "paired-peer-kanban-instances.json",
	schema: pairedPeerDocumentSchema,
	createDefault: () => ({ schemaVersion: 1 as const, peers: [] }),
	fileMode: 0o600,
});

function summarize(record: PairedPeerKanbanInstanceRecordWithAccessToken): PairedPeerKanbanInstanceSummary {
	const { accessToken: _accessToken, ...summary } = record;
	return summary;
}

// 入口地址只接受 http(s)，去掉末尾斜杠；不带路径、查询或凭据，避免把令牌之外的秘密塞进 URL。
export function normalizePeerKanbanInstanceIngressBaseUrl(rawUrl: string): string {
	let url: URL;
	try {
		url = new URL(rawUrl.trim());
	} catch {
		throw new Error(`对端入口地址不是合法 URL：${rawUrl}`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("对端入口地址只支持 http 或 https。");
	if (url.username || url.password) throw new Error("对端入口地址不能内嵌用户名或密码。");
	if ((url.pathname && url.pathname !== "/") || url.search || url.hash) {
		throw new Error("对端入口地址只写到主机和端口，不带路径或查询。");
	}
	return `${url.protocol}//${url.host}`;
}

export async function listPairedPeerKanbanInstances(): Promise<PairedPeerKanbanInstanceSummary[]> {
	return (await pairedPeerStore.read()).peers.map(summarize);
}

export async function listPairedPeerKanbanInstanceRecordsWithAccessToken(): Promise<
	PairedPeerKanbanInstanceRecordWithAccessToken[]
> {
	return (await pairedPeerStore.read()).peers;
}

export async function findPairedPeerKanbanInstanceRecordWithAccessToken(
	persistentKanbanInstanceId: string,
): Promise<PairedPeerKanbanInstanceRecordWithAccessToken | null> {
	return (
		(await pairedPeerStore.read()).peers.find(
			(record) => record.persistentKanbanInstanceId === persistentKanbanInstanceId,
		) ?? null
	);
}

// 同一所属实例重新配对（新 grant、新地址）时整条替换。
export async function upsertPairedPeerKanbanInstance(
	record: PairedPeerKanbanInstanceRecordWithAccessToken,
): Promise<PairedPeerKanbanInstanceSummary> {
	const parsed = pairedPeerRecordSchema.parse(record);
	return await pairedPeerStore.mutate((current) => ({
		document: {
			schemaVersion: 1 as const,
			peers: [
				...current.peers.filter(
					(existing) => existing.persistentKanbanInstanceId !== parsed.persistentKanbanInstanceId,
				),
				parsed,
			],
		},
		result: summarize(parsed),
	}));
}

export async function removePairedPeerKanbanInstance(persistentKanbanInstanceId: string): Promise<boolean> {
	return await pairedPeerStore.mutate((current) => {
		const remaining = current.peers.filter(
			(record) => record.persistentKanbanInstanceId !== persistentKanbanInstanceId,
		);
		if (remaining.length === current.peers.length) return { document: null, result: false };
		return { document: { schemaVersion: 1 as const, peers: remaining }, result: true };
	});
}

// 按显示名或实例 ID 找对端：CLI 的 `--instance` 两种写法都接受；显示名重名时要求改用 ID。
export async function resolvePairedPeerKanbanInstanceByNameOrId(
	nameOrId: string,
): Promise<PairedPeerKanbanInstanceRecordWithAccessToken> {
	const wanted = nameOrId.trim();
	const peers = (await pairedPeerStore.read()).peers;
	const byId = peers.find((record) => record.persistentKanbanInstanceId === wanted);
	if (byId) return byId;
	const byName = peers.filter((record) => record.displayName.toLowerCase() === wanted.toLowerCase());
	if (byName.length === 1 && byName[0]) return byName[0];
	if (byName.length > 1) {
		throw new Error(`有 ${byName.length} 个已配对实例都叫「${wanted}」，请改用实例 ID。`);
	}
	throw new Error(`没有名为或 ID 为「${wanted}」的已配对实例；用 kanban instance peer list 查看。`);
}
