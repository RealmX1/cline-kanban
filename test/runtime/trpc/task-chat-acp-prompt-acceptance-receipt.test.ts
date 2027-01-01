import { describe, expect, it, vi } from "vitest";
import type { AcpTaskSessionService } from "../../../src/acp-client-session/acp-task-session-service";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import type { RuntimeTrpcWorkspaceScope } from "../../../src/trpc/app-router";
import { sendTaskChatMessageAcrossSessionTransports } from "../../../src/trpc/task-chat-message-send-across-session-transports";

const actionCard = vi.hoisted(() => ({
	id: "owner",
	mainTaskConversationSessionId: "task-1",
	baseRef: "main",
	worktreeMode: "branch",
}));
vi.mock("../../../src/cross-device-sync/public-first", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	publicMainRef: async () => "public-ref",
}));
vi.mock("../../../src/state/workspace-state", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	loadPersistedWorkspaceStateById: async () => ({ board: { columns: [{ cards: [actionCard] }] } }),
}));

const pendingSummary: RuntimeTaskSessionSummary = {
	taskId: "task-1",
	state: "awaiting_review",
	agentId: "omp",
	sessionTransport: "acp_stdio_subprocess",
	workspacePath: "/repo",
	pid: 42,
	startedAt: 100,
	updatedAt: 200,
	lastOutputAt: null,
	reviewReason: "hook",
	exitCode: null,
	lastHookAt: null,
	latestHookActivity: null,
	turnOwner: "user",
	liveness: "live",
	userTurnKind: "review",
	agentConversationPromptSubmissionAcceptance: {
		status: "pending",
		attemptedAtMs: 200,
		runtimeSessionIncarnationId: "incarnation",
	},
};

