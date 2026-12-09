import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	TASK_CAPSULE_BLOBS_DIRECTORY_NAME,
	TASK_CAPSULE_ENVELOPE_FILENAME,
	TASK_CAPSULE_MANIFEST_FILENAME,
	type TaskCapsuleBlobDescriptor,
	type TaskCapsuleCarrierFormat,
	type TaskCapsuleV1Manifest,
	taskCapsuleV1EnvelopeSchema,
	taskCapsuleV1ManifestSchema,
} from "../../core/task-capsule-contract";
import { runGit } from "../../workspace/git-utils";
import { peerTaskClaimMaterialBlobPath } from "../peer-task-claim/peer-task-claim-record-store";
import { MAIN_SESSION_FALLBACK_HANDOVER_MATERIAL_LABEL } from "../peer-task-native-conversation/peer-task-main-session-fallback-handover-material";
import { PEER_TASK_TURN_CHECKPOINTS_MATERIAL_LABEL } from "../peer-task-native-conversation/peer-task-turn-checkpoint-transfer";
import {
	copyFilePreferringClone,
	DEFAULT_MAXIMUM_PORTABLE_ARCHIVE_EXTRACTED_BYTES,
	extractPortableFileSetArchive,
	readPortableFileSetArchiveHeader,
	verifyPortableFileSetArchiveIntegrity,
} from "../peer-task-native-conversation/portable-file-set-archive";
import { computePeerTaskReleaseManifestSha256 } from "../peer-task-release/peer-task-release-journal";
import {
	inspectPeerTaskScratchDirArchivePolicyCompliance,
	PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL,
} from "../peer-task-side-stores/peer-task-scratch-dir-transfer";
import { SOURCE_RELATION_NEIGHBORHOOD_SNAPSHOT_LABEL } from "../peer-task-side-stores/peer-task-side-store-transfer";
import {
	TASK_CLOSURE_HISTORY_SNAPSHOT_LABEL,
	TASK_CREATION_ORIGIN_SNAPSHOT_LABEL,
} from "./task-capsule-export-service";

// 这些 side_store_snapshot 标签存储纯 JSON 而非可移植文件集归档。
const JSON_SIDE_STORE_LABELS: ReadonlySet<string> = new Set([
	MAIN_SESSION_FALLBACK_HANDOVER_MATERIAL_LABEL,
	SOURCE_RELATION_NEIGHBORHOOD_SNAPSHOT_LABEL,
	TASK_CREATION_ORIGIN_SNAPSHOT_LABEL,
	TASK_CLOSURE_HISTORY_SNAPSHOT_LABEL,
]);

// 这些 side_store_snapshot 标签存储 git bundle 而非可移植文件集归档。
const GIT_BUNDLE_SIDE_STORE_LABELS: ReadonlySet<string> = new Set([PEER_TASK_TURN_CHECKPOINTS_MATERIAL_LABEL]);

export interface VerifiedTaskCapsuleResult {
	carrierFormat: TaskCapsuleCarrierFormat;
	manifest: TaskCapsuleV1Manifest;
	manifestSha256: string;
	totalUncompressedBytes: number;
	blobCount: number;
}

function isPathInsideOrEqual(rootRealPath: string, candidateRealPath: string): boolean {
	const rel = relative(rootRealPath, candidateRealPath);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function hashFileSha256AndSize(filePath: string): Promise<{ sha256: string; byteLength: number }> {
	const hash = createHash("sha256");
	let byteLength = 0;
	for await (const chunk of createReadStream(filePath)) {
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		byteLength += bytes.length;
		hash.update(bytes);
	}
	return { sha256: hash.digest("hex"), byteLength };
}

async function assertRegularFileInsideRoot(rootRealPath: string, filePath: string, description: string): Promise<void> {
	const info = await lstat(filePath).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") throw new Error(`胶囊缺少必需文件：${description}`);
		throw error;
	});
	if (info.isSymbolicLink() || !info.isFile()) {
		throw new Error(`胶囊条目必须是普通文件（拒绝软链或目录）：${description}`);
	}
	const realFilePath = await realpath(filePath);
	if (!isPathInsideOrEqual(rootRealPath, realFilePath)) {
		throw new Error(`胶囊条目路径越出了胶囊根目录：${description}`);
	}
}

