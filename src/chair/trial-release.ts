import { constants } from "node:fs";
import { open, opendir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import pLimit from "p-limit";
import { z } from "zod";
import { readRefOid, resolveRepositoryGitIdentity } from "../cross-device-sync/git-refs";
import { digest, publicDestination, publicGitEnv, publicMainRef } from "../cross-device-sync/public-first";
import { readLocalDeploymentStatus } from "../deployment/local-deployment-status";
import {
	findActiveDeploymentGroupOfWorkspace,
	readPostDeployVerificationStateSnapshot,
} from "../deployment/post-deploy-verification-state";
import { oid, operationId } from "../mainline-test-train/handback-operation";
import { readPersistentKanbanInstanceIdentityIfAlreadyCreated } from "../peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { listWorkspaceIndexEntries } from "../state/workspace-state";
import { resolveWorktreeGitDir } from "../workspace/git-change-token";
import { runGit } from "../workspace/git-utils";
import { getTaskWorktreePath } from "../workspace/task-worktree";
import { readContinuousTaskHeadReflogFromCreation } from "../workspace/task-worktree-head-reflog-commit-ownership-evidence";

type Card = { taskId: string; taskCreatedAt: number; workspacePath?: string };
type Release =
	| "已上线"
	| "进了公开主干没上线"
	| "没进主干"
	| "代码还没提交，没进主干"
	| "这张卡没有代码提交"
	| "看不出";
type Repository = {
	path: string;
	common: string;
	ref: string;
	fingerprint: string;
	main: string;
	published: Set<string>;
	loaded: Set<string> | null;
};

// 任务可能已换过原生会话。以交回工具写入的卡号、卡代时间与同一仓库的专用工作树为界。
// 不从卡片正文、进展或转录中取提交、路径或操作号。
const handback = z.object({
	operationId,
	taskId: z.string(),
	sessionId: z.string().min(1),
	worktree: z.string(),
	gitDirectory: z.string(),
	gitCommonDirectory: z.string(),
	createdAtUtc: z.string(),
	completedAtUtc: z.string().optional(),
	publicIntent: z.literal("AUTO_ROUTE_FROM_TOPOLOGY"),
	publicProtocol: z.string(),
	baseRef: z.literal("main"),
	mode: z.literal("public-handback"),
	status: z.string(),
	landingStatus: z.string(),
	taskTip: oid,
	publicCandidate: oid.optional(),
	lastCommandRecordPath: z.string().optional(),
	fixedBaseTip: oid,
	currentBaseTip: oid.nullish(),
	currentOneWayGoalCompleted: z.boolean().optional(),
});

type Receipt = z.infer<typeof handback>;
async function artifact(path: string, expected?: string): Promise<unknown> {
	if ((await realpath(path)) !== path) throw new Error("交回原件位置不符");
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = await file.stat();
		if (!info.isFile() || info.size > 1024 * 1024) throw new Error("交回原件不可用");
		const raw = await file.readFile("utf8");
		if (expected !== undefined && digest(raw) !== expected) throw new Error("交回原件不符");
		return JSON.parse(raw);
	} finally {
		await file.close();
	}
}

// 断线后 prepare 可能直接看到主干已接收，未再设置 publicCandidate。只有同时收回本工作树的
// pending 引用时才会出现 noticeRecorded。仅凭当前 HEAD 已在主干内，不能把其他卡提交算给本卡。
async function recovered(root: string, state: Receipt) {
	const path = state.lastCommandRecordPath;
	if (
		!path ||
		dirname(dirname(path)) !== join(root, state.operationId, "commands") ||
		path !== join(dirname(path), "command.json")
	)
		return false;
	const command = z
		.object({
			stage: z.literal("public-prepare"),
			cwd: z.literal(state.worktree),
			status: z.literal("COMPLETED"),
			returncode: z.literal(0),
			stdoutPath: z.literal(join(dirname(path), "stdout")),
			stdoutSha256: z.string().length(64),
		})
		.parse(await artifact(path));
	const response = await artifact(command.stdoutPath, command.stdoutSha256);
	return z
		.object({
			ok: z.literal(true),
			outcome: z.literal("integrated"),
			candidate: z.literal(state.taskTip),
			base: z.literal(state.fixedBaseTip),
			noticeRecorded: z.literal(true),
		})
		.safeParse(response).success;
}

const envelope = z.object({
	mode: z.string().optional(),
	createdAtUtc: z.string(),
	completedAtUtc: z.string().nullish(),
	currentStageStartedAtUtc: z.string().nullish(),
});

