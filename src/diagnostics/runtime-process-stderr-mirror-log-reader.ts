// 离线读取运行时 stderr 镜像：列出各进程的镜像分段，或打印某个端口最近一次运行的尾部若干行。
// 供 `kanban diagnostics runtime-process-logs` 使用，只读，不依赖运行时在线。

import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import {
	getRuntimeProcessLogDirectoryPath,
	parseRuntimeProcessStderrMirrorSegmentFileName,
} from "./runtime-process-stderr-mirror";

export interface RuntimeProcessStderrMirrorSegmentListing {
	readonly fileName: string;
	readonly filePath: string;
	/** 进程启动时刻 + pid：同一次运行的全部分段共享。 */
	readonly processKey: string;
	readonly processId: number;
	/** 这次运行的端口标签，取该进程最新一段的标签（监听成功后镜像会换到带真实端口的分段）。 */
	readonly processLabel: string | null;
	readonly byteSize: number;
	readonly modifiedAtIso: string;
}

// 新到旧：按最后写入时刻排序。按端口过滤时以「整次运行」为单位：该进程最新一段的标签是 `p<port>` 就列出
// 它的全部分段——启动早期那一段的标签可能还是重试前的旧端口。
export async function listRuntimeProcessStderrMirrorSegments(input: {
	port?: number;
	directoryPath?: string;
}): Promise<RuntimeProcessStderrMirrorSegmentListing[]> {
	const directoryPath = input.directoryPath ?? getRuntimeProcessLogDirectoryPath();
	let fileNames: string[];
	try {
		fileNames = await readdir(directoryPath);
	} catch {
		return [];
	}
	const parsedSegments = fileNames.flatMap((fileName) => {
		const parsed = parseRuntimeProcessStderrMirrorSegmentFileName(fileName);
		return parsed ? [{ fileName, ...parsed }] : [];
	});
	const newestLabelByProcessKey = new Map<string, { ordinal: number; label: string | null }>();
	for (const segment of parsedSegments) {
		const previous = newestLabelByProcessKey.get(segment.processKey);
		if (!previous || segment.segmentOrdinal > previous.ordinal) {
			newestLabelByProcessKey.set(segment.processKey, { ordinal: segment.segmentOrdinal, label: segment.label });
		}
	}
	const listings: RuntimeProcessStderrMirrorSegmentListing[] = [];
	for (const segment of parsedSegments) {
		const processLabel = newestLabelByProcessKey.get(segment.processKey)?.label ?? null;
		if (input.port !== undefined && processLabel !== `p${input.port}`) continue;
		const filePath = join(directoryPath, segment.fileName);
		try {
			const fileStats = await stat(filePath);
			listings.push({
				fileName: segment.fileName,
				filePath,
				processKey: segment.processKey,
				processId: segment.processId,
				processLabel,
				byteSize: fileStats.size,
				modifiedAtIso: new Date(fileStats.mtimeMs).toISOString(),
			});
		} catch {
			// 被保留策略删除：跳过。
		}
	}
	return listings.sort((left, right) => right.modifiedAtIso.localeCompare(left.modifiedAtIso));
}

// 最近写入的那个分段里的最后 N 行（跳过分段头），可按子串过滤。
export async function readRuntimeProcessStderrMirrorTailLines(input: {
	port?: number;
	lineCount: number;
	grep?: string;
	directoryPath?: string;
}): Promise<{ filePath: string | null; lines: string[] }> {
	const [newest] = await listRuntimeProcessStderrMirrorSegments(input);
	if (!newest) return { filePath: null, lines: [] };
	const text = await readFile(newest.filePath, "utf8");
	const lines = text
		.split("\n")
		.filter((line) => line.length > 0 && !line.startsWith("{"))
		.filter((line) => (input.grep ? line.includes(input.grep) : true));
	return { filePath: newest.filePath, lines: lines.slice(-input.lineCount) };
}
