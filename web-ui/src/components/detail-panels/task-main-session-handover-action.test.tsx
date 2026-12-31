import { TRPCClientError } from "@trpc/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeTaskSessionSummary, TaskMainSessionHandoverPrepareResponse } from "@/runtime/types";
import type { BoardCard } from "@/types";
import { TaskMainSessionHandoverAction } from "./task-main-session-handover-action";

const requests = vi.hoisted(() => ({
	prepare: vi.fn(),
	request: vi.fn(),
	status: vi.fn(),
	interrupt: vi.fn(),
	cancel: vi.fn(),
	retry: vi.fn(),
}));
vi.mock("@/runtime/task-main-session-handover-query", () => ({
	prepareTaskMainSessionHandover: requests.prepare,
	requestTaskMainSessionHandover: requests.request,
	getTaskMainSessionHandoverStatus: requests.status,
	interruptTaskMainSessionHandover: requests.interrupt,
	cancelTaskMainSessionHandover: requests.cancel,
	retryTaskMainSessionHandover: requests.retry,
}));
const actEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
const card: BoardCard = {
	id: "task-1",
	title: "交接",
	prompt: "核对实现",
	startInPlanMode: false,
	baseRef: "main",
	createdAt: 1,
	updatedAt: 1,
};
const source: RuntimeTaskSessionSummary = {
	taskId: "task-1",
	state: "awaiting_review",
	agentId: "claude",
	workspacePath: "/project",
	pid: null,
	startedAt: 1,
	updatedAt: 1,
	lastOutputAt: null,
	reviewReason: "hook",
	exitCode: null,
	lastHookAt: null,
	latestHookActivity: null,
	turnOwner: "user",
	liveness: "live",
	userTurnKind: "review",
};
const preview: TaskMainSessionHandoverPrepareResponse = {
	mainTaskConversationSessionId: "task-1",
	codexPeerTaskConversationSessionIds: ["codex-peer"],
	busyTaskConversationSessionIds: [],
	material: {
		taskTitle: "交接",
		taskPrompt: "核对实现",
		sourceTaskConversationSessionId: "task-1",
		sourceAgentId: "claude",
		sourceNativeConversationSessionId: null,
		workspacePath: "/project",
		currentWorkPhaseGoal: null,
		planReferences: [],
		transcriptReferences: [],
		lastAgentMessage: null,
		workspaceGitStatus: null,
		workspaceHeadCommit: null,
		missingMaterialDescriptions: ["缺少精确 transcript"],
		userContextNotes: "",
	},
};

