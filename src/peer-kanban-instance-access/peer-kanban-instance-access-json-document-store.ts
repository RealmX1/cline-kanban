import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { z } from "zod";
import { lockedFileSystem } from "../fs/locked-file-system";
import { createParsedPersistedJsonFileReadCache } from "../state/parsed-persisted-json-file-read-cache";
import { getRuntimeHomePath } from "../state/runtime-home-path";

// 跨实例访问的几份小型持久文档（身份、设置、已签发 grant、已配对对端）共用的读写骨架：
// 读走「inode + mtime 指纹」缓存（对端入口每个请求都要读 grant，不能每次都解析）；
// 写在文件锁内重新读盘、原子替换并 fsync。文档都很小，整份读写即可。
export function getPeerKanbanInstanceAccessStorageDirectoryPath(): string {
	return join(getRuntimeHomePath(), "peer-kanban-instance-access");
}

export interface PeerKanbanInstanceAccessJsonDocumentStore<T> {
	path(): string;
	read(): Promise<T>;
	// 只能在 mutate 的回调里调用：在已持有的文件锁内先落一份中间状态（例如「已受理、尚未完成」），
	// 回调之后的步骤即使中断，这份中间状态也已经在盘上。
	writeWhileHoldingMutationLock(document: T): Promise<void>;
	// mutate 返回的 result 原样交还调用方；document 为 null 表示本次不写盘。
	mutate<R>(
		change: (current: T) => { document: T | null; result: R } | Promise<{ document: T | null; result: R }>,
	): Promise<R>;
}

export function createPeerKanbanInstanceAccessJsonDocumentStore<Schema extends z.ZodTypeAny>(input: {
	fileName: string;
	schema: Schema;
	createDefault: () => z.infer<Schema>;
	// 含令牌明文的文档用 0o600。
	fileMode?: number;
}): PeerKanbanInstanceAccessJsonDocumentStore<z.infer<Schema>> {
	type Document = z.infer<Schema>;
	const readCache = createParsedPersistedJsonFileReadCache<Document>();
	const path = () => join(getPeerKanbanInstanceAccessStorageDirectoryPath(), input.fileName);
	const readFromDisk = async (): Promise<Document> => {
		let text: string;
		try {
			text = await readFile(path(), "utf8");
		} catch (error) {
			if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
				return input.createDefault();
			}
			throw error;
		}
		return input.schema.parse(JSON.parse(text)) as Document;
	};
	const writeWithoutTakingLock = async (document: Document): Promise<void> => {
		await lockedFileSystem.writeJsonFileAtomic(path(), input.schema.parse(document), {
			lock: null,
			durable: true,
			fileMode: input.fileMode ?? 0o600,
		});
		readCache.forget(path());
	};
	return {
		path,
		read: async () => await readCache.read(path(), readFromDisk),
		writeWhileHoldingMutationLock: writeWithoutTakingLock,
		mutate: async (change) =>
			await lockedFileSystem.withLock({ type: "file", path: path() }, async () => {
				const { document, result } = await change(await readFromDisk());
				if (document !== null) await writeWithoutTakingLock(document);
				return result;
			}),
	};
}
