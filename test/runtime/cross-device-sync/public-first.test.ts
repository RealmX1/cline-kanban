import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyBoundPublicationTaskEnvironment } from "../../../src/commands/cross-device-sync";
import * as baseRefLock from "../../../src/cross-device-sync/base-ref-lock";
import {
	enablePublicFirst,
	fetchPublicMain,
	publicDestination,
	publicMainRef,
	requirePublicCommitIfEnabled,
} from "../../../src/cross-device-sync/public-first";
import { PublicMainConfirmations, publicationApprovalMode } from "../../../src/cross-device-sync/publication-approval";
import {
	inspectLocalPublicationCandidate,
	inspectPublication,
	inspectStagedPublication,
	PublicationCheckError,
} from "../../../src/cross-device-sync/publication-check";
import { recentPublicMainNotices } from "../../../src/cross-device-sync/publication-notices";
import { assertNoPendingPublication, syncTask } from "../../../src/cross-device-sync/task-sync";
import {
	type PublicationCandidate,
	resolvePublicationRefusalForTask,
	resolveToolCallGateHookDenialJson,
} from "../../../src/user-intent-records/tool-call-gate-hook";
import { resolveEffectiveTaskBaseRef } from "../../../src/workspace/effective-task-base-ref-resolution";
import { runGitSyncAction } from "../../../src/workspace/git-sync";
import { getTaskWorktreePath } from "../../../src/workspace/task-worktree";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestRepository,
} from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import {
	afterAnswer,
	beforeAnswer,
	changedDecision,
	privateText,
	syntheticTask,
} from "../user-intent-records/decision-delivery-fixture";

vi.mock("node:timers/promises", { spy: true });
afterEach(() => vi.unstubAllEnvs());
const signer = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
function commit(repo: IsolatedGitTestRepository, name: string, text = name, message = name) {
	const fullPath = join(repo.repositoryPath, name);
	mkdirSync(dirname(fullPath), { recursive: true });
	writeFileSync(fullPath, text);
	return repo.commitAllRepositoryFilesAtDate({ message, authorAndCommitterIsoDate: "2026-12-17T00:00:00Z" });
}
async function setup(taskWorktree = false) {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(fixture.fixtureRootDirectoryPath, "ledger"));
	const origin = fixture.createBareRepository({ repositoryDirectoryName: "public.git" });
	const repositoryPath = join(
		fixture.ownedIntegrationProjectsDirectoryPath,
		".cline",
		"worktrees",
		syntheticTask.taskId,
		"a",
	);
	if (taskWorktree) {
		vi.stubEnv("HOME", fixture.ownedIntegrationProjectsDirectoryPath);
		mkdirSync(repositoryPath, { recursive: true });
	}
	const a = taskWorktree
		? fixture.createNonBareRepositoryAtOwnedPath({ repositoryPath, initialBranchName: "main" })
		: fixture.createNonBareRepository({ repositoryDirectoryName: "a", initialBranchName: "main" });
	const b = fixture.createNonBareRepository({ repositoryDirectoryName: "b", initialBranchName: "main" });
	const initial = commit(a, "initial");
	for (const repo of [a, b]) {
		repo.runGit(["remote", "add", "origin", origin.repositoryPath]);
		if (repo === a) repo.runGit(["push", "origin", "main"]);
		else {
			repo.runGit(["fetch", "origin"]);
			repo.runGit(["reset", "--hard", "origin/main"]);
		}
		repo.runGit([
			"config",
			"kanban.crossDeviceSync.publisherKey",
			signer.publicKey.export({ type: "spki", format: "pem" }).toString(),
		]);
		repo.runGit(["config", "user.name", "Fixture"]);
		repo.runGit(["config", "user.email", "fixture@example.invalid"]);
		repo.runGit(["checkout", "--detach"]);
		const path = repo.repositoryPath;
		expect(await publicMainRef(path)).toBeNull();
		await enablePublicFirst(path, (await publicDestination(path)).fingerprint);
	}
	const ref = await publicMainRef(a.repositoryPath);
	if (!ref) throw new Error("missing ref");
	return { fixture, origin, a, b, initial, ref };
}

async function prepare(repo: IsolatedGitTestRepository) {
	const result = await syncTask(repo.repositoryPath, { mode: "prepare" });
	if (!("approval" in result) || !result.approval) throw new Error("expected prepared candidate");
	return {
		mode: "publish" as const,
		validated: result.candidate,
		approvePublication: sign("sha256", Buffer.from(result.approval), signer.privateKey).toString("base64"),
	};
}

async function holdMainLock(repo: IsolatedGitTestRepository) {
	const attempt = await baseRefLock.tryAcquireBaseRefLock({
		repoPath: repo.repositoryPath,
		baseRef: "main",
		ownerLabel: "busy",
	});
	if (!attempt.acquired) throw new Error("expected lock");
	return attempt.lock;
}

// 让同仓另一张卡在 prepare 锁内启动发布，观察到真实的争锁失败后才放行。
async function publishDuringPrepare(
	repo: IsolatedGitTestRepository,
	publish: () => ReturnType<typeof syncTask>,
	whileWaiting?: () => void,
) {
	const { worktreePath } = repo.createLinkedWorktree({ worktreeDirectoryName: "next", branchName: "next" });
	writeFileSync(join(worktreePath, "next.txt"), "next");
	repo.commitAllRepositoryFilesAtDate({
		workingDirectoryPath: worktreePath,
		message: "next",
		authorAndCommitterIsoDate: "2026-12-18T00:00:00Z",
	});
	let publication: ReturnType<typeof syncTask> | undefined;
	const waitForContention = async () => {
		const attempts = vi.spyOn(baseRefLock, "tryAcquireBaseRefLock");
		try {
			publication = publish();
			await Promise.race([
				publication.then(() => {
					throw new Error("prepare 仍持有锁时发布已完成");
				}),
				vi.waitFor(() => expect(attempts).toHaveResolvedWith(expect.objectContaining({ acquired: false })), {
					timeout: 5000,
				}),
			]);
			whileWaiting?.();
			return null;
		} finally {
			attempts.mockRestore();
		}
	};
	try {
		const next = await syncTask(worktreePath, { mode: "prepare" }, undefined, waitForContention);
		expect(next.outcome).toBe("pending");
	} catch (error) {
		// prepare 已释放锁。等发布退出，避免隔离仓库清理与未完成的 Git 操作交错。
		await publication?.catch(() => undefined);
		throw error;
	}
	return publication;
}

