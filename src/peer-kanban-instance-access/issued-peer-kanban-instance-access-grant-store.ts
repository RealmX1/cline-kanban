import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
	type IssuedPeerKanbanInstanceAccessGrantSummary,
	type PeerKanbanInstanceAccessPermissionLevel,
	peerKanbanInstanceAccessPermissionLevelSchema,
	persistentKanbanInstanceIdSchema,
} from "../core/peer-kanban-instance-access-contract";
import { createPeerKanbanInstanceAccessJsonDocumentStore } from "./peer-kanban-instance-access-json-document-store";

// 所属实例签发给来访实例的 grant。只存令牌的 SHA-256，明文只在签发那一刻返回一次。
// 对端入口每个请求都经 authenticate… 读这份文档（带指纹缓存），所以撤销和降档在下一次请求即生效，
// runtime 停着时由 CLI 直接改这份文档同样有效。

const grantRecordSchema = z.object({
	grantId: z.string(),
	accessorDisplayNameDeclaredAtIssue: z.string(),
	boundAccessorPersistentKanbanInstanceId: persistentKanbanInstanceIdSchema.nullable(),
	boundAccessorDisplayName: z.string().nullable(),
	accessTokenSha256: z.string().regex(/^[0-9a-f]{64}$/u),
	// 最高档首版开发期间叫 operate_and_terminal，后改名 act_as_user：读到旧名时按新名理解，不让一条旧记录拖垮整个 grant 文件。
	permissionLevel: z.preprocess(
		(value) => (value === "operate_and_terminal" ? "act_as_user" : value),
		peerKanbanInstanceAccessPermissionLevelSchema,
	),
	issuedAtEpochMs: z.number(),
	revokedAtEpochMs: z.number().nullable(),
});
type GrantRecord = z.infer<typeof grantRecordSchema>;

const grantDocumentSchema = z.object({
	schemaVersion: z.literal(1),
	grants: z.array(grantRecordSchema),
});

const grantStore = createPeerKanbanInstanceAccessJsonDocumentStore({
	fileName: "issued-peer-kanban-instance-access-grants.json",
	schema: grantDocumentSchema,
	createDefault: () => ({ schemaVersion: 1 as const, grants: [] }),
	fileMode: 0o600,
});

function hashAccessToken(accessToken: string): string {
	return createHash("sha256").update(accessToken, "utf8").digest("hex");
}

function summarize(record: GrantRecord): IssuedPeerKanbanInstanceAccessGrantSummary {
	const { accessTokenSha256: _accessTokenSha256, ...summary } = record;
	return summary;
}

export async function issuePeerKanbanInstanceAccessGrant(input: {
	accessorDisplayName: string;
	permissionLevel: PeerKanbanInstanceAccessPermissionLevel;
}): Promise<{ grant: IssuedPeerKanbanInstanceAccessGrantSummary; accessToken: string }> {
	const accessorDisplayName = input.accessorDisplayName.replace(/\s+/gu, " ").trim().slice(0, 80);
	if (!accessorDisplayName) throw new Error("签发 grant 需要一个来访实例名称，便于日后辨认和撤销。");
	const accessToken = randomBytes(32).toString("base64url");
	const record: GrantRecord = {
		grantId: randomUUID(),
		accessorDisplayNameDeclaredAtIssue: accessorDisplayName,
		boundAccessorPersistentKanbanInstanceId: null,
		boundAccessorDisplayName: null,
		accessTokenSha256: hashAccessToken(accessToken),
		permissionLevel: input.permissionLevel,
		issuedAtEpochMs: Date.now(),
		revokedAtEpochMs: null,
	};
	await grantStore.mutate((current) => ({
		document: { schemaVersion: 1 as const, grants: [...current.grants, record] },
		result: undefined,
	}));
	return { grant: summarize(record), accessToken };
}

export async function listIssuedPeerKanbanInstanceAccessGrants(): Promise<
	IssuedPeerKanbanInstanceAccessGrantSummary[]
> {
	return (await grantStore.read()).grants.map(summarize);
}

export async function findIssuedPeerKanbanInstanceAccessGrantById(
	grantId: string,
): Promise<IssuedPeerKanbanInstanceAccessGrantSummary | null> {
	const record = (await grantStore.read()).grants.find((candidate) => candidate.grantId === grantId);
	return record ? summarize(record) : null;
}