/** 先定先后，再核验最近一次原件。旧中断可缺字段；新中断、同刻歧义和顺序不明不可跳过。 */
async function latestOperation(root: string, since: number) {
	let latest: Receipt | undefined;
	let at = -1,
		seen = 0;
	const now = Date.now();
	for await (const entry of await opendir(root)) {
		if (!entry.isDirectory() || !operationId.safeParse(entry.name).success) continue;
		if (++seen > 512) return;
		const data = await artifact(join(root, entry.name, "operation-state.json")).catch(() => null);
		const parsedInfo = envelope.safeParse(data);
		// 无法证明顺序的坏原件不能当成旧操作忽略。刚建档尚未产生 mode 的失败也按时间比较。
		if (!parsedInfo.success) return;
		const info = parsedInfo.data;
		if (info.mode && info.mode !== "public-handback") continue;
		const start = Date.parse(info.createdAtUtc);
		const effective = Date.parse(info.completedAtUtc ?? info.currentStageStartedAtUtc ?? info.createdAtUtc);
		if (!Number.isFinite(start) || !Number.isFinite(effective) || effective < start || effective > now) return;
		if (effective < since || effective < at) continue;
		const parsed = handback.safeParse(data);
		latest =
			effective > at && start >= since && parsed.success && parsed.data.operationId === entry.name
				? parsed.data
				: undefined;
		at = effective;
	}
	return at < 0 ? null : latest;
}

