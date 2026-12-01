import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodexAppServerRequestPort } from "../../../src/codex-native-session-protocol/codex-native-conversation-history";
import { runtimeTaskSessionSummarySchema } from "../../../src/core/api-contract";
import {
	persistTaskSessionResumeRequestWaitingForNativeConversationIdentity,
	readTaskSessionNativeConversationIdentityFromOwnedCodexControl,
	readTaskSessionResumeRequestWaitingForNativeConversationIdentity,
} from "../../../src/terminal/task-session-native-conversation-identity-recovery";

const controlConnection = vi.hoisted(() =>
	vi.fn<(operation: (port: CodexAppServerRequestPort) => Promise<unknown>) => Promise<unknown>>(),
);
vi.mock("../../../src/codex-native-session-protocol/codex-app-server-control-socket-request-connection", () => ({
	withRunningCodexAppServerControlSocketConnection: controlConnection,
}));

afterEach(() => controlConnection.mockReset());

describe("任务会话的独享原生控制面补证", () => {
	it.each([
		{ loaded: ["child"], cwd: "/isolated/worktree", expected: "child" },
		{ loaded: ["parent", "child"], cwd: "/isolated/worktree", expected: "child" },
		{ loaded: ["parent"], cwd: "/isolated/worktree", expected: null },
		{ loaded: ["child", "unknown-other"], cwd: "/isolated/worktree", expected: null },
		{ loaded: ["child"], cwd: "/other-worktree", expected: null },
		{ loaded: ["child"], cwd: "/isolated/worktree", expected: null, additionalLoadedPage: ["unknown-other"] },
	])("候选 $loaded，目录 $cwd：只接受唯一且归属正确的独立子身份", async (scenario) => {
		const { loaded, cwd, expected } = scenario;
		const additionalLoadedPage = "additionalLoadedPage" in scenario ? scenario.additionalLoadedPage : null;
		let loadedPageNumber = 0;
		const request = vi.fn(async (method: string) =>
			method === "thread/loaded/list"
				? {
						data: loadedPageNumber++ === 0 ? loaded : additionalLoadedPage,
						nextCursor: loadedPageNumber === 1 && additionalLoadedPage ? "remaining-native-threads" : null,
					}
				: { thread: { id: "child", cwd, path: "/isolated/rollout-child.jsonl" } },
		);
		controlConnection.mockImplementation((operation) => operation({ request }));
		const summary = runtimeTaskSessionSummarySchema.parse({
			taskId: "side-session",
			agentId: "codex",
			state: "awaiting_review",
			reviewReason: "hook",
			pid: 42,
			workspacePath: "/isolated/worktree",
			startedAt: 1,
			updatedAt: 1,
			lastOutputAt: null,
			exitCode: null,
			runtimeSessionIncarnationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
			codexNativeSessionControlEndpoint: {
				socketPath: "/isolated/owned.sock",
				workspaceId: "isolated-workspace",
				conversationSessionId: "side-session",
				runtimeSessionIncarnationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
			},
			taskConversationSessionNativeIdentityRecovery: {
				runtimeSessionIncarnationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
				forkSourceNativeSessionId: "parent",
				resumeRequestedAtMs: null,
				consecutiveUnchangedProbeCount: 0,
				lastEvidenceFingerprint: null,
				nextProbeAtMs: null,
			},
		});
		const result = await readTaskSessionNativeConversationIdentityFromOwnedCodexControl(summary);
		expect(result?.nativeSessionId ?? null).toBe(expected);
		expect(
			request.mock.calls
				.map(([method]) => method)
				.every((method) => ["thread/loaded/list", "thread/read"].includes(method)),
		).toBe(true);
		await readTaskSessionNativeConversationIdentityFromOwnedCodexControl({
			...summary,
			runtimeSessionIncarnationId: "different-incarnation",
		});
		expect(controlConnection).toHaveBeenCalledOnce();
	});
});

describe("等待原生身份的持久续跑请求", () => {
	let isolatedHome: string | null = null;
	afterEach(async () => {
		vi.unstubAllEnvs();
		if (isolatedHome) await rm(isolatedHome, { recursive: true, force: true });
		isolatedHome = null;
	});

	async function useIsolatedHome() {
		isolatedHome = await mkdtemp(join(tmpdir(), "identity-recovery-resumption-cause-"));
		vi.stubEnv("HOME", isolatedHome);
		return isolatedHome;
	}

	const summary = runtimeTaskSessionSummarySchema.parse({
		taskId: "main-session",
		agentId: "codex",
		state: "awaiting_review",
		reviewReason: "hook",
		pid: null,
		workspacePath: "/isolated/worktree",
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: null,
		exitCode: 101,
		runtimeSessionIncarnationId: "incarnation-1",
	});
	const baseRequest = {
		taskId: "main-session",
		agentId: "codex" as const,
		binary: "codex",
		args: [],
		cwd: "/isolated/worktree",
		prompt: "不应被持久化的初始需求",
	};

	it("保留原请求的续跑成因，补证后的续跑附带效果与原请求一致", async () => {
		await useIsolatedHome();
		await persistTaskSessionResumeRequestWaitingForNativeConversationIdentity(summary, {
			...baseRequest,
			priorAgentConversationResumption: { resumptionCause: "programmatic_task_message_delivery_wake" },
		});
		const restored = await readTaskSessionResumeRequestWaitingForNativeConversationIdentity(summary);
		expect(restored).toMatchObject({
			prompt: "",
			priorAgentConversationResumption: { resumptionCause: "programmatic_task_message_delivery_wake" },
		});
	});

	it("原请求是全新开局时按补证续跑处理，仍然续接而不重发需求", async () => {
		await useIsolatedHome();
		await persistTaskSessionResumeRequestWaitingForNativeConversationIdentity(summary, baseRequest);
		expect(await readTaskSessionResumeRequestWaitingForNativeConversationIdentity(summary)).toMatchObject({
			prompt: "",
			priorAgentConversationResumption: {
				resumptionCause: "deferred_native_conversation_identity_recovery_resume",
			},
		});
	});

	it("升级前写入的记录（旧布尔字段）读取时按补证续跑处理", async () => {
		const home = await useIsolatedHome();
		await persistTaskSessionResumeRequestWaitingForNativeConversationIdentity(summary, baseRequest);
		const directory = join(home, ".cline", "kanban", "side-session-native-identity-recovery");
		const [fileName] = await readdir(directory);
		if (!fileName) throw new Error("缺少持久续跑请求");
		await mkdir(directory, { recursive: true });
		await writeFile(
			join(directory, fileName),
			JSON.stringify({
				runtimeSessionIncarnationId: "incarnation-1",
				request: {
					taskId: "main-session",
					agentId: "codex",
					binary: "codex",
					args: [],
					cwd: "/isolated/worktree",
					resumePriorAgentConversationWithoutResendingPrompt: true,
				},
			}),
		);
		const restored = await readTaskSessionResumeRequestWaitingForNativeConversationIdentity(summary);
		expect(restored?.priorAgentConversationResumption).toEqual({
			resumptionCause: "deferred_native_conversation_identity_recovery_resume",
		});
		expect(restored).not.toHaveProperty("resumePriorAgentConversationWithoutResendingPrompt");
	});
});