function parseGitBundleHeads(stdout: string): Map<string, string> {
	const heads = new Map<string, string>();
	for (const line of stdout.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const spaceIndex = trimmed.indexOf(" ");
		if (spaceIndex <= 0) continue;
		const oid = trimmed.slice(0, spaceIndex).trim();
		const refName = trimmed.slice(spaceIndex + 1).trim();
		if (oid && refName) heads.set(refName, oid);
	}
	return heads;
}

async function verifyGitBundleBlob(input: {
	bundlePath: string;
	manifest: TaskCapsuleV1Manifest;
	targetRepositoryPath?: string;
}): Promise<void> {
	const git = input.manifest.git;
	if (!git) return;
	const listHeads = await runGit(input.targetRepositoryPath ?? tmpdir(), ["bundle", "list-heads", input.bundlePath]);
	if (!listHeads.ok) {
		throw new Error(`胶囊 git_bundle 校验失败（无法解析 bundle heads）：${listHeads.stderr || listHeads.stdout}`);
	}
	const heads = parseGitBundleHeads(listHeads.stdout);
	const expectedEntries: Array<[string, string]> = [
		[git.sourceRefNames.head, git.headCommit],
		[git.sourceRefNames.index, git.indexCommit],
		[git.sourceRefNames.worktree, git.worktreeCommit],
	];
	for (const [refName, expectedOid] of expectedEntries) {
		if (heads.get(refName) !== expectedOid) {
			throw new Error(`胶囊 git_bundle 中的引用 ${refName} 与清单声明的提交 OID 不一致。`);
		}
	}
	if (heads.size !== expectedEntries.length) {
		throw new Error(`胶囊 git_bundle 包含预期之外的额外引用（期望 3 个，实际 ${heads.size} 个）。`);
	}
	// 只要提供了目标仓库或该 bundle 无前置提交，就在临时裸仓（对目标仓只读挂 alternates）执行
	// `git bundle verify` + `transfer.fsckObjects=true fetch`，并核对 W → I → H 单父链及 indexTree / worktreeTree 一致性。
	if (input.targetRepositoryPath || git.bundlePrerequisiteCommits.length === 0) {
		const bareDir = await mkdtemp(join(tmpdir(), "kanban-capsule-bundle-verify-"));
		try {
			const init = await runGit(bareDir, ["init", "--bare", `--object-format=${git.objectFormat}`]);
			if (!init.ok) {
				throw new Error(`无法初始化临时裸仓校验 git_bundle：${init.stderr}`);
			}
			if (input.targetRepositoryPath) {
				const targetObjects = await runGit(input.targetRepositoryPath, ["rev-parse", "--git-path", "objects"]);
				if (!targetObjects.ok || !targetObjects.stdout.trim()) {
					throw new Error(`无法解析目标仓库 Git 对象目录：${targetObjects.stderr || targetObjects.stdout}`);
				}
				const absoluteObjectsPath = resolve(input.targetRepositoryPath, targetObjects.stdout.trim());
				await mkdir(join(bareDir, "objects", "info"), { recursive: true });
				await writeFile(join(bareDir, "objects", "info", "alternates"), `${absoluteObjectsPath}\n`, "utf8");
			}
			const verified = await runGit(bareDir, ["bundle", "verify", "--quiet", "--end-of-options", input.bundlePath]);
			if (!verified.ok) {
				throw new Error(
					`${input.targetRepositoryPath ? "目标仓库无法校验" : "胶囊"} git_bundle（可能缺少前置提交或 bundle 已损坏）：${verified.stderr || verified.stdout}`,
				);
			}
			const fetched = await runGit(bareDir, [
				"-c",
				"transfer.fsckObjects=true",
				"fetch",
				"--quiet",
				"--no-tags",
				"--no-write-fetch-head",
				"--no-recurse-submodules",
				"--end-of-options",
				input.bundlePath,
				`+${git.sourceRefNames.head}:refs/verify/head`,
				`+${git.sourceRefNames.index}:refs/verify/index`,
				`+${git.sourceRefNames.worktree}:refs/verify/worktree`,
			]);
			if (!fetched.ok) {
				throw new Error(`胶囊 git_bundle 解包完整性（fsck）校验失败：${fetched.stderr || fetched.stdout}`);
			}
			const readParents = async (refName: string): Promise<string[]> => {
				const res = await runGit(bareDir, ["rev-list", "--parents", "-n", "1", refName]);
				if (!res.ok) {
					throw new Error(`无法读取胶囊提交 ${refName} 的父链：${res.stderr || res.stdout}`);
				}
				return res.stdout.trim().split(/\s+/u).slice(1);
			};
			const indexParents = await readParents("refs/verify/index");
			if (indexParents.length !== 1 || indexParents[0] !== git.headCommit) {
				throw new Error("胶囊 git_bundle 的 index 提交拓扑损坏：必须以 head 提交为唯一父提交。");
			}
			const worktreeParents = await readParents("refs/verify/worktree");
			if (worktreeParents.length !== 1 || worktreeParents[0] !== git.indexCommit) {
				throw new Error("胶囊 git_bundle 的 worktree 提交拓扑损坏：必须以 index 提交为唯一父提交。");
			}
			const [indexTreeRes, worktreeTreeRes] = await Promise.all([
				runGit(bareDir, ["rev-parse", "--verify", "--quiet", "refs/verify/index^{tree}"]),
				runGit(bareDir, ["rev-parse", "--verify", "--quiet", "refs/verify/worktree^{tree}"]),
			]);
			if (!indexTreeRes.ok || indexTreeRes.stdout.trim() !== git.indexTree) {
				throw new Error("胶囊 git_bundle 的 index 树对象与清单声明不一致。");
			}
			if (!worktreeTreeRes.ok || worktreeTreeRes.stdout.trim() !== git.worktreeTree) {
				throw new Error("胶囊 git_bundle 的 worktree 树对象与清单声明不一致。");
			}
		} finally {
			await rm(bareDir, { recursive: true, force: true }).catch(() => undefined);
		}
	}
}

