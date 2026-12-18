import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	enablePublicFirst,
	fetchPublicMain,
	publicDestination,
	publicMainRef,
	requirePublicCommitIfEnabled,
} from "../../../src/cross-device-sync/public-first";
import { assertNoPendingPublication, syncTask } from "../../../src/cross-device-sync/task-sync";
import { resolveEffectiveTaskBaseRef } from "../../../src/workspace/effective-task-base-ref-resolution";
import { runGitSyncAction } from "../../../src/workspace/git-sync";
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
			"type Agent = { token: string; accessToken: string }; const obj = { token: existingToken, apiKey: inputApiKey }; // git@github.com:org/repo",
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
});
