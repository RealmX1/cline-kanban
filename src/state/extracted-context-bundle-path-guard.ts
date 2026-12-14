import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { getRuntimeHomePath } from "./runtime-home-path";

export function getSessionProgressiveContextBundlesRootDirectoryPath(): string {
	return join(getRuntimeHomePath(), "session-progressive-context-bundles");
}

export interface ValidateExtractedContextBundleDirectoryOptions {
	expectedWorkspaceId?: string | null;
	expectedTaskId?: string | null;
}

async function isRegularFile(filePath: string): Promise<boolean> {
	try {
		return (await stat(filePath)).isFile();
	} catch {
		return false;
	}
}

/**
 * 校验提取上下文包目录是否真实存在、位于受控的 `session-progressive-context-bundles` 根目录之内，
 * 且精确对应叶级包目录 `<workspaceId>/<taskId>/<bundleId>`（含 manifest.json 与 00-condensed-context.md）。
 * 解析真实符号链接路径并阻断 `..`、软链逃逸、父级目录放行与跨任务/跨项目目录访问，返回规范实路径或 `null`。
 */
export async function resolveValidatedExtractedContextBundleDirectoryPath(
	candidatePath: string | null | undefined,
	options: ValidateExtractedContextBundleDirectoryOptions = {},
): Promise<string | null> {
	const trimmed = candidatePath?.trim();
	if (!trimmed || !isAbsolute(trimmed)) {
		return null;
	}
	const rootPath = resolve(getSessionProgressiveContextBundlesRootDirectoryPath());
	let canonicalRoot: string;
	let canonicalCandidate: string;
	try {
		canonicalRoot = await realpath(rootPath);
		canonicalCandidate = await realpath(trimmed);
		const candidateStat = await stat(canonicalCandidate);
		if (!candidateStat.isDirectory()) {
			return null;
		}
	} catch {
		return null;
	}
	const rel = relative(canonicalRoot, canonicalCandidate);
	if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
		return null;
	}
	const segments = rel.split(sep).filter(Boolean);
	// 必须严格是叶级 3 段路径：<encodeURIComponent(workspaceId)>/<encodeURIComponent(taskId)>/<bundleId>
	if (segments.length !== 3) {
		return null;
	}
	const [workspaceSegment, taskSegment] = segments;
	if (options.expectedWorkspaceId && workspaceSegment !== encodeURIComponent(options.expectedWorkspaceId)) {
		return null;
	}
	if (options.expectedTaskId && taskSegment !== encodeURIComponent(options.expectedTaskId)) {
		return null;
	}
	const [hasManifest, hasCondensed] = await Promise.all([
		isRegularFile(join(canonicalCandidate, "manifest.json")),
		isRegularFile(join(canonicalCandidate, "00-condensed-context.md")),
	]);
	if (!hasManifest || !hasCondensed) {
		return null;
	}
	return canonicalCandidate;
}