async function verifyCapsuleDirectoryLayout(input: {
	capsuleDirectoryPath: string;
	carrierFormat: TaskCapsuleCarrierFormat;
	expectedManifestSha256?: string;
	expectedEnvelope?: { capsuleId: string; manifestSha256: string };
	maximumTotalUncompressedBytes: number;
	targetRepositoryPath?: string;
}): Promise<VerifiedTaskCapsuleResult> {
	const rootRealPath = await realpath(input.capsuleDirectoryPath);
	const manifestPath = join(input.capsuleDirectoryPath, TASK_CAPSULE_MANIFEST_FILENAME);
	await assertRegularFileInsideRoot(rootRealPath, manifestPath, TASK_CAPSULE_MANIFEST_FILENAME);

	const rawManifestText = await readFile(manifestPath, "utf8");
	let parsedManifestJson: unknown;
	try {
		parsedManifestJson = JSON.parse(rawManifestText);
	} catch (error) {
		throw new Error(`胶囊 manifest 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
	}
	const manifest = taskCapsuleV1ManifestSchema.parse(parsedManifestJson);
	const manifestSha256 = computePeerTaskReleaseManifestSha256(manifest);

	if (input.expectedManifestSha256 && manifestSha256 !== input.expectedManifestSha256) {
		throw new Error(`胶囊 manifestSha256 不匹配（期望 ${input.expectedManifestSha256}，实际 ${manifestSha256}）。`);
	}
	if (input.expectedEnvelope) {
		if (
			input.expectedEnvelope.capsuleId !== manifest.capsuleId ||
			input.expectedEnvelope.manifestSha256 !== manifestSha256
		) {
			throw new Error("胶囊外层信封元数据与 manifest 内容不一致，疑似篡改或截断。");
		}
	}

	const envelopePath = join(input.capsuleDirectoryPath, TASK_CAPSULE_ENVELOPE_FILENAME);
	const envelopeExists = await lstat(envelopePath)
		.then(() => true)
		.catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return false;
			throw error;
		});
	if (envelopeExists) {
		await assertRegularFileInsideRoot(rootRealPath, envelopePath, TASK_CAPSULE_ENVELOPE_FILENAME);
		const envelope = taskCapsuleV1EnvelopeSchema.parse(JSON.parse(await readFile(envelopePath, "utf8")));
		if (envelope.capsuleId !== manifest.capsuleId || envelope.manifestSha256 !== manifestSha256) {
			throw new Error("capsule-envelope.json 中的摘要与 manifest 不一致，拒绝读取。");
		}
	}

	// 必选核心材料核验。
	if (!manifest.blobs.some((blob) => blob.kind === "task_card_snapshot")) {
		throw new Error("胶囊缺少必选的 task_card_snapshot 材料。");
	}
	if (!manifest.blobs.some((blob) => blob.kind === "task_session_summaries")) {
		throw new Error("胶囊缺少必选的 task_session_summaries 材料。");
	}
	if (manifest.transferMode === "git_worktree" && !manifest.git) {
		throw new Error("git_worktree 模式胶囊缺少 git 元数据。");
	}

	let totalUncompressedBytes = 0;
	// 语义校验缓存键必须包含 (sha256, kind, label)，防止恶意/篡改清单用同 SHA 的普通条目前置占位，
	// 绕过 task_scratch_dir 凭据合规、JSON 解析或 git_bundle 校验；体积预算仍按 sha256 去重避免重复扣减。
	const verifiedSemanticsKeys = new Set<string>();
	const hashedBlobsBySha = new Map<string, { byteLength: number; sha256: string }>();
	const budgetCountedShas = new Set<string>();

	for (const blob of manifest.blobs) {
		const blobPath = join(input.capsuleDirectoryPath, TASK_CAPSULE_BLOBS_DIRECTORY_NAME, blob.sha256);
		await assertRegularFileInsideRoot(rootRealPath, blobPath, `${TASK_CAPSULE_BLOBS_DIRECTORY_NAME}/${blob.sha256}`);
		let actual = hashedBlobsBySha.get(blob.sha256);
		if (!actual) {
			actual = await hashFileSha256AndSize(blobPath);
			hashedBlobsBySha.set(blob.sha256, actual);
		}
		if (actual.byteLength !== blob.byteLength || actual.sha256 !== blob.sha256) {
			throw new Error(
				`胶囊材料 blob 校验失败（kind=${blob.kind}, label=${blob.label ?? ""}）：大小或 sha256 与清单不符。`,
			);
		}
		const semanticKey = `${blob.sha256}\u0000${blob.kind}\u0000${blob.label ?? ""}`;
		if (verifiedSemanticsKeys.has(semanticKey)) {
			continue;
		}
		const alreadyCountedBudget = budgetCountedShas.has(blob.sha256);
		const remainingBudget = alreadyCountedBudget
			? input.maximumTotalUncompressedBytes
			: Math.max(0, input.maximumTotalUncompressedBytes - totalUncompressedBytes);
		const uncompressedBytes = await verifySingleCapsuleBlobContent({
			blob,
			blobPath,
			manifest,
			maximumBytes: remainingBudget,
			targetRepositoryPath: input.targetRepositoryPath,
		});
		if (!alreadyCountedBudget) {
			totalUncompressedBytes += uncompressedBytes;
			if (totalUncompressedBytes > input.maximumTotalUncompressedBytes) {
				throw new Error(
					`胶囊明文总字节数超出双端硬上限（${totalUncompressedBytes} > ${input.maximumTotalUncompressedBytes}）。`,
				);
			}
			budgetCountedShas.add(blob.sha256);
		}
		verifiedSemanticsKeys.add(semanticKey);
	}

	return {
		carrierFormat: input.carrierFormat,
		manifest,
		manifestSha256,
		totalUncompressedBytes,
		blobCount: manifest.blobs.length,
	};
}

async function verifySingleCapsuleBlobContent(input: {
	blob: TaskCapsuleBlobDescriptor;
	blobPath: string;
	manifest: TaskCapsuleV1Manifest;
	maximumBytes: number;
	targetRepositoryPath?: string;
}): Promise<number> {
	const { blob, blobPath, manifest } = input;
	if (blob.kind === "git_bundle") {
		if (blob.byteLength > input.maximumBytes) {
			throw new Error(`git_bundle 大小超出剩余明文体积预算（${blob.byteLength} > ${input.maximumBytes}）。`);
		}
		await verifyGitBundleBlob({
			bundlePath: blobPath,
			manifest,
			targetRepositoryPath: input.targetRepositoryPath,
		});
		return blob.byteLength;
	}

	if (
		blob.kind === "task_card_snapshot" ||
		blob.kind === "task_session_summaries" ||
		(blob.kind === "side_store_snapshot" && blob.label && JSON_SIDE_STORE_LABELS.has(blob.label))
	) {
		if (blob.byteLength > input.maximumBytes) {
			throw new Error(`JSON 材料 ${blob.label ?? blob.kind} 超出剩余体积上限。`);
		}
		const text = await readFile(blobPath, "utf8");
		try {
			JSON.parse(text);
		} catch (error) {
			throw new Error(
				`胶囊 JSON 材料 ${blob.label ?? blob.kind} 损坏：${error instanceof Error ? error.message : String(error)}`,
			);
		}
		return blob.byteLength;
	}

	if (blob.kind === "side_store_snapshot" && blob.label && GIT_BUNDLE_SIDE_STORE_LABELS.has(blob.label)) {
		if (blob.byteLength > input.maximumBytes) {
			throw new Error(`辅助 git bundle（${blob.label}）超出剩余体积上限。`);
		}
		const listHeads = await runGit(input.targetRepositoryPath ?? tmpdir(), ["bundle", "list-heads", blobPath]);
		if (!listHeads.ok) {
			throw new Error(`胶囊辅助 git bundle（${blob.label}）无法解析：${listHeads.stderr || listHeads.stdout}`);
		}
		return blob.byteLength;
	}

	// 其余原生对话归档与文件集侧存储：流式解压核验全部文件 sha256、路径安全与明文 2 GiB 上限。
	const verifiedArchive = await verifyPortableFileSetArchiveIntegrity({
		archivePath: blobPath,
		maximumTotalExtractedBytes: input.maximumBytes,
	});
	// 纵深防御：验证受管暂存区胶囊内不包含任何凭据/秘密排除条目。
	if (blob.kind === "side_store_snapshot" && blob.label === PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL) {
		const compliance = await inspectPeerTaskScratchDirArchivePolicyCompliance(blobPath);
		if (compliance.excludedEntries.length > 0) {
			const samples = compliance.excludedEntries
				.slice(0, 5)
				.map((entry) => entry.relativePath)
				.join(", ");
			throw new Error(`胶囊的 task_scratch_dir 材料包含违反排除策略的敏感/排除条目（${samples}），拒绝验证通过。`);
		}
	}
	return verifiedArchive.totalUncompressedBytes;
}

async function openCapsuleCarrierForAction<T>(
	input: {
		capsulePath: string;
		expectedManifestSha256?: string;
		maximumTotalUncompressedBytes?: number;
		targetRepositoryPath?: string;
	},
	action: (opened: { capsuleDirectoryPath: string; verified: VerifiedTaskCapsuleResult }) => Promise<T>,
): Promise<T> {
	const resolvedPath = resolve(input.capsulePath);
	const maximumTotalUncompressedBytes =
		input.maximumTotalUncompressedBytes ?? DEFAULT_MAXIMUM_PORTABLE_ARCHIVE_EXTRACTED_BYTES;
	const sourceStat = await lstat(resolvedPath).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") throw new Error(`找不到胶囊路径：${resolvedPath}`);
		throw error;
	});
	if (sourceStat.isSymbolicLink()) {
		throw new Error(`胶囊入口不允许为符号链接：${resolvedPath}`);
	}
	if (sourceStat.isDirectory()) {
		const verified = await verifyCapsuleDirectoryLayout({
			capsuleDirectoryPath: resolvedPath,
			carrierFormat: "directory",
			expectedManifestSha256: input.expectedManifestSha256,
			maximumTotalUncompressedBytes,
			targetRepositoryPath: input.targetRepositoryPath,
		});
		return await action({ capsuleDirectoryPath: resolvedPath, verified });
	}
	if (!sourceStat.isFile()) {
		throw new Error(`胶囊路径必须是目录或单文件归档：${resolvedPath}`);
	}

	// 单文件胶囊载体：先零落盘核验外层归档完整性和 envelope，再在私有临时目录解包校验内层全部 blob。
	const outerIntegrity = await verifyPortableFileSetArchiveIntegrity({
		archivePath: resolvedPath,
		maximumTotalExtractedBytes: maximumTotalUncompressedBytes,
	});
	const envelope = taskCapsuleV1EnvelopeSchema.parse(outerIntegrity.header.metadata);
	const extractRoot = await mkdtemp(join(tmpdir(), `kanban-capsule-open-${randomUUID().slice(0, 8)}-`));
	try {
		await extractPortableFileSetArchive({
			archivePath: resolvedPath,
			targetRootDirectoryPath: extractRoot,
			maximumTotalExtractedBytes: maximumTotalUncompressedBytes,
		});
		const verified = await verifyCapsuleDirectoryLayout({
			capsuleDirectoryPath: extractRoot,
			carrierFormat: "archive",
			expectedManifestSha256: input.expectedManifestSha256,
			expectedEnvelope: { capsuleId: envelope.capsuleId, manifestSha256: envelope.manifestSha256 },
			maximumTotalUncompressedBytes,
			targetRepositoryPath: input.targetRepositoryPath,
		});
		return await action({ capsuleDirectoryPath: extractRoot, verified });
	} finally {
		await rm(extractRoot, { recursive: true, force: true }).catch(() => undefined);
	}
}

export interface TaskCapsuleManifestPreviewResult {
	carrierFormat: TaskCapsuleCarrierFormat;
	manifest: TaskCapsuleV1Manifest;
	manifestSha256: string;
}

/**
 * 轻量读取胶囊清单与外层信封（不流式解压全部 blob）：
 * 供 `importOfflineCapsule` 在登记目标项目、做幂等与仓库身份核对之前预先校验胶囊身份，
 * 避免对大胶囊重复跑两遍完整流式校验，同时确保损坏胶囊不会提前触发目标项目登记副作用。
 */
export async function readTaskCapsuleManifestPreview(input: {
	capsulePath: string;
	expectedManifestSha256?: string;
}): Promise<TaskCapsuleManifestPreviewResult> {
	const resolvedPath = resolve(input.capsulePath);
	const sourceStat = await lstat(resolvedPath).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") throw new Error(`找不到胶囊路径：${resolvedPath}`);
		throw error;
	});
	if (sourceStat.isSymbolicLink()) {
		throw new Error(`胶囊入口不允许为符号链接：${resolvedPath}`);
	}
	const parseManifestAndEnvelope = async (
		capsuleDir: string,
		carrierFormat: TaskCapsuleCarrierFormat,
		expectedEnvelope?: { capsuleId: string; manifestSha256: string },
	): Promise<TaskCapsuleManifestPreviewResult> => {
		const rootRealPath = await realpath(capsuleDir);
		const manifestPath = join(capsuleDir, TASK_CAPSULE_MANIFEST_FILENAME);
		await assertRegularFileInsideRoot(rootRealPath, manifestPath, TASK_CAPSULE_MANIFEST_FILENAME);
		let parsedManifestJson: unknown;
		try {
			parsedManifestJson = JSON.parse(await readFile(manifestPath, "utf8"));
		} catch (error) {
			throw new Error(`胶囊 manifest 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
		}
		const manifest = taskCapsuleV1ManifestSchema.parse(parsedManifestJson);
		const manifestSha256 = computePeerTaskReleaseManifestSha256(manifest);
		if (input.expectedManifestSha256 && manifestSha256 !== input.expectedManifestSha256) {
			throw new Error(
				`胶囊 manifestSha256 不匹配（期望 ${input.expectedManifestSha256}，实际 ${manifestSha256}）。`,
			);
		}
		if (
			expectedEnvelope &&
			(expectedEnvelope.capsuleId !== manifest.capsuleId || expectedEnvelope.manifestSha256 !== manifestSha256)
		) {
			throw new Error("胶囊外层信封元数据与 manifest 内容不一致，疑似篡改或截断。");
		}
		const envelopePath = join(capsuleDir, TASK_CAPSULE_ENVELOPE_FILENAME);
		const envelopeExists = await lstat(envelopePath)
			.then(() => true)
			.catch((error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return false;
				throw error;
			});
		if (envelopeExists) {
			await assertRegularFileInsideRoot(rootRealPath, envelopePath, TASK_CAPSULE_ENVELOPE_FILENAME);
			const envelope = taskCapsuleV1EnvelopeSchema.parse(JSON.parse(await readFile(envelopePath, "utf8")));
			if (envelope.capsuleId !== manifest.capsuleId || envelope.manifestSha256 !== manifestSha256) {
				throw new Error("capsule-envelope.json 中的摘要与 manifest 不一致，拒绝读取。");
			}
		}
		return { carrierFormat, manifest, manifestSha256 };
	};

	if (sourceStat.isDirectory()) {
		return await parseManifestAndEnvelope(resolvedPath, "directory");
	}
	if (!sourceStat.isFile()) {
		throw new Error(`胶囊路径必须是目录或单文件归档：${resolvedPath}`);
	}
	const { header } = await readPortableFileSetArchiveHeader(resolvedPath);
	const envelope = taskCapsuleV1EnvelopeSchema.parse(header.metadata);
	const previewExtractRoot = await mkdtemp(join(tmpdir(), `kanban-capsule-preview-${randomUUID().slice(0, 8)}-`));
	try {
		await extractPortableFileSetArchive({
			archivePath: resolvedPath,
			targetRootDirectoryPath: previewExtractRoot,
			maximumTotalExtractedBytes: 16 * 1024 * 1024,
			selectRelativePath: (relativePath) =>
				relativePath === TASK_CAPSULE_MANIFEST_FILENAME || relativePath === TASK_CAPSULE_ENVELOPE_FILENAME,
		});
		return await parseManifestAndEnvelope(previewExtractRoot, "archive", {
			capsuleId: envelope.capsuleId,
			manifestSha256: envelope.manifestSha256,
		});
	} finally {
		await rm(previewExtractRoot, { recursive: true, force: true }).catch(() => undefined);
	}
}

