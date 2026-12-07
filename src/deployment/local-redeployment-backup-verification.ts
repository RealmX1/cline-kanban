import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, readlink, realpath, symlink } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { readRegisteredWorkspaceIdsForRawSnapshot, readRegisteredWorkspaceRawSnapshot } from "../state/workspace-state";
import {
	cloneVerifiedPreservedFile,
	compareDeterministicCodeUnits,
	computeCompletedBackupEntryManifestSha256,
	computeDirectoryFingerprintFromFileManifest,
	hashRegularFileStream,
	isPathEqualOrInside,
	isUnaliasedDirectoryPathInsideRoot,
	joinManifestRelativePath,
	listLocalPreservedRuntimeEntryNames,
	normalizeManifestRelativePath,
	type RuntimeStateBackupCheckpointManifestV2,
	readStatSnapshot,
	resolveCanonicalPathHandlingMissingTail,
	resolveVerifiedBackupDestinationWithinOwner,
	runtimeStateBackupCheckpointManifestV2Schema,
	verifySqliteDatabaseQuickCheckReadOnly,
} from "./local-redeployment-incremental-backup";
import {
	localRedeploymentSha256,
	readFrozenLocalRedeploymentRequest,
	readLocalRedeploymentJson,
} from "./local-redeployment-preparation";

export interface LocalRedeploymentBackupVerificationIssue {
	entryName?: string;
	path: string;
	reason: string;
}

export interface LocalRedeploymentBackupVerificationResult {
	ok: boolean;
	executionDirectory: string;
	checkedEntryCount: number;
	checkedFileCount: number;
	checkedBytes: number;
	checkedSqliteDatabaseCount: number;
	drillRestore: {
		performed: boolean;
		directory: string | null;
		loadedWorkspaceIds: string[];
		workspaceCount: number;
	};
	issues: LocalRedeploymentBackupVerificationIssue[];
	elapsedMs: number;
}

interface BackupReceiptEntry {
	entryName?: string;
	source: string;
	destination: string;
	preservedFingerprint: string;
	reusedFromExecutionDirectory?: string;
}

