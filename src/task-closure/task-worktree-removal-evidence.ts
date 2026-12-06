import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { taskClosureQualifiedTaskReferenceSchema } from "../core/task-closure-contract";
import { lockedFileSystem } from "../fs/locked-file-system";
import { resolveTaskClosureArchiveManifest } from "./task-closure-archive";
import {
	ensurePrivateTaskClosureArtifactDirectory,
	listTaskClosureOperations,
	type TaskClosureOperation,
	taskClosureOperationDirectory,
} from "./task-closure-operation-store";

const absolutePath = z.string().refine(isAbsolute);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
export const taskWorktreePhysicalIdentitySchema = z.strictObject({
	realPath: absolutePath,
	device: z.number(),
	inode: z.number(),
	createdAtEpochMs: z.number().finite(),
});
type WorktreeIdentity = z.infer<typeof taskWorktreePhysicalIdentitySchema>;

const sourceWorktreeRemovalReceiptSchema = z.strictObject({
	schemaVersion: z.literal(1),
	taskIdentity: taskClosureQualifiedTaskReferenceSchema,
	closureRequestId: z.uuid(),
	attemptNumber: z.number().int().positive(),
	sourceWorktreePath: absolutePath,
	removedWorktree: taskWorktreePhysicalIdentitySchema,
	archivePayloadIntegritySha256: sha256,
	eventType: z.enum(["archived", "deleted"]),
});

const receiptName = (attempt: number) => `verified-source-worktree-removal-${attempt}.json`;

export function sameTaskWorktreePhysicalIdentity(left: WorktreeIdentity, right: WorktreeIdentity): boolean {
	return (
		left.realPath === right.realPath &&
		left.device === right.device &&
		left.inode === right.inode &&
		left.createdAtEpochMs === right.createdAtEpochMs
	);
}

export async function readTaskWorktreePhysicalIdentity(path: string): Promise<WorktreeIdentity> {
	const canonical = await realpath(absolutePath.parse(path));
	const metadata = await stat(canonical);
	if (!metadata.isDirectory()) throw new Error("工作树实体不是目录");
	if ((await realpath(path)) !== canonical) throw new Error("工作树路径在身份读取期间变化");
	return {
		realPath: canonical,
		device: metadata.dev,
		inode: metadata.ino,
		createdAtEpochMs: metadata.birthtimeMs,
	};
}

export async function taskWorktreePathIsDefinitelyAbsent(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return false;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
		throw error;
	}
}

async function readReceiptBytes(path: string): Promise<Buffer> {
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		if (!(await handle.stat()).isFile()) throw new Error("工作树移除原件不是普通文件");
		return await handle.readFile();
	} finally {
		await handle.close();
	}
}

// Call only after the authorized delete returned removed:true, using the physical identity
// observed immediately before that effect. Older completion markers do not establish it.
export async function recordTaskClosureSourceWorktreeRemoval(input: {
	operation: TaskClosureOperation;
	sourceWorktreePath: string;
	removedWorktree: WorktreeIdentity;
}): Promise<void> {
	const { operation, sourceWorktreePath, removedWorktree } = input;
	const automatic = operation.progress.automaticRecovery;
	const archive = resolveTaskClosureArchiveManifest(operation);
	if (
		operation.sourceWorktreePath !== sourceWorktreePath ||
		operation.progress.phase !== "closed_cleanup_pending" ||
		automatic?.pendingSideEffect !== "remove_source_worktree" ||
		!archive?.archivePayloadIntegritySha256 ||
		archive.availability !== "verified_recoverable"
	)
		throw new Error("目录移除缺少同一结案操作的归档和执行证据");
	if (!(await taskWorktreePathIsDefinitelyAbsent(removedWorktree.realPath)))
		throw new Error("工作树原路径未消失，尚不能记录已移除");
	const receipt = sourceWorktreeRemovalReceiptSchema.parse({
		schemaVersion: 1,
		taskIdentity: operation.taskIdentity,
		closureRequestId: operation.progress.closureRequestId,
		attemptNumber: automatic.automaticAttemptCount,
		sourceWorktreePath,
		removedWorktree,
		archivePayloadIntegritySha256: archive.archivePayloadIntegritySha256,
		eventType: operation.preservationPurpose === "permanently_delete_task" ? "deleted" : "archived",
	});
	const directory = await ensurePrivateTaskClosureArtifactDirectory(receipt.taskIdentity, receipt.closureRequestId);
	const path = join(directory, receiptName(receipt.attemptNumber));
	const contents = JSON.stringify(receipt);
	await lockedFileSystem.withLock({ path }, async () => {
		try {
			if (contents !== (await readReceiptBytes(path)).toString("utf8"))
				throw new Error("工作树移除原件已绑定不同实体，不能覆盖");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			await lockedFileSystem.writeTextFileAtomic(path, contents, { lock: null, durable: true, fileMode: 0o600 });
		}
	});
}

export async function readTaskClosureSourceWorktreeRemoval(input: {
	taskIdentity: TaskClosureOperation["taskIdentity"];
	removedWorktree: WorktreeIdentity;
}) {
	const { taskIdentity, removedWorktree } = input;
	if (!(await taskWorktreePathIsDefinitelyAbsent(removedWorktree.realPath))) return null;
	for (const operation of await listTaskClosureOperations(taskIdentity)) {
		if (
			operation.taskIdentity.workspaceId !== taskIdentity.workspaceId ||
			operation.taskIdentity.taskId !== taskIdentity.taskId ||
			operation.taskIdentity.taskIncarnationCreatedAtEpochMs !== taskIdentity.taskIncarnationCreatedAtEpochMs ||
			!operation.sourceWorktreePath
		)
			continue;
		const closureRequestId = operation.progress.closureRequestId;
		const directory = taskClosureOperationDirectory(taskIdentity, closureRequestId);
		for (const entry of await readdir(directory)) {
			if (!/^verified-source-worktree-removal-\d+\.json$/u.test(entry)) continue;
			const bytes = await readReceiptBytes(join(directory, entry));
			const receipt = sourceWorktreeRemovalReceiptSchema.parse(JSON.parse(bytes.toString("utf8")));
			if (
				receipt.closureRequestId !== closureRequestId ||
				receiptName(receipt.attemptNumber) !== entry ||
				receipt.taskIdentity.workspaceId !== taskIdentity.workspaceId ||
				receipt.taskIdentity.taskId !== taskIdentity.taskId ||
				receipt.taskIdentity.taskIncarnationCreatedAtEpochMs !== taskIdentity.taskIncarnationCreatedAtEpochMs ||
				receipt.sourceWorktreePath !== operation.sourceWorktreePath ||
				!sameTaskWorktreePhysicalIdentity(receipt.removedWorktree, removedWorktree) ||
				![operation.archiveManifest, operation.archiveRepairManifest].some(
					(archive) =>
						archive?.archivePayloadIntegritySha256 === receipt.archivePayloadIntegritySha256 &&
						archive.availability === "verified_recoverable",
				)
			)
				continue;
			return {
				...taskIdentity,
				path: removedWorktree.realPath,
				evidenceSha256: createHash("sha256").update(bytes).digest("hex"),
				eventType: receipt.eventType,
			};
		}
	}
	return null;
}
