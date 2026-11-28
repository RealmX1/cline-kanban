import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { type RuntimeProjectSummary, runtimeProjectSummarySchema } from "../core/api-contract";
import type { PeerKanbanInstanceProjectCatalog } from "../core/peer-kanban-instance-project-catalog-contract";
import { buildPeerKanbanInstanceQualifiedWorkspaceId } from "../core/peer-kanban-instance-qualified-workspace-id";
import { qualifyBareWorkspaceIdsFromOwningKanbanInstance } from "../core/peer-kanban-instance-workspace-id-json-rewriting";
import { lockedFileSystem } from "../fs/locked-file-system";
import {
	listPairedPeerKanbanInstanceRecordsWithAccessToken,
	type PairedPeerKanbanInstanceRecordWithAccessToken,
} from "./paired-peer-kanban-instance-store";
import { getPeerKanbanInstanceAccessStorageDirectoryPath } from "./peer-kanban-instance-access-json-document-store";
import { performPeerKanbanInstanceIngressHandshakeAsAccessor } from "./peer-kanban-instance-access-local-administration";
import {
	classifyPeerKanbanInstanceIngressRequestFailure,
	createPeerKanbanInstanceIngressTrpcClient,
	PEER_KANBAN_INSTANCE_INGRESS_PROBE_REQUEST_TIMEOUT_MS,
} from "./peer-kanban-instance-ingress-outbound-client";

// 聚合方的对端项目目录：向每个已配对实例读取项目列表，把项目 ID 换成带实例限定的 ID。
// 每次成功读取都落盘一份快照；对端离线或拒绝访问时返回快照并标明上次读取时间——一台机器离线不影响其他实例，
// 也不让它的条目从看板上凭空消失。快照只是展示用的旧数据，任何操作仍须所属实例在线才能执行。

const catalogSnapshotSchema = z.object({
	schemaVersion: z.literal(1),
	owningPersistentKanbanInstanceId: z.string(),
	capturedAtEpochMs: z.number(),
	projects: z.array(runtimeProjectSummarySchema),
});
type CatalogSnapshot = z.infer<typeof catalogSnapshotSchema>;

function catalogSnapshotPath(persistentKanbanInstanceId: string): string {
	return join(
		getPeerKanbanInstanceAccessStorageDirectoryPath(),
		"peer-project-catalog-snapshots",
		`${persistentKanbanInstanceId}.json`,
	);
}

async function readCatalogSnapshot(persistentKanbanInstanceId: string): Promise<CatalogSnapshot | null> {
	try {
		const parsed = catalogSnapshotSchema.safeParse(
			JSON.parse(await readFile(catalogSnapshotPath(persistentKanbanInstanceId), "utf8")),
		);
		// 旧版本写下、当前契约读不了的快照按没有处理，不让一份旧文件挡住目录读取。
		return parsed.success && parsed.data.owningPersistentKanbanInstanceId === persistentKanbanInstanceId
			? parsed.data
			: null;
	} catch {
		return null;
	}
}

// 移除配对时一并删掉这个实例的目录快照：快照是从对方读来的数据，不再有访问关系时不该留在本机磁盘上。
export async function removePeerKanbanInstanceProjectCatalogSnapshot(
	persistentKanbanInstanceId: string,
): Promise<void> {
	const path = catalogSnapshotPath(persistentKanbanInstanceId);
	await lockedFileSystem.removePath(path, { lock: { type: "file", path }, force: true });
}

export function qualifyProjectSummariesFromOwningKanbanInstance(
	projects: readonly RuntimeProjectSummary[],
	owningPersistentKanbanInstanceId: string,
): RuntimeProjectSummary[] {
	return projects.map((project) => ({
		...qualifyBareWorkspaceIdsFromOwningKanbanInstance(project, owningPersistentKanbanInstanceId),
		id: buildPeerKanbanInstanceQualifiedWorkspaceId({
			persistentKanbanInstanceId: owningPersistentKanbanInstanceId,
			workspaceId: project.id,
		}),
	}));
}

export async function readPeerKanbanInstanceProjectCatalog(
	record: PairedPeerKanbanInstanceRecordWithAccessToken,
): Promise<PeerKanbanInstanceProjectCatalog> {
	const { accessToken: _accessToken, ...peer } = record;
	// 与目录同时握手一次，拿所属实例此刻给的档位与「接收新任务」开关（界面据此决定能不能在它的项目里建卡）。
	// 握手在所属实例那边不写盘（绑定关系不变时）；握手失败不影响目录本身。
	const handshake = performPeerKanbanInstanceIngressHandshakeAsAccessor(record).catch(() => null);
	try {
		const response = await createPeerKanbanInstanceIngressTrpcClient(record, {
			requestTimeoutMs: PEER_KANBAN_INSTANCE_INGRESS_PROBE_REQUEST_TIMEOUT_MS,
		}).projects.list.query();
		const handshakeResponse = await handshake;
		const projects = qualifyProjectSummariesFromOwningKanbanInstance(
			response.projects,
			record.persistentKanbanInstanceId,
		);
		const capturedAtEpochMs = Date.now();
		const snapshot: CatalogSnapshot = {
			schemaVersion: 1,
			owningPersistentKanbanInstanceId: record.persistentKanbanInstanceId,
			capturedAtEpochMs,
			projects,
		};
		// 快照写不进去不影响这次读到的结果，只是下次离线时没有旧数据可展示。
		await lockedFileSystem
			.writeJsonFileAtomic(catalogSnapshotPath(record.persistentKanbanInstanceId), snapshot, { fileMode: 0o600 })
			.catch(() => undefined);
		return {
			peer,
			reachability: { status: "reachable" },
			lastSuccessfulReadAtEpochMs: capturedAtEpochMs,
			projectsAreFromLastSuccessfulRead: false,
			owningInstanceAdvertisedAccess: handshakeResponse
				? {
						grantedPermissionLevel: handshakeResponse.grantedPermissionLevel,
						acceptsNewTasksFromPeerInstances: handshakeResponse.acceptsNewTasksFromPeerInstances,
					}
				: null,
			projects,
		};
	} catch (error) {
		await handshake;
		const failure = classifyPeerKanbanInstanceIngressRequestFailure(error);
		const snapshot = await readCatalogSnapshot(record.persistentKanbanInstanceId);
		return {
			peer,
			reachability: { status: failure.kind, message: failure.message },
			lastSuccessfulReadAtEpochMs: snapshot?.capturedAtEpochMs ?? null,
			projectsAreFromLastSuccessfulRead: snapshot !== null,
			owningInstanceAdvertisedAccess: null,
			projects: snapshot?.projects ?? [],
		};
	}
}

// 各实例并行读取、互不拖累：一个实例超时只影响它自己那一项。
export async function readPeerKanbanInstanceProjectCatalogs(
	options: { onlyPersistentKanbanInstanceId?: string } = {},
): Promise<PeerKanbanInstanceProjectCatalog[]> {
	const records = (await listPairedPeerKanbanInstanceRecordsWithAccessToken()).filter(
		(record) =>
			!options.onlyPersistentKanbanInstanceId ||
			record.persistentKanbanInstanceId === options.onlyPersistentKanbanInstanceId,
	);
	return await Promise.all(records.map((record) => readPeerKanbanInstanceProjectCatalog(record)));
}
