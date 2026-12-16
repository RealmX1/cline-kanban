import { lstat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	evaluateMigrationCoverageExclusion,
	type MigrationExclusionCategory,
} from "../peer-kanban-instance-access/migration-coverage-exclusion-policy";
import {
	DEFAULT_MAX_EXTRACTED_BYTES,
	DEFAULT_MAX_FILES_PER_TRANSFER,
	type FileExchangeSkippedEntry,
} from "./file-exchange-contract";

// Quota-Blind 防线：不导入 subscription-quota 模块，直接按标准存储目录名与默认根路径硬拒绝。
const QUOTA_CONTROL_PLANE_DIRECTORY_NAME = "kanban-quota-control-plane" as const;

export interface CollectedSourceFile {
	absolutePath: string;
	relativePath: string;
	byteLength: number;
}

export interface FileExchangePolicyViolation {
	path: string;
	reason: string;
	category:
		| MigrationExclusionCategory
		| "quota_blind_isolation"
		| "git_internal"
		| "invalid_path"
		| "non_regular_file";
}

export class FileExchangePolicyError extends Error {
	readonly violations: readonly FileExchangePolicyViolation[];

	constructor(message: string, violations: readonly FileExchangePolicyViolation[]) {
		super(message);
		this.name = "FileExchangePolicyError";
		this.violations = violations;
	}
}

function isPathInsideOrEqual(rootPath: string, candidatePath: string): boolean {
	const rel = relative(resolve(rootPath), resolve(candidatePath));
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function isQuotaBlindPath(candidatePath: string): boolean {
	const normalized = candidatePath.replaceAll("\\", "/");
	const segments = normalized.split("/").filter((segment) => segment.length > 0);
	if (segments.some((segment) => segment.toLowerCase() === QUOTA_CONTROL_PLANE_DIRECTORY_NAME)) {
		return true;
	}
	const defaultQuotaRoot = join(homedir(), ".cline", QUOTA_CONTROL_PLANE_DIRECTORY_NAME);
	return isPathInsideOrEqual(defaultQuotaRoot, candidatePath);
}

function splitAndValidateSafeRelativePath(relativePath: string): string[] | null {
	if (!relativePath || relativePath.startsWith("/") || relativePath.includes("\\") || relativePath.includes("\0")) {
		return null;
	}
	const segments = relativePath.split("/");
	if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
		return null;
	}
	return segments;
}

/**
 * 判定一条相对路径是否触发凭据、Quota-Blind 或 `.git` 硬拒绝（双端强制、无例外）。
 */
export function evaluateHardBlockedRelativePath(relativePath: string): FileExchangePolicyViolation | null {
	const segments = splitAndValidateSafeRelativePath(relativePath);
	if (!segments) {
		return {
			path: relativePath,
			category: "invalid_path",
			reason: "相对路径不合法（禁止绝对路径、反斜杠、NUL 或 .. 穿越）。",
		};
	}
	if (segments.some((segment) => segment.toLowerCase() === QUOTA_CONTROL_PLANE_DIRECTORY_NAME)) {
		return {
			path: relativePath,
			category: "quota_blind_isolation",
			reason: "禁止传输 Quota-Blind 配额控制面路径。",
		};
	}
	if (segments.some((segment) => segment.toLowerCase() === ".git")) {
		return {
			path: relativePath,
			category: "git_internal",
			reason: "禁止传输 .git 内部元数据目录。",
		};
	}
	const exclusion = evaluateMigrationCoverageExclusion(relativePath);
	if (exclusion.excluded && exclusion.category === "credentials_and_secrets") {
		return {
			path: relativePath,
			category: "credentials_and_secrets",
			reason: `命中凭据/密钥硬排除规则（${exclusion.matchedRule ?? "credentials_and_secrets"}）。`,
		};
	}
	return null;
}

/**
 * 接收端二次核验：校验归档内全部相对路径不越界、不含凭据、不触碰 Quota-Blind 或 `.git`。
 */
