import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, posix, relative, resolve, sep } from "node:path";
import type { RuntimeBoardCard, RuntimeBoardData } from "../core/api-contract";
import { createGitProcessEnv } from "../core/git-process-env";
import { publicMainRef } from "../cross-device-sync/public-first";
import { runGit } from "../workspace/git-utils";
import { getTaskWorkspacePathInfo, hasNonCleanBaseRefWorktreeMaterializationSource } from "../workspace/task-worktree";
import { readBacklogTaskCreationRepositoryBaseline } from "./backlog-task-creation-repository-baseline";

export const backlogTaskStartReadinessFingerprint = (value: unknown) =>
	createHash("sha256")
		.update(
			JSON.stringify(value, (_key, entry: unknown) =>
				entry !== null && typeof entry === "object" && !Array.isArray(entry)
					? Object.fromEntries(
							Object.entries(entry).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
						)
					: entry,
			),
		)
		.digest("hex");
function stripNonExecutionMetadataFromBoardCard(card: RuntimeBoardCard) {
	const {
		backlogTaskStartReadinessReview: _review,
		backlogTaskStartReadinessExecutionRevision: _revision,
		// 搁置变更由启动授权和移列门禁核验。
		taskShelvingState: _shelving,
		// 仅用于并发命名保护、展示排序、置顶、便签、评论与外部工作流引用的元数据，不参与启动执行输入。
		taskNameVersion: _taskNameVersion,
		taskDescriptionLastUpdatedAt: _taskDescriptionLastUpdatedAt,
		taskCommentEntries: _taskCommentEntries,
		externalWorkflowRunBinding: _externalWorkflowRunBinding,
		pinnedToTaskPinboardAt: _pinnedAt,
		taskPinboardPinReason: _pinReason,
		taskPinboardPinRevisitWithinMs: _revisitWithinMs,
		taskInitiativeId: _initiativeId,
		taskStickerEntries: _stickers,
		taskStickerDeletedEntryIds: _deletedStickers,
		updatedAt: _updatedAt,
		...input
	} = card;
	return input;
}

export function fingerprintBacklogTaskStartReadinessInput(card: RuntimeBoardCard) {
	return backlogTaskStartReadinessFingerprint(stripNonExecutionMetadataFromBoardCard(card));
}

// 新建/近期无条件直接启动路径：标题允许在准备期间被自动命名回填或微调，不因此作废已授权的直接启动；
// 其余所有实质字段（含 prompt、taskDescription、开启条件、agent、权限与选型来源、工作树配置等）继续严格参与指纹校验。
export function fingerprintBacklogTaskUnconditionedDirectStartInput(card: RuntimeBoardCard) {
	const { title: _title, ...input } = stripNonExecutionMetadataFromBoardCard(card);
	return backlogTaskStartReadinessFingerprint(input);
}
const gitRead = (repositoryPath: string, args: string[]) =>
	runGit(repositoryPath, ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
		timeoutMs: 6000,
		trimStdout: false,
		env: createGitProcessEnv({ GIT_OPTIONAL_LOCKS: "0" }),
	});

