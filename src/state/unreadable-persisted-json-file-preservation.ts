// fail-open 的持久 store 读到解析不了的文件时，先把原文另存一份再继续降级。
//
// 背景：若干 workspace 级 store（回收期限、待答决策、暂存 prompt、exploratory findings、提交来源）的读路径
// 在 JSON 损坏或 schema 不符时按「空集合」处理——这本身是刻意的安全方向（宁可少做也不阻断启动）。
// 问题在下一步：随后的任何一次写入都会把这份「空集合 + 新记录」整体覆盖回原文件，损坏前的内容连同损坏证据
// 一起消失，事后既无法排查成因，也无法人工抢救。
//
// 做法：检测到不可读时**复制**（不是 rename）原文到另存目录，并留一行 stderr。
// 用复制而不是改名：原文件留在原处，要求完整读取的路径（例如重复项目合并前的检查）仍然会如实失败，
// 而不是看到「文件不存在」就当作空继续。同一份损坏内容（按路径 + 大小 + 修改时刻识别）每个进程只另存成功
// 一次，避免高频读路径把目录刷满；另存失败的下次还会再试。
//
// 另存目录在运行时数据根下单独一处（`~/.cline/kanban/unreadable-persisted-state-preservation/`，按原文件相对
// 数据根的目录分层），**不放进 workspace 目录**：重复项目合并会逐个检查 workspace 目录里的文件，遇到不认识的
// 就拒绝合并，副本放在原处会让这个项目从此合并不了。
//
// 契约：永不抛错；另存失败只留 stderr，不改变调用方原有的降级语义。

import { createHash } from "node:crypto";
import { copyFile, mkdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";

import { getRuntimeHomePath } from "./runtime-home-path";

export const UNREADABLE_PERSISTED_STATE_PRESERVATION_ROOT_ENV_VAR =
	"KANBAN_UNREADABLE_PERSISTED_STATE_PRESERVATION_ROOT";

const preservedUnreadableFileVersions = new Set<string>();

export function getUnreadablePersistedStatePreservationRootPath(): string {
	return (
		process.env[UNREADABLE_PERSISTED_STATE_PRESERVATION_ROOT_ENV_VAR] ||
		join(getRuntimeHomePath(), "unreadable-persisted-state-preservation")
	);
}

function buildPreservedUnreadableFilePath(filePath: string, nowEpochMs: number): string {
	const stamp = new Date(nowEpochMs).toISOString().replace(/:/gu, "-").replace(".", "-");
	const name = basename(filePath);
	const stem = name.endsWith(".json") ? name.slice(0, -".json".length) : name;
	const sourceDirectoryPath = dirname(filePath);
	const relativeSourceDirectoryPath = relative(getRuntimeHomePath(), sourceDirectoryPath);
	const preservationSubdirectory =
		relativeSourceDirectoryPath.length > 0 &&
		!relativeSourceDirectoryPath.startsWith("..") &&
		!isAbsolute(relativeSourceDirectoryPath)
			? relativeSourceDirectoryPath
			: `external-${createHash("sha256").update(sourceDirectoryPath).digest("hex").slice(0, 12)}`;
	return join(
		getUnreadablePersistedStatePreservationRootPath(),
		preservationSubdirectory,
		`${stem}.unreadable-${stamp}.json`,
	);
}

export async function preserveUnreadablePersistedJsonFileBeforeFailOpenFallback(input: {
	filePath: string;
	storeLabel: string;
	reason: string;
	nowEpochMs?: number;
}): Promise<string | null> {
	try {
		const fileStats = await stat(input.filePath);
		const versionKey = `${input.filePath}\u0000${fileStats.size}\u0000${fileStats.mtimeMs}`;
		if (preservedUnreadableFileVersions.has(versionKey)) return null;
		const preservedFilePath = buildPreservedUnreadableFilePath(input.filePath, input.nowEpochMs ?? Date.now());
		await mkdir(dirname(preservedFilePath), { recursive: true, mode: 0o700 });
		await copyFile(input.filePath, preservedFilePath);
		// 复制成功才登记：失败的下次还要再试，否则之后的 fail-open 写入会覆盖掉唯一的原件。
		preservedUnreadableFileVersions.add(versionKey);
		process.stderr.write(
			`[warn] [persisted-state] unreadable_file_preserved store=${input.storeLabel} file=${input.filePath} preservedAs=${preservedFilePath} reason=${JSON.stringify(input.reason)}\n`,
		);
		return preservedFilePath;
	} catch (error) {
		try {
			process.stderr.write(
				`[warn] [persisted-state] unreadable_file_preservation_failed store=${input.storeLabel} file=${input.filePath} reason=${JSON.stringify(input.reason)} error=${JSON.stringify(error instanceof Error ? error.message : String(error))}\n`,
			);
		} catch {
			// 连 stderr 都写不了时只能放弃。
		}
		return null;
	}
}

export function describeUnreadablePersistedJsonFailure(error: unknown): string {
	if (error instanceof Error) return error.message.slice(0, 500);
	return String(error).slice(0, 500);
}