export function validateRelativePathsForFileExchangeInbound(relativePaths: readonly string[]): void {
	const violations: FileExchangePolicyViolation[] = [];
	const seen = new Set<string>();
	for (const relativePath of relativePaths) {
		if (seen.has(relativePath)) {
			violations.push({
				path: relativePath,
				category: "invalid_path",
				reason: "文件集包含重复路径。",
			});
			continue;
		}
		seen.add(relativePath);
		const violation = evaluateHardBlockedRelativePath(relativePath);
		if (violation) {
			violations.push(violation);
		}
	}
	if (violations.length > 0) {
		const sample = violations
			.slice(0, 5)
			.map((item) => `${item.path}（${item.reason}）`)
			.join("；");
		const suffix = violations.length > 5 ? ` 等共 ${violations.length} 项` : "";
		throw new FileExchangePolicyError(`接收端安全策略已拒绝该传输：${sample}${suffix}`, violations);
	}
}

function sanitizeTopLevelSegmentName(rawName: string): string {
	const trimmed = rawName.trim();
	if (
		!trimmed ||
		trimmed === "." ||
		trimmed === ".." ||
		trimmed.includes("/") ||
		trimmed.includes("\\") ||
		trimmed.includes("\0")
	) {
		throw new FileExchangePolicyError(`来源文件或目录名不合法：${rawName}`, [
			{ path: rawName, category: "invalid_path", reason: "顶层名称包含非法路径字符。" },
		]);
	}
	return trimmed;
}

export interface CollectSourceFilesResult {
	files: CollectedSourceFile[];
	totalBytes: number;
	skippedEntries: FileExchangeSkippedEntry[];
}

/**
 * 发送端扫描来源路径：
 * - 凭据/密钥、Quota-Blind 路径、`.git`、符号链接与特殊文件默认硬拒绝（fail-closed）；
 * - 扫描目录时遇到 `node_modules` / 构建缓存 / 运行时锁等可重建噪声目录默认自动跳过并回报（`strictNoSkip` 可关闭）；
 * - 显式传入的单个文件（例如直接指定 `dist/report.html`）绕过构建目录跳过，但仍严格过凭据与安全门禁。
 */