export async function verifyTaskCapsuleSource(input: {
	capsulePath: string;
	expectedManifestSha256?: string;
	maximumTotalUncompressedBytes?: number;
	targetRepositoryPath?: string;
}): Promise<VerifiedTaskCapsuleResult> {
	return await openCapsuleCarrierForAction(input, async ({ verified }) => verified);
}

/**
 * 校验胶囊并将全部已校验 blob 安全落位到本机认领材料目录（`peerTaskClaimMaterialBlobPath(claimId, sha256)`），
 * 供 `peerTaskClaim.importOfflineCapsule` 直接复用既有物化、会话导入与附属存储导入管线。
 */
export async function verifyAndStageTaskCapsuleBlobsIntoClaimStore(input: {
	capsulePath: string;
	claimId: string;
	expectedManifestSha256?: string;
	maximumTotalUncompressedBytes?: number;
	targetRepositoryPath?: string;
}): Promise<VerifiedTaskCapsuleResult> {
	return await openCapsuleCarrierForAction(input, async ({ capsuleDirectoryPath, verified }) => {
		const uniqueSha256s = [...new Set(verified.manifest.blobs.map((blob) => blob.sha256))];
		for (const sha256 of uniqueSha256s) {
			const sourceBlobPath = join(capsuleDirectoryPath, TASK_CAPSULE_BLOBS_DIRECTORY_NAME, sha256);
			const targetBlobPath = peerTaskClaimMaterialBlobPath(input.claimId, sha256);
			await mkdir(resolve(targetBlobPath, ".."), { recursive: true, mode: 0o700 });
			const existingTarget = await stat(targetBlobPath).catch(() => null);
			if (existingTarget) {
				const existingHash = await hashFileSha256AndSize(targetBlobPath);
				if (existingHash.sha256 === sha256) continue;
				await rm(targetBlobPath, { force: true });
			}
			await copyFilePreferringClone(sourceBlobPath, targetBlobPath);
		}
		return verified;
	});
}
