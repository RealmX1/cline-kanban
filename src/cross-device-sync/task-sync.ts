import { createPublicKey, verify } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runGit } from "../workspace/git-utils";
import { describeIndependentBackupRouteOccupancy, tryAcquireBaseRefLock } from "./base-ref-lock";
import { readRefOid } from "./git-refs";
import { digest, fetchPublicMain, publicDestination, publicGitEnv, publicMainRef } from "./public-first";
import { publicationApprovalMode, publicationDigest } from "./publication-approval";
import { inspectPublication } from "./publication-check";
import { recordPublicMainNotice } from "./publication-notices";
import { refreshLocalBaseFromPublicRemote } from "./refresh";

// 发布层只核对适配器复核后的区间、时效和原决定摘要，不依赖测试 runner。
interface HandbackRecheck {
	assertCurrent?: () => void;
	expectedDigest: string;
	readCurrent: () => Promise<{
		previewOnly: boolean;
		decision: {
			candidateBinding: { fixedBaseCommitSha: string | null; candidateHeadSha: string | null };
			issuedAtMs: number;
			expiresAtMs: number;
		} | null;
	}>;
}
type SyncAction =
	| { mode: "absorb" }
	| { mode: "prepare" }
	| { mode: "cancel"; candidate: string }
	| {
			mode: "publish";
			validated: string;
			approvePublication?: string;
			expectedApprovalMode?: string;
			// 锁外已重算影响集，锁内只读核对同一正式决定。
			handbackRecheck?: HandbackRecheck | Error;
			recheckTaskValidation?: (base: string, candidate: string) => void;
	  };

async function git(path: string, args: string[]) {
	const result = await runGit(path, ["-c", "core.hooksPath=/dev/null", ...args], { env: publicGitEnv() });
	if (!result.ok) throw new Error(`Git ${args[0]} 未完成，已停止交回。请检查冲突、工作树和仓库配置。`);
	return result.stdout;
}

async function contains(path: string, tip: string, base: string) {
	const result = await runGit(path, ["merge-base", "--is-ancestor", base, tip], { env: publicGitEnv() });
	if (!result.ok && result.exitCode !== 1) throw new Error("无法核实提交祖先关系。");
	return result.ok;
}

// 独立引用在进程退出后仍保护 detached 提交。记录中不写 URL、授权原话或原始检查结果。
async function pendingPrefix(path: string, ref: string) {
	return `refs/kanban-pending/${digest(ref)}/${digest(await git(path, ["rev-parse", "--absolute-git-dir"]))}/`;
}

async function pendingEntries(path: string, prefix: string) {
	const rows = await git(path, ["for-each-ref", "--format=%(refname) %(objectname)", prefix]);
	return rows
		.split("\n")
		.filter(Boolean)
		.map((row) => {
			const [name, oid] = row.split(" ");
			if (!name || !oid || !name.startsWith(prefix)) throw new Error("待发布记录损坏。");
			return { name, oid };
		});
}