describe("主会话交接入口", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;
	beforeEach(async () => {
		previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
		actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
		requests.prepare.mockReset().mockResolvedValue(preview);
		requests.interrupt.mockReset();
		requests.request
			.mockReset()
			.mockImplementation(async (_, input) => ({ record: { handoverId: input.requestId, status: "completed" } }));
		requests.status.mockReset().mockResolvedValue({ record: null });
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		await act(async () =>
			root.render(
				<TaskMainSessionHandoverAction workspaceId="workspace" taskCard={card} mainSessionSummary={source} />,
			),
		);
	});
	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
		actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
	});
	const button = (text: string) =>
		Array.from(document.querySelectorAll("button")).find(
			(element) => element.textContent === text,
		) as HTMLButtonElement;
	it.each([
		{ resumeSessionTransport: "pty_terminal" },
		{ initialSessionTransport: "claude_agent_sdk_subprocess", resumeSessionTransport: "pty_terminal" },
		{
			sessionTransportSwitch: {
				id: "switch",
				phase: "waiting",
				targetSessionTransport: "claude_agent_sdk_subprocess",
			},
		},
	] as const)("本机受保护的主会话回到终端或预约时关闭交接入口 %o", async (fields) => {
		expect(button("交接主会话")).toBeDefined();
		await act(async () =>
			root.render(
				<TaskMainSessionHandoverAction
					workspaceId="workspace"
					taskCard={{ ...card, ...fields }}
					mainSessionSummary={{ ...source, sessionTransport: "pty_terminal" }}
				/>,
			),
		);
		expect(button("交接主会话")).toBeUndefined();
		expect(container.textContent).toContain("原生对话暂不支持交接");
		expect(requests.prepare).not.toHaveBeenCalled();
	});
	async function click(text: string) {
		await act(async () => button(text).click());
	}

	it("原题等待时首次查询失败可重新检查，只有权限核验通过才能操作", async () => {
		const record = {
			handoverId: "draft",
			status: "awaiting_user_message",
			sourceTaskConversationSessionId: "old",
			targetTaskConversationSessionId: source.taskId,
			destination: {
				kind: "new_agent_session",
				agentId: "codex",
				contextInheritanceMode: "fresh_context_with_initial_prompt",
			},
			createdAt: 1,
			userContextNotes: "",
			additionalPlanReferencePaths: [],
			materialDirectoryPath: null,
			reportDeliveryAttempt: 0,
			reportDeliveryStartedAt: null,
			errorMessage: null,
			updatedAt: 2,
		} as const;
		requests.status
			.mockRejectedValueOnce(new Error("断网"))
			.mockResolvedValueOnce({ record, canFinishInitialPromptWait: true });
		await act(async () =>
			root.render(
				<TaskMainSessionHandoverAction
					workspaceId="workspace"
					taskCard={{ ...card, taskMainSessionHandover: { ...record, additionalPlanReferencePaths: [] } }}
					mainSessionSummary={source}
				/>,
			),
		);
		expect(button("已确认收到，解除暂停")).toBeUndefined();
		await click("重新检查恢复状态");
		expect(button("重新交接主会话")).toBeDefined();
		await click("已确认收到，解除暂停");
		expect(requests.cancel).toHaveBeenCalledWith("workspace", card.id, {
			finishInitialPromptWait: true,
			expectedHandoverId: "draft",
		});
		expect(document.body.textContent).not.toContain("断网");
	});

	it("按原题交接切换 Agent 后仍保留原题，展示风险、附件、权限且仅发送本次 Plan 选择", async () => {
		requests.prepare.mockResolvedValueOnce({
			...preview,
			initialPromptPreview: {
				version: "a".repeat(64),
				taskCreatedAt: 1,
				startInPlanMode: false,
				imageNames: ["示意.png"],
			},
			targetAgentCapabilities: ["codex", "omp", "droid", "kimi"].map((agentId) => ({
				initialPromptUnavailableReason: agentId === "kimi" ? "无法单独发送原题" : undefined,
				agentId,
				label: agentId,
				installationStatus: "installed",
				initialPromptPermissionMode:
					agentId === "codex" ? "ask_for_every_tool_use" : "auto_approve_file_edits_only",
				completeNativeConversationForkAvailability: { available: false, unavailableReason: "不可复刻" },
			})),
		});
		await click("交接主会话");
		const select = async (label: string, value: string) => {
			const element = document.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement;
			await act(async () => {
				element.value = value;
				element.dispatchEvent(new Event("change", { bubbles: true }));
			});
		};
		await select("上下文方式", "fresh_context_with_initial_prompt");
		expect(document.body.textContent).toContain("逐次询问");
		await select("目标 Agent", "kimi");
		expect(button("交接并预填原题").disabled).toBe(true);
		expect(document.body.textContent).toContain("无法单独发送原题");
		await select("目标 Agent", "omp");
		for (const text of [
			"手动发送",
			"关闭网页不会自动发送",
			"核对实现",
			"示意.png",
			"仅自动批准文件编辑",
			"工作区改动未知",
			"重复执行",
			"外部请求",
		])
			expect(document.body.textContent).toContain(text);
		expect(document.querySelector('[aria-label="交接提示词正文"]')).toBeNull();
		expect(document.querySelector('[aria-label="补充交接说明"]')).toBeNull();
		const plan = Array.from(document.querySelectorAll("label"))
			.find((label) => label.textContent?.includes("本次以 Plan Mode"))
			?.querySelector("input");
		expect(plan?.checked).toBe(false);
		await act(async () => plan?.click());
		await select("目标 Agent", "droid");
		expect(document.body.textContent).toContain("Spec 规划模式");
		await select("目标 Agent", "omp");
		await click("交接并预填原题");
		expect(requests.request).toHaveBeenCalledTimes(1);
		const submitted = requests.request.mock.calls[0]?.[1];
		expect(submitted).toMatchObject({
			destination: {
				kind: "new_agent_session",
				agentId: "omp",
				contextInheritanceMode: "fresh_context_with_initial_prompt",
			},
			expectedInitialPromptVersion: "a".repeat(64),
			startNewTargetInPlanMode: true,
			userContextNotes: "",
			additionalPlanReferencePaths: [],
		});
		for (const name of [
			"customReportPromptBody",
			"includeCodexPlanPrefix",
			"materialSelection",
			"handoverPromptMode",
		])
			expect(submitted).not.toHaveProperty(name);
	});

	it("任意受支持来源可以选择新目标 Agent，并使用通用请求", async () => {
		requests.prepare.mockResolvedValueOnce({
			...preview,
			targetAgentCapabilities: [
				{
					agentId: "codex",
					label: "OpenAI Codex",
					installationStatus: "installed",
					completeNativeConversationForkAvailability: {
						available: false,
						unavailableReason: "跨 Agent 请使用交接材料",
					},
				},
				{
					agentId: "claude",
					label: "Claude Code",
					installationStatus: "installed",
					completeNativeConversationForkAvailability: {
						available: false,
						unavailableReason: "跨 Agent 请使用交接材料",
					},
				},
			],
		});
		await act(async () =>
			root.render(
				<TaskMainSessionHandoverAction
					workspaceId="workspace"
					taskCard={card}
					mainSessionSummary={{ ...source, agentId: "kimi" }}
				/>,
			),
		);
		await click("交接主会话");
		const select = document.querySelector('select[aria-label="目标 Agent"]') as HTMLSelectElement;
		await act(async () => {
			select.value = "claude";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		await click("确认交接");
		expect(requests.request.mock.calls[0]?.[1].destination).toEqual({ kind: "new_agent_session", agentId: "claude" });
	});

	it.each(["claude", "omp"] as const)("%s 缺少转录路径时禁用复刻并保留全新上下文", async (agentId) => {
		const unavailableReason = "等待可靠的原生转录路径；全新上下文仍可使用。";
		requests.prepare.mockResolvedValueOnce({
			...preview,
			targetAgentCapabilities: [
				{
					agentId,
					label: agentId,
					installationStatus: "installed",
					completeNativeConversationForkAvailability: { available: false, unavailableReason },
				},
			],
		});
		await click("交接主会话");
		const targetAgent = document.querySelector('select[aria-label="目标 Agent"]') as HTMLSelectElement;
		await act(async () => {
			targetAgent.value = agentId;
			targetAgent.dispatchEvent(new Event("change", { bubbles: true }));
		});
		const contextMode = document.querySelector('select[aria-label="上下文方式"]') as HTMLSelectElement;
		expect(contextMode.value).toBe("fresh_context_with_handover_material");
		expect(
			contextMode.querySelector<HTMLOptionElement>('option[value="fork_complete_native_conversation"]')?.disabled,
		).toBe(true);
		expect(document.body.textContent).toContain(unavailableReason);
		expect(button("确认交接").disabled).toBe(false);
		await click("确认交接");
		expect(requests.request.mock.calls[0]?.[1].destination).toEqual({ kind: "new_agent_session", agentId });
	});

	it("默认新建，材料缺失可见，网络错误后保留填写内容且只允许查询", async () => {
		await click("交接主会话");
		expect((document.querySelector('select[aria-label="接收会话"]') as HTMLSelectElement).value).toBe(
			"new_codex_session",
		);
		expect(document.body.textContent).toContain("缺少精确 transcript");
		const notes = document.querySelector('textarea[aria-label="补充交接说明"]') as HTMLTextAreaElement;
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(notes, "补充事实");
			notes.dispatchEvent(new Event("input", { bubbles: true }));
		});
		vi.useFakeTimers();
		requests.request.mockRejectedValueOnce(new Error("模拟网络错误"));
		await click("确认交接");
		await act(async () => {
			await vi.advanceTimersByTimeAsync(3100);
		});
		vi.useRealTimers();
		expect((document.querySelector('textarea[aria-label="补充交接说明"]') as HTMLTextAreaElement).value).toBe(
			"补充事实",
		);
		expect(document.body.textContent).toContain("模拟网络错误");
		expect(button("确认交接")).toBeUndefined();
		expect(button("重新查询进度")).toBeTruthy();
		expect(requests.request.mock.calls[0]?.[1]).toMatchObject({
			destination: { kind: "new_codex_session" },
			userContextNotes: "补充事实",
		});
		expect(requests.request).toHaveBeenCalledOnce();
	});

	it("生成中先给三种选择，暂不交接不发请求，确认等待才持久排定", async () => {
		requests.prepare.mockResolvedValueOnce({ ...preview, busyTaskConversationSessionIds: ["task-1"] });
		await click("交接主会话");
		await click("确认交接");
		expect(button("暂不交接")).toBeTruthy();
		expect(button("等待两者都停下后自动交接")).toBeTruthy();
		expect(button("中断并强制交接")).toBeUndefined();
		expect(document.body.textContent).toContain("未获得强制交接能力");
		expect(requests.request).not.toHaveBeenCalled();
		await click("暂不交接");
		requests.prepare.mockResolvedValueOnce({ ...preview, busyTaskConversationSessionIds: ["task-1"] });
		await click("交接主会话");
		await click("确认交接");
		await click("等待两者都停下后自动交接");
		expect(requests.request).toHaveBeenCalledTimes(1);
		expect(requests.request.mock.calls[0]?.[1].busySessionHandoverStrategy).toBe("wait_until_ready");
	});
	it("只显示所选双方的具体原因，强制交接明确传递中断策略", async () => {
		requests.prepare.mockResolvedValueOnce({
			...preview,
			canInterruptBlockingSessions: true,
			busyTaskConversationSessionIds: ["task-1", "codex-peer", "unselected-peer"],
			blockingConversationSessions: [
				{
					taskConversationSessionId: "task-1",
					reason: "awaiting_state_verification",
					description: "状态待核验：正在核对原生状态。",
					interruptionFingerprint: "source",
				},
				{
					taskConversationSessionId: "codex-peer",
					reason: "awaiting_explicit_user_decision",
					description: "明确待答：有问题需要处理。",
					interruptionFingerprint: "target",
				},
				{ taskConversationSessionId: "unselected-peer", reason: "generating", description: "未选会话仍在生成。" },
			],
		});
		await click("交接主会话");
		const select = document.querySelector('select[aria-label="接收会话"]') as HTMLSelectElement;
		await act(async () => {
			select.value = "codex-peer";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		await click("确认交接");
		expect(document.body.textContent).toContain("状态待核验");
		expect(document.body.textContent).toContain("明确待答");
		expect(document.body.textContent).not.toContain("未选会话仍在生成");
		await click("中断并强制交接");
		expect(requests.request.mock.calls[0]?.[1]).toMatchObject({
			busySessionHandoverStrategy: "interrupt_blocking_sessions",
			confirmedInterruptionFingerprints: ["source", "target"],
			destination: { kind: "existing_codex_session", taskConversationSessionId: "codex-peer" },
		});
	});

	it.each(["claude", "codex", "cursor", "kimi", "omp"] as const)(
		"选择既有 %s 使用真实 Agent 与精确 ID，隐藏新建设置",
		async (agentId) => {
			requests.prepare.mockResolvedValueOnce({
				...preview,
				existingPeerCandidates: [
					{
						agentId,
						taskConversationSessionId: "selected-peer",
						displayName: "我的工作线",
						available: true,
						unavailableReason: null,
					},
					{
						agentId,
						taskConversationSessionId: "missing-identity",
						displayName: "待确认工作线",
						available: false,
						unavailableReason: "等待可靠的原生会话身份。",
					},
				],
			});
			await click("交接主会话");
			const select = document.querySelector('select[aria-label="接收会话"]') as HTMLSelectElement;
			expect(Array.from(select.options).find((option) => option.value === "missing-identity")?.disabled).toBe(true);
			expect(select.textContent).toContain("等待可靠的原生会话身份");
			await act(async () => {
				select.value = "selected-peer";
				select.dispatchEvent(new Event("change", { bubbles: true }));
			});
			expect(document.querySelector('select[aria-label="目标 Agent"]')).toBeNull();
			expect(document.querySelector('select[aria-label="上下文方式"]')).toBeNull();
			expect(document.body.textContent).toContain("保留所选会话的历史、模型、权限与通道");
			await click("确认交接");
			expect(requests.request.mock.calls[0]?.[1].destination).toEqual({
				kind: "existing_agent_session",
				agentId,
				taskConversationSessionId: "selected-peer",
			});
		},
	);

	it("选择已有 peer 时投递精确 session ID", async () => {
		await click("交接主会话");
		const select = document.querySelector('select[aria-label="接收会话"]') as HTMLSelectElement;
		await act(async () => {
			select.value = "codex-peer";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		await click("确认交接");
		expect(requests.request.mock.calls[0]?.[1].destination).toEqual({
			kind: "existing_codex_session",
			taskConversationSessionId: "codex-peer",
		});
	});

	it("Codex 主会话可选择完整原生复刻，默认仍为全新上下文", async () => {
		requests.prepare.mockResolvedValueOnce({
			...preview,
			completeNativeConversationForkAvailability: { available: true, unavailableReason: null },
		});
		await act(async () =>
			root.render(
				<TaskMainSessionHandoverAction
					workspaceId="workspace"
					taskCard={card}
					mainSessionSummary={{ ...source, agentId: "codex" }}
				/>,
			),
		);
		await click("交接主会话");
		const select = document.querySelector('select[aria-label="上下文方式"]') as HTMLSelectElement;
		expect(select.value).toBe("fresh_context_with_handover_material");
		await act(async () => {
			select.value = "fork_complete_native_conversation";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		await click("确认交接");
		expect(requests.request.mock.calls[0]?.[1].destination).toEqual({
			kind: "new_codex_session",
			contextInheritanceMode: "fork_complete_native_conversation",
		});
	});

	it("选择已有会话默认无额外提示词切换，隐藏材料与高级区，可切回发送交接汇报", async () => {
		requests.prepare.mockResolvedValueOnce({
			...preview,
			existingPeerCandidates: [
				{
					agentId: "codex",
					taskConversationSessionId: "codex-peer",
					displayName: "Codex 辅线",
					available: true,
					unavailableReason: null,
				},
			],
		});
		await click("交接主会话");
		const targetSelect = document.querySelector('select[aria-label="接收会话"]') as HTMLSelectElement;
		await act(async () => {
			targetSelect.value = "codex-peer";
			targetSelect.dispatchEvent(new Event("change", { bubbles: true }));
		});
		const modeSelect = document.querySelector('select[aria-label="交接方式"]') as HTMLSelectElement;
		expect(modeSelect.value).toBe("clean_switch_without_prompt");
		expect(document.querySelector('textarea[aria-label="补充计划路径"]')).toBeNull();
		expect(document.querySelector('textarea[aria-label="交接提示词正文"]')).toBeNull();
		expect(document.body.textContent).toContain("不生成交接材料，不发送任何额外提示词");

		await click("确认交接");
		expect(requests.request.mock.calls[0]?.[1]).toMatchObject({
			destination: {
				kind: "existing_agent_session",
				agentId: "codex",
				taskConversationSessionId: "codex-peer",
			},
			handoverPromptMode: "clean_switch_without_prompt",
			userContextNotes: "",
			additionalPlanReferencePaths: [],
		});
		expect(requests.request.mock.calls[0]?.[1].materialSelection).toBeUndefined();
		expect(requests.request.mock.calls[0]?.[1].customReportPromptBody).toBeUndefined();

		requests.prepare.mockResolvedValueOnce({
			...preview,
			existingPeerCandidates: [
				{
					agentId: "codex",
					taskConversationSessionId: "codex-peer",
					displayName: "Codex 辅线",
					available: true,
					unavailableReason: null,
				},
			],
		});
		await click("交接主会话");
		const targetSelectAgain = document.querySelector('select[aria-label="接收会话"]') as HTMLSelectElement;
		await act(async () => {
			targetSelectAgain.value = "codex-peer";
			targetSelectAgain.dispatchEvent(new Event("change", { bubbles: true }));
		});
		const modeSelectAgain = document.querySelector('select[aria-label="交接方式"]') as HTMLSelectElement;
		await act(async () => {
			modeSelectAgain.value = "send_handover_report";
			modeSelectAgain.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(document.querySelector('textarea[aria-label="补充计划路径"]')).not.toBeNull();
		expect(document.querySelector('textarea[aria-label="交接提示词正文"]')).not.toBeNull();
		await click("确认交接");
		expect(requests.request.mock.calls[1]?.[1]).toMatchObject({
			handoverPromptMode: "send_handover_report",
		});
	});

	it("普通交接支持折叠高级区勾选材料与单条计划、编辑提示词及切换 Codex /plan 前缀", async () => {
		requests.prepare.mockResolvedValueOnce({
			...preview,
			material: {
				...preview.material,
				planReferences: [
					{ absolutePath: "/project/.plan/keep.md", approvalStatus: "approved", evidenceDescription: "ok" },
					{ absolutePath: "/project/.plan/drop.md", approvalStatus: "unconfirmed", evidenceDescription: "draft" },
				],
			},
		});
		await click("交接主会话");
		const advancedDetails = Array.from(document.querySelectorAll("details")).find((element) =>
			element.textContent?.includes("自定义交接内容与提示词（可选）"),
		) as HTMLDetailsElement;
		expect(advancedDetails.open).toBe(false);

		const findCheckboxByLabel = (labelText: string) => {
			const label = Array.from(advancedDetails.querySelectorAll("label")).find((element) =>
				element.textContent?.includes(labelText),
			);
			return label?.querySelector('input[type="checkbox"]') as HTMLInputElement;
		};
		const promptTextarea = document.querySelector('textarea[aria-label="交接提示词正文"]') as HTMLTextAreaElement;
		expect(promptTextarea.value).toContain("transcript");
		expect(promptTextarea.value).toContain("{{HANDOVER_MD_PATH}}");

		await act(async () => {
			findCheckboxByLabel("原会话 Transcript 引用").click();
			findCheckboxByLabel("/project/.plan/drop.md").click();
			findCheckboxByLabel("交接提示词附带 /plan 前缀").click();
		});
		expect(promptTextarea.value).not.toContain("transcript");
		expect(advancedDetails.textContent).toContain("已自定义");

		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(promptTextarea, "   ");
			promptTextarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(button("确认交接").disabled).toBe(true);
		expect(document.body.textContent).toContain("交接提示词正文不能为空。");

		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
				promptTextarea,
				"请读取 {{HANDOVER_MD_PATH}} 并直接检查测试。",
			);
			promptTextarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(button("确认交接").disabled).toBe(false);
		expect(button("恢复默认提示词")).toBeTruthy();

		await click("确认交接");
		expect(requests.request.mock.calls[0]?.[1]).toMatchObject({
			materialSelection: {
				includeTranscriptReferences: false,
				excludedPlanReferencePaths: ["/project/.plan/drop.md"],
			},
			customReportPromptBody: "请读取 {{HANDOVER_MD_PATH}} 并直接检查测试。",
			includeCodexPlanPrefix: false,
		});
	});

	it("普通交接新建非 Codex 目标支持关闭 Plan Mode 启动，且取消计划引用时禁用补充计划路径", async () => {
		requests.prepare.mockResolvedValueOnce({
			...preview,
			targetAgentCapabilities: [
				{
					agentId: "claude",
					label: "Claude Code",
					installationStatus: "installed",
					completeNativeConversationForkAvailability: {
						available: false,
						unavailableReason: "跨 Agent",
					},
				},
			],
		});
		await click("交接主会话");
		const targetAgent = document.querySelector('select[aria-label="目标 Agent"]') as HTMLSelectElement;
		await act(async () => {
			targetAgent.value = "claude";
			targetAgent.dispatchEvent(new Event("change", { bubbles: true }));
		});
		const advancedDetails = Array.from(document.querySelectorAll("details")).find((element) =>
			element.textContent?.includes("自定义交接内容与提示词（可选）"),
		) as HTMLDetailsElement;
		const findCheckboxByLabel = (labelText: string) => {
			const label = Array.from(advancedDetails.querySelectorAll("label")).find((element) =>
				element.textContent?.includes(labelText),
			);
			return label?.querySelector('input[type="checkbox"]') as HTMLInputElement;
		};
		const planPathsInput = document.querySelector('textarea[aria-label="补充计划路径"]') as HTMLTextAreaElement;
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
				planPathsInput,
				"/project/.plan/extra.md",
			);
			planPathsInput.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			findCheckboxByLabel("计划引用").click();
			findCheckboxByLabel("以 Plan Mode 启动新主会话").click();
		});
		expect(planPathsInput.disabled).toBe(true);
		await click("确认交接");
		expect(requests.request.mock.calls[0]?.[1]).toMatchObject({
			destination: { kind: "new_agent_session", agentId: "claude" },
			materialSelection: { includePlanReferences: false, includeEmbeddedPlanReferences: true },
			startNewTargetInPlanMode: false,
			additionalPlanReferencePaths: [],
		});
	});

	it("在两个已有会话之间切换时重置为无提示词模式，且空白自定义提示词在折叠区收起后仍可见报错", async () => {
		requests.prepare.mockResolvedValueOnce({
			...preview,
			existingPeerCandidates: [
				{
					agentId: "codex",
					taskConversationSessionId: "peer-a",
					displayName: "会话 A",
					available: true,
					unavailableReason: null,
				},
				{
					agentId: "claude",
					taskConversationSessionId: "peer-b",
					displayName: "会话 B",
					available: true,
					unavailableReason: null,
				},
			],
		});
		await click("交接主会话");
		const targetSelect = document.querySelector('select[aria-label="接收会话"]') as HTMLSelectElement;
		await act(async () => {
			targetSelect.value = "peer-a";
			targetSelect.dispatchEvent(new Event("change", { bubbles: true }));
		});
		const modeSelect = document.querySelector('select[aria-label="交接方式"]') as HTMLSelectElement;
		await act(async () => {
			modeSelect.value = "send_handover_report";
			modeSelect.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(modeSelect.value).toBe("send_handover_report");

		// 清空自定义提示词后切到另一个已有会话再切回发送模式，验证：1) 切会话重置为 clean；2) 切回发送模式时即使高级区折叠，空提示词报错依然外露可见。
		const promptTextarea = document.querySelector('textarea[aria-label="交接提示词正文"]') as HTMLTextAreaElement;
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(promptTextarea, "  ");
			promptTextarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			targetSelect.value = "peer-b";
			targetSelect.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect((document.querySelector('select[aria-label="交接方式"]') as HTMLSelectElement).value).toBe(
			"clean_switch_without_prompt",
		);
		expect(button("确认交接").disabled).toBe(false);

		await act(async () => {
			const modeSelectForB = document.querySelector('select[aria-label="交接方式"]') as HTMLSelectElement;
			modeSelectForB.value = "send_handover_report";
			modeSelectForB.dispatchEvent(new Event("change", { bubbles: true }));
		});
		const advancedDetails = Array.from(document.querySelectorAll("details")).find((element) =>
			element.textContent?.includes("自定义交接内容与提示词（可选）"),
		) as HTMLDetailsElement;
		expect(advancedDetails.open).toBe(false);
		expect(button("确认交接").disabled).toBe(true);
		const visibleAlertsOutsideDetails = Array.from(document.querySelectorAll('[role="alert"]')).filter(
			(element) => !advancedDetails.contains(element),
		);
		expect(visibleAlertsOutsideDetails.map((element) => element.textContent).join("\n")).toContain(
			"交接提示词正文不能为空。",
		);
	});

	it("逐条取消全部已发现计划后，预览与提示词同步反馈，但提交仍保留总开关以免误排除等待期新计划", async () => {
		requests.prepare.mockResolvedValueOnce({
			...preview,
			material: {
				...preview.material,
				planReferences: [
					{ absolutePath: "/project/.plan/only.md", approvalStatus: "approved", evidenceDescription: "ok" },
				],
			},
		});
		await click("交接主会话");
		const advancedDetails = Array.from(document.querySelectorAll("details")).find((element) =>
			element.textContent?.includes("自定义交接内容与提示词（可选）"),
		) as HTMLDetailsElement;
		const planCheckbox = Array.from(advancedDetails.querySelectorAll("label"))
			.find((element) => element.textContent?.includes("/project/.plan/only.md"))
			?.querySelector('input[type="checkbox"]') as HTMLInputElement;
		await act(async () => {
			planCheckbox.click();
		});
		const promptTextarea = document.querySelector('textarea[aria-label="交接提示词正文"]') as HTMLTextAreaElement;
		expect(promptTextarea.value).not.toContain("计划引用");
		expect(document.body.textContent).toContain("/project/.plan/only.md");
		expect(document.body.textContent).toContain("（已排除）");
		await click("确认交接");
		expect(requests.request.mock.calls[0]?.[1]).toMatchObject({
			materialSelection: {
				includePlanReferences: true,
				includeEmbeddedPlanReferences: true,
				excludedPlanReferencePaths: ["/project/.plan/only.md"],
			},
		});
	});

	it("交接受理后自动收起并轮询状态直至接任完成才关闭；失败时自动展开报错", async () => {
		vi.useFakeTimers();
		try {
			const baseRecord = {
				handoverId: "handover-1",
				status: "waiting_for_sessions_to_stop" as const,
				sourceTaskConversationSessionId: "task-1",
				targetTaskConversationSessionId: "codex-new",
				destination: { kind: "new_codex_session" as const },
				busySessionHandoverStrategy: "wait_until_ready" as const,
				reportDeliveryAttempt: 1,
				errorMessage: null,
				updatedAt: 1,
			};
			requests.request.mockImplementationOnce(async (_, input) => {
				baseRecord.handoverId = input.requestId;
				requests.status
					.mockResolvedValueOnce({ record: { ...baseRecord, status: "report_delivery_pending" } })
					.mockResolvedValueOnce({ record: { ...baseRecord, status: "awaiting_user_message" } });
				return { record: baseRecord, blockingConversationSessions: [] };
			});

			await click("交接主会话");
			await click("确认交接");

			const dialog = () => document.body.querySelector<HTMLElement>('[data-non-modal-floating-form-window=""]');
			expect(dialog()).not.toBeNull();
			expect(dialog()?.getAttribute("data-collapsed")).toBe("true");
			expect(document.body.querySelector('[data-floating-form-submission-stage-label=""]')?.textContent).toContain(
				"正在准备交接材料",
			);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(1100);
			});
			expect(dialog()).not.toBeNull();
			expect(document.body.querySelector('[data-floating-form-submission-stage-label=""]')?.textContent).toContain(
				"新主会话正在接任",
			);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(1100);
			});
			expect(dialog()).toBeNull();

			// 失败时自动展开并展示错误。
			requests.request.mockImplementationOnce(async (_, input) => {
				requests.status.mockResolvedValueOnce({
					record: {
						...baseRecord,
						handoverId: input.requestId,
						status: "failed",
						errorMessage: "目标会话启动超时",
					},
				});
				return { record: { ...baseRecord, handoverId: input.requestId } };
			});
			await click("交接主会话");
			await click("确认交接");
			expect(dialog()?.getAttribute("data-collapsed")).toBe("true");
			await act(async () => {
				await vi.advanceTimersByTimeAsync(1100);
			});
			expect(dialog()?.getAttribute("data-collapsed")).toBe("false");
			expect(
				document.body
					.querySelector('[data-floating-form-submission-bar=""]')
					?.getAttribute("data-submission-status"),
			).toBe("failed");
			expect(document.body.textContent).toContain("目标会话启动超时");
		} finally {
			vi.useRealTimers();
		}
	});

	it("交接回执立即完成时清理仍在等待的查询计时器", async () => {
		await click("交接主会话");
		const scheduled = vi.spyOn(window, "setTimeout");
		const cleared = vi.spyOn(window, "clearTimeout");
		try {
			await click("确认交接");
			const poll = scheduled.mock.calls.findIndex(([, delay]) => delay === 1000);
			expect(poll).toBeGreaterThanOrEqual(0);
			expect(cleared).toHaveBeenCalledWith(scheduled.mock.results[poll]?.value);
		} finally {
			scheduled.mockRestore();
			cleared.mockRestore();
		}
	});

	it("交接已被后端受理等待停下期间允许用户手动关闭浮窗", async () => {
		vi.useFakeTimers();
		try {
			requests.request.mockImplementationOnce(async (_, input) => ({
				record: {
					handoverId: input.requestId,
					status: "waiting_for_sessions_to_stop",
					sourceTaskConversationSessionId: "task-1",
					targetTaskConversationSessionId: "codex-new",
					destination: { kind: "new_codex_session" },
					busySessionHandoverStrategy: "wait_until_ready",
					reportDeliveryAttempt: 1,
					errorMessage: null,
					updatedAt: 1,
				},
			}));
			await click("交接主会话");
			await click("确认交接");
			const closeButton = document.body.querySelector<HTMLButtonElement>('button[aria-label="关闭交接主会话"]');
			expect(closeButton).not.toBeNull();
			await act(async () => {
				closeButton?.click();
			});
			expect(document.body.querySelector('[data-non-modal-floating-form-window=""]')).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(["failed", "cancelled"])("%s 只读保留原表单，关窗新开才允许再发", async (status) => {
		requests.request.mockImplementationOnce(async (_, input) => ({
			record: { handoverId: input.requestId, status, errorMessage: "本次交接停止" },
		}));
		await click("交接主会话");
		const submit = button("确认交接");
		await act(async () => {
			submit.click();
			submit.click();
		});
		expect(requests.request).toHaveBeenCalledOnce();
		expect(button("确认交接")).toBeUndefined();
		expect(document.body.textContent).not.toContain("正在提交主会话交接请求");
		await click("关闭");
		await click("交接主会话");
		await click("确认交接");
		expect(requests.request).toHaveBeenCalledTimes(2);
		expect(requests.request.mock.calls[0]?.[1].requestId).not.toBe(requests.request.mock.calls[1]?.[1].requestId);
	});

	it("跨实例回执迟到，沿同一交接补查接受结果，自动接任后忽略迟到响应", async () => {
		vi.useFakeTimers();
		try {
			await act(async () =>
				root.render(
					<TaskMainSessionHandoverAction
						workspaceId="aaaaaaaaaaaa~workspace"
						taskCard={card}
						mainSessionSummary={source}
					/>,
				),
			);
			let resolve!: (result: unknown) => void;
			requests.request.mockImplementationOnce(
				() =>
					new Promise((done) => {
						resolve = done;
					}),
			);
			await click("交接主会话");
			await click("确认交接");
			const handoverId = requests.request.mock.calls[0]?.[1].requestId;
			const record = {
				handoverId,
				status: "failed",
				automaticRecovery: {
					classification: "waiting_for_machine_evidence",
					stage: "confirming_report_acceptance",
					nextAttemptAt: 15000,
				},
			};
			requests.status.mockResolvedValue({ record });
			await act(async () => {
				await vi.advanceTimersByTimeAsync(17000);
			});
			expect(requests.status).toHaveBeenCalledWith("aaaaaaaaaaaa~workspace", card.id, expect.any(AbortSignal));
			expect(document.body.textContent).toContain("正在确认交接汇报是否已接受");
			expect(button("确认交接")).toBeUndefined();
			requests.status.mockResolvedValue({ record: { handoverId, status: "awaiting_user_message" } });
			await act(async () => {
				await vi.advanceTimersByTimeAsync(1100);
				resolve({ record });
			});
			expect(requests.request).toHaveBeenCalledOnce();
			expect(document.querySelector("[data-non-modal-floating-form-window]")).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it("明确拒绝不再轮询，补证耗尽后仅手动查询", async () => {
		const denied = new TRPCClientError("无权交接", {
			result: { error: { code: -32003, message: "无权交接", data: { code: "FORBIDDEN" } } },
		});
		requests.request.mockRejectedValueOnce(denied);
		await click("交接主会话");
		await click("确认交接");
		expect(document.body.textContent).toContain("交接请求未受理");
		expect(button("重新查询进度")).toBeUndefined();
		expect(requests.status).not.toHaveBeenCalled();
		await click("关闭");
		requests.request.mockImplementationOnce(async (_, input) => ({
			record: {
				handoverId: input.requestId,
				status: "failed",
				automaticRecovery: {
					classification: "waiting_for_machine_evidence",
					nextAttemptAt: null,
					reason: "缺少停止证据",
				},
			},
		}));
		await click("交接主会话");
		await click("确认交接");
		expect(document.body.textContent).toContain("缺少停止证据");
		expect(button("重新查询进度")).toBeTruthy();
		expect(requests.status).not.toHaveBeenCalled();
	});

	it("已排定等待可确认中断原交接，不会创建第二个请求", async () => {
		const blocked = {
			taskConversationSessionId: card.id,
			description: "生成中",
			reason: "generating",
			interruptionFingerprint: "observed",
		};
		requests.request.mockImplementationOnce(async (_, input) => {
			const status = {
				record: {
					handoverId: input.requestId,
					sourceTaskConversationSessionId: card.id,
					status: "waiting_for_sessions_to_stop",
				},
				canInterruptBlockingSessions: true,
				blockingConversationSessions: [blocked],
			};
			requests.status.mockResolvedValue(status);
			requests.interrupt.mockResolvedValue(status);
			return status;
		});
		await click("交接主会话");
		await click("确认交接");
		await click("查看阻塞并强制交接");
		expect(requests.interrupt).not.toHaveBeenCalled();
		await click("确认中断并交接");
		expect(requests.interrupt).toHaveBeenCalledWith("workspace", {
			taskId: card.id,
			expectedTaskIncarnationCreatedAtEpochMs: card.createdAt,
			expectedHandoverId: requests.request.mock.calls[0]?.[1].requestId,
			confirmedInterruptionFingerprints: ["observed"],
		});
		expect(requests.request).toHaveBeenCalledOnce();
	});

	it("请求在途时实时推送带同一 handoverId 的 taskCard 不得中止轮询或过早关窗", async () => {
		vi.useFakeTimers();
		try {
			let resolveRequest!: (value: { record: Record<string, unknown> }) => void;
			requests.request.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveRequest = resolve;
					}),
			);
			await click("交接主会话");
			await act(async () => {
				button("确认交接").click();
			});
			const submittedRequestId = requests.request.mock.calls[0]?.[1]?.requestId as string;
			expect(submittedRequestId).toBeTruthy();

			const inFlightRecord = {
				handoverId: submittedRequestId,
				status: "waiting_for_sessions_to_stop" as const,
				sourceTaskConversationSessionId: "task-1",
				targetTaskConversationSessionId: "codex-new",
				destination: { kind: "new_codex_session" as const },
				busySessionHandoverStrategy: "wait_until_ready" as const,
				createdAt: 1,
				userContextNotes: "",
				additionalPlanReferencePaths: [],
				materialDirectoryPath: "/tmp/handover-material",
				reportDeliveryAttempt: 1,
				reportDeliveryStartedAt: null,
				errorMessage: null,
				updatedAt: 2,
			};

			// WebSocket 抢在 HTTP 响应前推送了新 handoverId。
			await act(async () => {
				root.render(
					<TaskMainSessionHandoverAction
						workspaceId="workspace"
						taskCard={{ ...card, taskMainSessionHandover: inFlightRecord }}
						mainSessionSummary={source}
					/>,
				);
			});
			expect(document.body.querySelector('[data-non-modal-floating-form-window=""]')).not.toBeNull();

			requests.status.mockResolvedValueOnce({
				record: { ...inFlightRecord, status: "awaiting_user_message" },
			});
			await act(async () => {
				resolveRequest({ record: inFlightRecord });
			});
			expect(document.body.querySelector('[data-non-modal-floating-form-window=""]')).not.toBeNull();

			await act(async () => {
				await vi.advanceTimersByTimeAsync(1100);
			});
			expect(requests.status).toHaveBeenCalledTimes(1);
			expect(document.body.querySelector('[data-non-modal-floating-form-window=""]')).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it("轮询返回空记录或不同 handoverId 时标红展开，而不是误判原交接完成", async () => {
		vi.useFakeTimers();
		try {
			const baseRecord = {
				handoverId: "handover-original",
				status: "waiting_for_sessions_to_stop" as const,
				sourceTaskConversationSessionId: "task-1",
				targetTaskConversationSessionId: "codex-new",
				destination: { kind: "new_codex_session" as const },
				busySessionHandoverStrategy: "wait_until_ready" as const,
				reportDeliveryAttempt: 1,
				errorMessage: null,
				updatedAt: 1,
			};
			requests.request.mockImplementationOnce(async (_, input) => ({
				record: { ...baseRecord, handoverId: input.requestId },
			}));
			requests.status.mockResolvedValueOnce({
				record: { ...baseRecord, handoverId: "handover-replaced-by-someone-else" },
			});

			await click("交接主会话");
			await click("确认交接");
			await act(async () => {
				await vi.advanceTimersByTimeAsync(1100);
			});

			const dialog = document.body.querySelector<HTMLElement>('[data-non-modal-floating-form-window=""]');
			expect(dialog).not.toBeNull();
			expect(dialog?.getAttribute("data-collapsed")).toBe("false");
			expect(
				document.body
					.querySelector('[data-floating-form-submission-bar=""]')
					?.getAttribute("data-submission-status"),
			).toBe("failed");
			expect(document.body.textContent).toContain("已被其他操作替换或移除");
		} finally {
			vi.useRealTimers();
		}
	});
});
