import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NativeSessionTransportControl } from "@/components/detail-panels/native-session-transport-control";
import { createIdleTaskSession } from "@/hooks/app-utils";

const api = vi.hoisted(() => ({ probe: vi.fn(), switchTransport: vi.fn(), stop: vi.fn() }));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		runtime: {
			getAgentSessionTransportSwitchAvailability: { query: api.probe },
			switchAgentSessionTransport: { mutate: api.switchTransport },
			stopTaskSession: { mutate: api.stop },
		},
	}),
}));
vi.mock("@/components/detail-panels/task-conversation-transcript-document-reader-panel", () => ({
	TaskConversationTranscriptDocumentReaderPanel: ({
		taskConversationSessionId,
	}: {
		taskConversationSessionId: string;
	}) => <p>历史 {taskConversationSessionId}</p>,
}));

describe("同一主会话切换界面", () => {
	let root: Root;
	let container: HTMLDivElement;
	const taskId = "task-1";
	const render = async (props: Partial<ComponentProps<typeof NativeSessionTransportControl>> = {}) => {
		await act(async () =>
			root.render(
				<NativeSessionTransportControl
					workspaceId="ws-1"
					taskId={taskId}
					createdAt={1}
					agentId="codex"
					summary={null}
					activeChat={false}
					pending={undefined}
					disconnected={false}
					hasPendingDecision={false}
					{...props}
				/>,
			),
		);
	};
	const click = async (label: string) => {
		const button = [...document.querySelectorAll("button")].find((node) => node.textContent?.trim() === label);
		if (!button) throw new Error(`找不到按钮 ${label}`);
		await act(async () => button.click());
	};
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		api.probe.mockReset().mockResolvedValue(null);
		api.stop
			.mockReset()
			.mockResolvedValue({ ok: true, summary: null, processExitConfirmed: true, explicitStopRecorded: true });
		api.switchTransport.mockReset().mockResolvedValue({ ok: true, priorAgentSessionStopped: false, summary: null });
	});
	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	});
	it.each([
		["codex", "codex_app_server_subprocess"],
		["claude", "claude_agent_sdk_subprocess"],
		["antigravity", "acp_stdio_subprocess"],
	] as const)("%s 停止后可双向恢复，先确认再切换，只提交本会话和目标通道", async (agentId, targetSessionTransport) => {
		await render({ agentId });
		await click("切换到对话");
		expect(api.switchTransport).not.toHaveBeenCalled();
		await click("切换并恢复");
		expect(api.switchTransport).toHaveBeenNthCalledWith(1, { taskId, targetSessionTransport, action: "switch" });
		await render({ agentId, activeChat: true });
		await click("切换到终端");
		await click("切换并恢复");
		expect(api.switchTransport).toHaveBeenNthCalledWith(2, {
			taskId,
			targetSessionTransport: "pty_terminal",
			action: "switch",
		});
	});
	it("终端工作中可只读预览，预约后可按原请求撤销，仍在原界面答复", async () => {
		const summary = {
			...createIdleTaskSession(taskId),
			agentId: "codex" as const,
			sessionTransport: "pty_terminal" as const,
			turnOwner: "agent" as const,
			liveness: "live" as const,
			userTurnKind: null,
			runtimeSessionIncarnationId: "gen",
		};
		await render({ summary });
		await click("只读预览");
		expect(document.body.textContent).toContain("历史 task-1");
		await render({ summary, hasPendingDecision: true });
		expect(document.body.textContent).toContain("请回到终端处理");
		await click("回到终端");
		await click("本轮后切到对话");
		expect(document.querySelector('[role="alertdialog"]')).toBeNull();
		expect(api.switchTransport).not.toHaveBeenCalled();
		await render({ summary });
		await click("本轮后切到对话");
		await click("预约切换");
		expect(api.switchTransport).toHaveBeenCalledTimes(1);
		await render({
			summary,
			hasPendingDecision: true,
			pending: { id: "req-1", targetSessionTransport: "codex_app_server_subprocess", phase: "waiting" },
		});
		await click("撤销预约");
		expect(api.switchTransport).toHaveBeenLastCalledWith({
			taskId,
			targetSessionTransport: "codex_app_server_subprocess",
			action: "cancel",
			switchId: "req-1",
		});
	});
	it.each(["failed", "switching"] as const)(
		"目标进程未确认退出时 %s 只能显式停止，未确认或无应答允许再次停止",
		async (phase) => {
			const pending = { id: "unsafe", targetSessionTransport: "pty_terminal" as const, phase, requiresStop: true };
			api.stop.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ ok: true, summary: null });
			await render({ pending, activeChat: true });
			expect(container.textContent).toContain("请先停止任务");
			expect(container.textContent).not.toMatch(/重试切换|返回原界面|恢复检查|撤销预约/);
			await click("停止任务（含侧会话）");
			expect(container.textContent).toContain("停止结果未确认");
			await click("停止任务（含侧会话）");
			expect(container.textContent).toContain("尚未确认任务已停止");
			await click("停止任务（含侧会话）");
			expect(api.stop).toHaveBeenCalledTimes(3);
			expect(api.stop).toHaveBeenCalledWith(
				{ taskId, confirmProcessExit: true },
				{ context: { sendAsIndependentHttpRequest: true } },
			);
			expect(api.switchTransport).not.toHaveBeenCalled();
		},
	);
	it("切换请求在途仍能独立停止，过期的切换回执不覆盖停止结果", async () => {
		let resolveSwitch!: (value: { ok: boolean; error: string }) => void;
		api.switchTransport.mockReturnValueOnce(
			new Promise((resolve) => {
				resolveSwitch = resolve;
			}),
		);
		await render();
		await click("切换到对话");
		await click("切换并恢复");
		await render({
			pending: { id: "busy", targetSessionTransport: "codex_app_server_subprocess", phase: "switching" },
		});
		api.stop.mockResolvedValueOnce({ ok: false, error: "等待退出" });
		await click("停止任务（含侧会话）");
		expect(api.stop).toHaveBeenCalledTimes(1);
		await act(async () => resolveSwitch({ ok: false, error: "过期切换回执" }));
		expect(container.textContent).toContain("等待退出");
		expect(container.textContent).not.toContain("过期切换回执");
	});
	it("切换阶段可检查中断，执行中拒绝时保留状态和原操作", async () => {
		api.switchTransport.mockResolvedValueOnce({
			ok: false,
			error: "仍在切换",
			priorAgentSessionStopped: false,
			summary: null,
		});
		await render({
			pending: { id: "req-busy", phase: "switching", targetSessionTransport: "pty_terminal" },
			activeChat: true,
		});
		await click("恢复检查");
		expect(api.switchTransport).toHaveBeenCalledWith({
			taskId,
			targetSessionTransport: "pty_terminal",
			action: "cancel",
			switchId: "req-busy",
		});
		expect(container.textContent).toContain("仍在切换");
		expect(container.textContent).not.toContain("重试切换");
	});
	it("旧端隐藏切换，能力受限时不打断原界面，失败可明确返回", async () => {
		api.probe.mockRejectedValueOnce(new Error("NOT_FOUND"));
		await render();
		expect(container.textContent).toBe("");
		api.probe.mockResolvedValueOnce("未核验登录");
		await render({ agentId: "claude" });
		expect(container.textContent).toContain("未核验登录");
		expect(container.textContent).not.toContain("切换到对话");
		await render({
			pending: {
				id: "req-2",
				targetSessionTransport: "codex_app_server_subprocess",
				phase: "failed",
				error: "无原生凭据",
			},
		});
		expect(container.textContent).toContain("无原生凭据");
		await click("返回原界面");
		expect(api.switchTransport).toHaveBeenCalledWith({
			taskId,
			targetSessionTransport: "codex_app_server_subprocess",
			action: "cancel",
			switchId: "req-2",
		});
	});
});