export async function assertNoPendingPublication(path: string, ref: string) {
	try {
		await stat(join(path, ".git"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	const entries = await pendingEntries(path, await pendingPrefix(path, ref));
	for (const entry of entries) {
		if ((await readRefOid(path, ref)) && (await contains(path, ref, entry.oid))) continue;
		throw new Error(`仍有待发布提交 ${entry.oid}，已保留工作树。请先用 sync-task prepare 或 cancel 核对。`);
	}
}

async function computeIntegratedCandidate(path: string, head: string, base: string) {
	// 已经吸收过主线的旧任务也必须保证主线第一父链连续。
	const alreadyMerged = await contains(path, head, base);
	if (
		alreadyMerged &&
		(await git(path, [
			"rev-list",
			"--first-parent",
			"--exclude-first-parent-only",
			"--max-count=1",
			base,
			"--not",
			head,
		])) === ""
	)
		return head;
	// 不使用 stash，不把暂存区写进合并提交。先在对象库合并，冲突或检查未通过时工作树与 HEAD 原封不动。
	let next = base;
	if (!(await contains(path, base, head))) {
		const tree = alreadyMerged
			? await git(path, ["rev-parse", `${head}^{tree}`])
			: await git(path, ["merge-tree", "--write-tree", base, head]);
		next = await git(path, ["commit-tree", tree, "-p", base, "-p", head, "-m", "Merge task with origin/main"]);
	}
	return next;
}

async function advanceHeadToIntegratedCandidate(path: string, head: string, next: string) {
	if ((await readRefOid(path, "HEAD")) !== head) throw new Error("任务 HEAD 在整合期间发生了变化。");
	if (next === head) return next;
	await git(path, ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", next]);
	return next;
}

async function integrate(path: string, head: string, base: string) {
	const next = await computeIntegratedCandidate(path, head, base);
	return advanceHeadToIntegratedCandidate(path, head, next);
}

// 签名方独立持有私钥。确认值使用原样的 ASCII 十六进制文本，不带换行。
async function verifyPublicationApproval(path: string, approval: string, signature: string) {
	const key = await runGit(path, ["config", "--local", "--get-all", "kanban.crossDeviceSync.publisherKey"]);
	if (!key.ok || !/^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PUBLIC KEY-----$/.test(key.stdout))
		return false;
	try {
		const publicKey = createPublicKey(key.stdout);
		return (
			["ec", "rsa"].includes(publicKey.asymmetricKeyType ?? "") &&
			verify("sha256", Buffer.from(approval), publicKey, Buffer.from(signature, "base64"))
		);
	} catch {
		return false;
	}
}

/**
 * 候选推送前的最后一道检查：返回拒绝的原因，或 null 放行。
 * 它跑在主线锁里，调用方必须自己限时，查不清须拒绝。
 */
export type PublicationRefusalCheck = (target: {
	path: string;
	base: string | null;
	candidate: string;
}) => Promise<string | null>;

async function syncLocked(
	path: string,
	ref: string,
	action: SyncAction,
	confirmed?: string,
	refusePublication?: PublicationRefusalCheck,
) {
	const occupied = await describeIndependentBackupRouteOccupancy(path);
	if (occupied) throw new Error(occupied);
	const branch = await runGit(path, ["symbolic-ref", "-q", "HEAD"]);
	if (branch.stdout === "refs/heads/main" || (!branch.ok && branch.exitCode !== 1))
		throw new Error("请在任务工作树中运行，不能操作本机 main。");
	const head = await git(path, ["rev-parse", "--verify", "HEAD"]);
	const prefix = await pendingPrefix(path, ref);
	const current = await pendingEntries(path, prefix);
	if (action.mode === "cancel") {
		const matches = current.filter((entry) => entry.oid === action.candidate);
		if (!matches.length) throw new Error("请指定待取消的完整候选 SHA。");
		// 即使工作树已 amend，取消也只归档引用，不丢弃原始对象。
		for (const entry of matches) {
			await git(path, [
				"update-ref",
				entry.name.replace("refs/kanban-pending/", "refs/kanban-cancelled/"),
				entry.oid,
			]);
			await git(path, ["update-ref", "-d", entry.name, entry.oid]);
		}
		return { outcome: "cancelled" as const, candidate: action.candidate };
	}
	const base = await fetchPublicMain(path, ref);
	if (!base && action.mode === "publish")
		throw new Error("无法核对远端，发布未执行。保留已有候选，联网后重新 prepare。");
	if (action.mode !== "absorb" && (await git(path, ["status", "--porcelain=v1"])))
		throw new Error("已保留修改。请先处理工作树改动，再验证并交回。");
	let noticeRecorded: boolean | undefined;
	if (base) {
		for (const entry of current) {
			if (await contains(path, base, entry.oid)) {
				// 上一轮推送后断线，重新获取的主线现在能证明已接收此前的待发布提交。
				if ((entry.oid === head || action.mode === "absorb") && !entry.name.includes("/offline/"))
					noticeRecorded = await recordPublicMainNotice(path, ref, entry.oid);
				await git(path, ["update-ref", "-d", entry.name, entry.oid]);
			} else if (action.mode !== "absorb" && !(await contains(path, head, entry.oid)))
				throw new Error(`仍有不在 HEAD 上的待发布提交 ${entry.oid}，请先核对。`);
		}
		if ((await contains(path, base, head)) && action.mode !== "absorb") {
			if (await git(path, ["status", "--porcelain=v1"])) throw new Error("提交已进入远端，工作树仍有未提交修改。");
			return { outcome: "integrated" as const, candidate: head, base, noticeRecorded };
		}
	}
	if (action.mode === "absorb") {
		if (!base) throw new Error("无法取得远端基线，未吸收。");
		return { outcome: "absorbed" as const, candidate: await integrate(path, head, base), base, noticeRecorded };
	}
	if (await git(path, ["status", "--porcelain=v1"])) throw new Error("已保留修改。请先处理工作树改动，再验证并交回。");
	const candidate = base && action.mode === "prepare" ? await computeIntegratedCandidate(path, head, base) : head;
	const pending = `${prefix}${base ?? "offline"}/${candidate}`;
	if (!base) {
		const refusal = await refusePublication?.({ path, base, candidate });
		if (refusal) throw new Error(refusal);
		await git(path, ["update-ref", pending, candidate]);
		return { outcome: "pending" as const, candidate, base };
	}
	if (!(await contains(path, candidate, base))) throw new Error("远端已前进，须重新 prepare、验证并授权。");
	if (await git(path, ["status", "--porcelain=v1"])) throw new Error("已保留修改。请先处理工作树改动，再验证并交回。");
	// 先对对象库中的完整候选做内容与历史扫描，通过后再前移 HEAD，避免检查拦截时污染工作树 HEAD。
	const commits = await inspectPublication(path, base, candidate);
	const approval = publicationDigest(ref, base, candidate);
	const approvalMode = await publicationApprovalMode(path);
	if (action.mode === "prepare") {
		const refusal = await refusePublication?.({ path, base, candidate });
		if (refusal) throw new Error(refusal);
		await advanceHeadToIntegratedCandidate(path, head, candidate);
		if (await git(path, ["status", "--porcelain=v1"]))
			throw new Error("已保留修改。请先处理工作树改动，再验证并交回。");
		await git(path, ["update-ref", pending, candidate]);
		return { outcome: "pending" as const, base, candidate, commits, approval, approvalMode };
	}
	if (
		action.validated !== candidate ||
		(action.expectedApprovalMode !== undefined && action.expectedApprovalMode !== approvalMode) ||
		(confirmed !== undefined && (confirmed !== approval || approvalMode !== "prompt")) ||
		(approvalMode === "signature" &&
			!(await verifyPublicationApproval(path, approval, action.approvePublication ?? ""))) ||
		!current.some((entry) => entry.name === pending && entry.oid === candidate)
	)
		throw new Error("请先 prepare，核对全部待推送历史并提供对应的验证 SHA 和发布授权。");
	if (action.handbackRecheck instanceof Error) throw action.handbackRecheck;
	if (approvalMode === "prompt" && !confirmed) {
		action.handbackRecheck?.assertCurrent?.();
		action.recheckTaskValidation?.(base, candidate);
		return { outcome: "confirm" as const, base, candidate, approval };
	}
	let expiresAtMs: number | undefined;
	// 人工确认可能跨越整个有效期。锁内只消费再次核验的同一决定，预览永远没有发布权限。
	if (action.handbackRecheck) {
		const current = await action.handbackRecheck.readCurrent();
		const decision = current.decision;
		if (
			!decision ||
			digest(JSON.stringify(decision)) !== action.handbackRecheck.expectedDigest ||
			decision.candidateBinding.fixedBaseCommitSha !== base ||
			decision.candidateBinding.candidateHeadSha !== candidate ||
			!Number.isSafeInteger(decision.issuedAtMs) ||
			!Number.isSafeInteger(decision.expiresAtMs) ||
			decision.expiresAtMs - decision.issuedAtMs > 86_400_000 ||
			decision.issuedAtMs > Date.now() ||
			decision.expiresAtMs <= Date.now() ||
			current.previewOnly !== false
		)
			throw new Error("交回条件已变化或仅有预览，禁止发布。");
		expiresAtMs = decision.expiresAtMs;
	}
	if (
		(await publicationApprovalMode(path)) !== approvalMode ||
		(await publicMainRef(path)) !== ref ||
		(await readRefOid(path, "HEAD")) !== candidate ||
		(await git(path, ["status", "--porcelain=v1"]))
	)
		throw new Error("交回期间项目、工作树或候选发生变化。");
	const refusal = await refusePublication?.({ path, base, candidate });
	if (refusal) throw new Error(refusal);
	const { url } = await publicDestination(path, ref);
	action.handbackRecheck?.assertCurrent?.();
	if (action.handbackRecheck && (!expiresAtMs || expiresAtMs <= Date.now())) throw new Error("交回条件已过期");
	action.recheckTaskValidation?.(base, candidate);
	// 租约只用于 CAS，前面已用不可变对象证明 base 是 candidate 的祖先。
	const pushed = await runGit(
		path,
		[
			"-c",
			"core.hooksPath=/dev/null",
			"-c",
			"remote.origin.mirror=false",
			"push",
			"--no-follow-tags",
			"--recurse-submodules=no",
			"--no-verify",
			`--force-with-lease=refs/heads/main:${base}`,
			"--",
			url,
			`${candidate}:refs/heads/main`,
		],
		{ env: publicGitEnv(), timeoutMs: 60_000 },
	);
	const observed = await fetchPublicMain(path, ref);
	if (!observed) return { outcome: "pending" as const, base, candidate };
	if (!(await contains(path, observed, candidate)))
		throw new Error(
			observed !== base
				? "远端已前进，请重新 prepare、验证并授权。"
				: pushed.ok
					? "未能确认远端接受，保留待发布。"
					: "推送未获接受，保留待发布。",
		);
	for (const entry of await pendingEntries(path, prefix)) {
		if (await contains(path, observed, entry.oid)) await git(path, ["update-ref", "-d", entry.name, entry.oid]);
	}
	return {
		outcome: "integrated" as const,
		candidate,
		base: observed,
		noticeRecorded: await recordPublicMainNotice(path, ref, candidate),
	};
}

export async function syncTask(
	path: string,
	action: SyncAction,
	confirm?: (scope: {
		base: string;
		candidate: string;
		approval: string;
		gitDirectoryHash: string;
	}) => Promise<boolean>,
	refusePublication?: PublicationRefusalCheck,
) {
	const ref = await publicMainRef(path);
	if (!ref) throw new Error("当前项目未启用 Remote-first v1。");
	const run = async (confirmed?: string) => {
		// 验证结束时下一张卡可能正在 prepare。只等发布所需的锁，拿到后仍从头复核。
		const waitMs = confirmed ? 60_000 : action.mode === "publish" ? 10_000 : 0;
		const deadline = performance.now() + waitMs;
		// 每次等待结束都再尝试一次，覆盖最后一段等待期间释放的锁。
		while (true) {
			const lock = await tryAcquireBaseRefLock({ repoPath: path, baseRef: "main", ownerLabel: "remote-first" });
			if (lock.acquired)
				return syncLocked(path, ref, action, confirmed, refusePublication).finally(() => lock.lock.release());
			if (!waitMs) throw new Error("主线操作进行中，请稍后重试。");
			const remaining = deadline - performance.now();
			if (remaining <= 0) break;
			await delay(Math.min(1000, Math.ceil(remaining)));
		}
		throw new Error(
			confirmed ? "主线锁等待超时，请重新核对推送范围。" : "主线锁等待超时，已保留原候选，请稍后重试发布。",
		);
	};
	let result = await run();
	if (result.outcome === "confirm") {
		// 等待人的决定期间释放主线锁。放行后重新核对所有远端证据和内容，旧决定不能用于新区间。
		const { base, candidate, approval } = result;
		const gitDirectoryHash = digest(await git(path, ["rev-parse", "--absolute-git-dir"]));
		if (!confirm || !(await confirm({ base, candidate, approval, gitDirectoryHash })))
			throw new Error("远端推送未获确认。已保留候选，可重新准备。");
		result = await run(approval);
		if (result.outcome === "confirm") throw new Error("推送确认已失效。");
	}
	if (result.outcome !== "integrated") return result;
	const local = await refreshLocalBaseFromPublicRemote({
		repoPath: path,
		baseRef: "main",
		ownerLabel: "remote-first-accepted",
		observedPublicTip: "base" in result ? (result.base ?? undefined) : undefined,
	}).catch(() => null);
	return { ...result, localStatus: local?.status ?? "unknown" };
}
