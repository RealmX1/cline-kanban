import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
	type TaskMessageDraftDocument,
	type TaskMessageDraftKey,
	type TaskMessageDraftSaveRequest,
	type TaskMessageDraftSaveResponse,
	taskMessageDraftDocumentSchema,
} from "../core/api-contract";
import { type LockedFileSystem, lockedFileSystem } from "../fs/locked-file-system";
import { getRuntimeHomePath } from "./runtime-home-path";

// 内容已清空的文档留一段时间：一是让「刚发出」列表有据可查，二是让离线很久的浏览器仍能按版本号发现这里改过。
export const EMPTY_TASK_MESSAGE_DRAFT_RETENTION_MS = 7 * 24 * 60 * 60_000;

const storedTaskMessageDraftsSchema = z.object({
	revision: z.string(),
	documents: z.array(z.unknown()),
});

interface TaskMessageDraftSnapshot {
	revision: string;
	documents: TaskMessageDraftDocument[];
	// 本版本读不懂的条目原样写回，降级运行时不丢用户文字。
	unreadableDocuments: unknown[];
}

function isSameTaskMessageDraftKey(left: TaskMessageDraftKey, right: TaskMessageDraftKey): boolean {
	return (
		left.workspaceId === right.workspaceId &&
		left.taskId === right.taskId &&
		left.taskCreatedAtEpochMs === right.taskCreatedAtEpochMs &&
		left.conversationSessionId === right.conversationSessionId
	);
}

function isExpiredEmptyDocument(document: TaskMessageDraftDocument, nowEpochMs: number): boolean {
	return (
		document.text === "" &&
		document.outgoingMessages.length === 0 &&
		nowEpochMs - document.updatedAtEpochMs >= EMPTY_TASK_MESSAGE_DRAFT_RETENTION_MS
	);
}

/** 任务消息草稿的持久存储：一份 JSON，整份加锁读改写；只比较版本，不解释内容。 */
export class TaskMessageDraftStore {
	constructor(
		private readonly filePath: string,
		private readonly filesystem: LockedFileSystem,
	) {}

	private async read(): Promise<TaskMessageDraftSnapshot> {
		const contents = await readFile(this.filePath, "utf8").catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return null;
		});
		if (contents === null) return { revision: "empty", documents: [], unreadableDocuments: [] };
		const stored = storedTaskMessageDraftsSchema.parse(JSON.parse(contents));
		const documents: TaskMessageDraftDocument[] = [];
		const unreadableDocuments: unknown[] = [];
		for (const candidate of stored.documents) {
			const parsed = taskMessageDraftDocumentSchema.safeParse(candidate);
			if (parsed.success) documents.push(parsed.data);
			else unreadableDocuments.push(candidate);
		}
		return { revision: stored.revision, documents, unreadableDocuments };
	}

	async list(knownRevision?: string): Promise<{ revision: string; documents: TaskMessageDraftDocument[] | null }> {
		const { revision, documents } = await this.read();
		return { revision, documents: revision === knownRevision ? null : documents };
	}

	save(request: TaskMessageDraftSaveRequest): Promise<TaskMessageDraftSaveResponse> {
		return this.filesystem.withLock({ path: this.filePath }, async () => {
			const snapshot = await this.read();
			const nowEpochMs = Date.now();
			const currentDocument =
				snapshot.documents.find((document) => isSameTaskMessageDraftKey(document, request.key)) ?? null;
			if ((currentDocument?.version ?? 0) !== request.expectedVersion) {
				return { status: "conflict", currentDocument };
			}
			const document: TaskMessageDraftDocument = {
				...request.key,
				...request.content,
				// 新建从当前时间起算，不从 1 起：空文档过期清理后，久未上线的设备手里还有旧版本号，重新数起会撞上它，
				// 让它把这里的新草稿当成自己那一版盖掉。
				version: currentDocument ? currentDocument.version + 1 : nowEpochMs,
				updatedAtEpochMs: nowEpochMs,
				lastSaveId: request.saveId,
			};
			await this.filesystem.writeJsonFileAtomic(
				this.filePath,
				{
					revision: randomUUID(),
					documents: [
						...snapshot.documents.filter(
							(candidate) => candidate !== currentDocument && !isExpiredEmptyDocument(candidate, nowEpochMs),
						),
						document,
						...snapshot.unreadableDocuments,
					],
				},
				{ lock: null, durable: true, fileMode: 0o600 },
			);
			return { status: "saved", document };
		});
	}
}

export const taskMessageDraftStore = new TaskMessageDraftStore(
	join(getRuntimeHomePath(), "task-message-drafts.json"),
	lockedFileSystem,
);