export async function readBacklogTaskRepositoryState(workspaceId: string, repositoryPath: string, baseRef: string) {
	const [currentRepository, head, changes, changesSummary, untracked, references] = await Promise.all([
		readBacklogTaskCreationRepositoryBaseline(workspaceId, repositoryPath, baseRef),
		gitRead(repositoryPath, ["rev-parse", "--verify", "HEAD"]),
		gitRead(repositoryPath, ["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "HEAD", "--"]),
		gitRead(repositoryPath, ["diff", "--stat", "--no-ext-diff", "--no-textconv", "HEAD", "--"]),
		gitRead(repositoryPath, ["ls-files", "--others", "--exclude-standard", "-z"]),
		gitRead(repositoryPath, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"]),
	]);
	const untrackedFiles = untracked.stdout.split("\0").filter(Boolean);
	const untrackedFingerprints = await Promise.all(
		untrackedFiles.slice(0, 200).map(async (path) => {
			try {
				const absolutePath = await assertRepositoryFilePath(repositoryPath, path);
				const info = await lstat(absolutePath);
				return [
					path,
					info.size <= 2_000_000
						? backlogTaskStartReadinessFingerprint(await readFile(absolutePath, "utf8"))
						: [info.size, info.mtimeMs],
				];
			} catch {
				return [path, "unreadable"];
			}
		}),
	);
	const fingerprint = backlogTaskStartReadinessFingerprint([
		currentRepository.gitCommonDirectoryPath,
		currentRepository.commit,
		baseRef,
		head.stdout,
		changes.stdout,
		untracked.stdout,
		untrackedFingerprints,
		references.stdout,
	]);
	return {
		currentRepository,
		headCommit: head.ok ? head.stdout.trim() : null,
		hasWorkingTreeChanges: Boolean(changes.stdout || untracked.stdout),
		fingerprint,
		repositoryStateAvailable: Boolean(
			head.ok &&
				changes.ok &&
				changesSummary.ok &&
				untracked.ok &&
				references.ok &&
				currentRepository.commit &&
				currentRepository.gitCommonDirectoryPath,
		),
		workingChanges: changesSummary.stdout.slice(0, 24000),
		untrackedPaths: untrackedFiles.slice(0, 200),
		uncertaintyReasons: [
			...(!head.ok || !changes.ok || !untracked.ok || !references.ok ? ["当前 Git 状态不完整。"] : []),
			...(untrackedFiles.length > 200 ? ["未跟踪文件超过受限采集范围。"] : []),
			...(currentRepository.unavailableReason ? [currentRepository.unavailableReason] : []),
		],
	};
}

const inFlightBacklogProjectRepositoryObservations = new Map<
	string,
	ReturnType<typeof readBacklogTaskRepositoryState>
>();
export function readSharedBacklogProjectRepositoryObservation(
	workspaceId: string,
	repositoryPath: string,
	baseRef: string,
) {
	const key = JSON.stringify([workspaceId, repositoryPath, baseRef]);
	const existing = inFlightBacklogProjectRepositoryObservations.get(key);
	if (existing) return existing;
	const observation = readBacklogTaskRepositoryState(workspaceId, repositoryPath, baseRef).finally(() =>
		inFlightBacklogProjectRepositoryObservations.delete(key),
	);
	inFlightBacklogProjectRepositoryObservations.set(key, observation);
	return observation;
}

const immutableHistoryComparisons = new Map<
	string,
	Promise<{
		commitCountSinceCreation: number | null;
		commits: string;
		changedRepositoryPaths: string[];
		available: boolean;
	}>
>();
export async function collectBacklogTaskStartReadinessEvidence(input: {
	workspaceId: string;
	repositoryPath: string;
	card: RuntimeBoardCard;
	board: RuntimeBoardData;
}) {
	const { card, repositoryPath, workspaceId, board } = input;
	const [current, executionWorkspace] = await Promise.all([
		readSharedBacklogProjectRepositoryObservation(workspaceId, repositoryPath, card.baseRef),
		getTaskWorkspacePathInfo({
			cwd: repositoryPath,
			taskId: card.id,
			baseRef: card.baseRef,
			worktreeMode: card.worktreeMode,
		}),
	]);
	const executionRepository =
		executionWorkspace.path === repositoryPath
			? current
			: executionWorkspace.exists
				? await readBacklogTaskRepositoryState(workspaceId, executionWorkspace.path, card.baseRef)
				: null;
	const plannedExecutionWorktree =
		executionRepository === null &&
		executionWorkspace.path !== repositoryPath &&
		current.currentRepository.commit &&
		!(await hasNonCleanBaseRefWorktreeMaterializationSource({ workspaceId, card }))
			? {
					mode: "clean_worktree_at_base_ref" as const,
					baseRef: card.baseRef,
					baseCommit: current.currentRepository.commit,
				}
			: null;
	const baseline = card.backlogTaskCreationRepositoryBaseline;
	const reasons = [...current.uncertaintyReasons];
	let historyCoverage = "complete";
	if (!baseline?.commit || !baseline.gitCommonDirectoryPath) {
		historyCoverage = "unknown";
		reasons.push("缺少可靠创建基线，按创建时间查找历史仅是替代证据。");
	} else if (
		baseline.gitCommonDirectoryPath !== current.currentRepository.gitCommonDirectoryPath ||
		baseline.workspaceId !== workspaceId
	) {
		historyCoverage = "repository_changed";
		reasons.push("仓库或项目归属已变化，原创建基线不代表当前仓库。");
	} else if (baseline.baseRef !== card.baseRef) {
		historyCoverage = "base_ref_changed";
		reasons.push("所选 baseRef 已变化，须核对当前基线与剩余工作。");
	}
	const comparisonKey = backlogTaskStartReadinessFingerprint([
		repositoryPath,
		baseline?.commit,
		current.currentRepository.commit,
		historyCoverage === "complete" ? null : card.createdAt,
		historyCoverage,
	]);
	let comparison = immutableHistoryComparisons.get(comparisonKey);
	if (!comparison) {
		comparison = (async () => {
			const target = current.currentRepository.commit;
			if (!target)
				return { commitCountSinceCreation: null, commits: "", changedRepositoryPaths: [], available: false };
			const range = historyCoverage === "complete" && baseline?.commit ? `${baseline.commit}..${target}` : target;
			const [ancestor, count, log, paths] = await Promise.all([
				baseline?.commit
					? gitRead(repositoryPath, ["merge-base", "--is-ancestor", baseline.commit, target])
					: Promise.resolve(null),
				gitRead(repositoryPath, [
					"rev-list",
					"--count",
					...(historyCoverage === "complete" ? [] : [`--since=${new Date(card.createdAt).toISOString()}`]),
					range,
				]),
				gitRead(repositoryPath, [
					"log",
					"-100",
					"--format=%H %aI %s",
					...(historyCoverage === "complete" ? [] : [`--since=${new Date(card.createdAt).toISOString()}`]),
					range,
					"--",
				]),
				baseline?.commit
					? gitRead(repositoryPath, [
							"diff",
							"--name-only",
							"--no-ext-diff",
							"--no-textconv",
							baseline.commit,
							target,
							"--",
						])
					: gitRead(repositoryPath, ["ls-tree", "-r", "--name-only", target]),
			]);
			return {
				commitCountSinceCreation: count.ok ? Number(count.stdout.trim()) : null,
				commits: log.stdout.slice(0, 18000),
				changedRepositoryPaths: paths.stdout.trim().split("\n").filter(Boolean).slice(0, 300),
				available: Boolean(ancestor?.ok && count.ok && log.ok && paths.ok),
			};
		})();
		if (immutableHistoryComparisons.size >= 32) immutableHistoryComparisons.clear();
		comparison = comparison.then((result) => {
			if (!result.available) immutableHistoryComparisons.delete(comparisonKey);
			return result;
		});
		immutableHistoryComparisons.set(comparisonKey, comparison);
	}
	const history = await comparison;
	if (historyCoverage === "complete" && !history.available) {
		historyCoverage = "unknown";
		reasons.push("创建 commit 不可读或历史分叉，不能据此断言没有漂移。");
	}
	const relatedTaskSummaries = collectRelatedBacklogTaskWorkSummaries(board, card);
	return {
		...current,
		executionRepositoryPath: executionWorkspace.path,
		executionRepository,
		plannedExecutionWorktree,
		...history,
		historyCoverage,
		uncertaintyReasons: reasons,
		taskAgeMs: Math.max(0, Date.now() - card.createdAt),
		relatedTaskSummaries,
		projectTaskSummaryCoverage: "最新创建的至多 80 项；列状态不证明已合入；定向查证才读取其他任务工作树。",
	};
}

export function collectRelatedBacklogTaskWorkSummaries(board: RuntimeBoardData, card: RuntimeBoardCard) {
	return board.columns
		.flatMap((column) =>
			column.cards
				.filter((candidate) => candidate.id !== card.id)
				.map((candidate) => ({
					taskId: candidate.id,
					column: column.id,
					title: candidate.title,
					taskDescription: candidate.taskDescription?.slice(0, 1000),
					createdAt: candidate.createdAt,
					updatedAt: candidate.updatedAt,
					workDescriptionFingerprint: backlogTaskStartReadinessFingerprint([
						candidate.prompt,
						candidate.title,
						candidate.taskDescription,
						candidate.baseRef,
						candidate.backlogTaskStartReadinessConditionsText,
					]),
					integrationStatus: column.id === "backlog" ? "not_started" : "requires_git_verification",
				})),
		)
		.sort((left, right) => right.createdAt - left.createdAt || left.taskId.localeCompare(right.taskId))
		.slice(0, 80);
}

export function fingerprintRelatedBacklogTaskWorkSummaries(summaries: unknown) {
	const entries: unknown[] = Array.isArray(summaries) ? summaries : [];
	return backlogTaskStartReadinessFingerprint(
		entries.map((entry) =>
			entry && typeof entry === "object" && "taskId" in entry && "workDescriptionFingerprint" in entry
				? [entry.taskId, entry.workDescriptionFingerprint]
				: null,
		),
	);
}

function assertNonSensitiveRepositoryRelativePath(path: string) {
	if (
		isAbsolute(path) ||
		path
			.split(/[\\/]/u)
			.some((part) => /^(?:\.\.|\.git|\.env(?:\..*)?|auth\.json|credentials.*|id_rsa|id_ed25519)$/iu.test(part))
	)
		throw new Error("只允许读取仓库内非敏感文件。");
}

async function assertRepositoryFilePath(repositoryPath: string, path: string) {
	assertNonSensitiveRepositoryRelativePath(path);
	const root = await realpath(repositoryPath);
	let destination: string;
	try {
		destination = await realpath(resolve(root, path));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			throw new Error("目标路径中不存在该文件。");
		}
		throw error;
	}
	const relativePath = relative(root, destination);
	if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath))
		throw new Error("只读路径超出仓库范围。");
	assertNonSensitiveRepositoryRelativePath(relativePath);
	if (!(await lstat(destination)).isFile()) throw new Error("只允许读取普通文件。");
	return destination;
}

