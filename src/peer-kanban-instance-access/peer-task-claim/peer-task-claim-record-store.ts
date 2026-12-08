import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { appendFile, link, mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	type PeerTaskClaimRecord,
	type PeerTaskClaimSourceRelationNeighborhoodSnapshot,
	peerTaskClaimRecordSchema,
	peerTaskClaimSourceRelationNeighborhoodSnapshotSchema,
} from "../../core/peer-task-claim-local-contract";
import { lockedFileSystem } from "../../fs/locked-file-system";
import { getPeerKanbanInstanceAccessStorageDirectoryPath } from "../peer-kanban-instance-access-json-document-store";
import { copyFilePreferringClone } from "../peer-task-native-conversation/portable-file-set-archive";

// 来访实例侧的认领记录：每条认领一个文件（`peer-task-claims/<claimId>.json`），下载的材料放在同名目录里按 sha 存。
// 记录在第一次向所属实例发送之前落盘，之后每一步先写记录、再做下一步，重启后从记录继续。

const CLAIM_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

function claimsDirectoryPath(): string {
	return join(getPeerKanbanInstanceAccessStorageDirectoryPath(), "peer-task-claims");
}

function assertClaimId(claimId: string): void {
	if (!CLAIM_ID_PATTERN.test(claimId)) throw new Error("claimId 格式不合法。");
}

function recordPath(claimId: string): string {
	assertClaimId(claimId);
	return join(claimsDirectoryPath(), `${claimId}.json`);
}

export function peerTaskClaimMaterialDirectoryPath(claimId: string): string {
	assertClaimId(claimId);
	return join(claimsDirectoryPath(), claimId);
}

export function peerTaskClaimMaterialBlobPath(claimId: string, sha256: string): string {
	if (!SHA256_PATTERN.test(sha256)) throw new Error("材料 sha256 格式不合法。");
	return join(peerTaskClaimMaterialDirectoryPath(claimId), sha256);
}