/** 只看该私有 gitdir 从创建至当前 HEAD 的连续日志。checkout、合并、摘取和吸收都不证明本卡提交。 */
async function fromWorktree(repo: Repository, card: Card, path: string, git: string, head: string): Promise<Release> {
	const log = join(git, "logs", "HEAD");
	if ((await realpath(log)) !== log) return "看不出";
	const file = await open(log, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	let raw: string;
	let born: number;
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.size > 1024 * 1024) return "看不出";
		born = stat.birthtimeMs;
		raw = await file.readFile("utf8");
		if (Buffer.byteLength(raw) !== stat.size) return "看不出";
	} finally {
		await file.close();
	}
	const first = raw.slice(0, raw.indexOf("\n")).split("\t")[0] ?? "";
	const initialBaseCommit = first.split(" ")[1];
	const created = Number(/ (\d+) [+-]\d{4}$/u.exec(first)?.[1]) * 1000;
	// reflog 只有秒精度，同秒须由日志文件的创建时间消歧。不按作者日期推算卡代。
	if (
		!initialBaseCommit ||
		!Number.isSafeInteger(created) ||
		created + 999 < card.taskCreatedAt ||
		(created < card.taskCreatedAt && !(born >= card.taskCreatedAt)) ||
		created > Date.now()
	)
		return "看不出";
	const entries = readContinuousTaskHeadReflogFromCreation({
		rawHeadReflog: raw,
		initialBaseCommit,
		headCommit: head,
	});
	if (!entries || entries.length > 1024) return "看不出";
	const changes = entries.filter((e) => /^commit(?: \(amend\))?: /u.test(e.reflogMessage));
	const options = { env: { ...publicGitEnv(), GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" }, timeoutMs: 3000 };
	const own = new Set<string>();
	if (changes.length) {
		const commits = new Set(changes.flatMap((c) => [c.previousHeadCommit, c.nextHeadCommit]));
		const topology = await runGit(path, ["rev-list", "--parents", "--no-walk", ...commits, "--"], options);
		if (!topology.ok) return "看不出";
		const parents = new Map(
			topology.stdout.split("\n").map((line) => {
				const [id, ...rest] = line.split(" ");
				return [id, rest] as const;
			}),
		);
		// 已经被 amend 或 reset 替代的提交不能遮住现行版本。
		const current = head === repo.main ? repo.published : await history(path, head);
		for (const { previousHeadCommit: before, nextHeadCommit: after, reflogMessage } of changes) {
			if (!current.has(after)) continue;
			const prev = parents.get(before),
				next = parents.get(after);
			if (!prev || !next || next.length !== 1 || after === before) return "看不出";
			if (
				reflogMessage.startsWith("commit (amend):") ? prev.length !== 1 || prev[0] !== next[0] : next[0] !== before
			)
				return "看不出";
			own.add(after);
		}
	}
	if ([...own].some((id) => !repo.published.has(id))) return "没进主干";
	// 未归属的改写不能证明本卡提交，也不能拿更早的提交证明改写后的工作已经上线。
	if (
		!repo.published.has(head) &&
		entries.some((e) => /^(?:rebase |revert:|cherry-pick:|commit \()/u.test(e.reflogMessage))
	)
		return "看不出";
	if (!own.size) return "这张卡没有代码提交";
	if (!repo.loaded) return "看不出";
	return [...own].every((id) => repo.loaded?.has(id)) ? "已上线" : "进了公开主干没上线";
}

async function readHandback(repo: Repository, card: Card): Promise<Release | null> {
	const expected = getTaskWorktreePath(repo.path, card.taskId);
	const path = await realpath(expected).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (!path) return null;
	if (path !== join(await realpath(dirname(dirname(expected))), basename(dirname(expected)), basename(expected)))
		return "看不出";
	if (card.workspacePath && (await realpath(card.workspacePath)) !== path) return "看不出";
	const directory = await resolveWorktreeGitDir(path);
	if (!directory) return "看不出";
	const git = await realpath(directory);
	if (
		dirname(git) !== join(repo.common, "worktrees") ||
		resolve(git, (await readFile(join(git, "gitdir"), "utf8")).trim()) !== join(path, ".git")
	)
		return "看不出";
	const root = join(git, "base-branch-sync", "durable-operations");
	const resolved = await realpath(root).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (resolved && resolved !== root) return "看不出";
	const latest = resolved ? await latestOperation(root, card.taskCreatedAt) : null;

	// 已回收时才可只凭同代部署明细。仍有工作树时重核 HEAD，不能用上次上线掩盖下一轮本地改动。
	const raw = (await readFile(join(git, "HEAD"), "utf8")).trim();
	const head = raw.startsWith("ref: refs/heads/") ? await readRefOid(path, "HEAD") : raw;
	if (!head || !oid.safeParse(head).success) return "看不出";
	if (
		latest &&
		(latest.taskId !== card.taskId ||
			latest.gitCommonDirectory !== repo.common ||
			latest.gitDirectory !== git ||
			latest.worktree !== path)
	)
		return "看不出";
	let result: Release = "看不出";
	if (
		latest &&
		latest.publicProtocol === `v1:${repo.fingerprint}` &&
		!latest.currentOneWayGoalCompleted &&
		head === latest.taskTip
	) {
		result = await fromReceipt(repo, root, git, latest).catch(() => "看不出" as const);
	}
	if (result === "看不出") result = await fromWorktree(repo, card, path, git, head);
	if (result !== "没进主干" && result !== "看不出") {
		const status = await runGit(path, ["status", "--porcelain", "--untracked-files=normal"], {
			env: { ...publicGitEnv(), GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" },
			timeoutMs: 3000,
		});
		if (!status.ok) return "看不出";
		if (status.stdout) result = "代码还没提交，没进主干";
	}
	const after = await resolveWorktreeGitDir(path);
	return after && (await realpath(after)) === git && (await readRefOid(path, "HEAD")) === head ? result : "看不出";
}

async function fromReceipt(repo: Repository, root: string, git: string, latest: Receipt): Promise<Release> {
	const tip = latest.taskTip;
	if (latest.landingStatus === "PENDING_PUBLICATION") {
		// 只证明本机最近核实的公开历史。取消、离线、发送后结果不明或引用已移动均不作否定结论。
		if (
			latest.status !== "PENDING_PUBLICATION" ||
			latest.publicCandidate !== tip ||
			latest.fixedBaseTip !== repo.main ||
			repo.published.has(tip) ||
			repo.loaded?.has(tip)
		)
			return "看不出";
		const pending = `refs/kanban-pending/${digest(repo.ref)}/${digest(git)}/${repo.main}/${tip}`;
		return (await readRefOid(repo.path, pending)) === tip ? "没进主干" : "看不出";
	}

	if (
		latest.status !== "COMPLETED" ||
		latest.landingStatus !== "REMOTE_INTEGRATED" ||
		!latest.completedAtUtc ||
		!repo.loaded ||
		(latest.publicCandidate === undefined ? !(await recovered(root, latest)) : latest.publicCandidate !== tip) ||
		latest.fixedBaseTip !== latest.currentBaseTip ||
		!repo.published.has(latest.fixedBaseTip) ||
		!repo.published.has(tip)
	)
		return "看不出";
	return repo.loaded.has(tip) ? "已上线" : "进了公开主干没上线";
}

/** 公开主干与现网历史按项目共享。失败、浅克隆和过期的部署登记不能作上线证明。 */
async function history(path: string, tip: string) {
	const result = await runGit(path, ["rev-list", "--max-count=120001", oid.parse(tip), "--"], {
		env: { ...publicGitEnv(), GIT_NO_LAZY_FETCH: "1" },
		timeoutMs: 3000,
	});
	const commits = new Set(result.stdout.split("\n"));
	if (!result.ok || commits.size > 120000 || !commits.has(tip)) throw new Error("版本历史不完整");
	return commits;
}

export async function readTrialReleases(
	project: { instanceId: string; workspaceId: string },
	cards: readonly Card[],
): Promise<Map<string, Release>> {
	const unknown = new Map<string, Release>(cards.map((c) => [c.taskId, "看不出"]));
	try {
		const { instanceId, workspaceId } = project;
		if (
			!cards.length ||
			cards.length !== unknown.size ||
			!instanceId ||
			!workspaceId ||
			workspaceId.includes("~") ||
			(await readPersistentKanbanInstanceIdentityIfAlreadyCreated())?.persistentKanbanInstanceId !== instanceId
		)
			return unknown;
		const entry = (await listWorkspaceIndexEntries({ requireCompleteRead: true })).find(
			(w) => w.workspaceId === workspaceId,
		);
		if (!entry) return unknown;
		const path = await realpath(entry.repoPath);
		const [identity, ref, shallow] = await Promise.all([
			resolveRepositoryGitIdentity(path),
			publicMainRef(path),
			runGit(path, ["rev-parse", "--is-shallow-repository"], { env: publicGitEnv(), timeoutMs: 3000 }),
		]);
		if (!identity?.isMainWorktree || !ref || !shallow.ok || shallow.stdout !== "false") return unknown;
		const { fingerprint } = await publicDestination(path, ref);
		const [main, status, state] = await Promise.all([
			readRefOid(path, ref),
			readLocalDeploymentStatus({ workspacePath: path, workspaceId }, true).catch(() => null),
			readPostDeployVerificationStateSnapshot(true).catch(() => null),
		]);
		if (!main) return unknown;
		const deployed = status?.deployment?.commit;
		const published = await history(path, main);
		const loaded =
			deployed &&
			state &&
			published.has(deployed) &&
			findActiveDeploymentGroupOfWorkspace(state, workspaceId)?.deployedSourceCommit === deployed
				? deployed === main
					? published
					: await history(path, deployed).catch(() => null)
				: null;
		const repo = { path, common: identity.commonDirectory, ref, fingerprint, main, published, loaded };
		// 工作树已被回收时只能认同代部署明细。仅进入待验清单、列为已结案或曾有一个部署编号都不足以证明。
		const deployedTasks = new Set<string>();
		for (const group of state?.deploymentGroups ?? []) {
			if (group.workspaceId !== workspaceId || !loaded || !loaded.has(group.deployedSourceCommit)) continue;
			for (const t of group.tasks) {
				const a = t.taskDeploymentAttribution;
				if (
					t.taskIncarnationCreatedAtEpochMs === undefined ||
					!(Date.parse(group.deployedAtIso) >= t.taskIncarnationCreatedAtEpochMs) ||
					a?.taskDeploymentAttributionZone !== "task_commits_included_in_this_deployment_delta" ||
					!a.matchedDeployedCommitsInThisDeploymentDelta.length ||
					!a.matchedDeployedCommitsInThisDeploymentDelta.every((c) => loaded.has(c.deployedCommitSha))
				)
					continue;
				deployedTasks.add(`${t.taskId}:${t.taskIncarnationCreatedAtEpochMs}`);
			}
		}
		const result = new Map(unknown);
		const limit = pLimit(6);
		await Promise.all(
			cards.map((card) =>
				limit(async () => {
					if (
						!/^[a-zA-Z0-9_-]{1,128}$/u.test(card.taskId) ||
						!Number.isSafeInteger(card.taskCreatedAt) ||
						card.taskCreatedAt <= 0 ||
						card.taskCreatedAt > Date.now()
					)
						return;
					const handback = await readHandback(repo, card).catch(() => "看不出" as const);
					result.set(
						card.taskId,
						handback ?? (deployedTasks.has(`${card.taskId}:${card.taskCreatedAt}`) ? "已上线" : "看不出"),
					);
				}),
			),
		);
		if ((await readRefOid(path, ref)) !== main) return unknown;
		return result;
	} catch {
		return unknown;
	}
}