interface BackupReceipt {
	backupRoot: string;
	currentEntryBackups: BackupReceiptEntry[];
	referencedBackupOwnerDirectories?: string[];
	retiredHistoricalCheckpointFilenames?: string[];
	retiredHistoricalEntryNames?: string[];
	completedEntryManifestSha256?: string;
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isBackupReceipt(value: unknown): value is BackupReceipt {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Record<string, unknown>;
	if (typeof candidate.backupRoot !== "string" || !Array.isArray(candidate.currentEntryBackups)) return false;
	if (
		candidate.retiredHistoricalCheckpointFilenames !== undefined &&
		!isStringArray(candidate.retiredHistoricalCheckpointFilenames)
	) {
		return false;
	}
	if (candidate.retiredHistoricalEntryNames !== undefined && !isStringArray(candidate.retiredHistoricalEntryNames)) {
		return false;
	}
	if (
		candidate.completedEntryManifestSha256 !== undefined &&
		typeof candidate.completedEntryManifestSha256 !== "string"
	) {
		return false;
	}
	return candidate.currentEntryBackups.every(
		(entry) =>
			entry &&
			typeof entry === "object" &&
			typeof (entry as Record<string, unknown>).source === "string" &&
			typeof (entry as Record<string, unknown>).destination === "string" &&
			typeof (entry as Record<string, unknown>).preservedFingerprint === "string",
	);
}

async function resolveEntryName(
	entry: BackupReceiptEntry,
	backupRoot: string,
	runtimeHomeFromFrozen: string | null,
): Promise<string | null> {
	if (typeof entry.entryName === "string" && entry.entryName.length > 0) return entry.entryName;
	if (runtimeHomeFromFrozen && isPathEqualOrInside(entry.source, runtimeHomeFromFrozen)) {
		const rel = relative(runtimeHomeFromFrozen, entry.source);
		if (rel && !rel.startsWith("..")) return rel;
	}
	if (isPathEqualOrInside(entry.destination, backupRoot)) {
		const rel = relative(backupRoot, entry.destination);
		if (rel && !rel.startsWith("..")) return rel;
	}
	return null;
}

export async function verifyLocalRedeploymentRuntimeStateBackup(input: {
	executionDirectory: string;
	drillRestoreDirectory?: string;
}): Promise<LocalRedeploymentBackupVerificationResult> {
	const startedAt = performance.now();
	const issues: LocalRedeploymentBackupVerificationIssue[] = [];
	const executionDirectory = await realpath(input.executionDirectory);
	const receiptPath = join(executionDirectory, "runtime-state-backup-receipt.json");
	let checkedEntryCount = 0;
	let checkedFileCount = 0;
	let checkedBytes = 0;
	let checkedSqliteDatabaseCount = 0;
	const drillRestore = {
		performed: false,
		directory: null as string | null,
		loadedWorkspaceIds: [] as string[],
		workspaceCount: 0,
	};

	const rawReceipt = await readLocalRedeploymentJson(receiptPath).catch((error: unknown) => {
		issues.push({ path: receiptPath, reason: `读取备份回执失败：${String(error)}` });
		return null;
	});
	if (!rawReceipt || !isBackupReceipt(rawReceipt)) {
		if (!issues.length) issues.push({ path: receiptPath, reason: "备份回执缺失或结构无效" });
		return {
			ok: false,
			executionDirectory,
			checkedEntryCount,
			checkedFileCount,
			checkedBytes,
			checkedSqliteDatabaseCount,
			drillRestore,
			issues,
			elapsedMs: performance.now() - startedAt,
		};
	}

	const progressPath = join(executionDirectory, "runtime-state-backup-progress.json");
	const progressStat = await lstat(progressPath).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		issues.push({ path: progressPath, reason: `检查备份进度文件失败：${String(error)}` });
		return "error" as const;
	});
	let progressCompletedEntryManifestSha256: string | null | undefined;
	if (progressStat && progressStat !== "error") {
		if (!progressStat.isFile()) {
			issues.push({ path: progressPath, reason: "备份进度文件不是普通文件" });
		} else {
			const rawProgress = await readLocalRedeploymentJson(progressPath).catch((error: unknown) => {
				issues.push({ path: progressPath, reason: `读取备份进度文件失败：${String(error)}` });
				return null;
			});
			if (!rawProgress || typeof rawProgress !== "object" || Array.isArray(rawProgress)) {
				issues.push({ path: progressPath, reason: "备份进度文件结构无效" });
			} else {
				const progress = rawProgress as Record<string, unknown>;
				if (progress.activeEntryName !== null && progress.activeEntryName !== undefined) {
					issues.push({
						path: progressPath,
						reason: `备份进度显示仍有未收口的活动条目：${String(progress.activeEntryName)}`,
					});
				}
				if (!Array.isArray(progress.pendingEntries)) {
					issues.push({ path: progressPath, reason: "备份进度缺少有效的 pendingEntries 列表" });
				} else if (progress.pendingEntries.length > 0) {
					const pendingNames = progress.pendingEntries
						.map((item) =>
							item && typeof item === "object" && typeof (item as Record<string, unknown>).entryName === "string"
								? (item as Record<string, unknown>).entryName
								: "<unknown>",
						)
						.join(", ");
					issues.push({
						path: progressPath,
						reason: `最近一次备份存在未完成或失败的待补条目：${pendingNames}`,
					});
				}
				if ("completedEntryManifestSha256" in progress) {
					if (progress.completedEntryManifestSha256 === null) {
						progressCompletedEntryManifestSha256 = null;
						issues.push({
							path: progressPath,
							reason: "备份进度尚未写入完成封印摘要，上次备份或续跑可能未完整收口",
						});
					} else if (typeof progress.completedEntryManifestSha256 === "string") {
						progressCompletedEntryManifestSha256 = progress.completedEntryManifestSha256;
					} else {
						issues.push({ path: progressPath, reason: "备份进度中的完成封印摘要字段类型无效" });
					}
				}
			}
		}
	}

	const frozen = await readFrozenLocalRedeploymentRequest(executionDirectory).catch(() => null);
	const runtimeHomeFromFrozen = frozen?.request.runtimeIdentity.runtimeHomeDirectoryPath ?? null;
	const canonicalRuntimeHomeFromFrozen = runtimeHomeFromFrozen
		? await resolveCanonicalPathHandlingMissingTail(runtimeHomeFromFrozen).catch(() => runtimeHomeFromFrozen)
		: null;

	const allowedOwners = new Set<string>([executionDirectory]);
	if (Array.isArray(rawReceipt.referencedBackupOwnerDirectories)) {
		for (const owner of rawReceipt.referencedBackupOwnerDirectories) {
			if (typeof owner !== "string") continue;
			const canonicalOwner = await realpath(owner).catch(() => null);
			if (!canonicalOwner) {
				issues.push({ path: owner, reason: "回执引用的前序备份拥有者目录不存在" });
				continue;
			}
			if (
				canonicalRuntimeHomeFromFrozen &&
				!isPathEqualOrInside(executionDirectory, canonicalRuntimeHomeFromFrozen) &&
				isPathEqualOrInside(canonicalOwner, canonicalRuntimeHomeFromFrozen)
			) {
				issues.push({ path: owner, reason: "前序备份拥有者目录不得位于真实运行目录内" });
				continue;
			}
			allowedOwners.add(canonicalOwner);
		}
	}

	const checkpointsDirectory = join(executionDirectory, "runtime-backup-checkpoints");
	const checkpointFilesOnDisk = (await readdir(checkpointsDirectory).catch(() => []))
		.filter((filename) => filename.endsWith(".json"))
		.sort(compareDeterministicCodeUnits);
	const parsedCheckpointsByFilename = new Map<string, RuntimeStateBackupCheckpointManifestV2>();
	for (const filename of checkpointFilesOnDisk) {
		const checkpointPath = join(checkpointsDirectory, filename);
		const rawCheckpoint = await readLocalRedeploymentJson(checkpointPath).catch(() => null);
		const parsed = runtimeStateBackupCheckpointManifestV2Schema.safeParse(rawCheckpoint);
		if (!parsed.success) {
			issues.push({ path: checkpointPath, reason: "备份检查点目录中存在无效或非 v2 结构的检查点文件" });
			continue;
		}
		parsedCheckpointsByFilename.set(filename, parsed.data);
	}

	if (rawReceipt.currentEntryBackups.length === 0) {
		issues.push({ path: receiptPath, reason: "备份回执不包含任何已保全条目，无法确认备份完整可恢复" });
	}

	const coveredCheckpointFilenames = new Set<string>();
	const coveredEntryNames = new Set<string>();
	const resolvedManifestEntries: Array<{
		entryName: string;
		destination: string;
		preservedFingerprint: string;
	}> = [];
	const verifiedEntries: Array<{
		entryName: string;
		checkpoint: RuntimeStateBackupCheckpointManifestV2;
		canonicalDestination: string;
		canonicalOwnerDirectory: string;
	}> = [];

	for (const entry of rawReceipt.currentEntryBackups) {
		checkedEntryCount++;
		const entryName = await resolveEntryName(entry, rawReceipt.backupRoot, runtimeHomeFromFrozen);
		if (!entryName) {
			issues.push({ path: entry.destination, reason: "无法确定备份条目的逻辑名称，拒绝静默跳过" });
			continue;
		}
		coveredEntryNames.add(entryName);
		resolvedManifestEntries.push({
			entryName,
			destination: entry.destination,
			preservedFingerprint: entry.preservedFingerprint,
		});
		const checkpointFilename = `${localRedeploymentSha256(entryName)}.json`;
		const expectedCheckpointPath = join(checkpointsDirectory, checkpointFilename);
		const checkpoint = parsedCheckpointsByFilename.get(checkpointFilename) ?? null;
		if (!checkpoint) {
			issues.push({
				entryName,
				path: expectedCheckpointPath,
				reason: "缺少与备份回执对应的有效 v2 文件级检查点清单",
			});
			continue;
		}
		coveredCheckpointFilenames.add(checkpointFilename);
		if (checkpoint.destination !== entry.destination) {
			issues.push({
				entryName,
				path: checkpoint.destination,
				reason: `检查点目标路径与回执不一致（期望 ${entry.destination}）`,
			});
			continue;
		}
		const computedFingerprint = computeDirectoryFingerprintFromFileManifest(
			checkpoint.fileManifest,
			checkpoint.directoryModes,
		);
		if (
			checkpoint.preservedFingerprint !== entry.preservedFingerprint ||
			computedFingerprint !== checkpoint.preservedFingerprint
		) {
			issues.push({
				entryName,
				path: expectedCheckpointPath,
				reason: "检查点 preservedFingerprint 与文件清单归约摘要不一致",
			});
			continue;
		}
		const declaredOwnerDirectory = checkpoint.reusedFromExecutionDirectory ?? executionDirectory;
		const canonicalOwnerDirectory = await realpath(declaredOwnerDirectory).catch(() => null);
		if (!canonicalOwnerDirectory || !allowedOwners.has(canonicalOwnerDirectory)) {
			issues.push({
				entryName,
				path: declaredOwnerDirectory,
				reason: "备份副本所属执行目录未经本回执归属核验",
			});
			continue;
		}
		const canonicalDestination = await resolveVerifiedBackupDestinationWithinOwner({
			canonicalOwnerDirectory,
			entryName,
			candidateDestination: checkpoint.destination,
		});
		if (!canonicalDestination) {
			issues.push({
				entryName,
				path: checkpoint.destination,
				reason: "备份副本路径脱离所属执行目录的合法备份根或存在符号链接重定向",
			});
			continue;
		}
		if (
			canonicalRuntimeHomeFromFrozen &&
			!isPathEqualOrInside(canonicalOwnerDirectory, canonicalRuntimeHomeFromFrozen) &&
			isPathEqualOrInside(canonicalDestination, canonicalRuntimeHomeFromFrozen)
		) {
			issues.push({
				entryName,
				path: canonicalDestination,
				reason: "备份副本路径指向真实运行目录内部，不是独立副本",
			});
			continue;
		}

		let entryHasIssues = false;
		const isDirectoryEntry = Object.keys(checkpoint.directoryModes).length > 0;
		for (const [relDir, expectedMode] of Object.entries(checkpoint.directoryModes)) {
			if (relDir.split("/").includes("..")) {
				issues.push({ entryName, path: relDir, reason: "检查点目录清单包含越界相对路径" });
				entryHasIssues = true;
				continue;
			}
			const dirPath = joinManifestRelativePath(canonicalDestination, relDir);
			if (!(await isUnaliasedDirectoryPathInsideRoot(canonicalDestination, dirPath))) {
				issues.push({ entryName, path: dirPath, reason: "备份目录不存在或沿符号链接越界" });
				entryHasIssues = true;
				continue;
			}
			const dirStat = await readStatSnapshot(dirPath).catch(() => null);
			if (!dirStat?.stats.isDirectory()) {
				issues.push({ entryName, path: dirPath, reason: "备份目录缺失或不再是目录" });
				entryHasIssues = true;
				continue;
			}
			if (dirStat.snapshot.mode !== expectedMode) {
				issues.push({
					entryName,
					path: dirPath,
					reason: `备份目录权限不一致（期望 ${expectedMode.toString(8)}，实际 ${dirStat.snapshot.mode.toString(8)}）`,
				});
				entryHasIssues = true;
			}
		}

		const expectedFilePaths = new Set(checkpoint.fileManifest.map((item) => item.preservedRelativePath));
		const expectedDirectoryPaths = new Set(Object.keys(checkpoint.directoryModes));
		if (isDirectoryEntry && !entryHasIssues) {
			const scanExtraEntries = async (currentDir: string, relDir: string): Promise<void> => {
				const children = (await readdir(currentDir).catch(() => [])).sort(compareDeterministicCodeUnits);
				for (const childName of children) {
					const childRel = normalizeManifestRelativePath(relDir ? `${relDir}/${childName}` : childName);
					const childPath = join(currentDir, childName);
					const childStat = await readStatSnapshot(childPath).catch(() => null);
					if (!childStat) continue;
					if (childStat.stats.isDirectory()) {
						if (!expectedDirectoryPaths.has(childRel)) {
							issues.push({ entryName, path: childPath, reason: "备份目录包含清单外的多余子目录" });
							entryHasIssues = true;
							continue;
						}
						await scanExtraEntries(childPath, childRel);
					} else if (!expectedFilePaths.has(childRel)) {
						issues.push({ entryName, path: childPath, reason: "备份目录包含清单外的多余残留文件" });
						entryHasIssues = true;
					}
				}
			};
			await scanExtraEntries(canonicalDestination, "");
		}

		for (const fileEntry of checkpoint.fileManifest) {
			if (fileEntry.preservedRelativePath.split("/").includes("..")) {
				issues.push({ entryName, path: fileEntry.preservedRelativePath, reason: "检查点文件清单包含越界相对路径" });
				entryHasIssues = true;
				continue;
			}
			const filePath = joinManifestRelativePath(canonicalDestination, fileEntry.preservedRelativePath);
			if (!isPathEqualOrInside(filePath, canonicalDestination)) {
				issues.push({ entryName, path: filePath, reason: "备份文件路径越出所属副本目录" });
				entryHasIssues = true;
				continue;
			}
			if (
				fileEntry.preservedRelativePath !== "" &&
				!(await isUnaliasedDirectoryPathInsideRoot(canonicalDestination, dirname(filePath)))
			) {
				issues.push({ entryName, path: filePath, reason: "备份文件父目录存在符号链接重定向" });
				entryHasIssues = true;
				continue;
			}
			const statResult = await readStatSnapshot(filePath).catch(() => null);
			if (!statResult) {
				issues.push({ entryName, path: filePath, reason: "备份副本文件缺失" });
				entryHasIssues = true;
				continue;
			}
			if (fileEntry.kind === "symlink") {
				checkedFileCount++;
				if (!statResult.stats.isSymbolicLink()) {
					issues.push({ entryName, path: filePath, reason: "符号链接副本类型已变化" });
					entryHasIssues = true;
					continue;
				}
				const target = await readlink(filePath).catch(() => null);
				if (target !== fileEntry.symlinkTarget) {
					issues.push({
						entryName,
						path: filePath,
						reason: `符号链接目标不一致（期望 ${fileEntry.symlinkTarget}，实际 ${String(target)}）`,
					});
					entryHasIssues = true;
				}
				continue;
			}
			if (!statResult.stats.isFile()) {
				issues.push({ entryName, path: filePath, reason: "备份副本不是普通文件" });
				entryHasIssues = true;
				continue;
			}
			const expectedFileMode =
				fileEntry.kind === "workspace_snapshot_file" ? fileEntry.mode : fileEntry.preservedStat.mode;
			if (statResult.snapshot.mode !== expectedFileMode) {
				issues.push({
					entryName,
					path: filePath,
					reason: `备份文件权限不一致（期望 ${expectedFileMode.toString(8)}，实际 ${statResult.snapshot.mode.toString(8)}）`,
				});
				entryHasIssues = true;
			}
			const hashed = await hashRegularFileStream(filePath).catch((error: unknown) => {
				issues.push({ entryName, path: filePath, reason: `读取备份副本计算摘要失败：${String(error)}` });
				entryHasIssues = true;
				return null;
			});
			if (!hashed) continue;
			checkedFileCount++;
			checkedBytes += hashed.bytesRead;
			if (hashed.sha256 !== fileEntry.preservedSha256) {
				issues.push({
					entryName,
					path: filePath,
					reason: `文件内容 SHA-256 校验不匹配（期望 ${fileEntry.preservedSha256}，实际 ${hashed.sha256}）`,
				});
				entryHasIssues = true;
				continue;
			}
			if (fileEntry.kind === "sqlite") {
				checkedSqliteDatabaseCount++;
				const sqliteIssue = await verifySqliteDatabaseQuickCheckReadOnly(filePath);
				if (sqliteIssue) {
					issues.push({ entryName, path: filePath, reason: sqliteIssue });
					entryHasIssues = true;
				}
			}
		}

		if (!entryHasIssues) {
			verifiedEntries.push({ entryName, checkpoint, canonicalDestination, canonicalOwnerDirectory });
		}
	}

	const retiredHistoricalCheckpointFilenames = rawReceipt.retiredHistoricalCheckpointFilenames ?? [];
	const retiredHistoricalEntryNames = rawReceipt.retiredHistoricalEntryNames ?? [];
	const retiredCheckpointSet = new Set(retiredHistoricalCheckpointFilenames);
	const retiredEntryNameSet = new Set(retiredHistoricalEntryNames);
	for (const checkpointFilename of retiredCheckpointSet) {
		if (coveredCheckpointFilenames.has(checkpointFilename)) {
			issues.push({
				path: join(checkpointsDirectory, checkpointFilename),
				reason: "备份回执同时把同一检查点列为当前条目与历史退场条目",
			});
		}
	}
	for (const retiredEntryName of retiredEntryNameSet) {
		if (coveredEntryNames.has(retiredEntryName)) {
			issues.push({
				entryName: retiredEntryName,
				path: join(executionDirectory, "preserved-runtime-state", retiredEntryName),
				reason: "备份回执同时把同一逻辑条目列为当前条目与历史退场条目",
			});
		}
	}
	const hasRetiredHistoricalItems =
		retiredHistoricalCheckpointFilenames.length > 0 || retiredHistoricalEntryNames.length > 0;
	const expectedCompletedManifestSha256 = computeCompletedBackupEntryManifestSha256({
		currentEntryBackups: resolvedManifestEntries,
		retiredHistoricalCheckpointFilenames,
		retiredHistoricalEntryNames,
	});
	if (rawReceipt.completedEntryManifestSha256 !== undefined) {
		if (rawReceipt.completedEntryManifestSha256 !== expectedCompletedManifestSha256) {
			issues.push({
				path: receiptPath,
				reason: "备份回执的 completedEntryManifestSha256 与当前条目及历史退场清单不一致",
			});
		}
		if (
			progressCompletedEntryManifestSha256 !== undefined &&
			progressCompletedEntryManifestSha256 !== null &&
			progressCompletedEntryManifestSha256 !== rawReceipt.completedEntryManifestSha256
		) {
			issues.push({
				path: progressPath,
				reason: "备份进度与备份回执的 completedEntryManifestSha256 不一致，回执可能已陈旧",
			});
		}
		if (hasRetiredHistoricalItems && progressCompletedEntryManifestSha256 !== expectedCompletedManifestSha256) {
			issues.push({
				path: progressPath,
				reason: "备份回执声明了历史退场条目，但缺少与之匹配的已完成备份进度封印",
			});
		}
	} else if (hasRetiredHistoricalItems) {
		issues.push({
			path: receiptPath,
			reason: "备份回执声明了历史退场条目，但缺少 completedEntryManifestSha256 封印摘要",
		});
	}

	// 核对检查点目录中是否仍有未被回执涵盖（且未在完成封印中登记为历史退场）的条目。
	for (const checkpointFilename of parsedCheckpointsByFilename.keys()) {
		if (!coveredCheckpointFilenames.has(checkpointFilename) && !retiredCheckpointSet.has(checkpointFilename)) {
			issues.push({
				path: join(checkpointsDirectory, checkpointFilename),
				reason: "备份回执遗漏了 runtime-backup-checkpoints 中存在的检查点条目",
			});
		}
	}

	// 核对本执行目录 preserved-runtime-state 下的顶层条目（workspaces 展开到二级）均已在回执或历史退场清单中登记。
	const localBackupRoot = join(executionDirectory, "preserved-runtime-state");
	for (const localEntryName of await listLocalPreservedRuntimeEntryNames(localBackupRoot)) {
		if (!coveredEntryNames.has(localEntryName) && !retiredEntryNameSet.has(localEntryName)) {
			issues.push({
				entryName: localEntryName,
				path: join(localBackupRoot, localEntryName),
				reason: localEntryName.startsWith(`workspaces${sep}`)
					? "备份目录存在未登记在回执中的工作区条目"
					: "备份目录存在未登记在回执中的顶层条目",
			});
		}
	}

	if (input.drillRestoreDirectory) {
		const resolvedDrillRoot = await resolveCanonicalPathHandlingMissingTail(input.drillRestoreDirectory);
		const forbiddenRoots = new Set<string>([executionDirectory, ...allowedOwners]);
		if (canonicalRuntimeHomeFromFrozen) forbiddenRoots.add(canonicalRuntimeHomeFromFrozen);
		for (const entry of rawReceipt.currentEntryBackups) {
			forbiddenRoots.add(await resolveCanonicalPathHandlingMissingTail(dirname(entry.source)));
		}
		for (const forbidden of forbiddenRoots) {
			if (isPathEqualOrInside(resolvedDrillRoot, forbidden) || isPathEqualOrInside(forbidden, resolvedDrillRoot)) {
				issues.push({
					path: resolvedDrillRoot,
					reason: `隔离恢复演练目录不得与真实运行目录或备份执行目录重叠：${forbidden}`,
				});
				return {
					ok: false,
					executionDirectory,
					checkedEntryCount,
					checkedFileCount,
					checkedBytes,
					checkedSqliteDatabaseCount,
					drillRestore,
					issues,
					elapsedMs: performance.now() - startedAt,
				};
			}
		}
		if (issues.length === 0) {
			const restoredRuntimeHome = join(resolvedDrillRoot, "restored-runtime-home");
			if (existsSync(restoredRuntimeHome)) {
				issues.push({
					path: restoredRuntimeHome,
					reason: "隔离恢复演练目标子目录已存在，拒绝覆盖已有目录",
				});
			} else {
				drillRestore.performed = true;
				drillRestore.directory = restoredRuntimeHome;
				try {
					await mkdir(restoredRuntimeHome, { recursive: true, mode: 0o700 });
					const verifiedByEntryName = new Map(verifiedEntries.map((item) => [item.entryName, item] as const));
					for (const { entryName, checkpoint, canonicalDestination } of verifiedEntries) {
						if (entryName.split(sep).includes("..") || entryName.split("/").includes("..")) {
							throw new Error(`备份条目名称越界：${entryName}`);
						}
						const restoredEntryRoot = join(restoredRuntimeHome, entryName);
						if (!isPathEqualOrInside(restoredEntryRoot, restoredRuntimeHome)) {
							throw new Error(`恢复路径越界：${restoredEntryRoot}`);
						}
						const sortedDirs = Object.keys(checkpoint.directoryModes).sort(
							(left, right) => left.length - right.length || compareDeterministicCodeUnits(left, right),
						);
						for (const relDir of sortedDirs) {
							await mkdir(joinManifestRelativePath(restoredEntryRoot, relDir), { recursive: true });
						}
						for (const fileEntry of checkpoint.fileManifest) {
							const src = joinManifestRelativePath(canonicalDestination, fileEntry.preservedRelativePath);
							const dst = joinManifestRelativePath(restoredEntryRoot, fileEntry.preservedRelativePath);
							if (fileEntry.kind === "symlink") {
								await mkdir(dirname(dst), { recursive: true });
								await symlink(fileEntry.symlinkTarget, dst);
							} else {
								const mode =
									fileEntry.kind === "workspace_snapshot_file" ? fileEntry.mode : fileEntry.preservedStat.mode;
								await cloneVerifiedPreservedFile({
									predecessorFilePath: src,
									destinationPath: dst,
									expectedMode: mode,
								});
							}
						}
						const deepestDirs = Object.entries(checkpoint.directoryModes).sort(
							([left], [right]) => right.length - left.length || compareDeterministicCodeUnits(left, right),
						);
						for (const [relDir, mode] of deepestDirs) {
							await chmod(joinManifestRelativePath(restoredEntryRoot, relDir), mode);
						}
					}
					const restoredWorkspacesDir = join(restoredRuntimeHome, "workspaces");
					if (existsSync(restoredWorkspacesDir)) {
						const hasRestoredWorkspaceIndex = verifiedByEntryName.has(join("workspaces", "index.json"));
						const hasRegisteredWorkspaceSnapshotEntry = verifiedEntries.some(
							(entry) => entry.checkpoint.workspaceSnapshotKind !== undefined,
						);
						const workspaceIds = await readRegisteredWorkspaceIdsForRawSnapshot(restoredRuntimeHome, {
							requireExistingIndex: hasRestoredWorkspaceIndex || hasRegisteredWorkspaceSnapshotEntry,
						});
						for (const workspaceId of [...workspaceIds].sort(compareDeterministicCodeUnits)) {
							const snapshot = await readRegisteredWorkspaceRawSnapshot(restoredRuntimeHome, workspaceId);
							const workspaceEntry = verifiedByEntryName.get(join("workspaces", workspaceId));
							if (snapshot.kind === "uninitialized") {
								if (
									workspaceEntry?.checkpoint.workspaceSnapshotKind &&
									workspaceEntry.checkpoint.workspaceSnapshotKind !== "uninitialized"
								) {
									issues.push({
										entryName: join("workspaces", workspaceId),
										path: join(restoredWorkspacesDir, workspaceId),
										reason: "已初始化工作区在恢复演练中缺少快照状态",
									});
								}
								continue;
							}
							drillRestore.loadedWorkspaceIds.push(workspaceId);
						}
						drillRestore.workspaceCount = drillRestore.loadedWorkspaceIds.length;
					}
				} catch (error) {
					issues.push({
						path: restoredRuntimeHome,
						reason: `隔离恢复演练失败：${String(error)}`,
					});
				}
			}
		}
	}

	return {
		ok: issues.length === 0,
		executionDirectory,
		checkedEntryCount,
		checkedFileCount,
		checkedBytes,
		checkedSqliteDatabaseCount,
		drillRestore,
		issues,
		elapsedMs: performance.now() - startedAt,
	};
}