function normalizeCommitTreeFilePath(rawPath: string): string {
	assertNonSensitiveRepositoryRelativePath(rawPath);
	const unixPath = rawPath.replace(/\\/gu, "/");
	if (unixPath.endsWith("/")) throw new Error("只允许读取普通文件。");
	const normalized = posix.normalize(unixPath).replace(/^\.\//u, "");
	if (
		!normalized ||
		normalized === "." ||
		normalized === ".." ||
		normalized.startsWith("../") ||
		normalized.startsWith("/")
	) {
		throw new Error("只读路径超出仓库范围。");
	}
	assertNonSensitiveRepositoryRelativePath(normalized);
	return normalized;
}

function normalizeReadOnlyTextNewlines(text: string): string {
	return text.replace(/\r\n/gu, "\n");
}

async function readRepositoryFileFromCommitTree(
	repositoryPath: string,
	repositoryTreeCommit: string,
	reference: string,
): Promise<{ reference: string; content: string }> {
	let currentPath = normalizeCommitTreeFilePath(reference);
	const visitedSymlinks = new Set<string>();
	for (let hop = 0; hop <= 5; hop++) {
		const segments = currentPath.split("/");
		const prefixes = segments.map((_segment, index) => segments.slice(0, index + 1).join("/"));
		const lsTree = await gitRead(repositoryPath, [
			"ls-tree",
			repositoryTreeCommit,
			"--",
			...prefixes.map((prefix) => `:(literal)${prefix}`),
		]);
		if (!lsTree.ok) throw new Error("无法读取目标基线提交中的文件目录项。");
		const entriesByPath = new Map<string, { mode: string; objectType: string; sha: string }>();
		for (const rawLine of lsTree.stdout.split("\n")) {
			const line = rawLine.trimEnd();
			if (!line) continue;
			const match = line.match(/^([0-7]{6}) (\w+) ([0-9a-f]{40,64})\t(.+)$/u);
			if (match?.[1] && match[2] && match[3] && match[4]) {
				entriesByPath.set(match[4], { mode: match[1], objectType: match[2], sha: match[3] });
			}
		}
		// 逐级检查路径前缀，支持解析路径中间的目录软链与末级文件软链。
		let symlinkStep: { linkPath: string; remainingSegments: string[]; sha: string } | null = null;
		for (let index = 0; index < prefixes.length; index++) {
			const prefix = prefixes[index];
			if (!prefix) continue;
			const entry = entriesByPath.get(prefix);
			if (entry && entry.mode === "120000" && entry.objectType === "blob") {
				symlinkStep = { linkPath: prefix, remainingSegments: segments.slice(index + 1), sha: entry.sha };
				break;
			}
		}
		if (symlinkStep) {
			if (hop >= 5 || visitedSymlinks.has(symlinkStep.linkPath)) {
				throw new Error("符号链接层级过深或存在循环。");
			}
			visitedSymlinks.add(symlinkStep.linkPath);
			const linkTargetResult = await gitRead(repositoryPath, ["cat-file", "blob", symlinkStep.sha]);
			if (!linkTargetResult.ok) throw new Error("无法读取目标基线符号链接。");
			const rawLinkTarget = linkTargetResult.stdout.trim();
			if (!rawLinkTarget || rawLinkTarget.startsWith("/") || isAbsolute(rawLinkTarget)) {
				throw new Error("只读路径超出仓库范围。");
			}
			const baseDir = posix.dirname(symlinkStep.linkPath);
			const joinedTarget = posix.join(
				baseDir === "." ? "" : baseDir,
				rawLinkTarget,
				...symlinkStep.remainingSegments,
			);
			const normalizedTarget = posix.normalize(joinedTarget.replace(/\\/gu, "/")).replace(/^\.\//u, "");
			if (
				!normalizedTarget ||
				normalizedTarget === "." ||
				normalizedTarget === ".." ||
				normalizedTarget.startsWith("../") ||
				normalizedTarget.startsWith("/")
			) {
				throw new Error("只读路径超出仓库范围。");
			}
			assertNonSensitiveRepositoryRelativePath(normalizedTarget);
			currentPath = normalizedTarget;
			continue;
		}
		const leafEntry = entriesByPath.get(currentPath);
		if (!leafEntry) throw new Error("目标路径中不存在该文件。");
		if (!leafEntry.mode.startsWith("100") || leafEntry.objectType !== "blob") {
			throw new Error("只允许读取普通文件。");
		}
		const sizeResult = await gitRead(repositoryPath, ["cat-file", "-s", leafEntry.sha]);
		const sizeBytes = sizeResult.ok ? Number(sizeResult.stdout.trim()) : Number.NaN;
		if (!Number.isFinite(sizeBytes)) throw new Error("无法读取目标基线文件大小。");
		if (sizeBytes > 256000) throw new Error("文件超过只读采集大小限制。");
		const contentResult = await gitRead(repositoryPath, ["cat-file", "blob", leafEntry.sha]);
		if (!contentResult.ok) throw new Error("无法读取目标基线文件内容。");
		const normalizedContent = normalizeReadOnlyTextNewlines(contentResult.stdout);
		if (Buffer.byteLength(normalizedContent, "utf8") > 256000) {
			throw new Error("文件超过只读采集大小限制。");
		}
		return {
			reference: `file:${reference}`,
			content: normalizedContent.slice(0, 18000),
		};
	}
	throw new Error("符号链接层级过深或存在循环。");
}

async function runBoundedGitGrep(input: {
	repositoryPath: string;
	args: string[];
	stripPrefix?: string;
	maxChars: number;
	timeoutMs?: number;
}): Promise<{ content: string; available: boolean }> {
	const { repositoryPath, args, stripPrefix, maxChars, timeoutMs = 6000 } = input;
	return await new Promise((resolvePromise) => {
		const child = spawn(
			"git",
			["-c", "core.quotepath=false", "--no-optional-locks", "-c", "core.fsmonitor=false", ...args],
			{
				cwd: repositoryPath,
				env: createGitProcessEnv({ GIT_OPTIONAL_LOCKS: "0" }),
				stdio: ["ignore", "pipe", "ignore"],
			},
		);
		const decoder = new TextDecoder();
		let lineBuffer = "";
		let output = "";
		let truncated = false;
		let timedOut = false;
		let settled = false;

		const appendLine = (rawLine: string, withNewline: boolean) => {
			if (output.length >= maxChars) return;
			const withoutPrefix =
				stripPrefix && rawLine.startsWith(stripPrefix) ? rawLine.slice(stripPrefix.length) : rawLine;
			const normalizedLine = withoutPrefix.endsWith("\r") ? withoutPrefix.slice(0, -1) : withoutPrefix;
			const segment = withNewline ? `${normalizedLine}\n` : normalizedLine;
			const remaining = maxChars - output.length;
			if (segment.length >= remaining) {
				output += segment.slice(0, remaining);
				truncated = true;
				child.stdout?.destroy();
				child.kill("SIGTERM");
			} else {
				output += segment;
			}
		};

		const timer = setTimeout(() => {
			timedOut = true;
			child.stdout?.destroy();
			child.kill("SIGKILL");
		}, timeoutMs);

		const finish = (available: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolvePromise({ content: output.slice(0, maxChars), available });
		};

		child.stdout?.on("data", (chunk: Buffer) => {
			if (truncated || timedOut) return;
			const decodedChunk = decoder.decode(chunk, { stream: true });
			const searchStart = lineBuffer.length;
			lineBuffer += decodedChunk;
			let newlineIndex = lineBuffer.indexOf("\n", searchStart);
			while (newlineIndex !== -1 && !truncated) {
				const line = lineBuffer.slice(0, newlineIndex);
				lineBuffer = lineBuffer.slice(newlineIndex + 1);
				appendLine(line, true);
				newlineIndex = lineBuffer.indexOf("\n");
			}
			// 单行压缩产物/超长行即使尚未遇到换行，只要长度已超过剩余预算即刻截断，防止单行无限缓冲。
			if (!truncated && lineBuffer.length >= (stripPrefix?.length ?? 0) + (maxChars - output.length)) {
				const pendingLine = lineBuffer;
				lineBuffer = "";
				appendLine(pendingLine, false);
			}
		});

		child.on("error", () => {
			finish(false);
		});

		child.on("close", (exitCode) => {
			if (!truncated && !timedOut) {
				lineBuffer += decoder.decode();
				if (lineBuffer.length > 0) appendLine(lineBuffer, false);
			}
			const available = !timedOut && (truncated || exitCode === 0 || exitCode === 1);
			finish(available);
		});
	});
}

export async function readRestrictedBacklogTaskReadinessEvidence(input: {
	repositoryPath: string;
	projectRepositoryPath?: string;
	repositoryTreeCommit?: string | null;
	board: RuntimeBoardData;
	kind: string;
	reference: string;
}) {
	const { repositoryPath, repositoryTreeCommit, kind, reference, board } = input;
	try {
		if (kind === "read_task" || kind === "read_task_git_changes") {
			const column = board.columns.find((entry) => entry.cards.some((card) => card.id === reference));
			const card = column?.cards.find((candidate) => candidate.id === reference);
			if (!card) throw new Error("当前项目不存在该任务。");
			if (kind === "read_task")
				return {
					reference: `task:${reference}`,
					content: JSON.stringify({
						column: column?.id,
						taskId: card.id,
						title: card.title,
						prompt: card.prompt,
						taskDescription: card.taskDescription,
						backlogTaskStartReadinessConditionsText: card.backlogTaskStartReadinessConditionsText,
						createdAt: card.createdAt,
						updatedAt: card.updatedAt,
					}).slice(0, 18000),
				};
			const info = await getTaskWorkspacePathInfo({
				cwd: input.projectRepositoryPath ?? repositoryPath,
				taskId: reference,
				baseRef: card.baseRef,
				worktreeMode: card.worktreeMode,
			});
			if (!info.exists) throw new Error("该任务没有保留工作树；列状态不证明已落地。");
			const comparisonRef = (await publicMainRef(info.path, card.baseRef)) ?? card.baseRef;
			const [commits, changes, workingDiff] = await Promise.all([
				gitRead(info.path, ["log", "-30", "--format=%H %s", "--end-of-options", `${comparisonRef}..HEAD`, "--"]),
				gitRead(info.path, ["diff", "--no-ext-diff", "--no-textconv", "--stat", "HEAD", "--"]),
				gitRead(info.path, ["diff", "--no-ext-diff", "--no-textconv", "--binary", "--full-index", "HEAD", "--"]),
			]);
			return {
				reference: `task-git:${reference}`,
				available: commits.ok && changes.ok && workingDiff.ok,
				content: JSON.stringify({
					commits: commits.stdout,
					uncommittedChanges: changes.stdout,
					workingChangesFingerprint: backlogTaskStartReadinessFingerprint(workingDiff.stdout),
					coverage: "仅显示尚未合入当前 baseRef 的提交及工作树改动；查询失败保持未知。",
					available: commits.ok && changes.ok && workingDiff.ok,
				}).slice(0, 18000),
			};
		}
		if (kind === "search_repository") {
			const grepArgs = [
				"grep",
				"-I",
				"-n",
				"-F",
				"-e",
				reference,
				...(repositoryTreeCommit ? [repositoryTreeCommit] : []),
				"--",
				".",
				":(exclude)*.lock",
				":(exclude)*.env*",
				":(exclude)*auth.json",
				":(exclude)*credentials*",
			];
			const result = await runBoundedGitGrep({
				repositoryPath,
				args: grepArgs,
				stripPrefix: repositoryTreeCommit ? `${repositoryTreeCommit}:` : undefined,
				maxChars: 18000,
			});
			return {
				reference: `search:${reference}`,
				content: result.content,
				available: result.available,
			};
		}
		if (kind !== "read_repository_file") throw new Error("不支持的只读操作。");
		if (repositoryTreeCommit) {
			return await readRepositoryFileFromCommitTree(repositoryPath, repositoryTreeCommit, reference);
		}
		const path = await assertRepositoryFilePath(repositoryPath, reference);
		// CRLF 检出最多将 LF 文件膨胀为 2 倍；先做 512KB 硬上限防大文件读入，再按换行归一化后的 256KB 统一判定。
		if ((await lstat(path)).size > 512000) throw new Error("文件超过只读采集大小限制。");
		const normalizedContent = normalizeReadOnlyTextNewlines(await readFile(path, "utf8"));
		if (Buffer.byteLength(normalizedContent, "utf8") > 256000) {
			throw new Error("文件超过只读采集大小限制。");
		}
		return {
			reference: `file:${reference}`,
			content: normalizedContent.slice(0, 18000),
		};
	} catch (error) {
		return { reference, unavailableReason: error instanceof Error ? error.message : String(error) };
	}
}
