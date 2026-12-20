import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyBoundPublicationTaskEnvironment } from "../../../src/commands/cross-device-sync";
import {
	enablePublicFirst,
	fetchPublicMain,
	publicDestination,
	publicMainRef,
	requirePublicCommitIfEnabled,
} from "../../../src/cross-device-sync/public-first";
import { PublicMainConfirmations, publicationApprovalMode } from "../../../src/cross-device-sync/publication-approval";
import { recentPublicMainNotices } from "../../../src/cross-device-sync/publication-notices";
import { assertNoPendingPublication, syncTask } from "../../../src/cross-device-sync/task-sync";
import { resolveEffectiveTaskBaseRef } from "../../../src/workspace/effective-task-base-ref-resolution";
import { runGitSyncAction } from "../../../src/workspace/git-sync";
import { getTaskWorktreePath } from "../../../src/workspace/task-worktree";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestRepository,
} from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

afterEach(() => vi.unstubAllEnvs());
const signer = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
function commit(repo: IsolatedGitTestRepository, name: string, text = name, message = name) {
	writeFileSync(join(repo.repositoryPath, name), text);
	return repo.commitAllRepositoryFilesAtDate({ message, authorAndCommitterIsoDate: "2026-12-17T00:00:00Z" });
}
async function setup() {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(fixture.fixtureRootDirectoryPath, "ledger"));
	const origin = fixture.createBareRepository({ repositoryDirectoryName: "public.git" });
	const a = fixture.createNonBareRepository({ repositoryDirectoryName: "a", initialBranchName: "main" });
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
describe("Public-first v1", () => {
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
	it("侧父带回与远端同路径同模式的公开文本，旧测试路径可原样保留", async () => {
		const { a, b } = await setup();
		const fixture = ["", "Users", "fixture", "project"].join("/");
		commit(a, "existing.test.ts", fixture);
		commit(a, "other.txt", ["token", "placeholder"].join("="));
		a.runGit(["push", "origin", "HEAD:refs/heads/main"]);
		commit(b, "own");
		b.runGit(["fetch", "origin"]);
		b.runGit(["merge", "--no-edit", "origin/main"]);
		// 模拟先吸收公开主线后与另一个旧任务合并，第一父尚未包含已公开文件。
		const merged = b.runGit(["rev-parse", "HEAD"]).stdout.trim();
		b.runGit(["checkout", "--detach", "HEAD^1"]);
		commit(b, "older");
		b.runGit(["merge", "--no-edit", merged]);
		commit(b, "existing.test.ts", `${fixture}\nnew assertion`);
		const approved = await prepare(b);
		expect((await syncTask(b.repositoryPath, approved)).outcome).toBe("integrated");
	}, 30000);
	it.each(["copy", "duplicate", "edit", "mode", "secret", "intermediate"])(
		"公开夹具不能掩盖未公开的内容或权限变化 %s",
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
