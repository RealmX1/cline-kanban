import { resolve } from "node:path";
import type { TRPCClient } from "@trpc/client";
import { describe, expect, it, vi } from "vitest";
import {
	resolveTargetProjectOfClaim,
	type TaskPeerClaimCommandDependencies,
} from "../../../src/commands/task-peer-claim";
import type { RuntimeAppRouter } from "../../../src/trpc/app-router";

// CLI 认领的目标项目解析：--target-project-path 指向本机未登记的仓库时，相对路径按 CLI 自己的工作目录解析，
// 不原样交给 runtime（runtime 会按它自己的工作目录解析）。
describe("kanban task claim 的目标项目解析", () => {
	const unregisteredDeps = (): TaskPeerClaimCommandDependencies => ({
		resolveWorkspace: async () => {
			throw new Error("这个路径没有在本机登记");
		},
		createClient: () => {
			throw new Error("不应创建别的客户端");
		},
		run: async () => undefined,
	});

	const clientWithPreviewAdd = (previewAdd: (input: { path: string }) => unknown) =>
		({
			projects: { previewAdd: { query: vi.fn(async (input: { path: string }) => previewAdd(input)) } },
		}) as unknown as TRPCClient<RuntimeAppRouter> & {
			projects: { previewAdd: { query: ReturnType<typeof vi.fn> } };
		};

	it("相对路径按 CLI 的工作目录解析成绝对路径再预览；带齐授权才随认领登记", async () => {
		const client = clientWithPreviewAdd((input) => ({
			path: input.path,
			previewFingerprint: "fp-1",
			registeredWorkspaceId: null,
			sameRepositoryWorkspaceIds: [],
		}));
		const resolved = await resolveTargetProjectOfClaim(unregisteredDeps(), client, {
			sourcePeerInstanceId: "peer",
			sourceWorkspaceId: "ws",
			taskIds: ["t1"],
			targetProjectPath: "../some-repo",
			projectRegistrationAuthorization: { userQuote: "登记它", sourceReference: "对话" },
		});
		const expectedPath = resolve(process.cwd(), "../some-repo");
		expect(client.projects.previewAdd.query).toHaveBeenCalledWith({ path: expectedPath });
		expect(resolved).toEqual({
			ok: true,
			target: {
				targetProjectRegistration: {
					kind: "register_local_repository",
					repositoryPath: expectedPath,
					previewFingerprint: "fp-1",
				},
				targetProjectRegistrationAuthorization: { userQuote: "登记它", sourceReference: "对话" },
			},
		});

		const withoutAuthorization = await resolveTargetProjectOfClaim(unregisteredDeps(), client, {
			sourcePeerInstanceId: "peer",
			sourceWorkspaceId: "ws",
			taskIds: ["t1"],
			targetProjectPath: "../some-repo",
			projectRegistrationAuthorization: null,
		});
		expect(withoutAuthorization).toMatchObject({
			ok: false,
			failure: { code: "target_project_registration_requires_authorization", repositoryPath: expectedPath },
		});
	});
});
