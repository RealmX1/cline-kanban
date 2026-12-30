import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PEER_KANBAN_INSTANCE_INGRESS_PROCEDURE_CLASSIFICATIONS as permissions } from "../../../src/core/peer-kanban-instance-ingress-procedure-classification";
import { type ProjectDraft, projectCreationRequest } from "../../../src/core/project-creation";
import { createProject } from "../../../src/projects/create-project";
import { createPrivateRepository, pushInitialCommit } from "../../../src/projects/github-project";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestWorkspaceFixture,
} from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

vi.mock("../../../src/projects/github-project", () => ({
	githubLogin: async () => "alice",
	checkGithubName: vi.fn(),
	createPrivateRepository: vi.fn(async () => 23),
	pushInitialCommit: vi.fn(async () => {}),
}));
describe("目标机添加项目", () => {
	let fixture: IsolatedGitTestWorkspaceFixture;
	let parent: string;
	const register = vi.fn(async (_path: string) => "demo");
	const preview = (draft: ProjectDraft) => createProject({ action: "preview", draft }, "grant", register);
	const submit = (id: string, initialize = false, localOnly = false, grant = "grant") =>
		createProject({ action: "submit", id, initialize, localOnly }, grant, register);
	beforeEach(() => {
		fixture = createIsolatedGitTestWorkspaceFixture();
		parent = join(fixture.isolatedHomeDirectoryPath, "Documents", "GitHub");
		const env = fixture.createIsolatedChildProcessEnvironment();
		for (const [key, value] of Object.entries(env))
			if (key === "HOME" || key.startsWith("GIT_") || key === "XDG_CONFIG_HOME") vi.stubEnv(key, value);
		vi.stubEnv(
			"KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT",
			join(fixture.isolatedHomeDirectoryPath, "ledger"),
		);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.clearAllMocks();
		fixture.cleanup();
	});
	it("只开放专用的本人接口", () => {
		expect(permissions["projects.serveCreation"]).toEqual({
			minimumPermissionLevel: "act_as_user",
			scope: "peer_runtime_direct",
		});
		for (const method of [
			"add",
			"provision",
			"listDirectoryContents",
			"pickDirectory",
			"permanentlyDeleteProjectData",
		])
			expect(permissions[`projects.${method}`]).toBeUndefined();
		expect(
			projectCreationRequest.safeParse({
				action: "preview",
				draft: { mode: "new", name: "../bad", parent, github: false },
			}).success,
		).toBe(false);
	});
	it("空设备按需建目录，禁止另一个授权重放，首次推送失败只重试推送", async () => {
		const result = await preview({ mode: "new", name: "demo", parent, github: true });
		expect(result).toMatchObject({ kind: "preview", slug: "alice/demo" });
		if (result.kind !== "preview") throw Error(JSON.stringify(result));
		expect(existsSync(result.path)).toBe(false);
		expect(await submit(result.id, false, false, "other")).toMatchObject({ kind: "failure" });
		vi.mocked(pushInitialCommit).mockRejectedValueOnce(new Error("network"));
		expect(await submit(result.id)).toMatchObject({ kind: "failure", canRegisterLocal: true });
		expect(register).not.toHaveBeenCalled();
		expect(await submit(result.id)).toEqual({ kind: "registered", projectId: "demo" });
		expect(await submit(result.id)).toEqual({ kind: "registered", projectId: "demo" });
		expect(createPrivateRepository).toHaveBeenCalledTimes(1);
		expect(pushInitialCommit).toHaveBeenCalledTimes(2);
		expect(register).toHaveBeenCalledTimes(1);
		expect(existsSync(join(result.path, ".git", "refs", "heads", "main"))).toBe(true);
		expect(await preview({ mode: "new", name: "demo", parent, github: false })).toMatchObject({ kind: "failure" });
		expect(await preview({ mode: "new", name: "nested", parent: result.path, github: false })).toMatchObject({
			kind: "failure",
		});
	});
	it("空仓库经 Git 地址重写克隆后在本地创建首次提交", async () => {
		const bare = fixture.createBareRepository({ repositoryDirectoryName: "empty.git" });
		const url = "https://github.com/example/empty.git";
		vi.stubEnv("GIT_CONFIG_COUNT", "2");
		vi.stubEnv("GIT_CONFIG_KEY_1", `url.file://${bare.repositoryPath}.insteadOf`);
		vi.stubEnv("GIT_CONFIG_VALUE_1", url);
		const result = await preview({ mode: "clone", url, parent, name: "empty" });
		if (result.kind !== "preview") throw Error(JSON.stringify(result));
		expect(await submit(result.id)).toMatchObject({ kind: "registered" });
		expect(pushInitialCommit).not.toHaveBeenCalled();
	});
	it("撤权后不再创建 GitHub 仓库或登记", async () => {
		const result = await preview({ mode: "new", name: "demo", parent, github: true });
		if (result.kind !== "preview") throw Error(JSON.stringify(result));
		let calls = 0;
		expect(
			await createProject(
				{ action: "submit", id: result.id, initialize: false, localOnly: false },
				"grant",
				register,
				async () => {
					if (++calls >= 3) throw new Error("revoked");
				},
			),
		).toMatchObject({ kind: "failure" });
		expect(createPrivateRepository).not.toHaveBeenCalled();
		expect(register).not.toHaveBeenCalled();
	});
	it("本机可使用符号链接指向的默认目录，对端不能隐式使用", async () => {
		mkdirSync(join(fixture.isolatedHomeDirectoryPath, "Documents"));
		symlinkSync(fixture.ownedIntegrationProjectsDirectoryPath, parent);
		expect(await createProject({ action: "environment" }, null, register)).toMatchObject({
			kind: "environment",
			parent: fixture.ownedIntegrationProjectsDirectoryPath,
		});
		expect(await createProject({ action: "environment" }, "grant", register)).toMatchObject({ kind: "failure" });
	});
	it("不越界，不访问软链接，不上传已有文件", async () => {
		mkdirSync(parent, { recursive: true });
		const path = join(parent, "existing");
		mkdirSync(path);
		writeFileSync(join(path, "HEAD"), "local");
		symlinkSync(fixture.ownedIntegrationProjectsDirectoryPath, join(parent, "link"));
		for (const location of [join(parent, "link"), fixture.ownedIntegrationProjectsDirectoryPath])
			expect(await preview({ mode: "path", path: location })).toMatchObject({ kind: "failure" });
		const result = await preview({ mode: "path", path });
		if (result.kind !== "preview") throw Error(JSON.stringify(result));
		expect(result.initialize).toBe(true);
		expect(await submit(result.id)).toMatchObject({ kind: "failure" });
		expect(existsSync(join(path, ".git"))).toBe(false);
		expect(await submit(result.id, true)).toEqual({ kind: "registered", projectId: "demo" });
		expect(createPrivateRepository).not.toHaveBeenCalled();
	});
	it("拒绝凭据与路径占用，GitHub 失败可明确转为本地", async () => {
		const invalid = new URL("https://example.invalid/org/bad");
		invalid.username = "fixture";
		expect(await preview({ mode: "clone", parent, name: "bad", url: invalid.href })).toMatchObject({
			kind: "failure",
		});
		const result = await preview({ mode: "new", name: "local", parent, github: true });
		if (result.kind !== "preview") throw Error(JSON.stringify(result));
		vi.mocked(createPrivateRepository).mockRejectedValueOnce(new Error("failed"));
		expect(await submit(result.id)).toMatchObject({ canRegisterLocal: true });
		expect(await submit(result.id, false, true)).toMatchObject({ kind: "registered" });
		expect(pushInitialCommit).not.toHaveBeenCalled();
		const clone = await preview({ mode: "clone", parent, name: "taken", url: "git@github.com:alice/demo.git" });
		if (clone.kind !== "preview") throw Error(JSON.stringify(clone));
		mkdirSync(clone.path);
		expect(await submit(clone.id)).toMatchObject({ kind: "failure" });
	});
});
