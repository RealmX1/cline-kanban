import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getPeerKanbanInstanceAccessStorageDirectoryPath } from "../peer-kanban-instance-access-json-document-store";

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

export async function removePeerTaskReleaseMaterial(claimId: string): Promise<void> {
	await rm(materialDirectoryOf(claimId), { recursive: true, force: true });
}