export async function collectSourceFilesForFileExchange(input: {
	sourcePaths: readonly string[];
	baseDirectory?: string;
	strictNoSkip?: boolean;
	maxFiles?: number;
	maxTotalBytes?: number;
}): Promise<CollectSourceFilesResult> {
	const maxFiles = input.maxFiles ?? DEFAULT_MAX_FILES_PER_TRANSFER;
	const maxTotalBytes = input.maxTotalBytes ?? DEFAULT_MAX_EXTRACTED_BYTES;
	const baseDir = input.baseDirectory ? resolve(input.baseDirectory) : process.cwd();
	const collected: CollectedSourceFile[] = [];
	const skippedEntries: FileExchangeSkippedEntry[] = [];
	const violations: FileExchangePolicyViolation[] = [];
	const seenRelativePaths = new Set<string>();
	let totalBytes = 0;

	const recordFile = (absolutePath: string, relativePath: string, byteLength: number): void => {
		if (seenRelativePaths.has(relativePath)) {
			violations.push({
				path: relativePath,
				category: "invalid_path",
				reason: "来源路径展开后出现同名目标路径冲突。",
			});
			return;
		}
		seenRelativePaths.add(relativePath);
		totalBytes += byteLength;
		collected.push({ absolutePath, relativePath, byteLength });
	};

	for (const rawSourcePath of input.sourcePaths) {
		const candidatePath = isAbsolute(rawSourcePath) ? resolve(rawSourcePath) : resolve(baseDir, rawSourcePath);
		if (isQuotaBlindPath(candidatePath)) {
			violations.push({
				path: rawSourcePath,
				category: "quota_blind_isolation",
				reason: "禁止从 Quota-Blind 配额控制面目录读取文件。",
			});
			continue;
		}
		const rootInfo = await lstat(candidatePath).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return null;
			throw error;
		});
		if (!rootInfo) {
			throw new Error(`来源路径不存在：${rawSourcePath}`);
		}
		if (rootInfo.isSymbolicLink()) {
			violations.push({
				path: rawSourcePath,
				category: "non_regular_file",
				reason: "禁止传输符号链接（防路径逃逸）。",
			});
			continue;
		}
		const rootRealPath = await realpath(candidatePath);
		if (isQuotaBlindPath(rootRealPath)) {
			violations.push({
				path: rawSourcePath,
				category: "quota_blind_isolation",
				reason: "解析后的真实路径落入 Quota-Blind 配额控制面目录。",
			});
			continue;
		}
		const topName = sanitizeTopLevelSegmentName(basename(rootRealPath));

		if (rootInfo.isFile()) {
			// 对显式单文件，先检查其完整真实路径上的敏感祖先（如 ~/.ssh/id_rsa 或 .aws/credentials），再检查包内相对名。
			const normalizedRealRelative = rootRealPath.replaceAll("\\", "/").replace(/^\/+/u, "");
			const realExclusion = evaluateMigrationCoverageExclusion(normalizedRealRelative);
			if (realExclusion.excluded && realExclusion.category === "credentials_and_secrets") {
				violations.push({
					path: rawSourcePath,
					category: "credentials_and_secrets",
					reason: `来源文件命中凭据/密钥硬排除规则（${realExclusion.matchedRule ?? "credentials_and_secrets"}）。`,
				});
				continue;
			}
			const relViolation = evaluateHardBlockedRelativePath(topName);
			if (relViolation) {
				violations.push({ ...relViolation, path: rawSourcePath });
				continue;
			}
			recordFile(rootRealPath, topName, rootInfo.size);
			continue;
		}

		if (!rootInfo.isDirectory()) {
			violations.push({
				path: rawSourcePath,
				category: "non_regular_file",
				reason: "只允许传输普通文件或目录（拒绝 FIFO、socket 或设备文件）。",
			});
			continue;
		}

		const topViolation = evaluateHardBlockedRelativePath(topName);
		if (topViolation) {
			violations.push({ ...topViolation, path: rawSourcePath });
			continue;
		}
		// 显式目录也检查真实路径是否本身位于 .ssh/.aws/.gnupg 等敏感目录内。
		const normalizedDirPath = rootRealPath.replaceAll("\\", "/").replace(/^\/+/u, "");
		const dirRealExclusion = evaluateMigrationCoverageExclusion(`${normalizedDirPath}/placeholder`);
		if (dirRealExclusion.excluded && dirRealExclusion.category === "credentials_and_secrets") {
			violations.push({
				path: rawSourcePath,
				category: "credentials_and_secrets",
				reason: `来源目录命中凭据/密钥硬排除规则（${dirRealExclusion.matchedRule ?? "credentials_and_secrets"}）。`,
			});
			continue;
		}

		const visitedDirRealPaths = new Set<string>([rootRealPath]);
		const walkDirectory = async (currentDirRealPath: string, relativePrefix: string): Promise<void> => {
			const entries = await readdir(currentDirRealPath, { withFileTypes: true });
			entries.sort((left, right) => left.name.localeCompare(right.name));
			for (const entry of entries) {
				const entryPath = join(currentDirRealPath, entry.name);
				const entryRelPath = `${relativePrefix}/${entry.name}`;
				const entryInfo = await lstat(entryPath);
				if (entryInfo.isSymbolicLink()) {
					if (input.strictNoSkip) {
						violations.push({
							path: entryRelPath,
							category: "non_regular_file",
							reason: "目录包含符号链接，strictNoSkip 模式下拒绝。",
						});
					} else {
						skippedEntries.push({
							relativePath: entryRelPath,
							category: "symlink_or_non_regular",
							rule: "symlink",
						});
					}
					continue;
				}
				if (entryInfo.isDirectory()) {
					if (entry.name.toLowerCase() === ".git") {
						skippedEntries.push({
							relativePath: entryRelPath,
							category: "git_internal",
							rule: "dir:.git",
						});
						continue;
					}
					const dirExclusion = evaluateMigrationCoverageExclusion(`${entryRelPath}/__probe__`);
					if (dirExclusion.excluded) {
						if (dirExclusion.category === "credentials_and_secrets") {
							violations.push({
								path: entryRelPath,
								category: "credentials_and_secrets",
								reason: `目录包含敏感凭据子目录（${dirExclusion.matchedRule ?? "credentials_and_secrets"}）。`,
							});
							continue;
						}
						if (!input.strictNoSkip) {
							skippedEntries.push({
								relativePath: entryRelPath,
								category: dirExclusion.category ?? "excluded",
								rule: dirExclusion.matchedRule ?? "policy",
							});
							continue;
						}
					}
					const childRealPath = await realpath(entryPath);
					if (!isPathInsideOrEqual(rootRealPath, childRealPath) || isQuotaBlindPath(childRealPath)) {
						violations.push({
							path: entryRelPath,
							category: "invalid_path",
							reason: "子目录真实路径逃出来源根目录或落入禁止区域。",
						});
						continue;
					}
					if (visitedDirRealPaths.has(childRealPath)) continue;
					visitedDirRealPaths.add(childRealPath);
					await walkDirectory(childRealPath, entryRelPath);
					continue;
				}
				if (!entryInfo.isFile()) {
					if (input.strictNoSkip) {
						violations.push({
							path: entryRelPath,
							category: "non_regular_file",
							reason: "目录包含非普通文件（FIFO/socket/设备）。",
						});
					} else {
						skippedEntries.push({
							relativePath: entryRelPath,
							category: "symlink_or_non_regular",
							rule: "non_regular_file",
						});
					}
					continue;
				}
				const hardViolation = evaluateHardBlockedRelativePath(entryRelPath);
				if (hardViolation) {
					violations.push(hardViolation);
					continue;
				}
				const fileExclusion = evaluateMigrationCoverageExclusion(entryRelPath);
				if (fileExclusion.excluded && fileExclusion.category !== "credentials_and_secrets" && !input.strictNoSkip) {
					skippedEntries.push({
						relativePath: entryRelPath,
						category: fileExclusion.category ?? "excluded",
						rule: fileExclusion.matchedRule ?? "policy",
					});
					continue;
				}
				const fileRealPath = await realpath(entryPath);
				if (!isPathInsideOrEqual(rootRealPath, fileRealPath) || isQuotaBlindPath(fileRealPath)) {
					violations.push({
						path: entryRelPath,
						category: "invalid_path",
						reason: "文件真实路径逃出来源根目录或落入禁止区域。",
					});
					continue;
				}
				recordFile(fileRealPath, entryRelPath, entryInfo.size);
			}
		};

		await walkDirectory(rootRealPath, topName);
	}

	if (violations.length > 0) {
		const sample = violations
			.slice(0, 5)
			.map((item) => `${item.path}（${item.reason}）`)
			.join("；");
		const suffix = violations.length > 5 ? ` 等共 ${violations.length} 项` : "";
		throw new FileExchangePolicyError(
			`发送端安全策略已拒绝该传输（含敏感/非法条目）：${sample}${suffix}`,
			violations,
		);
	}
	if (collected.length === 0) {
		throw new Error("来源路径中没有可传输的普通文件。");
	}
	if (collected.length > maxFiles) {
		throw new Error(`单次传输文件数超出上限（${collected.length} > ${maxFiles}）。`);
	}
	if (totalBytes > maxTotalBytes) {
		throw new Error(
			`单次传输明文总大小超出上限（${Math.ceil(totalBytes / 1024 / 1024)} MiB > ${Math.floor(maxTotalBytes / 1024 / 1024)} MiB）。`,
		);
	}

	collected.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
	return { files: collected, totalBytes, skippedEntries };
}