async function updateGrant(
	grantId: string,
	change: (record: GrantRecord) => GrantRecord,
): Promise<IssuedPeerKanbanInstanceAccessGrantSummary> {
	return await grantStore.mutate((current) => {
		const existing = current.grants.find((record) => record.grantId === grantId);
		if (!existing) throw new Error(`没有这个 grant：${grantId}`);
		const updated = change(existing);
		return {
			document: {
				schemaVersion: 1 as const,
				grants: current.grants.map((record) => (record.grantId === grantId ? updated : record)),
			},
			result: summarize(updated),
		};
	});
}

export async function setIssuedPeerKanbanInstanceAccessGrantPermissionLevel(
	grantId: string,
	permissionLevel: PeerKanbanInstanceAccessPermissionLevel,
): Promise<IssuedPeerKanbanInstanceAccessGrantSummary> {
	return await updateGrant(grantId, (record) => {
		if (record.revokedAtEpochMs !== null) throw new Error("这个 grant 已撤销，不能再改档位；需要时重新签发。");
		return { ...record, permissionLevel };
	});
}

// 撤销不可恢复：恢复访问必须重新签发并重新配对，避免旧令牌在被遗忘的地方复活。
export async function revokeIssuedPeerKanbanInstanceAccessGrant(
	grantId: string,
): Promise<IssuedPeerKanbanInstanceAccessGrantSummary> {
	return await updateGrant(grantId, (record) =>
		record.revokedAtEpochMs === null ? { ...record, revokedAtEpochMs: Date.now() } : record,
	);
}

// 对端入口的鉴权：返回未撤销且令牌哈希匹配的 grant，否则 null。逐条做定时安全比较，不因命中位置泄露信息。
export async function authenticatePeerKanbanInstanceAccessGrantByAccessToken(
	accessToken: string,
): Promise<IssuedPeerKanbanInstanceAccessGrantSummary | null> {
	if (typeof accessToken !== "string" || accessToken.length < 32) return null;
	const submitted = Buffer.from(hashAccessToken(accessToken), "hex");
	let matched: GrantRecord | null = null;
	for (const record of (await grantStore.read()).grants) {
		if (timingSafeEqual(submitted, Buffer.from(record.accessTokenSha256, "hex"))) matched = record;
	}
	if (!matched || matched.revokedAtEpochMs !== null) return null;
	return summarize(matched);
}

export type BindPeerKanbanInstanceAccessGrantAccessorOutcome =
	| { outcome: "bound"; grant: IssuedPeerKanbanInstanceAccessGrantSummary }
	| { outcome: "bound_to_different_accessor_instance" }
	| { outcome: "grant_missing_or_revoked" };

// 握手时把来访实例的持久身份绑定到 grant。之后来源实例一律取这里的绑定，不取请求自述。
export async function bindPeerKanbanInstanceAccessGrantToAccessorInstance(input: {
	grantId: string;
	accessorPersistentKanbanInstanceId: string;
	accessorDisplayName: string;
}): Promise<BindPeerKanbanInstanceAccessGrantAccessorOutcome> {
	return await grantStore.mutate<BindPeerKanbanInstanceAccessGrantAccessorOutcome>((current) => {
		const existing = current.grants.find((record) => record.grantId === input.grantId);
		if (!existing || existing.revokedAtEpochMs !== null) {
			return { document: null, result: { outcome: "grant_missing_or_revoked" as const } };
		}
		if (
			existing.boundAccessorPersistentKanbanInstanceId !== null &&
			existing.boundAccessorPersistentKanbanInstanceId !== input.accessorPersistentKanbanInstanceId
		) {
			return { document: null, result: { outcome: "bound_to_different_accessor_instance" as const } };
		}
		if (
			existing.boundAccessorPersistentKanbanInstanceId === input.accessorPersistentKanbanInstanceId &&
			existing.boundAccessorDisplayName === input.accessorDisplayName
		) {
			return { document: null, result: { outcome: "bound" as const, grant: summarize(existing) } };
		}
		const updated: GrantRecord = {
			...existing,
			boundAccessorPersistentKanbanInstanceId: input.accessorPersistentKanbanInstanceId,
			boundAccessorDisplayName: input.accessorDisplayName,
		};
		return {
			document: {
				schemaVersion: 1 as const,
				grants: current.grants.map((record) => (record.grantId === input.grantId ? updated : record)),
			},
			result: { outcome: "bound" as const, grant: summarize(updated) },
		};
	});
}