describe("ACP 统一发送出口使用真实接受回执", () => {
	it.each([true, false])("恢复并发送等原生回执后再告知是否可清草稿 · %s", async (accepted) => {
		const current: RuntimeTaskSessionSummary = {
			...pendingSummary,
			agentId: "codex",
			sessionTransport: "codex_app_server_subprocess",
			runtimeSessionIncarnationId: "new",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "codex",
				nativeSessionId: "native",
				observedAt: 123,
				transcriptPath: null,
			},
		};
		let receipt: ((ok: boolean) => void) | undefined;
		const sendTaskSessionInput: AcpTaskSessionService["sendTaskSessionInput"] = async (
			_id,
			_text,
			_images,
			onAccept,
		) => {
			receipt = onAccept;
			return current;
		};
		const completed = vi.fn();
		const response = sendTaskChatMessageAcrossSessionTransports(
			{
				getScopedAcpTaskSessionService: async () =>
					({ getSummary: () => current, listMessages: () => [], sendTaskSessionInput }) as never,
				getScopedTerminalManager: vi.fn(),
				loadScopedRuntimeConfig: vi.fn(),
			},
			{ workspaceId: "workspace" } as RuntimeTrpcWorkspaceScope,
			{
				taskId: "task-1",
				text: "恢复测试",
				deliveryRequestId: "one",
				expectedRecovery: {
					nativeSessionId: "native",
					sessionTransport: "codex_app_server_subprocess",
					runtimeSessionIncarnationId: "old",
				},
			},
		).then((r) => {
			completed();
			return r;
		});
		await vi.waitFor(() => expect(receipt).toBeTypeOf("function"));
		expect(completed).not.toHaveBeenCalled();
		receipt?.(accepted);
		expect(await response).toMatchObject({
			ok: accepted,
			terminalDelivery: { status: accepted ? "delivered_and_submit_confirmed" : "delivery_failed" },
		});
	});
	it.each([
		["设备 · pr", "main", "branch", false, false],
		["设备 · commit", "main", "branch", true, true],
		["commit", "main", "inplace", true, false],
		["commit", "refs/tags/v1", "branch", true, false],
	] as const)(
		"Remote-first 快捷操作 %s %s %s 仅对独立主线任务准备交回",
		async (sourceLabel, baseRef, worktreeMode, accepted, prepare) => {
			Object.assign(actionCard, { baseRef, worktreeMode });
			const sendTaskSessionInput = vi.fn(async (_id: string, _text: string) => pendingSummary);
			const response = await sendTaskChatMessageAcrossSessionTransports(
				{
					getScopedAcpTaskSessionService: async () =>
						({ getSummary: () => pendingSummary, listMessages: () => [], sendTaskSessionInput }) as never,
					getScopedTerminalManager: vi.fn(),
					loadScopedRuntimeConfig: vi.fn(),
				},
				{ workspaceId: "workspace", workspacePath: "/repo" } as RuntimeTrpcWorkspaceScope,
				{
					taskId: "task-1",
					text: "git push origin task",
					deliveryOrigin: { messageType: "task_action", sourceLabel },
					manualGitAction: sourceLabel.endsWith("pr") ? "pr" : "commit",
				},
			);
			expect(response.ok).toBe(accepted);
			expect(sendTaskSessionInput).toHaveBeenCalledTimes(accepted ? 1 : 0);
			const text = sendTaskSessionInput.mock.calls[0]?.[1] ?? "";
			expect(text).not.toContain("git push");
			expect(text.includes('"$KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH" cross-device-sync sync-task prepare')).toBe(
				prepare,
			);
		},
	);
	it.each(["commit", "设备 · pr"])("拒绝旧快捷按钮 %s，不接触任何会话", async (sourceLabel) => {
		const transport = vi.fn();
		const result = await sendTaskChatMessageAcrossSessionTransports(
			{
				getScopedAcpTaskSessionService: transport,
				getScopedTerminalManager: transport,
				loadScopedRuntimeConfig: vi.fn(),
			},
			{ workspaceId: "workspace", workspacePath: "/repo" } as RuntimeTrpcWorkspaceScope,
			{ taskId: "task-1", text: "git", deliveryOrigin: { messageType: "task_action", sourceLabel } },
		);
		expect(result.ok).toBe(false);
		expect(result.error).toContain("刷新");
		expect(transport).not.toHaveBeenCalled();
	});
	it("非 ACP 会话拒绝图片，避免静默丢弃附件", async () => {
		const submitTaskChatInput = vi.fn();
		const loadScopedRuntimeConfig = vi.fn();
		const response = await sendTaskChatMessageAcrossSessionTransports(
			{
				getScopedAcpTaskSessionService: async () => ({ getSummary: () => null }) as never,
				getScopedTerminalManager: async () =>
					({
						getSummary: () => ({ ...pendingSummary, agentId: "codex", sessionTransport: "pty_terminal" }),
						submitTaskChatInput,
					}) as never,
				loadScopedRuntimeConfig,
			},
			{ workspaceId: "workspace" } as RuntimeTrpcWorkspaceScope,
			{
				taskId: "task-1",
				text: "含附件的输入",
				images: [{ id: "image-1", name: "image.png", mimeType: "image/png", data: "AA==" }],
			},
		);
		expect(response.ok).toBe(false);
		expect(response.error).toContain("ACP");
		expect(submitTaskChatInput).not.toHaveBeenCalled();
		expect(loadScopedRuntimeConfig).not.toHaveBeenCalled();
	});
	it("提交前忙碌拒绝与回执超时分别提供证据，不用失败状态猜测未提交", async () => {
		const summary = {
			...pendingSummary,
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "omp",
				nativeSessionId: "native-session",
				observedAt: 1,
			},
		} as RuntimeTaskSessionSummary;
		const service = {
			getSummary: () => summary,
			sendTaskSessionInput: vi.fn(async (...args: Parameters<AcpTaskSessionService["sendTaskSessionInput"]>) => {
				args[5]?.("request_busy");
				throw new Error("当前 ACP 请求正在处理");
			}),
		} as unknown as AcpTaskSessionService;
		const outcome = vi.fn();
		const response = await sendTaskChatMessageAcrossSessionTransports(
			{
				getScopedAcpTaskSessionService: async () => service,
				getScopedTerminalManager: vi.fn(),
				loadScopedRuntimeConfig: vi.fn(),
				programmaticTerminalDeliveryReceiptPersistenceOwner: "queued_task_prompt_delivery_store",
				programmaticSubmissionAttemptId: "write-attempt",
				onProgrammaticTerminalDeliverySettled: outcome,
			},
			{ workspaceId: "workspace" } as RuntimeTrpcWorkspaceScope,
			{ taskId: "task-1", text: "结果", idempotencyKey: "stable-result-id" },
		);
		expect(response.terminalDelivery?.nativePromptSubmissionNotStartedEvidence).toEqual({
			source: "acp_input_rejected_before_prompt_registration",
			clientUserMessageId: "stable-result-id",
			submissionAttemptId: "write-attempt",
			nativeSessionId: "native-session",
			reason: "request_busy",
		});
		expect(outcome).toHaveBeenCalledTimes(1);
	});
	it.each([true, false])("返回 pending 后，仅由协议核验结算结果 accepted=%s", async (accepted) => {
		let settleAcceptance: ((accepted: boolean) => void) | undefined;
		const service = {
			getSummary: () => pendingSummary,
			listMessages: () => [],
			sendTaskSessionInput: vi.fn(
				async (_taskId: string, _text: string, _images: unknown, onSettled?: (accepted: boolean) => void) => {
					settleAcceptance = onSettled;
					return pendingSummary;
				},
			),
		} as unknown as AcpTaskSessionService;
		const outcome = vi.fn();
		const response = await sendTaskChatMessageAcrossSessionTransports(
			{
				getScopedAcpTaskSessionService: async () => service,
				getScopedTerminalManager: vi.fn(),
				loadScopedRuntimeConfig: vi.fn(),
				onProgrammaticTerminalDeliverySettled: outcome,
			},
			{ workspaceId: "workspace" } as RuntimeTrpcWorkspaceScope,
			{ taskId: "task-1", text: "新输入" },
		);
		expect(response).toMatchObject({
			ok: true,
			terminalDelivery: { status: "accepted_pending_submit_confirmation" },
		});
		expect(outcome).not.toHaveBeenCalled();
		expect(settleAcceptance).toBeDefined();
		settleAcceptance?.(accepted);
		expect(outcome).toHaveBeenCalledExactlyOnceWith(
			accepted
				? { status: "delivered_and_submit_confirmed", reason: null }
				: { status: "delivery_failed", reason: "submit_confirmation_budget_exhausted" },
		);
	});
});
