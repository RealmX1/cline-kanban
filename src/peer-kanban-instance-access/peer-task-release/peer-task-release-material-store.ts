import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, mkdir, open, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getPeerKanbanInstanceAccessStorageDirectoryPath } from "../peer-kanban-instance-access-json-document-store";
import { copyFilePreferringClone } from "../peer-task-native-conversation/portable-file-set-archive";

// 冻结时生成的迁出材料（Git bundle、卡片快照、会话摘要……），按 sha256 内容寻址存放在每个 claim 自己的目录里。
// 认领方按 sha 分块读取；只有发起这次认领的 grant 能读（由服务层核对）。claim 中止或认领方确认之后删除。

const CLAIM_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

function materialDirectoryOf(claimId: string): string {
	if (!CLAIM_ID_PATTERN.test(claimId)) throw new Error("claimId 格式不合法。");
	return join(getPeerKanbanInstanceAccessStorageDirectoryPath(), "peer-task-release-material", claimId);
}

export function peerTaskReleaseMaterialScratchPathFor(claimId: string, name: string): string {
	return join(materialDirectoryOf(claimId), `scratch-${name}-${randomUUID()}`);
}

// 冻结时算出 W 的临时 index，留作 commit 时停写核验的 stat 基准（只在 A 本机用，不进清单、不给认领方读）。
// 随 claim 的材料目录一起删除。
export function peerTaskReleaseFrozenWorktreeIndexPathFor(claimId: string): string {
	return join(materialDirectoryOf(claimId), "frozen-worktree-index");
}

export async function ensurePeerTaskReleaseMaterialDirectory(claimId: string): Promise<string> {
	const directory = materialDirectoryOf(claimId);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	return directory;
}

export async function hashPeerTaskReleaseMaterialFile(path: string): Promise<string> {
	const hash = createHash("sha256");
	await new Promise<void>((resolve, reject) => {
		createReadStream(path)
			.on("data", (chunk) => hash.update(chunk))
			.on("end", () => resolve())
			.on("error", reject);
	});
	return hash.digest("hex");
}

// 把一个已写好的临时文件收进内容寻址存储，返回它的 sha256 与长度。
export async function adoptPeerTaskReleaseMaterialFile(
	claimId: string,
	temporaryPath: string,
): Promise<{ sha256: string; byteLength: number }> {
	const directory = await ensurePeerTaskReleaseMaterialDirectory(claimId);
	const sha256 = await hashPeerTaskReleaseMaterialFile(temporaryPath);
	const byteLength = (await stat(temporaryPath)).size;
	await rename(temporaryPath, join(directory, sha256));
	return { sha256, byteLength };
}

// 同一批迁出共用的 bundle：收进每张卡自己的材料目录（硬链接，跨文件系统等链接不了时复制），各卡照常按 sha 读取、
// 各自清理。原文件保留给同批其他卡，由调用方在全部收完后删。
export async function linkPeerTaskReleaseMaterialFileIntoClaim(
	claimId: string,
	sharedPath: string,
	sha256: string,
): Promise<void> {
	if (!SHA256_PATTERN.test(sha256)) throw new Error("sha256 格式不合法。");
	const directory = await ensurePeerTaskReleaseMaterialDirectory(claimId);
	const targetPath = join(directory, sha256);
	if (
		await stat(targetPath).then(
			() => true,
			() => false,
		)
	)
		return;
	const temporaryPath = join(directory, `scratch-${randomUUID()}`);
	try {
		await link(sharedPath, temporaryPath);
	} catch {
		await copyFilePreferringClone(sharedPath, temporaryPath);
	}
	await rename(temporaryPath, targetPath);
}

// 批的共享 bundle 先写在独立的批工作目录里（不与按 claimId 的材料目录同根：批 ID 由认领方给出，可能与某个 claimId
// 相同，同根时清理批目录会删掉那次迁出的材料），收进各卡材料目录之后只删这一个文件。
function batchScratchRootDirectory(): string {
	return join(getPeerKanbanInstanceAccessStorageDirectoryPath(), "peer-task-release-batch-scratch");
}

export async function createPeerTaskReleaseBatchScratchFilePath(name: string): Promise<string> {
	await mkdir(batchScratchRootDirectory(), { recursive: true, mode: 0o700 });
	return join(batchScratchRootDirectory(), `${name}-${randomUUID()}`);
}

export async function removePeerTaskReleaseBatchScratchFile(path: string): Promise<void> {
	await rm(path, { force: true });
}

// 批屏障只在内存里：runtime 启动时没有进行中的屏障，上次退出留下的批工作文件都可以删。
export async function clearPeerTaskReleaseBatchScratchDirectoryAtStartup(): Promise<void> {
	await rm(batchScratchRootDirectory(), { recursive: true, force: true });
}

export async function writePeerTaskReleaseMaterialBuffer(
	claimId: string,
	contents: Buffer,
): Promise<{ sha256: string; byteLength: number }> {
	const directory = await ensurePeerTaskReleaseMaterialDirectory(claimId);
	const sha256 = createHash("sha256").update(contents).digest("hex");
	const temporaryPath = join(directory, `scratch-${randomUUID()}`);
	await writeFile(temporaryPath, contents, { mode: 0o600 });
	await rename(temporaryPath, join(directory, sha256));
	return { sha256, byteLength: contents.length };
}

export async function readPeerTaskReleaseMaterialChunk(input: {
	claimId: string;
	sha256: string;
	offset: number;
	length: number;
}): Promise<{ data: Buffer; totalByteLength: number } | null> {
	if (!SHA256_PATTERN.test(input.sha256)) return null;
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(join(materialDirectoryOf(input.claimId), input.sha256), "r");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	try {
		const totalByteLength = (await handle.stat()).size;
		const length = Math.max(0, Math.min(input.length, totalByteLength - input.offset));
		const data = Buffer.alloc(length);
		const { bytesRead } = await handle.read(data, 0, length, input.offset);
		return { data: data.subarray(0, bytesRead), totalByteLength };
	} finally {
		await handle.close();
	}
}

export async function resolvePeerTaskReleaseMaterialBlobFileInfo(input: {
	claimId: string;
	sha256: string;
}): Promise<{ filePath: string; byteLength: number } | null> {
	if (!CLAIM_ID_PATTERN.test(input.claimId) || !SHA256_PATTERN.test(input.sha256)) return null;
	const filePath = join(materialDirectoryOf(input.claimId), input.sha256);
	try {
		const fileStat = await stat(filePath);
		if (!fileStat.isFile()) return null;
		return { filePath, byteLength: fileStat.size };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

export async function removePeerTaskReleaseMaterial(claimId: string): Promise<void> {
	await rm(materialDirectoryOf(claimId), { recursive: true, force: true });
}