export async function readPeerTaskClaimRecord(claimId: string): Promise<PeerTaskClaimRecord | null> {
	try {
		return peerTaskClaimRecordSchema.parse(JSON.parse(await readFile(recordPath(claimId), "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

export async function listPeerTaskClaimRecords(): Promise<PeerTaskClaimRecord[]> {
	let names: string[];
	try {
		names = await readdir(claimsDirectoryPath());
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const records: PeerTaskClaimRecord[] = [];
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const record = await readPeerTaskClaimRecord(name.slice(0, -".json".length)).catch(() => null);
		if (record) records.push(record);
	}
	return records.sort((left, right) => left.createdAtEpochMs - right.createdAtEpochMs);
}

// 在记录文件锁内读改写。change 返回 null 表示不写盘。
export async function mutatePeerTaskClaimRecord<R>(
	claimId: string,
	change: (current: PeerTaskClaimRecord | null) =>
		| Promise<{ next: PeerTaskClaimRecord | null; result: R }>
		| {
				next: PeerTaskClaimRecord | null;
				result: R;
		  },
): Promise<R> {
	const path = recordPath(claimId);
	await mkdir(claimsDirectoryPath(), { recursive: true, mode: 0o700 });
	return await lockedFileSystem.withLock({ type: "file", path }, async () => {
		const { next, result } = await change(await readPeerTaskClaimRecord(claimId));
		if (next)
			await lockedFileSystem.writeJsonFileAtomic(path, peerTaskClaimRecordSchema.parse(next), {
				lock: null,
				durable: true,
				fileMode: 0o600,
			});
		return result;
	});
}

// 按 sha 分块续传：部分下载落在 `<sha>.partial`，重启后从它的长度接着读；读完核对 sha256 再改名。
export async function readPeerTaskClaimMaterialPartialLength(claimId: string, sha256: string): Promise<number> {
	try {
		return (await stat(`${peerTaskClaimMaterialBlobPath(claimId, sha256)}.partial`)).size;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
		throw error;
	}
}

export async function isPeerTaskClaimMaterialBlobComplete(claimId: string, sha256: string): Promise<boolean> {
	try {
		await stat(peerTaskClaimMaterialBlobPath(claimId, sha256));
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

export async function appendPeerTaskClaimMaterialChunk(claimId: string, sha256: string, chunk: Buffer): Promise<void> {
	await mkdir(peerTaskClaimMaterialDirectoryPath(claimId), { recursive: true, mode: 0o700 });
	await appendFile(`${peerTaskClaimMaterialBlobPath(claimId, sha256)}.partial`, chunk, { mode: 0o600 });
}

export async function finalizePeerTaskClaimMaterialBlob(claimId: string, sha256: string): Promise<void> {
	const partialPath = `${peerTaskClaimMaterialBlobPath(claimId, sha256)}.partial`;
	const hash = createHash("sha256");
	await new Promise<void>((resolve, reject) => {
		createReadStream(partialPath)
			.on("data", (data) => hash.update(data))
			.on("end", () => resolve())
			.on("error", reject);
	});
	if (hash.digest("hex") !== sha256) {
		await rm(partialPath, { force: true });
		throw new Error("下载的材料与清单里的 sha256 不一致，已丢弃这份下载。");
	}
	await rename(partialPath, peerTaskClaimMaterialBlobPath(claimId, sha256));
}

// 同一批的兄弟认领已经下载完同一份材料（例如共享的 bundle）：本机链接（链接不了时复制）过来，照样按 sha 核对，
// 不再向来源下载。
export async function adoptPeerTaskClaimMaterialBlobFromAnotherClaim(
	fromClaimId: string,
	toClaimId: string,
	sha256: string,
): Promise<void> {
	await mkdir(peerTaskClaimMaterialDirectoryPath(toClaimId), { recursive: true, mode: 0o700 });
	const partialPath = `${peerTaskClaimMaterialBlobPath(toClaimId, sha256)}.partial`;
	await rm(partialPath, { force: true });
	try {
		await link(peerTaskClaimMaterialBlobPath(fromClaimId, sha256), partialPath);
	} catch {
		await copyFilePreferringClone(peerTaskClaimMaterialBlobPath(fromClaimId, sha256), partialPath);
	}
	await finalizePeerTaskClaimMaterialBlob(toClaimId, sha256);
}

// 跨批整文件 sha256 零索引复用：扫描本机仍保留材料目录的其他认领，若已存在完整校验的同 sha256 文件则直接返回其 claimId。
export async function findLocalClaimWithCompleteMaterialBlob(
	sha256: string,
	excludeClaimId: string,
): Promise<string | null> {
	if (!SHA256_PATTERN.test(sha256)) return null;
	let entries: string[];
	try {
		entries = await readdir(claimsDirectoryPath());
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	for (const entry of entries) {
		if (entry === excludeClaimId || !CLAIM_ID_PATTERN.test(entry)) continue;
		if (await isPeerTaskClaimMaterialBlobComplete(entry, sha256)) {
			return entry;
		}
	}
	return null;
}

export async function readPeerTaskClaimMaterialBlob(claimId: string, sha256: string): Promise<Buffer> {
	return await readFile(peerTaskClaimMaterialBlobPath(claimId, sha256));
}

export async function removePeerTaskClaimMaterial(claimId: string): Promise<void> {
	await rm(peerTaskClaimMaterialDirectoryPath(claimId), { recursive: true, force: true });
}

// 来源关系快照（只读，给界面显示「来源实例上的关系」）：每条认领一个文件，激活时写，丢弃认领时删。
function sourceRelationNeighborhoodSnapshotPath(claimId: string): string {
	assertClaimId(claimId);
	return join(
		getPeerKanbanInstanceAccessStorageDirectoryPath(),
		"peer-task-claim-source-relation-neighborhoods",
		`${claimId}.json`,
	);
}

export async function writePeerTaskClaimSourceRelationNeighborhoodSnapshot(
	claimId: string,
	snapshot: PeerTaskClaimSourceRelationNeighborhoodSnapshot,
): Promise<void> {
	const path = sourceRelationNeighborhoodSnapshotPath(claimId);
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	await lockedFileSystem.writeJsonFileAtomic(
		path,
		peerTaskClaimSourceRelationNeighborhoodSnapshotSchema.parse(snapshot),
		{
			lock: null,
		},
	);
}

export async function readPeerTaskClaimSourceRelationNeighborhoodSnapshot(
	claimId: string,
): Promise<PeerTaskClaimSourceRelationNeighborhoodSnapshot | null> {
	try {
		return peerTaskClaimSourceRelationNeighborhoodSnapshotSchema.parse(
			JSON.parse(await readFile(sourceRelationNeighborhoodSnapshotPath(claimId), "utf8")),
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

export async function removePeerTaskClaimSourceRelationNeighborhoodSnapshot(claimId: string): Promise<void> {
	await rm(sourceRelationNeighborhoodSnapshotPath(claimId), { force: true });
}