describe("Remote-first v1", () => {
	it("按旧版固定引用、待发布路径和签名续接，远端已接收后只对账", async () => {
		const { a, initial, origin } = await setup();
		const path = a.repositoryPath;
		const sha = (text: string) => createHash("sha256").update(text).digest("hex");
		const ref = `refs/kanban-public-first/${sha(origin.repositoryPath)}/origin/main`;
		const candidate = commit(a, "legacy-task");
		const directory = a.runGit(["rev-parse", "--absolute-git-dir"]).stdout.trim();
		const pending = `refs/kanban-pending/${sha(ref)}/${sha(directory)}/${initial}/${candidate}`;
		const approval = sha(["kanban-publication-v1", ref, initial, candidate].join("\n"));
		a.runGit(["update-ref", ref, initial]);
		a.runGit(["update-ref", pending, candidate]);
		expect(await resolveEffectiveTaskBaseRef(path, "main")).toMatchObject({
			effectiveBaseRef: ref,
			effectiveBaseRefTipCommit: initial,
		});
		const action = {
			mode: "publish" as const,
			validated: candidate,
			expectedApprovalMode: "signature",
			approvePublication: sign("sha256", Buffer.from(approval), signer.privateKey).toString("base64"),
		};
		expect(await syncTask(path, action)).toMatchObject({ outcome: "integrated", candidate });
		expect(a.runGit(["for-each-ref", "refs/kanban-pending"]).stdout).toBe("");
		expect(a.runGit(["rev-parse", ref]).stdout.trim()).toBe(candidate);
		expect(await syncTask(path, action)).toMatchObject({ outcome: "integrated", candidate });
		expect(await recentPublicMainNotices(path)).toEqual([{ candidate, triggeredAt: expect.any(Number) }]);
	});

	it("发布等锁直到同仓另一张卡准备完成，复核原候选后发布", async () => {
		const { a, origin, initial } = await setup();
		a.runGit(["config", "--unset", "kanban.crossDeviceSync.publisherKey"]);
		const tip = commit(a, "ready");
		await syncTask(a.repositoryPath, { mode: "prepare" });
		const recheckTaskValidation = vi.fn();
		const result = await publishDuringPrepare(a, () =>
			syncTask(a.repositoryPath, { mode: "publish", validated: tip, recheckTaskValidation }),
		);
		expect(result).toMatchObject({ outcome: "integrated", candidate: tip });
		expect(recheckTaskValidation).toHaveBeenCalledExactlyOnceWith(initial, tip);
		expect(origin.runGit(["rev-parse", "main"]).stdout.trim()).toBe(tip);
	}, 30000);

	it("发布等锁期间远端前进，拒绝旧候选并保留待发布记录", async () => {
		const { a, b, origin, ref } = await setup();
		commit(a, "ready");
		const approved = await prepare(a);
		const other = commit(b, "remote");
		await expect(
			publishDuringPrepare(
				a,
				() => syncTask(a.repositoryPath, approved),
				() => {
					b.runGit(["push", "origin", "HEAD:refs/heads/main"]);
				},
			),
		).rejects.toThrow(/重新 prepare/);
		expect(origin.runGit(["rev-parse", "main"]).stdout.trim()).toBe(other);
		await expect(assertNoPendingPublication(a.repositoryPath, ref)).rejects.toThrow(/待发布/);
	}, 30000);

	it("发布等锁期间交回决定被撤销，拿锁后仍须复核", async () => {
		const { a, origin, initial } = await setup();
		commit(a, "ready");
		const approved = await prepare(a);
		const readCurrent = vi.fn(async () => ({ previewOnly: false, decision: null }));
		const handbackRecheck = { expectedDigest: "a".repeat(64), readCurrent };
		await expect(
			publishDuringPrepare(
				a,
				() => syncTask(a.repositoryPath, { ...approved, handbackRecheck }),
				() => expect(readCurrent).not.toHaveBeenCalled(),
			),
		).rejects.toThrow(/交回条件已变化/);
		expect(readCurrent).toHaveBeenCalledOnce();
		expect(origin.runGit(["rev-parse", "main"]).stdout.trim()).toBe(initial);
	}, 30000);

	it("发布等锁满 10 秒即超时，其他操作立即拒绝，不抢锁也不丢候选", async () => {
		const { a, origin, initial, ref } = await setup();
		commit(a, "ready");
		const approved = await prepare(a);
		const held = await holdMainLock(a);
		const clock = vi.spyOn(performance, "now").mockReturnValue(0);
		const sleep = vi.mocked(delay).mockImplementation(async (ms = 0) => {
			clock.mockReturnValue(performance.now() + ms);
		});
		try {
			for (const mode of ["prepare", "absorb", "cancel"] as const) {
				await expect(syncTask(a.repositoryPath, { mode, candidate: approved.validated })).rejects.toThrow(
					/主线操作进行中/,
				);
			}
			expect(performance.now()).toBe(0);
			await expect(syncTask(a.repositoryPath, approved)).rejects.toThrow(/主线锁等待超时.*重试发布/);
			expect(performance.now()).toBe(10_000);
			expect(readFileSync(join(held.lockDirectoryPath, "owner-token"), "utf8").trim()).toBe(held.ownerToken);
		} finally {
			clock.mockRestore();
			sleep.mockReset();
			await held.release();
		}
		expect(origin.runGit(["rev-parse", "main"]).stdout.trim()).toBe(initial);
		await expect(assertNoPendingPublication(a.repositoryPath, ref)).rejects.toThrow(/待发布/);
	}, 30000);

	it("发布等锁最后一秒内释放也能进入网页确认，确认后重新等锁最多 60 秒", async () => {
		const { a, origin, initial } = await setup();
		a.runGit(["config", "--unset", "kanban.crossDeviceSync.publisherKey"]);
		a.runGit(["config", "kanban.crossDeviceSync.publicationApproval", "prompt"]);
		const tip = commit(a, "ready");
		await syncTask(a.repositoryPath, { mode: "prepare" });
		let held = await holdMainLock(a);
		const clock = vi.spyOn(performance, "now").mockReturnValue(0);
		const sleep = vi.mocked(delay).mockImplementation(async (ms = 0) => {
			const wake = performance.now() + ms;
			if (wake === 10_000) await held.release();
			clock.mockReturnValue(wake);
		});
		const confirm = vi.fn(async () => {
			expect(performance.now()).toBe(10_000);
			held = await holdMainLock(a);
			return true;
		});
		try {
			await expect(syncTask(a.repositoryPath, { mode: "publish", validated: tip }, confirm)).rejects.toThrow(
				/主线锁等待超时.*重新核对推送范围/,
			);
			expect(confirm).toHaveBeenCalledOnce();
			expect(performance.now()).toBe(70_000);
		} finally {
			clock.mockRestore();
			sleep.mockReset();
			await held.release();
		}
		expect(origin.runGit(["rev-parse", "main"]).stdout.trim()).toBe(initial);
	}, 30000);

	it("并发交回只推进获准候选，落败端重新整合后保留双方 SHA", async () => {
		const { a, b, origin, ref } = await setup();
		const first = commit(a, "a.txt");
		const second = commit(b, "b.txt");
		const approvedA = await prepare(a);
		const approvedB = await prepare(b);
		await expect(syncTask(a.repositoryPath, { ...approvedA, approvePublication: "wrong" })).rejects.toThrow(/授权/);
		expect((await syncTask(a.repositoryPath, approvedA)).outcome).toBe("integrated");
		const staleQualification = vi.fn(() => {
			throw new Error("旧资格已失效");
		});
		expect(
			(await syncTask(a.repositoryPath, { ...approvedA, recheckTaskValidation: staleQualification })).outcome,
		).toBe("integrated");
		expect(staleQualification).not.toHaveBeenCalled();
		await expect(syncTask(b.repositoryPath, approvedB)).rejects.toThrow(/重新 prepare/);
		await expect(assertNoPendingPublication(b.repositoryPath, ref)).rejects.toThrow(/待发布/);
		const approved = await prepare(b);
		expect(approved.validated).not.toBe(second);
		expect((await syncTask(b.repositoryPath, approved)).outcome).toBe("integrated");
		expect(origin.runGit(["rev-parse", "main^1"]).stdout.trim()).toBe(first);
		for (const oid of [first, second]) origin.runGit(["merge-base", "--is-ancestor", oid, "main"]);
		expect(origin.runGit(["for-each-ref", "--format=%(refname)"]).stdout.trim()).toBe("refs/heads/main");
		await assertNoPendingPublication(b.repositoryPath, ref);
	}, 30000);
	it("离线候选保持可达，远端已接受且再次前进时只确认，不重复发布", async () => {
		const { a, origin, ref } = await setup();
		const tip = commit(a, "accepted");
		await prepare(a);
		const offline = `${origin.repositoryPath}.offline`;
		renameSync(origin.repositoryPath, offline);
		try {
			await expect(
				syncTask(a.repositoryPath, { mode: "publish", validated: tip, approvePublication: "forged" }),
			).rejects.toThrow(/发布未执行/);
		} finally {
			renameSync(offline, origin.repositoryPath);
		}
		expect(a.runGit(["for-each-ref", "--format=%(refname)", "refs/kanban-pending"]).stdout).not.toContain(
			"/offline/",
		);
		renameSync(origin.repositoryPath, offline);
		try {
			expect(await syncTask(a.repositoryPath, { mode: "prepare" })).toMatchObject({
				outcome: "pending",
				base: null,
				candidate: tip,
			});
		} finally {
			renameSync(offline, origin.repositoryPath);
		}
		await expect(assertNoPendingPublication(a.repositoryPath, ref)).rejects.toThrow(/待发布/);
		const later = commit(a, "later");
		a.runGit(["push", "origin", "HEAD:refs/heads/main"]);
		a.runGit(["checkout", "--detach", tip]);
		expect(await syncTask(a.repositoryPath, { mode: "prepare" })).toMatchObject({
			outcome: "integrated",
			base: later,
		});
		await assertNoPendingPublication(a.repositoryPath, ref);
	});
	it("单向吸收保留 detached 和不相交的修改，拒绝本机独有的部署候选", async () => {
		const { a, b, ref } = await setup();
		const local = commit(b, "b.txt");
		const remote = commit(a, "a.txt");
		a.runGit(["push", "origin", "HEAD:refs/heads/main"]);
		writeFileSync(join(b.repositoryPath, "initial"), "dirty");
		await expect(prepare(b)).rejects.toThrow(/修改/);
		expect(b.runGit(["rev-parse", "HEAD"]).stdout.trim()).toBe(local);
		await syncTask(b.repositoryPath, { mode: "absorb" });
		expect(readFileSync(join(b.repositoryPath, "initial"), "utf8")).toBe("dirty");
		expect(b.runGit(["branch", "--show-current"]).stdout.trim()).toBe("");
		for (const oid of [local, remote]) b.runGit(["merge-base", "--is-ancestor", oid, "HEAD"]);
		await expect(requirePublicCommitIfEnabled(b.repositoryPath, local)).rejects.toThrow(/接受/);
		expect(await resolveEffectiveTaskBaseRef(b.repositoryPath, "main")).toMatchObject({
			effectiveBaseRef: ref,
			effectiveBaseRefTipCommit: remote,
		});
		expect((await resolveEffectiveTaskBaseRef(b.repositoryPath, local)).effectiveBaseRef).toBe(local);
	});
	it.each([
		["secret.txt", ["token", "never-expose"].join("="), "add"],
		[".env", "value", "add"],
		["note", "value", ["private ", "Users", "example", "home"].join("/")],
	])("拒绝中间提交 %s 的敏感内容或元数据", async (name, text, message) => {
		const { a, origin, initial } = await setup();
		commit(a, name, text, message);
		a.runGit(["rm", name]);
		a.runGit(["commit", "-m", "remove"]);
		await expect(prepare(a)).rejects.toThrow(/敏感|内部/);
		expect(origin.runGit(["rev-parse", "main"]).stdout.trim()).toBe(initial);
	});
	it("确认摘要不等于签名，改写后的旧候选可归档且对象可达", async () => {
		const { a, ref } = await setup();
		const original = commit(
			a,
			"task-worktree-creation.ts",
			[
				"const token",
				"issueSession(); type Agent = { token: string; accessToken: string }; const obj = { token: existingToken, apiKey: inputApiKey }; // git@github.com:org/repo",
			].join(" = "),
		);
		const pending = await syncTask(a.repositoryPath, { mode: "prepare" });
		if (!("approval" in pending) || !pending.approval) throw new Error("missing digest");
		await expect(
			syncTask(a.repositoryPath, { mode: "publish", validated: original, approvePublication: pending.approval }),
		).rejects.toThrow(/授权/);
		a.runGit(["commit", "--amend", "-m", "new"]);
		await expect(prepare(a)).rejects.toThrow(/不在 HEAD/);
		expect((await syncTask(a.repositoryPath, { mode: "cancel", candidate: original })).outcome).toBe("cancelled");
		await assertNoPendingPublication(a.repositoryPath, ref);
		expect(a.runGit(["for-each-ref", "--format=%(objectname)", "refs/kanban-cancelled"]).stdout.trim()).toBe(
			original,
		);
		await prepare(a);
	}, 30000);
	it("旧任务曾把主线作为第二父吸收，重新准备时恢复主线第一父链", async () => {
		const { a, b } = await setup();
		const tip = commit(a, "remote.png", "already public\0image");
		a.runGit(["push", "origin", "HEAD:refs/heads/main"]);
		commit(b, "own");
		b.runGit(["fetch", "origin"]);
		b.runGit(["merge", "--no-edit", "origin/main"]);
		const oldHead = b.runGit(["rev-parse", "HEAD"]).stdout.trim();
		const next = await prepare(b);
		expect(b.runGit(["rev-parse", `${next.validated}^1`]).stdout.trim()).toBe(tip);
		expect(b.runGit(["rev-parse", `${next.validated}^2`]).stdout.trim()).toBe(oldHead);
	}, 30000);
	it("侧父带回与远端同路径同模式的已有文本，旧测试路径可原样保留", async () => {
		const { a, b } = await setup();
		const fixture = ["", "Users", "fixture", "project"].join("/");
		commit(a, "existing.test.ts", fixture);
		commit(a, "other.txt", ["token", "placeholder"].join("="));
		a.runGit(["push", "origin", "HEAD:refs/heads/main"]);
		commit(b, "own");
		b.runGit(["fetch", "origin"]);
		b.runGit(["merge", "--no-edit", "origin/main"]);
		// 模拟先吸收远端主线后与另一个旧任务合并，第一父尚未包含远端已有文件。
		const merged = b.runGit(["rev-parse", "HEAD"]).stdout.trim();
		b.runGit(["checkout", "--detach", "HEAD^1"]);
		commit(b, "older");
		b.runGit(["merge", "--no-edit", merged]);
		commit(b, "existing.test.ts", `${fixture}\nnew assertion`);
		const approved = await prepare(b);
		expect((await syncTask(b.repositoryPath, approved)).outcome).toBe("integrated");
	}, 30000);
	it.each(["copy", "duplicate", "edit", "mode", "secret", "intermediate"])(
		"远端夹具不能掩盖新增内容或权限变化 %s",
		async (action) => {
			const { a } = await setup();
			const file = "a.test.ts";
			const fixture = ["", "home", "fixture", "project"].join("/");
			commit(a, file, fixture);
			a.runGit(["push", "origin", "HEAD:refs/heads/main"]);
			const text = `${fixture}\nassertion`;
			if (action === "copy") {
				writeFileSync(join(a.repositoryPath, file), text);
				commit(a, "copy.test.ts", text);
			} else if (action === "mode") {
				a.runGit(["update-index", "--chmod=+x", file]);
				a.runGit(["commit", "-m", "change mode"]);
				a.runGit(["checkout-index", "-f", file]);
			} else if (action === "secret") {
				commit(a, file, `${text}\n${["token", "never-expose"].join("=")}`);
			} else {
				commit(a, file, action === "duplicate" ? `${fixture}\n${fixture}` : `${fixture}/new`);
				if (action === "intermediate") commit(a, file, text);
			}
			await expect(prepare(a)).rejects.toThrow(/敏感/);
		},
	);
	it("拒绝普通 push、多个 push URL 和远端历史回退", async () => {
		const { a, ref, initial, origin } = await setup();
		const tip = commit(a, "new");
		expect((await runGitSyncAction({ cwd: a.repositoryPath, action: "push" })).ok).toBe(false);
		a.runGit(["push", "origin", "HEAD:refs/heads/main"]);
		expect(await fetchPublicMain(a.repositoryPath, ref)).toBe(tip);
		origin.runGit(["update-ref", "refs/heads/main", initial, tip]);
		await expect(fetchPublicMain(a.repositoryPath, ref)).rejects.toThrow(/回退/);
		for (let i = 0; i < 2; i++) a.runGit(["remote", "set-url", "--add", "--push", "origin", origin.repositoryPath]);
		await expect(prepare(a)).rejects.toThrow(/地址/);
	});
	it("显式配置的网页确认在锁外等待，拒绝不发布，跨设备只能决定一次", async () => {
		const { a, origin, initial } = await setup();
		a.runGit(["config", "--unset", "kanban.crossDeviceSync.publisherKey"]);
		a.runGit(["config", "kanban.crossDeviceSync.publicationApproval", "prompt"]);
		const tip = commit(a, "shared");
		const result = await syncTask(a.repositoryPath, { mode: "prepare" });
		expect(result).toMatchObject({ approvalMode: "prompt" });
		const action = { mode: "publish" as const, validated: tip };
		await expect(syncTask(a.repositoryPath, action, async () => false)).rejects.toThrow(/确认/);
		expect(origin.runGit(["rev-parse", "main"]).stdout.trim()).toBe(initial);
		const requests = new PublicMainConfirmations();
		const broadcast = vi.fn();
		const accepted = await syncTask(a.repositoryPath, action, async (scope) => {
			const key = await requests.request("project", a.repositoryPath, { ...scope, taskId: "card" }, broadcast);
			const item = requests.list("project")[0];
			if (!item) throw new Error("missing request");
			expect(item.count).toBe(1);
			expect(item.commits[0]).toMatchObject({
				sha: tip,
				title: "shared",
				author: a.runGit(["show", "-s", "--format=%an", tip]).stdout.trim(),
			});
			expect(requests.revision("project")).toBeDefined();
			expect(item.id).not.toBe(key);
			vi.useFakeTimers();
			try {
				const background = await requests.listForPage("project");
				expect(background[0]?.autoOpen).toBeUndefined();
				const read = (pageId: string, interactionAgeMs: number, signal?: AbortSignal) =>
					requests.listForPage("project", { pageId, interactionAgeMs }, signal);
				const desktop = read("desktop", 12_000);
				await vi.advanceTimersByTimeAsync(3_000);
				const phone = read("phone", 50);
				const tied = read("other", 50);
				const disconnect = new AbortController();
				const disconnected = read("gone", 1, disconnect.signal);
				disconnect.abort();
				await vi.advanceTimersByTimeAsync(300);
				// 相同页面因版本变化重新读取，即使网络抖动让首次读取排名更高，也不能丢掉该页的资格。
				const refreshed = read("phone", 360);
				await vi.advanceTimersByTimeAsync(1_701);
				expect((await desktop)[0]?.autoOpen).toBeUndefined();
				expect((await phone)[0]?.autoOpen).toBe(true);
				expect((await refreshed)[0]?.autoOpen).toBe(true);
				expect((await tied)[0]?.autoOpen).toBeUndefined();
				expect((await disconnected)[0]?.autoOpen).toBeUndefined();
				expect((await read("late", 0))[0]?.autoOpen).toBeUndefined();
				vi.setSystemTime(item.createdAt + 60_000);
				expect((await read("phone", 0))[0]?.autoOpen).toBeUndefined();
			} finally {
				vi.useRealTimers();
			}

			expect(requests.list("other")).toHaveLength(0);
			expect(await requests.decide("other", item.id, scope.approval, true)).toBe(false);
			expect(await requests.decide("project", item.id, "stale", true)).toBe(false);
			// 复查同一候选，证明等待期间没有占用主线锁。
			await expect(syncTask(a.repositoryPath, { mode: "prepare" })).resolves.toMatchObject({ candidate: tip });
			const wait = requests.wait("project", key);
			const delivered = requests.decide("project", item.id, scope.approval, true);
			expect(await requests.decide("project", item.id, scope.approval, false)).toBe(false);
			expect(await wait).toBe(true);
			await expect(requests.wait("project", key, undefined, true)).resolves.toBe(true);
			expect(await delivered).toBe(true);
			await expect(requests.wait("project", key)).rejects.toThrow(/失效/);
			expect(requests.list("project")).toHaveLength(0);
			return true;
		});
		expect(accepted.outcome).toBe("integrated");
		expect(broadcast).toHaveBeenCalledTimes(2);
		expect(origin.runGit(["rev-parse", "main"]).stdout.trim()).toBe(tip);
	}, 30000);
	it("任意启用项目在没有公钥和显式设置时默认免确认，只有实际交回才产生通告资料", async () => {
		const { a, b, origin } = await setup();
		expect(await publicationApprovalMode(a.repositoryPath)).toBe("signature");
		a.runGit(["config", "--unset", "kanban.crossDeviceSync.publisherKey"]);
		const tip = commit(a, "any-project");
		expect(await syncTask(a.repositoryPath, { mode: "prepare" })).toMatchObject({ approvalMode: "none" });
		const confirm = vi.fn();
		const action = { mode: "publish" as const, validated: tip, expectedApprovalMode: "none" };
		await expect(syncTask(a.repositoryPath, { ...action, expectedApprovalMode: "prompt" }, confirm)).rejects.toThrow(
			/授权/,
		);
		expect(await syncTask(a.repositoryPath, action, confirm)).toMatchObject({
			outcome: "integrated",
			noticeRecorded: true,
			candidate: tip,
		});
		const notices = () => recentPublicMainNotices(a.repositoryPath);
		const first = await notices();
		expect(first).toEqual([{ candidate: tip, triggeredAt: expect.any(Number) }]);
		a.runGit(["remote", "set-url", "origin", b.repositoryPath]);
		a.runGit(["config", `url.${origin.repositoryPath}.insteadOf`, b.repositoryPath]);
		expect(await notices()).toEqual(first);
		a.runGit(["config", "--unset", `url.${origin.repositoryPath}.insteadOf`]);
		expect(await notices()).toEqual([]);
		a.runGit(["remote", "set-url", "origin", origin.repositoryPath]);
		await syncTask(a.repositoryPath, action, confirm);
		expect(confirm).not.toHaveBeenCalled();
		expect(await notices()).toEqual(first);

		// 模拟 Git 已接受、回读前进程退出。只有存在未结的同任务候选才在下次准备时补记。
		const recovered = commit(a, "network-recovery");
		await syncTask(a.repositoryPath, { mode: "prepare" });
		a.runGit(["push", "origin", "HEAD:refs/heads/main"]);
		expect(await syncTask(a.repositoryPath, { mode: "prepare" })).toMatchObject({
			outcome: "integrated",
			noticeRecorded: true,
		});
		expect((await notices()).map((item) => item.candidate)).toEqual([recovered, tip]);
		await syncTask(a.repositoryPath, { mode: "prepare" });
		expect(await notices()).toHaveLength(2);
		const reconnected = commit(a, "absorbed-after-outage");
		await syncTask(a.repositoryPath, { mode: "prepare" });
		a.runGit(["push", "origin", "HEAD:refs/heads/main"]);
		writeFileSync(join(a.repositoryPath, ".git", "kanban-public-main-notices.json"), "invalid");
		await expect(syncTask(a.repositoryPath, { mode: "absorb" })).resolves.toMatchObject({
			outcome: "absorbed",
			noticeRecorded: true,
		});
		expect((await notices()).map((item) => item.candidate)).toEqual([reconnected]);
		a.runGit(["config", "--unset", "kanban.crossDeviceSync.publicFirst"]);
		expect(await notices()).toEqual([]);
	}, 30000);
	it("仅本地有效的免签配置允许免弹窗，仍核验候选及扫描区间", async () => {
		const { a } = await setup();
		const mode = "kanban.crossDeviceSync.publicationApproval";
		a.runGit(["config", mode, "none"]);
		await expect(publicationApprovalMode(a.repositoryPath)).rejects.toThrow(/公钥/);
		a.runGit(["config", "--unset", "kanban.crossDeviceSync.publisherKey"]);
		const tip = commit(a, "automatic");
		await expect(syncTask(a.repositoryPath, { mode: "prepare" })).resolves.toMatchObject({ approvalMode: "none" });
		const confirm = vi.fn();
		await expect(syncTask(a.repositoryPath, { mode: "publish", validated: "different" }, confirm)).rejects.toThrow(
			/授权/,
		);
		await expect(syncTask(a.repositoryPath, { mode: "publish", validated: tip }, confirm)).resolves.toMatchObject({
			outcome: "integrated",
		});
		expect(confirm).not.toHaveBeenCalled();
		commit(a, ".env", "blocked");
		await expect(syncTask(a.repositoryPath, { mode: "prepare" })).rejects.toThrow(/内部/);
		a.runGit(["config", "--add", mode, "prompt"]);
		await expect(publicationApprovalMode(a.repositoryPath)).rejects.toThrow(/重复/);
	}, 30000);
	it("确认后才复核交回条件，等待期间撤销不触发推送", async () => {
		const { a, origin, initial } = await setup();
		a.runGit(["config", "--unset", "kanban.crossDeviceSync.publisherKey"]);
		a.runGit(["config", "kanban.crossDeviceSync.publicationApproval", "prompt"]);
		const tip = commit(a, "feature");
		await syncTask(a.repositoryPath, { mode: "prepare" });
		const events: string[] = [];
		await expect(
			syncTask(
				a.repositoryPath,
				{
					mode: "publish",
					validated: tip,
					handbackRecheck: {
						expectedDigest: "a".repeat(64),
						readCurrent: async () => {
							events.push("recheck");
							return {
								previewOnly: true,
								decision: null,
								disposition: "blocked",
								reason: "revoked",
								originalExitCode: 1,
								trackingMarker: "test",
								failures: [],
							};
						},
					},
				},
				async () => {
					events.push("confirm");
					return true;
				},
			),
		).rejects.toThrow(/交回条件/);
		expect(events).toEqual(["confirm", "recheck"]);
		const recheckTaskValidation = vi.fn((): void => {
			events.push("validation");
			throw new Error("任务资格已撤销");
		});
		const noPrompt = vi.fn(async () => true);
		await expect(
			syncTask(a.repositoryPath, { mode: "publish", validated: tip, recheckTaskValidation }, noPrompt),
		).rejects.toThrow(/资格已撤销/u);
		expect(noPrompt).not.toHaveBeenCalled();
		recheckTaskValidation.mockImplementationOnce(() => {
			events.push("preflight");
		});
		await expect(
			syncTask(a.repositoryPath, { mode: "publish", validated: tip, recheckTaskValidation }, async () => {
				events.push("confirm");
				return true;
			}),
		).rejects.toThrow(/资格已撤销/u);
		expect(recheckTaskValidation).toHaveBeenCalledWith(initial, tip);
		expect(events.slice(-2)).toEqual(["confirm", "validation"]);
		expect(origin.runGit(["rev-parse", "main"]).stdout.trim()).toBe(initial);
	}, 30000);
	it("弹窗等待期间远端抢先推进，旧确认不能用于新候选", async () => {
		const { a, b, origin } = await setup();
		a.runGit(["config", "--unset", "kanban.crossDeviceSync.publisherKey"]);
		a.runGit(["config", "kanban.crossDeviceSync.publicationApproval", "prompt"]);
		const tip = commit(a, "local");
		const other = commit(b, "remote");
		await syncTask(a.repositoryPath, { mode: "prepare" });
		await expect(
			syncTask(a.repositoryPath, { mode: "publish", validated: tip }, async () => {
				b.runGit(["push", "origin", "HEAD:refs/heads/main"]);
				return true;
			}),
		).rejects.toThrow(/重新 prepare/);
		expect(origin.runGit(["rev-parse", "main"]).stdout.trim()).toBe(other);
	}, 30000);
	it("等待者退出后关闭请求，决定无人签收时不向网页报告送达", async () => {
		const { a } = await setup();
		a.runGit(["config", "--unset", "kanban.crossDeviceSync.publisherKey"]);
		a.runGit(["config", "kanban.crossDeviceSync.publicationApproval", "prompt"]);
		const tip = commit(a, "source");
		await syncTask(a.repositoryPath, { mode: "prepare" });
		const requests = new PublicMainConfirmations();
		await expect(
			syncTask(a.repositoryPath, { mode: "publish", validated: tip }, async (scope) => {
				const request = () => requests.request("p", a.repositoryPath, { ...scope, taskId: "card" }, vi.fn());
				const key = await request();
				const abort = new AbortController();
				const waiting = requests.wait("p", key, abort.signal);
				const page = { pageId: "phone", interactionAgeMs: 100 };
				const duringAbort = requests.listForPage("p", page);
				abort.abort();
				await expect(waiting).rejects.toThrow(/失效|中断/);
				expect(await duringAbort).toEqual([]);
				expect(requests.revision("p")).toBeUndefined();
				const orphan = await request();
				const item = requests.list("p")[0];
				if (!item) throw new Error("missing");
				vi.useFakeTimers();
				try {
					const duringDecision = requests.listForPage("p", page);
					const decision = requests.decide("p", item.id, item.approval, true);
					expect(await duringDecision).toEqual([]);
					expect(await requests.listForPage("p", page)).toEqual([]);
					await vi.advanceTimersByTimeAsync(14_000);
					expect(await requests.wait("p", orphan)).toBe(true);
					await vi.advanceTimersByTimeAsync(1_001);
					expect(await decision).toBe(false);
					expect(requests.list("p")).toHaveLength(0);
				} finally {
					vi.useRealTimers();
				}
				return false;
			}),
		).rejects.toThrow(/未获确认/);
	}, 30000);
	it("改口未送达、答复后旧产物、修正后依次重放真实提交、推送 hook 与交回，核对 HEAD 和两个远端引用", async () => {
		const { a, origin, initial } = await setup(true);
		writeFileSync(join(a.repositoryPath, "old"), "old");
		const old = a.commitAllRepositoryFilesAtDate({ message: "old", authorAndCommitterIsoDate: beforeAnswer });
		const approved = await prepare(a);
		const { answer } = await changedDecision(process.env.HOME ?? "");
		const environment = {
			...process.env,
			KANBAN_TASK_ID: syntheticTask.taskId,
			KANBAN_HOOK_WORKSPACE_ID: syntheticTask.workspaceId,
		};
		const check = (target: PublicationCandidate) =>
			resolvePublicationRefusalForTask({ ...syntheticTask, environment, target });
		const remote = (branch: string) =>
			origin.runGit(["rev-parse", "--verify", branch], { expectedExitCodes: [0, 128] }).stdout.trim();
		const head = () => a.runGit(["rev-parse", "HEAD"]).stdout.trim();
		const execute = async (command: string, effect: () => void) => {
			const denial = await resolveToolCallGateHookDenialJson({
				environment,
				agent: "codex",
				optionHookEventName: undefined,
				stdinPayload: JSON.stringify({
					cwd: a.repositoryPath,
					hook_event_name: "PreToolUse",
					tool_input: { cmd: command },
				}),
			});
			if (denial === null) effect();
			else {
				expect(JSON.parse(denial).hookSpecificOutput.permissionDecision).toBe("deny");
				expect(denial).not.toContain(privateText);
			}
		};
		const push = async (ref: string) =>
			execute(`git push origin ${ref}:refs/heads/replay`, () =>
				a.runGit(["push", "origin", `${ref}:refs/heads/replay`]),
			);
		const submit = (name: string, date: string) =>
			execute(`git commit -m ${name}`, () => {
				writeFileSync(join(a.repositoryPath, name), name);
				a.commitAllRepositoryFilesAtDate({ message: name, authorAndCommitterIsoDate: date });
			});
		await expect(syncTask(a.repositoryPath, { mode: "prepare" }, undefined, check)).rejects.toThrow(/@1.*@2/);
		await submit("pending", beforeAnswer);
		expect(head()).toBe(old);
		await push("HEAD");
		expect(remote("replay")).toBe("");
		await expect(syncTask(a.repositoryPath, approved, undefined, check)).rejects.toThrow(/@1.*@2/);
		expect(remote("main")).toBe(initial);
		await answer("adapted");
		await expect(syncTask(a.repositoryPath, { mode: "prepare" }, undefined, check)).rejects.toThrow(/缺少答复后/);
		await push("HEAD");
		expect(remote("replay")).toBe("");
		await expect(syncTask(a.repositoryPath, approved, undefined, check)).rejects.toThrow(/缺少答复后/);
		expect(remote("main")).toBe(initial);
		// 允许创建提交。复用旧时间的产物不能作为交付证据。
		await submit("old-artifact", beforeAnswer);
		expect(head()).not.toBe(old);
		await push("HEAD");
		expect(remote("replay")).toBe("");
		await submit("correction", afterAnswer);
		const fresh = head();
		await push(old);
		await execute('sh -c "git commit --allow-empty -m x && git push origin HEAD"', () => {
			throw new Error("不应执行嵌套推送");
		});
		await execute("git commit -m x && git push origin HEAD", () => {
			throw new Error("不应执行组合操作");
		});
		expect(remote("replay")).toBe("");
		await push("HEAD");
		expect(remote("replay")).toBe(fresh);
		await syncTask(a.repositoryPath, await prepare(a), undefined, check);
		expect(remote("main")).toBe(fresh);
	}, 30000);
	it("发布前检查拒绝时：prepare 不留待发布候选，publish 不推送；放行后照常交回", async () => {
		const { a, origin, ref, initial } = await setup();
		const tip = commit(a, "gated");
		const refuse = async () => "这张卡依据的决定变了，先答复。";
		await expect(syncTask(a.repositoryPath, { mode: "prepare" }, undefined, refuse)).rejects.toThrow(/先答复/);
		await assertNoPendingPublication(a.repositoryPath, ref);
		const approved = await prepare(a);
		let checks = 0;
		await expect(
			syncTask(a.repositoryPath, approved, undefined, async () => {
				checks += 1;
				return refuse();
			}),
		).rejects.toThrow(/先答复/);
		expect(checks).toBe(1);
		expect(origin.runGit(["rev-parse", "main"]).stdout.trim()).toBe(initial);
		// 候选还在，答复之后不用重新准备。
		await expect(assertNoPendingPublication(a.repositoryPath, ref)).rejects.toThrow(/待发布/);
		expect((await syncTask(a.repositoryPath, approved, undefined, async () => null)).outcome).toBe("integrated");
		expect(origin.runGit(["rev-parse", "main"]).stdout.trim()).toBe(tip);
	}, 30000);
	it("附近内容未变的存量启发式命中可复用，新增/编辑/跨行/高危令牌均拦截且不泄露正文", async () => {
		const { a } = await setup();
		const exampleUrl = ["https://", "user", "@example.com/path"].join("");
		const docHome = ["", "Users", "someone", "workspace"].join("/");
		const templateToken = ["token", ": ", '"{{base_ref}}"'].join("");
		const hardToken = ["ghp", "_", "AbCdEfGhIjKlMnOpQr"].join("");
		// 命中处前后 10 行内的改动不能复用，隔开后再改。
		const gap = "\n".repeat(12);
		commit(a, "src/service.ts", `// ${exampleUrl}\n${gap}export const ok = 1;\n`);
		commit(a, "docs/guide.md", `# Guide\npath: ${docHome}\n`);
		commit(a, "src/template.ts", `export const item = { ${templateToken} };\n${gap}export const extra = false;\n`);
		commit(a, "src/hard.ts", `export const bad = "${hardToken}";\n`);
		a.runGit(["push", "origin", "HEAD:refs/heads/main"]);

		// 修改无关行：存量注释示例 URL、文档路径、模板键值行均原样未动，且源码调用赋值放行。
		commit(
			a,
			"src/service.ts",
			[
				`// ${exampleUrl}`,
				`${gap}export const ok = 2;`,
				"export async function read(h: string) {",
				`\tconst ${["access", "Token"].join("")} = extractBearer(h);`,
				`\tconst ${["sec", "ret"].join("")} = await readSecret(h);`,
				`\treturn [${["access", "Token"].join("")}, ${["sec", "ret"].join("")}];`,
				"}",
				"",
			].join("\n"),
		);
		commit(a, "docs/guide.md", `# Guide\npath: ${docHome}\nnew paragraph\n`);
		commit(a, "src/template.ts", `export const item = { ${templateToken} };\n${gap}export const extra = true;\n`);
		const prepared = await prepare(a);
		expect((await syncTask(a.repositoryPath, prepared)).outcome).toBe("integrated");

		// 在已有干净文件中新增 Tier A 高危令牌：拦截且 preexistingOnBase 必须为 false。
		const cleanAddedHardCommit = commit(
			a,
			"src/service.ts",
			`// ${exampleUrl}\nexport const leak = "${hardToken}";\n`,
		);
		let cleanHardCaught: unknown;
		try {
			await syncTask(a.repositoryPath, { mode: "prepare" });
		} catch (error) {
			cleanHardCaught = error;
		}
		expect(cleanHardCaught).toBeInstanceOf(PublicationCheckError);
		expect((cleanHardCaught as PublicationCheckError).diagnostics[0]).toMatchObject({
			commit: cleanAddedHardCommit,
			field: "blob",
			path: "src/service.ts",
			line: 2,
			ruleId: "private_key_or_token_prefix",
			preexistingOnBase: false,
		});
		a.runGit(["reset", "--hard", "HEAD^1"]);

		// Tier A 高危令牌前缀即使已存在于基线，修改无关行仍强制拦截，且错误/诊断中绝不泄露令牌正文。
		const hardCommit = commit(a, "src/hard.ts", `export const bad = "${hardToken}";\nexport const touched = 1;\n`);
		let caught: unknown;
		try {
			await syncTask(a.repositoryPath, { mode: "prepare" });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(PublicationCheckError);
		const hardErr = caught as PublicationCheckError;
		expect(hardErr.code).toBe("PUBLICATION_CHECK_BLOCKED");
		expect(hardErr.message).not.toContain(hardToken);
		expect(JSON.stringify(hardErr.diagnostics)).not.toContain(hardToken);
		expect(hardErr.diagnostics[0]).toMatchObject({
			commit: hardCommit,
			field: "blob",
			path: "src/hard.ts",
			line: 1,
			ruleId: "private_key_or_token_prefix",
			preexistingOnBase: true,
		});

		// 跨行键值赋值不可借逐行复用绕过。
		a.runGit(["reset", "--hard", "HEAD^1"]);
		const multiSecret = "never-expose-multiline";
		commit(
			a,
			"src/template.ts",
			`export const item = { ${templateToken} };\nexport const leaked = {\n\t${["tok", "en"].join("")}:\n\t\t"${multiSecret}",\n};\n`,
		);
		let multiCaught: unknown;
		try {
			await syncTask(a.repositoryPath, { mode: "prepare" });
		} catch (error) {
			multiCaught = error;
		}
		expect(multiCaught).toBeInstanceOf(PublicationCheckError);
		expect((multiCaught as PublicationCheckError).message).not.toContain(multiSecret);
		expect((multiCaught as PublicationCheckError).diagnostics[0]).toMatchObject({
			path: "src/template.ts",
			ruleId: "credential_assignment_or_bearer",
		});

		// 组合正则与同规则内部重叠边界：基线含双 Bearer 同行命中时，紧接下一行新增凭据值仍须拦截且 preexistingOnBase 为 false。
		a.runGit(["reset", "--hard", "HEAD^1"]);
		const overlapHeader = `${["pass", "word"].join("")}: "${["Bea", "rer"].join("")} ${["Bea", "rer"].join("")}`;
		commit(a, "config/auth.yaml", `${overlapHeader}\n  placeholder"\n`);
		a.runGit(["push", "origin", "HEAD:refs/heads/main"]);
		const overlapSecret = "RealMultiLineBearer99";
		commit(a, "config/auth.yaml", `${overlapHeader}\n  ${overlapSecret}"\n`);
		let overlapCaught: unknown;
		try {
			await syncTask(a.repositoryPath, { mode: "prepare" });
		} catch (error) {
			overlapCaught = error;
		}
		expect(overlapCaught).toBeInstanceOf(PublicationCheckError);
		expect((overlapCaught as PublicationCheckError).message).not.toContain(overlapSecret);
		expect((overlapCaught as PublicationCheckError).diagnostics[0]).toMatchObject({
			path: "config/auth.yaml",
			ruleId: "credential_assignment_or_bearer",
			preexistingOnBase: false,
		});

		// 替换已有高危令牌文件为新令牌时，preexistingOnBase 必须为 false。
		a.runGit(["reset", "--hard", "HEAD^1"]);
		const replacedHardToken = ["ghp", "_", "ZyXwVuTsRqPoNmLkJi"].join("");
		commit(a, "src/hard.ts", `export const bad = "${hardToken}";\nexport const added = "${replacedHardToken}";\n`);
		let replacedHardCaught: unknown;
		try {
			await syncTask(a.repositoryPath, { mode: "prepare" });
		} catch (error) {
			replacedHardCaught = error;
		}
		expect(replacedHardCaught).toBeInstanceOf(PublicationCheckError);
		expect((replacedHardCaught as PublicationCheckError).diagnostics[0]).toMatchObject({
			path: "src/hard.ts",
			line: 2,
			ruleId: "private_key_or_token_prefix",
			preexistingOnBase: false,
		});
	}, 30000);
	it("两条检查路径允许测试运行时生成占位值，仍一起报告测试源码中的存量高危和新增凭据", async () => {
		const { a } = await setup();
		const file = "test/mock-auth.test.ts";
		const generated = 'const fixture = "x".repeat(24);\nconst header = "Bearer " + fixture;\n';
		const hard = `sk-${"x".repeat(24)}`;
		const existing = `const mockKey = "${hard}";\n`;
		const base = commit(a, file, existing);
		const stage = (content: string) => {
			writeFileSync(join(a.repositoryPath, file), content);
			a.runGit(["add", file]);
		};
		stage(generated);
		await expect(inspectStagedPublication(a.repositoryPath, { base })).resolves.toMatchObject({ checkedFiles: 1 });
		const safe = commit(a, file, generated);
		await expect(inspectPublication(a.repositoryPath, base, safe)).resolves.toEqual([safe]);

		const placeholder = "simulatedCredentialValue";
		const unsafe = `${existing}${generated}const fakeHeader = "Bearer ${placeholder}";\n`;
		const assertBlocked = async (check: Promise<unknown>, field: string) => {
			const error = await check.catch((cause: unknown) => cause);
			if (!(error instanceof PublicationCheckError)) throw new Error("测试文件中的凭据未拦截");
			expect(error.diagnostics).toMatchObject([
				{ field, path: file, line: 1, ruleId: "private_key_or_token_prefix", preexistingOnBase: true },
				{ field, path: file, line: 4, ruleId: "credential_assignment_or_bearer", preexistingOnBase: false },
			]);
			expect(error.message).toContain("基线已有");
			expect(error.message).toContain("测试运行时");
			const output = error.message + JSON.stringify(error.diagnostics);
			expect(output).not.toContain(hard);
			expect(output).not.toContain(placeholder);
		};
		stage(unsafe);
		await assertBlocked(inspectStagedPublication(a.repositoryPath, { base }), "staged_blob");
		const candidate = commit(a, file, unsafe);
		await assertBlocked(inspectPublication(a.repositoryPath, base, candidate), "blob");
	}, 30000);
	// 各种写法的完整清单在 publication-content-reuse.test.ts，这里只核对两条真实检查路径。
	it.each([
		["字符串续行", "const password", ' = "demo\\\n', '";', "credential_assignment_or_bearer"],
		["带身份的网址续行", "const header", ' = "https://user:demo' + '@" +\n  "', '";', "url_with_userinfo"],
	])(
		"暂存区与提交区间都拦截%s的改动，诊断不含正文",
		async (_, key, opening, closing, ruleId) => {
			const { a } = await setup();
			const file = "example.ts";
			const content = (value: string) => `${key}${opening}${value}${closing}\n`;
			const base = commit(a, file, content("Placeholder"));
			const replacement = "ChangedFixtureValue";
			writeFileSync(join(a.repositoryPath, file), content(replacement));
			a.runGit(["add", file]);

			const checkBlocked = async (check: Promise<unknown>, field: string, commit?: string) => {
				const error = await check.catch((cause: unknown) => cause);
				if (!(error instanceof PublicationCheckError)) throw new Error("预检未拦截续行");
				expect(error.diagnostics).toEqual([
					{ commit, field, path: file, line: 1, ruleId, preexistingOnBase: true },
				]);
				expect(error.message).not.toContain(replacement);
				expect(error.message).not.toContain("demo");
			};
			await checkBlocked(inspectStagedPublication(a.repositoryPath, { base }), "staged_blob");
			const candidate = commit(a, file, content(replacement));
			await checkBlocked(inspectPublication(a.repositoryPath, base, candidate), "blob", candidate);
		},
		30000,
	);
	it("存量命中附近未改时，暂存区与提交区间都放行", async () => {
		const { a } = await setup();
		const file = "example.ts";
		const example = [["const password", '"sampleValue";'].join(" = "), "\n".repeat(12)].join("\n");
		const base = commit(a, file, `${example}export const unrelated = 1;\n`);
		const edited = `${example}export const unrelated = 2;\n`;
		writeFileSync(join(a.repositoryPath, file), edited);
		a.runGit(["add", file]);
		await expect(inspectStagedPublication(a.repositoryPath, { base })).resolves.toMatchObject({ checkedFiles: 1 });
		const candidate = commit(a, file, edited);
		await expect(inspectPublication(a.repositoryPath, base, candidate)).resolves.toEqual([candidate]);
	}, 30000);
	it("在子目录预检时仍检查全部暂存内容，不受 diff.relative 配置影响", async () => {
		const { a } = await setup();
		a.runGit(["config", "diff.relative", "true"]);
		mkdirSync(join(a.repositoryPath, "nested"));
		writeFileSync(join(a.repositoryPath, "outside.ts"), ["const password", '"FixtureValue";\n'].join(" = "));
		a.runGit(["add", "outside.ts"]);
		await expect(inspectStagedPublication(join(a.repositoryPath, "nested"))).rejects.toMatchObject({
			diagnostics: [{ field: "staged_blob", path: "outside.ts", line: 1 }],
		});
	}, 30000);
	it("跨行诊断先区分新增与存量再截断，同一命中复制后不能再标作存量", async () => {
		const { a } = await setup();
		const file = "config.txt";
		const example = ["password", '  "demoValue"'].join(":\n");
		const lines = Array.from({ length: 20 }, () => example);
		const base = commit(a, file, lines.join("\n"));
		const candidate = commit(a, file, [...lines, example].join("\n"));
		const error = await inspectPublication(a.repositoryPath, base, candidate).catch((cause: unknown) => cause);
		if (!(error instanceof PublicationCheckError)) throw new Error("预检未拦截复制");
		expect(error.diagnostics).toHaveLength(20);
		expect(error.diagnostics[0]).toMatchObject({ line: 41, preexistingOnBase: false });
		expect(error.diagnostics[1]).toMatchObject({ line: 1, preexistingOnBase: true });
	}, 30000);
	it("允许删除固定基线既有内部路径，但拦截新增后再删；prepare 被拦时不前移 HEAD 且归因到真实提交", async () => {
		const { a, b } = await setup();
		commit(a, ".plan/old-note.md", "legacy plan");
		a.runGit(["push", "origin", "HEAD:refs/heads/main"]);
		b.runGit(["fetch", "origin"]);
		b.runGit(["reset", "--hard", "origin/main"]);

		// 合法删除基线已有的 .plan 文件。
		a.runGit(["rm", ".plan/old-note.md"]);
		a.runGit(["commit", "-m", "remove legacy plan"]);
		const okPrepared = await prepare(a);
		expect((await syncTask(a.repositoryPath, okPrepared)).outcome).toBe("integrated");

		// 远端主线已经删掉的历史路径，其他任务合并该删除或自己再删一次都不受影响。
		b.runGit(["fetch", "origin"]);
		const publicTip = b.runGit(["rev-parse", "origin/main"]).stdout.trim();
		b.runGit(["rm", ".plan/old-note.md"]);
		await expect(inspectStagedPublication(b.repositoryPath, { base: publicTip })).resolves.toMatchObject({
			checkedFiles: 0,
		});
		b.runGit(["commit", "-m", "remove legacy plan again"]);
		const sameDeletion = b.runGit(["rev-parse", "HEAD"]).stdout.trim();
		await expect(inspectPublication(b.repositoryPath, publicTip, sameDeletion)).resolves.toEqual([sameDeletion]);
		b.runGit(["reset", "--hard", "HEAD^1"]);

		// 远端已前进；任务 b 引入敏感提交后调用 prepare 失败：HEAD 不被污染，且诊断 commit 指向真实任务提交而非悬空合并提交。
		const blockedSecret = "blocked-head-token-123";
		const bHeadBefore = commit(b, "leak.txt", `${["tok", "en"].join("")}=${blockedSecret}`);
		let bCaught: unknown;
		try {
			await syncTask(b.repositoryPath, { mode: "prepare" });
		} catch (error) {
			bCaught = error;
		}
		expect(bCaught).toBeInstanceOf(PublicationCheckError);
		expect((bCaught as PublicationCheckError).diagnostics[0]).toMatchObject({
			commit: bHeadBefore,
			field: "blob",
			path: "leak.txt",
			line: 1,
			ruleId: "credential_assignment_or_bearer",
		});
		expect(b.runGit(["rev-parse", "HEAD"]).stdout.trim()).toBe(bHeadBefore);

		// 内容检查通过、发布前检查拒绝时，HEAD 同样不前移到整合候选。
		b.runGit(["reset", "--hard", "HEAD^1"]);
		const gated = commit(b, "gated");
		const refuse = async () => "先答复。";
		await expect(syncTask(b.repositoryPath, { mode: "prepare" }, undefined, refuse)).rejects.toThrow(/先答复/);
		expect(b.runGit(["rev-parse", "HEAD"]).stdout.trim()).toBe(gated);

		// 中间提交新增 .plan 文件再删除仍被拦截，并给出安全路径定位。
		b.runGit(["reset", "--hard", "HEAD^1"]);
		commit(b, ".plan/new-secret.md", "new plan");
		b.runGit(["rm", ".plan/new-secret.md"]);
		b.runGit(["commit", "-m", "remove new plan"]);
		let planCaught: unknown;
		try {
			await syncTask(b.repositoryPath, { mode: "prepare" });
		} catch (error) {
			planCaught = error;
		}
		expect(planCaught).toBeInstanceOf(PublicationCheckError);
		expect((planCaught as PublicationCheckError).diagnostics[0]).toMatchObject({
			field: "path",
			path: ".plan/new-secret.md",
			ruleId: "internal_path",
			preexistingOnBase: false,
		});
	}, 30000);
	it("离线 check-publication 预检遵守 GIT_INDEX_FILE、git var 实际身份、无基线缓存 fail-closed 及无效 UTF-8 定位", async () => {
		const { a } = await setup();
		const docHome = ["", "Users", "someone", "workspace"].join("/");
		commit(a, "docs/note.md", `# Note\n${docHome}\n`);
		a.runGit(["push", "origin", "HEAD:refs/heads/main"]);

		// 尚无本地 Remote-first 基线缓存时，离线提交链自检必须 fail-closed 报错。
		await expect(inspectLocalPublicationCandidate(a.repositoryPath)).rejects.toMatchObject({
			code: "PUBLICATION_CHECK_BLOCKED",
			diagnostics: [{ field: "repository", ruleId: "unreadable_candidate" }],
		});

		// 刷新本地 Remote-first 基线缓存。
		const ref = await publicMainRef(a.repositoryPath);
		if (!ref) throw new Error("missing ref");
		await fetchPublicMain(a.repositoryPath, ref);

		// 改动无关行并暂存：放行。
		writeFileSync(join(a.repositoryPath, "docs/note.md"), `# Note\n${docHome}\nadded line\n`);
		a.runGit(["add", "docs/note.md"]);
		expect(await inspectStagedPublication(a.repositoryPath)).toMatchObject({ enabled: true, checkedFiles: 1 });

		// 暂存新增敏感内容：提交前即拦截且不泄露正文。
		const stagedSecret = "staged-secret-value-99";
		writeFileSync(join(a.repositoryPath, "new-secret.txt"), `${["pass", "word"].join("")}="${stagedSecret}"\n`);
		a.runGit(["add", "new-secret.txt"]);
		let stagedErr: unknown;
		try {
			await inspectStagedPublication(a.repositoryPath);
		} catch (error) {
			stagedErr = error;
		}
		expect(stagedErr).toBeInstanceOf(PublicationCheckError);
		expect((stagedErr as PublicationCheckError).message).not.toContain(stagedSecret);
		expect((stagedErr as PublicationCheckError).diagnostics[0]).toMatchObject({
			field: "staged_blob",
			path: "new-secret.txt",
			line: 1,
			ruleId: "credential_assignment_or_bearer",
		});

		// 局部恢复单项环境变量的辅助函数，避免调用 vi.unstubAllEnvs() 提前破坏 setup() 的 HOME 隔离。
		const withSingleEnv = async <T>(key: string, value: string, fn: () => Promise<T>): Promise<T> => {
			const previous = process.env[key];
			process.env[key] = value;
			try {
				return await fn();
			} finally {
				if (previous === undefined) delete process.env[key];
				else process.env[key] = previous;
			}
		};

		// 将包含敏感文件的索引拷贝为临时 GIT_INDEX_FILE，清空默认索引后验证预检遵守 GIT_INDEX_FILE。
		const altIndex = join(a.repositoryPath, ".git", "tmp-precommit-index");
		copyFileSync(join(a.repositoryPath, ".git", "index"), altIndex);
		a.runGit(["reset", "HEAD", "new-secret.txt"]);
		await withSingleEnv("GIT_INDEX_FILE", altIndex, async () => {
			await expect(inspectStagedPublication(a.repositoryPath)).rejects.toMatchObject({
				code: "PUBLICATION_CHECK_BLOCKED",
				diagnostics: [{ field: "staged_blob", path: "new-secret.txt", ruleId: "credential_assignment_or_bearer" }],
			});
		});

		// 验证指向目标仓库 git-dir 内但不存在的 GIT_INDEX_FILE 必须 fail-closed，而非空索引静默放行。
		await withSingleEnv("GIT_INDEX_FILE", join(a.repositoryPath, ".git", "missing-index"), async () => {
			await expect(inspectStagedPublication(a.repositoryPath)).rejects.toMatchObject({
				code: "PUBLICATION_CHECK_BLOCKED",
				diagnostics: [{ field: "staged_path", ruleId: "unreadable_candidate" }],
			});
		});

		// 验证无效 UTF-8 暂存文件返回精确文件路径与 staged_blob 定位。
		writeFileSync(join(a.repositoryPath, "invalid-utf8.dat"), Buffer.from([0xff, 0xfe, 0x41]));
		a.runGit(["add", "invalid-utf8.dat"]);
		await expect(inspectStagedPublication(a.repositoryPath)).rejects.toMatchObject({
			code: "PUBLICATION_CHECK_BLOCKED",
			diagnostics: [{ field: "staged_blob", path: "invalid-utf8.dat", ruleId: "unreadable_candidate" }],
		});
		a.runGit(["reset", "HEAD", "invalid-utf8.dat"]);

		// 验证 GIT_AUTHOR_EMAIL / GIT_COMMITTER_EMAIL 环境变量覆盖生效（通过 git var 核验）。
		const nonPublicEmail = ["personal", "corp.example"].join("@");
		await withSingleEnv("GIT_AUTHOR_EMAIL", nonPublicEmail, async () => {
			await expect(inspectStagedPublication(a.repositoryPath)).rejects.toMatchObject({
				code: "PUBLICATION_CHECK_BLOCKED",
				diagnostics: [{ field: "author_config", ruleId: "author_or_committer_identity" }],
			});
		});

		// 验证 user.email 非法配置拦截。
		a.runGit(["config", "user.email", nonPublicEmail]);
		await expect(inspectStagedPublication(a.repositoryPath)).rejects.toMatchObject({
			code: "PUBLICATION_CHECK_BLOCKED",
			diagnostics: [{ field: "author_config", ruleId: "author_or_committer_identity" }],
		});
		a.runGit(["config", "user.email", "fixture@example.invalid"]);

		// 离线提交链预检通过。
		expect(await inspectLocalPublicationCandidate(a.repositoryPath, { includeStaged: true })).toMatchObject({
			enabled: true,
			checkedCommits: 0,
			checkedStagedFiles: 1,
		});
	}, 30000);

	it("verifyBoundPublicationTaskEnvironment 在缺 KANBAN_HOOK_WORKSPACE_ID 时兼容匹配 KANBAN_PROJECT_PATH 且保持严格 fail-closed", async () => {
		const { a } = await setup();
		const taskId = "404cb";
		const taskWorktree = getTaskWorktreePath(a.repositoryPath, taskId);
		mkdirSync(taskWorktree, { recursive: true });

		await expect(
			verifyBoundPublicationTaskEnvironment({
				path: taskWorktree,
				repoPath: a.repositoryPath,
				workspaceId: "ws-a",
				env: {},
			}),
		).resolves.toBeNull();

		await expect(
			verifyBoundPublicationTaskEnvironment({
				path: taskWorktree,
				repoPath: a.repositoryPath,
				workspaceId: "ws-a",
				env: {
					KANBAN_TASK_ID: taskId,
					KANBAN_HOOK_WORKSPACE_ID: "ws-a",
				},
			}),
		).resolves.toEqual({ taskId, workspaceId: "ws-a" });

		await expect(
			verifyBoundPublicationTaskEnvironment({
				path: taskWorktree,
				repoPath: a.repositoryPath,
				workspaceId: "ws-a",
				env: {
					KANBAN_TASK_ID: taskId,
					KANBAN_PROJECT_PATH: a.repositoryPath,
				},
			}),
		).resolves.toEqual({ taskId, workspaceId: "ws-a" });

		await expect(
			verifyBoundPublicationTaskEnvironment({
				path: taskWorktree,
				repoPath: a.repositoryPath,
				workspaceId: "ws-a",
				env: {
					KANBAN_TASK_ID: taskId,
					KANBAN_HOOK_WORKSPACE_ID: "other-ws",
					KANBAN_PROJECT_PATH: a.repositoryPath,
				},
			}),
		).rejects.toThrow(/独立工作树/);

		await expect(
			verifyBoundPublicationTaskEnvironment({
				path: taskWorktree,
				repoPath: a.repositoryPath,
				workspaceId: "ws-a",
				env: {
					KANBAN_TASK_ID: taskId,
					KANBAN_HOOK_WORKSPACE_ID: "ws-a",
					KANBAN_PROJECT_PATH: "/nonexistent/other-repo",
				},
			}),
		).rejects.toThrow(/独立工作树/);

		await expect(
			verifyBoundPublicationTaskEnvironment({
				path: taskWorktree,
				repoPath: a.repositoryPath,
				workspaceId: "ws-a",
				env: {
					KANBAN_PROJECT_PATH: a.repositoryPath,
				},
			}),
		).rejects.toThrow(/独立工作树/);

		await expect(
			verifyBoundPublicationTaskEnvironment({
				path: taskWorktree,
				repoPath: a.repositoryPath,
				workspaceId: "ws-a",
				env: {
					KANBAN_TASK_ID: taskId,
					KANBAN_PROJECT_PATH: ".",
				},
			}),
		).rejects.toThrow(/独立工作树/);

		await expect(
			verifyBoundPublicationTaskEnvironment({
				path: taskWorktree,
				repoPath: a.repositoryPath,
				workspaceId: "ws-a",
				env: {
					KANBAN_TASK_ID: taskId,
				},
			}),
		).rejects.toThrow(/独立工作树/);

		await expect(
			verifyBoundPublicationTaskEnvironment({
				path: a.repositoryPath,
				repoPath: a.repositoryPath,
				workspaceId: "ws-a",
				env: {
					KANBAN_TASK_ID: taskId,
					KANBAN_PROJECT_PATH: a.repositoryPath,
				},
			}),
		).rejects.toThrow(/独立工作树/);
	});
});
