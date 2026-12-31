import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NonModalFloatingFormWindowHostProvider } from "@/components/non-modal-floating-form-window-host-provider";
import { SideSessionCreationWorkbench } from "@/components/side-session-creation-workbench";
import * as imageUtils from "@/components/task-image-input-utils";
import { TooltipProvider } from "@/components/ui/tooltip";
import * as configQueries from "@/runtime/runtime-config-query";
import * as creationQueries from "@/runtime/task-conversation-session-creation-query";
import type { RuntimeAgentId, RuntimeConfigResponse, RuntimeTaskSessionSummary } from "@/runtime/types";
import {
	resetUserInterfacePreferencesSharedAcrossBrowserOriginsStoreForTests,
	startLoadingUserInterfacePreferencesSharedAcrossBrowserOrigins,
	USER_INTERFACE_PREFERENCES_SHARED_ACROSS_BROWSER_ORIGINS_WITH_NOTHING_SET,
} from "@/runtime/user-interface-preferences-shared-across-browser-origins-store";
import {
	closeSideSessionCreationWorkbench,
	openSideSessionCreationWorkbench,
	readActiveSideSessionCreationDraft,
	refreshSideSessionCreationWorkbenchContext,
	type SideSessionCreationWorkbenchTarget,
} from "@/state/side-session-creation-workbench-store";
import { LocalStorageKey } from "@/storage/local-storage-store";
import * as clipboard from "@/utils/write-text-to-system-clipboard-with-insecure-context-fallback";

function target(agentId: RuntimeAgentId = "codex"): SideSessionCreationWorkbenchTarget {
	const main = {
		taskId: "abcde",
		agentId,
		startedAt: 1,
		updatedAt: 1,
		workspacePath: "/repo/task",
		pid: 1,
		turnOwner: "user",
		liveness: "live",
		userTurnKind: "review",
		state: "awaiting_review",
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		agentNativeConversationSessionIdentity: {
			sourceAgentId: agentId,
			nativeSessionId: "source-native",
			transcriptPath: null,
			observedAt: 1,
		},
	} as RuntimeTaskSessionSummary;
	return {
		workspaceId: "project-a",
		task: {
			id: "abcde",
			title: "宿主任务",
			prompt: "宿主正文",
			createdAt: 1,
			updatedAt: 1,
			baseRef: "main",
			startInPlanMode: true,
			terminalAgentModelOverrideSettings: { agentId: "codex", modelId: "host-temporary-model" },
		},
		mainSessionSummary: main,
		taskSessions: { abcde: main },
		agentId,
	};
}
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
	(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	window.localStorage.clear();
	resetUserInterfacePreferencesSharedAcrossBrowserOriginsStoreForTests();
	let preferences = { ...USER_INTERFACE_PREFERENCES_SHARED_ACROSS_BROWSER_ORIGINS_WITH_NOTHING_SET };
	vi.spyOn(configQueries, "fetchRuntimeConfig").mockImplementation(
		async () => ({ userInterfacePreferencesSharedAcrossBrowserOrigins: preferences }) as RuntimeConfigResponse,
	);
	vi.spyOn(configQueries, "saveRuntimeConfig").mockImplementation(async (_workspace, patch) => {
		preferences = { ...preferences, ...patch.userInterfacePreferencesSharedAcrossBrowserOrigins };
		return { userInterfacePreferencesSharedAcrossBrowserOrigins: preferences } as RuntimeConfigResponse;
	});
	vi.spyOn(configQueries, "fetchTerminalAgentModelSelectionOptions").mockImplementation(async (_workspace, input) => ({
		agentId: input,
		defaultModelId: null,
		defaultLabel: "Agent 默认配置",
		options: [{ modelId: "explicit-model", label: "显式模型" }],
	}));
	vi.spyOn(creationQueries, "getDefaultClaudeExecutionDevice").mockResolvedValue(undefined);
	vi.spyOn(creationQueries, "submitOrRecoverTaskConversationSessionCreation").mockResolvedValue({
		ok: false,
		creation: null,
		summary: null,
		error: "模拟失败",
	});
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});
afterEach(async () => {
	await act(async () => {
		closeSideSessionCreationWorkbench();
		root.unmount();
	});
	container.remove();
	vi.restoreAllMocks();
});
async function open(value = target()) {
	await act(async () => {
		openSideSessionCreationWorkbench(value);
		root.render(
			<TooltipProvider>
				<SideSessionCreationWorkbench />
			</TooltipProvider>,
		);
	});
}
async function click(text: string) {
	await act(async () =>
		Array.from(document.body.querySelectorAll("button"))
			.find((button) => button.textContent === text)
			?.click(),
	);
}
async function role(value: "by_the_way" | "task_collaborator") {
	await act(async () => {
		const select = document.querySelector<HTMLSelectElement>('[id$="-creation-workbench-session-role"]');
		if (!select) throw new Error("缺少类型选择");
		select.value = value;
		select.dispatchEvent(new Event("change", { bubbles: true }));
	});
}
async function chooseFreshContext() {
	const expandMoreSettings = Array.from(document.body.querySelectorAll("button")).find((button) =>
		button.textContent?.includes("会话上下文"),
	);
	if (!expandMoreSettings) throw new Error("缺少会话上下文折叠项");
	await act(async () => expandMoreSettings.click());
	const contextSelect = Array.from(document.body.querySelectorAll<HTMLSelectElement>("select")).find((select) =>
		Array.from(select.options).some((option) => option.value === "fresh"),
	);
	if (!contextSelect) throw new Error("缺少上下文选择器");
	await act(async () => {
		contextSelect.value = "fresh";
		contextSelect.dispatchEvent(new Event("change", { bubbles: true }));
	});
}
async function text(value: string) {
	await act(async () => {
		const input = document.querySelector("textarea");
		if (!input) throw new Error("缺少正文");
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

describe("共享侧会话创建工作台", () => {
	it("无常驻宿主的独立嵌入也按原项目和任务恢复各自草稿", async () => {
		const first = target();
		const secondMain = { ...first.mainSessionSummary, taskId: "fghij" };
		const second = {
			...first,
			workspaceId: "project-b",
			task: { ...first.task, id: "fghij", createdAt: 2 },
			mainSessionSummary: secondMain,
			taskSessions: { fghij: secondMain },
		};
		await open(first);
		await text("项目 A 的草稿");
		await open(second);
		expect(document.querySelector("textarea")?.value).toBe("");
		await text("项目 B 的草稿");
		await open(first);
		expect(document.querySelector("textarea")?.value).toBe("项目 A 的草稿");
		await open(second);
		expect(document.querySelector("textarea")?.value).toBe("项目 B 的草稿");
	});
	it("不同项目的窗口保留独立草稿，重复打开不重挂，迟到创建结果只关闭原窗口", async () => {
		let finishFirstCreation: (result: ReturnType<typeof creationResult>) => void = () => undefined;
		vi.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation).mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishFirstCreation = resolve;
				}),
		);
		const first = target();
		const secondMain = { ...first.mainSessionSummary, taskId: "fghij" };
		const second = {
			...first,
			workspaceId: "project-b",
			task: { ...first.task, id: "fghij", createdAt: 2 },
			mainSessionSummary: secondMain,
			taskSessions: { fghij: secondMain },
		};
		await act(async () => {
			openSideSessionCreationWorkbench(first);
			root.render(
				<TooltipProvider>
					<NonModalFloatingFormWindowHostProvider>
						<SideSessionCreationWorkbench />
					</NonModalFloatingFormWindowHostProvider>
				</TooltipProvider>,
			);
		});
		await text("项目 A 的草稿");
		const firstTextarea = document.querySelector("textarea");
		await click("创建会话");
		await act(async () => openSideSessionCreationWorkbench(second));
		const secondTextarea = Array.from(document.querySelectorAll("textarea")).find(
			(element) => element !== firstTextarea,
		);
		if (!secondTextarea) throw new Error("缺少项目 B 的独立窗口");
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
				secondTextarea,
				"项目 B 的草稿",
			);
			secondTextarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => openSideSessionCreationWorkbench(first));
		expect(document.querySelectorAll("textarea")).toHaveLength(2);
		expect(firstTextarea?.isConnected).toBe(true);
		expect(firstTextarea?.value).toBe("项目 A 的草稿");
		expect(secondTextarea.value).toBe("项目 B 的草稿");
		const roleIds = Array.from(document.querySelectorAll('[id$="-creation-workbench-session-role"]')).map(
			(element) => element.id,
		);
		expect(new Set(roleIds).size).toBe(2);
		await act(async () => openSideSessionCreationWorkbench(second));
		await act(async () => finishFirstCreation(creationResult("started", null)));
		expect(firstTextarea?.isConnected).toBe(false);
		expect(secondTextarea.isConnected).toBe(true);
		expect(secondTextarea.value).toBe("项目 B 的草稿");
		expect(creationQueries.submitOrRecoverTaskConversationSessionCreation).toHaveBeenCalledWith(
			"project-a",
			expect.objectContaining({
				taskId: "abcde",
				expectedTaskIncarnationCreatedAtEpochMs: 1,
				contextSourceTaskConversationSessionId: "abcde",
			}),
		);
	});
	it.each([
		"{不可读原文",
		JSON.stringify({ schemaVersion: 2, activeDraftIdentityByCreationScope: [], draftsByIdentity: [] }),
	])("损坏草稿先完整备份，恢复后的草稿按完整目标与草稿身份保存：%s", async (unreadableDrafts) => {
		window.localStorage.setItem(LocalStorageKey.SideSessionCreationWorkbenchDrafts, unreadableDrafts);
		await open();
		await text("恢复后的草稿");
		expect(
			JSON.parse(
				window.localStorage.getItem(LocalStorageKey.SideSessionCreationWorkbenchUnreadableDraftRecoveryCopies) ??
					"{}",
			).originalText,
		).toBe(unreadableDrafts);
		const saved = JSON.parse(window.localStorage.getItem(LocalStorageKey.SideSessionCreationWorkbenchDrafts) ?? "{}");
		const [identity] = Object.keys(saved.draftsByIdentity);
		expect(JSON.parse(identity ?? "[]")).toEqual(["project-a", "abcde", 1, "task_collaborator", expect.any(String)]);
	});
	it("修改正文后忽略旧预览的迟到结果", async () => {
		let rejectPreview: (reason: Error) => void = () => undefined;
		vi.spyOn(creationQueries, "previewTaskConversationSessionCreation").mockImplementation(
			() =>
				new Promise((_resolve, reject) => {
					rejectPreview = reject;
				}),
		);
		await open();
		await click("预览启动设置");
		await text("新的正文");
		await act(async () => {
			rejectPreview(new Error("旧预览失败"));
		});
		expect(document.body.textContent).not.toContain("旧预览失败");
	});
	it.each(["claude", "codex", "omp"] as const)(
		"%s 的空 Peer 默认复刻，Plan 独立关闭且不继承宿主临时模型或 profile",
		async (agentId) => {
			await open(target(agentId));
			expect(document.querySelector('[role="dialog"]')?.getAttribute("aria-modal")).toBe("false");
			await click("创建会话");
			expect(creationQueries.submitOrRecoverTaskConversationSessionCreation).toHaveBeenCalledWith(
				"project-a",
				expect.objectContaining({
					agentId,
					initialMessage: "",
					startInPlanMode: false,
					taskAgentPermissionMode: "bypass_all_permission_prompts",
					contextSource: "current_main",
					expectedTaskIncarnationCreatedAtEpochMs: 1,
				}),
			);
			const request = vi.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation).mock.calls[0]?.[1];
			expect(request?.terminalAgentModelOverrideSettings).toBeUndefined();
		},
	);
	it.each(["claude", "codex"] as const)("%s 的 By the way 可空启动并保持角色只读", async (agentId) => {
		await open(target(agentId));
		await role("by_the_way");
		await click("创建会话");
		expect(creationQueries.submitOrRecoverTaskConversationSessionCreation).toHaveBeenCalledWith(
			"project-a",
			expect.objectContaining({ sessionRole: "by_the_way", agentId, initialMessage: "", startInPlanMode: false }),
		);
		expect(document.body.textContent).toContain("持续只读");
	});
	function sessionNameInputs(): HTMLInputElement[] {
		return Array.from(document.querySelectorAll("label"))
			.filter((label) => label.textContent === "会话名称（可选）")
			.map((label) => document.getElementById(label.htmlFor))
			.filter((input): input is HTMLInputElement => input instanceof HTMLInputElement);
	}
	async function sessionName(value: string) {
		await act(async () => {
			const input = sessionNameInputs()[0];
			if (!input) throw new Error("缺少会话名称");
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
	}
	it("Peer 与 By the way 的 Plan 偏好、名称与正文草稿各自隔离", async () => {
		await open();
		await text("Peer 正文");
		await sessionName("Peer 主题");
		await act(async () => document.querySelector<HTMLButtonElement>('[role="checkbox"]')?.click());
		await role("by_the_way");
		expect(sessionNameInputs()).toHaveLength(1);
		expect(sessionNameInputs()[0]?.value).toBe("");
		expect(document.querySelector("textarea")?.value).toBe("");
		expect(document.querySelector('[role="checkbox"]')?.getAttribute("aria-checked")).toBe("false");
		await text("侧问正文");
		await role("task_collaborator");
		expect(sessionNameInputs()).toHaveLength(1);
		expect(sessionNameInputs()[0]?.value).toBe("Peer 主题");
		expect(document.querySelector("textarea")?.value).toBe("Peer 正文");
		expect(document.querySelector('[role="checkbox"]')?.getAttribute("aria-checked")).toBe("true");
	});
	it("确定未创建的失败保留输入并允许修正；响应未知跨关闭后核验原冻结请求", async () => {
		const value = target();
		await open(value);
		await text("保留原输入");
		await click("创建会话");
		expect(document.querySelector("textarea")?.value).toBe("保留原输入");
		expect(document.querySelector("fieldset")?.disabled).toBe(false);
		vi.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation).mockRejectedValueOnce(
			new Error("响应丢失"),
		);
		await click("创建会话");
		expect(document.querySelector("[data-floating-form-submission-stage-label]")?.textContent).toBe(
			"会话创建结果待核验",
		);
		expect(document.querySelector("fieldset")?.disabled).toBe(true);
		const copy = vi.spyOn(clipboard, "writeTextToSystemClipboardWithInsecureContextFallback").mockResolvedValue();
		await act(async () =>
			document.querySelector<HTMLButtonElement>("[data-floating-form-submission-bar] button")?.click(),
		);
		expect(copy.mock.calls[0]?.[0]).toContain("当前阶段：会话创建结果待核验");
		expect(copy.mock.calls[0]?.[0]).toContain("响应丢失");
		const frozen = vi.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation).mock.calls.at(-1)?.[1];
		await act(async () => closeSideSessionCreationWorkbench());
		await open({ ...value, agentId: "claude" });
		expect(creationQueries.submitOrRecoverTaskConversationSessionCreation).toHaveBeenLastCalledWith(
			"project-a",
			frozen,
		);
	});
	it("提交前草稿写盘失败保留可编辑输入，不锁定为已发出的请求", async () => {
		await open();
		await text("未发出的消息");
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new Error("存储已满");
		});
		await click("创建会话");
		expect(creationQueries.submitOrRecoverTaskConversationSessionCreation).not.toHaveBeenCalled();
		expect(document.querySelector("[data-floating-form-submission-stage-label]")?.textContent).toBe("会话创建失败");
		expect(document.querySelector("fieldset")?.disabled).toBe(false);
		expect(document.querySelector("textarea")?.value).toBe("未发出的消息");
	});

	it.each(["启动失败", "查询断开", "查无记录", "等待超时"])(
		"启动后发生%s，复制详情显示实际原因且切换角色后清除旧提示",
		async (scenario) => {
			vi.useFakeTimers();
			try {
				const copy = vi
					.spyOn(clipboard, "writeTextToSystemClipboardWithInsecureContextFallback")
					.mockResolvedValue();
				vi.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation).mockResolvedValueOnce(
					creationResult("awaiting_startup_evidence", "等待启动证据"),
				);
				const lookup = vi.spyOn(creationQueries, "lookupTaskConversationSessionCreation");
				if (scenario === "启动失败") lookup.mockResolvedValueOnce(creationResult("failed", "Agent 启动失败"));
				else if (scenario === "查询断开") lookup.mockRejectedValueOnce(new Error("查询断开"));
				else if (scenario === "查无记录") lookup.mockResolvedValueOnce(null);
				else lookup.mockResolvedValue(creationResult("awaiting_startup_evidence", "等待启动证据"));
				await open();
				await click("创建会话");
				await act(async () => {
					await vi.advanceTimersByTimeAsync(scenario === "等待超时" ? 18500 : 450);
				});
				await act(async () =>
					document.querySelector<HTMLButtonElement>("[data-floating-form-submission-bar] button")?.click(),
				);
				const details = copy.mock.calls[0]?.[0];
				expect(details).toContain("[失败] 启动 Agent 会话并核验证据");
				expect(details).not.toContain("等待启动证据");
				if (scenario === "启动失败") {
					expect(details).toContain('"status": "failed"');
					expect(details).toContain("Agent 启动失败");
				} else {
					expect(details).toContain("当前阶段：会话创建结果待核验");
					expect(details).toContain(scenario === "查询断开" ? scenario : "核验原提交");
					expect(document.querySelector("fieldset")?.disabled).toBe(true);
				}
				await role("by_the_way");
				expect(document.querySelector("[data-floating-form-submission-bar]")).toBeNull();
			} finally {
				vi.useRealTimers();
			}
		},
	);
	it.each(["by_the_way", "task_collaborator"] as const)(
		"%s 跨 Agent 提取失败时标题和复制详情显示失败，保留输入并允许改选全新上下文",
		async (sessionRole) => {
			const copy = vi.spyOn(clipboard, "writeTextToSystemClipboardWithInsecureContextFallback").mockResolvedValue();
			const value = target("claude");
			value.agentId = "codex";
			value.mainSessionSummary.agentNativeConversationSessionIdentity = {
				sourceAgentId: "claude",
				nativeSessionId: "main",
				transcriptPath: "/private/claude.jsonl",
				observedAt: 1,
			};
			const submit = vi.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation);
			submit.mockResolvedValueOnce({
				ok: false,
				creation: null,
				summary: null,
				error: "未找到语义记录，请改选全新上下文。",
			});
			await open(value);
			if (sessionRole === "by_the_way") await role(sessionRole);
			await text("核查变更");
			await click("创建会话");
			expect(submit.mock.calls[0]?.[1]).toMatchObject({
				sessionRole,
				agentId: "codex",
				contextSource: "extracted_from_main",
				contextSourceTaskConversationSessionId: "abcde",
			});
			const bar = document.querySelector('[data-floating-form-submission-bar][data-submission-status="failed"]');
			expect(bar?.querySelector("[data-floating-form-submission-stage-label]")?.textContent).toBe("会话创建失败");
			expect(bar?.querySelector('[role="progressbar"]')?.getAttribute("aria-label")).toBe("会话创建失败");
			await act(async () => bar?.querySelector("button")?.click());
			const details = copy.mock.calls[0]?.[0];
			expect(details).toContain("当前阶段：会话创建失败");
			expect(details).toContain("未找到语义记录");
			expect(details).toContain('"sourceAgentId": "claude"');
			expect(details).toContain('"contextSource": "extracted_from_main"');
			expect(details).not.toContain("/private/");
			expect(details).not.toContain("正在登记");
			expect(details).not.toContain("进度：12%");
			expect(bar?.querySelector('[role="progressbar"]')?.hasAttribute("aria-valuenow")).toBe(false);
			expect(document.querySelector("fieldset")?.disabled).toBe(false);
			expect(submit).toHaveBeenCalledTimes(1);
			await chooseFreshContext();
			await click("创建会话");
			expect(submit.mock.calls[1]?.[1]).toMatchObject({ contextSource: "fresh", initialMessage: "核查变更" });
			expect(submit.mock.calls[1]?.[1].contextSourceTaskConversationSessionId).toBeUndefined();
		},
	);
	function creationResult(
		status: "started" | "reserved" | "awaiting_startup_evidence" | "execution_prohibited" | "failed",
		notice: string | null,
	) {
		return {
			ok: true as const,
			creation: {
				requestId: "request",
				taskId: "abcde",
				taskIncarnationCreatedAt: 1,
				taskConversationSessionId: "session",
				creatorTaskConversationSessionId: "abcde",
				contextSourceTaskConversationSessionId: "abcde",
				createdAt: 1,
				status,
				notice,
				unchangedEvidenceProbeCount: 0,
				nextEvidenceProbeAt: null,
			},
			summary: null,
		};
	}
	it("明确未启动的禁止结果释放草稿，并允许用新的幂等身份再创建", async () => {
		vi.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation).mockResolvedValueOnce(
			creationResult("execution_prohibited", "宿主任务已停止，原会话未启动。"),
		);
		await open();
		await text("仍可修正");
		await click("创建会话");
		expect(document.querySelector("textarea")?.value).toBe("仍可修正");
		expect(document.querySelector("fieldset")?.disabled).toBe(false);
		expect(document.body.textContent).toContain("宿主任务已停止，原会话未启动。");
		const blocked = vi.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation).mock.calls.at(-1)?.[1];
		vi.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation).mockResolvedValueOnce({
			ok: false,
			creation: null,
			summary: null,
			error: "先停在这一步",
		});
		await click("创建会话");
		const retried = vi.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation).mock.calls.at(-1)?.[1];
		expect(retried?.initialMessage).toBe("仍可修正");
		expect(retried?.idempotencyKey).not.toBe(blocked?.idempotencyKey);
	});
	it.each(["reserved", "awaiting_startup_evidence"] as const)(
		"%s 不关闭窗口、不删除输入，并在重新打开时核验同一提交",
		async (status) => {
			const onCreated = vi.fn();
			vi.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation).mockResolvedValue(
				creationResult(status, "启动结果尚未确认。"),
			);
			const value = target();
			await open({ ...value, onCreated });
			await text("必须留下");
			await click("创建会话");
			expect(onCreated).not.toHaveBeenCalled();
			expect(document.querySelector('[role="dialog"]')).not.toBeNull();
			expect(document.querySelector("textarea")?.value).toBe("必须留下");
			expect(document.querySelector("fieldset")?.disabled).toBe(true);
			const frozen = vi
				.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation)
				.mock.calls.at(-1)?.[1];
			await act(async () => closeSideSessionCreationWorkbench());
			await open(value);
			expect(creationQueries.submitOrRecoverTaskConversationSessionCreation).toHaveBeenLastCalledWith(
				"project-a",
				frozen,
			);
		},
	);
	it("By the way 不展示无法只读创建的 Agent", async () => {
		await open();
		expect(document.querySelector('[aria-label="Oh My Pi (omp)"]')).not.toBeNull();
		await role("by_the_way");
		expect(document.querySelector('[aria-label="Oh My Pi (omp)"]')).toBeNull();
		expect(document.querySelector('[aria-label="Claude Code"]')).not.toBeNull();
	});
	it("服务端 Plan 偏好晚到时补齐尚未改过 Plan 的新草稿", async () => {
		let releaseConfig: (config: RuntimeConfigResponse) => void = () => undefined;
		vi.spyOn(configQueries, "fetchRuntimeConfig").mockImplementation(
			() =>
				new Promise((resolve) => {
					releaseConfig = resolve;
				}),
		);
		startLoadingUserInterfacePreferencesSharedAcrossBrowserOrigins();
		await open();
		expect(document.querySelector('[role="checkbox"]')?.getAttribute("aria-checked")).toBe("false");
		await act(async () => {
			releaseConfig({
				userInterfacePreferencesSharedAcrossBrowserOrigins: {
					...USER_INTERFACE_PREFERENCES_SHARED_ACROSS_BROWSER_ORIGINS_WITH_NOTHING_SET,
					newPeerSessionStartInPlanMode: true,
				},
			} as RuntimeConfigResponse);
		});
		expect(document.querySelector('[role="checkbox"]')?.getAttribute("aria-checked")).toBe("true");
	});
	it("已经保存的草稿不因随后到达的 Plan 偏好被改写", async () => {
		await open();
		await text("已经保存的草稿");
		await act(async () => closeSideSessionCreationWorkbench());
		resetUserInterfacePreferencesSharedAcrossBrowserOriginsStoreForTests();
		let releaseConfig: (config: RuntimeConfigResponse) => void = () => undefined;
		vi.spyOn(configQueries, "fetchRuntimeConfig").mockImplementation(
			() =>
				new Promise((resolve) => {
					releaseConfig = resolve;
				}),
		);
		startLoadingUserInterfacePreferencesSharedAcrossBrowserOrigins();
		await open();
		await act(async () => {
			releaseConfig({
				userInterfacePreferencesSharedAcrossBrowserOrigins: {
					...USER_INTERFACE_PREFERENCES_SHARED_ACROSS_BROWSER_ORIGINS_WITH_NOTHING_SET,
					newPeerSessionStartInPlanMode: true,
				},
			} as RuntimeConfigResponse);
		});
		expect(document.querySelector("textarea")?.value).toBe("已经保存的草稿");
		expect(document.querySelector('[role="checkbox"]')?.getAttribute("aria-checked")).toBe("false");
	});
	it("切换创建类型后，迟到的图片仍写回发起时的草稿", async () => {
		let finishRead: (image: Awaited<ReturnType<typeof imageUtils.fileToTaskImage>>) => void = () => undefined;
		vi.spyOn(imageUtils, "fileToTaskImage").mockImplementation(
			() =>
				new Promise((resolve) => {
					finishRead = resolve;
				}),
		);
		await open();
		const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
		if (!fileInput) throw new Error("缺少图片输入");
		const file = new File(["png"], "peer-reference.png", { type: "image/png" });
		await act(async () => {
			Object.defineProperty(fileInput, "files", { configurable: true, value: [file] });
			fileInput.dispatchEvent(new Event("change", { bubbles: true }));
		});
		await role("by_the_way");
		await act(async () => {
			finishRead({ id: "img1", data: "abc", mimeType: "image/png", name: "peer-reference.png" });
		});
		await click("创建会话");
		const submitted = vi
			.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation)
			.mock.calls.at(-1)?.[1];
		expect(submitted?.sessionRole).toBe("by_the_way");
		expect(submitted?.images ?? []).toEqual([]);
		await role("task_collaborator");
		expect(document.body.textContent).toContain("peer-reference.png");
	});
	it("关闭后重开同一草稿时，迟到图片并入当前正文，不再回写关闭前快照", async () => {
		let finishRead: (image: Awaited<ReturnType<typeof imageUtils.fileToTaskImage>>) => void = () => undefined;
		vi.spyOn(imageUtils, "fileToTaskImage").mockImplementation(
			() =>
				new Promise((resolve) => {
					finishRead = resolve;
				}),
		);
		const value = target();
		await open(value);
		await text("关闭前正文");
		const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
		if (!fileInput) throw new Error("缺少图片输入");
		const file = new File(["png"], "peer-reference.png", { type: "image/png" });
		await act(async () => {
			Object.defineProperty(fileInput, "files", { configurable: true, value: [file] });
			fileInput.dispatchEvent(new Event("change", { bubbles: true }));
		});
		await act(async () => closeSideSessionCreationWorkbench());
		await open(value);
		expect(document.querySelector("textarea")?.value).toBe("关闭前正文");
		await text("重开后编辑的新正文");
		await act(async () => {
			finishRead({ id: "img1", data: "abc", mimeType: "image/png", name: "peer-reference.png" });
		});
		const saved = readActiveSideSessionCreationDraft(value, "task_collaborator");
		expect(saved?.request.initialMessage).toBe("重开后编辑的新正文");
		expect(saved?.request.images?.map((image) => image.name)).toEqual(["peer-reference.png"]);
		expect(document.querySelector("textarea")?.value).toBe("重开后编辑的新正文");
		expect(document.body.textContent).toContain("peer-reference.png");
		await text("再次编辑");
		const afterEdit = readActiveSideSessionCreationDraft(value, "task_collaborator");
		expect(afterEdit?.request.initialMessage).toBe("再次编辑");
		expect(afterEdit?.request.images?.map((image) => image.name)).toEqual(["peer-reference.png"]);
	});
	it("不同项目或同 ID 的新 incarnation 不取得原草稿", async () => {
		const value = target();
		await open(value);
		await text("项目 A 原任务草稿");
		await act(async () => closeSideSessionCreationWorkbench());
		await open({ ...value, workspaceId: "project-b" });
		expect(document.querySelector("textarea")?.value).toBe("");
		await act(async () => closeSideSessionCreationWorkbench());
		await open({ ...value, task: { ...value.task, createdAt: 2 } });
		expect(document.querySelector("textarea")?.value).toBe("");
	});
	it("Antigravity 与冷态主会话（startedAt 为 null 但有原生 ID）新建 Peer 默认复刻当前主会话", async () => {
		const agyUuid = "4a5195bb-824b-49ab-bd9b-bb67d0429d72";
		const agyBase = target("antigravity");
		const agyColdTarget: SideSessionCreationWorkbenchTarget = {
			...agyBase,
			mainSessionSummary: {
				...agyBase.mainSessionSummary,
				startedAt: null,
				pid: null,
				liveness: "exited",
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "antigravity",
					nativeSessionId: agyUuid,
					transcriptPath: null,
					observedAt: 1,
				},
			},
			taskSessions: {
				abcde: {
					...agyBase.mainSessionSummary,
					startedAt: null,
					pid: null,
					liveness: "exited",
					agentNativeConversationSessionIdentity: {
						sourceAgentId: "antigravity",
						nativeSessionId: agyUuid,
						transcriptPath: null,
						observedAt: 1,
					},
				},
			},
		};
		await open(agyColdTarget);
		expect(document.body.textContent).toContain("复刻当前主会话");
		await click("创建会话");
		const submitted = vi
			.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation)
			.mock.calls.at(-1)?.[1];
		expect(submitted?.agentId).toBe("antigravity");
		expect(submitted?.contextSource).toBe("current_main");
		expect(submitted?.contextSourceTaskConversationSessionId).toBe("abcde");
	});
	it("主会话交接切主后提交与预览同步当前主会话 ID，选择全新上下文时清除来源 ID", async () => {
		const previewSpy = vi
			.spyOn(creationQueries, "previewTaskConversationSessionCreation")
			.mockResolvedValue({ ok: true, resolvedSettings: null });
		const first = target("antigravity");
		const firstUuid = "11111111-2222-4333-8444-555555555555";
		const handoverUuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
		const initialTarget: SideSessionCreationWorkbenchTarget = {
			...first,
			mainSessionSummary: {
				...first.mainSessionSummary,
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "antigravity",
					nativeSessionId: firstUuid,
					transcriptPath: null,
					observedAt: 1,
				},
			},
		};
		initialTarget.taskSessions = { abcde: initialTarget.mainSessionSummary };
		await act(async () => {
			openSideSessionCreationWorkbench(initialTarget);
			root.render(
				<TooltipProvider>
					<NonModalFloatingFormWindowHostProvider>
						<SideSessionCreationWorkbench />
					</NonModalFloatingFormWindowHostProvider>
				</TooltipProvider>,
			);
		});

		const nextMain: RuntimeTaskSessionSummary = {
			...initialTarget.mainSessionSummary,
			taskId: "task-conversation-session-handover-main",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "antigravity",
				nativeSessionId: handoverUuid,
				transcriptPath: null,
				observedAt: 2,
			},
		};
		await act(async () => {
			openSideSessionCreationWorkbench({
				...initialTarget,
				mainSessionSummary: nextMain,
				taskSessions: {
					abcde: initialTarget.mainSessionSummary,
					[nextMain.taskId]: nextMain,
				},
			});
		});

		await click("预览启动设置");
		expect(previewSpy.mock.calls.at(-1)?.[1]).toMatchObject({
			contextSource: "current_main",
			contextSourceTaskConversationSessionId: "task-conversation-session-handover-main",
		});

		await click("创建会话");
		expect(
			vi.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation).mock.calls.at(-1)?.[1],
		).toMatchObject({
			contextSource: "current_main",
			contextSourceTaskConversationSessionId: "task-conversation-session-handover-main",
		});

		// 展开「更多设置」并切换为「全新上下文」后，提交和预览不再携带旧的 contextSourceTaskConversationSessionId
		await chooseFreshContext();

		await click("预览启动设置");
		expect(previewSpy.mock.calls.at(-1)?.[1]?.contextSource).toBe("fresh");
		expect(previewSpy.mock.calls.at(-1)?.[1]?.contextSourceTaskConversationSessionId).toBeUndefined();

		await click("创建会话");
		const freshSubmitted = vi
			.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation)
			.mock.calls.at(-1)?.[1];
		expect(freshSubmitted?.contextSource).toBe("fresh");
		expect(freshSubmitted?.contextSourceTaskConversationSessionId).toBeUndefined();
	});
	it("跨 Agent 交接经 refreshSideSessionCreationWorkbenchContext 刷新后，未改过 Agent 的草稿跟随新主 Agent 保持默认复刻", async () => {
		const previewSpy = vi
			.spyOn(creationQueries, "previewTaskConversationSessionCreation")
			.mockResolvedValue({ ok: true, resolvedSettings: null });
		const codexTarget = target("codex");
		await act(async () => {
			openSideSessionCreationWorkbench(codexTarget);
			root.render(
				<TooltipProvider>
					<NonModalFloatingFormWindowHostProvider>
						<SideSessionCreationWorkbench />
					</NonModalFloatingFormWindowHostProvider>
				</TooltipProvider>,
			);
		});

		const agyUuid = "4a5195bb-824b-49ab-bd9b-bb67d0429d72";
		// 先为默认 Codex 选中一个显式模型，验证跨 Agent 交接后不会把旧 Agent 的模型覆盖发给新主 Agent
		const modelSelect = Array.from(document.body.querySelectorAll<HTMLSelectElement>("select")).find((select) =>
			Array.from(select.options).some((option) => option.value === "explicit-model"),
		);
		if (modelSelect) {
			await act(async () => {
				modelSelect.value = "explicit-model";
				modelSelect.dispatchEvent(new Event("change", { bubbles: true }));
			});
		}
		const agyMain: RuntimeTaskSessionSummary = {
			...codexTarget.mainSessionSummary,
			taskId: "task-conversation-session-agy-main",
			agentId: "antigravity",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "antigravity",
				nativeSessionId: agyUuid,
				transcriptPath: null,
				observedAt: 2,
			},
		};
		await act(async () => {
			refreshSideSessionCreationWorkbenchContext({
				workspaceId: codexTarget.workspaceId,
				task: codexTarget.task,
				mainSessionSummary: agyMain,
				taskSessions: {
					abcde: codexTarget.mainSessionSummary,
					[agyMain.taskId]: agyMain,
				},
				agentId: "antigravity",
			});
		});

		expect(document.body.textContent).toContain("复刻当前主会话");
		await click("预览启动设置");
		expect(previewSpy.mock.calls.at(-1)?.[1]).toMatchObject({
			agentId: "antigravity",
			contextSource: "current_main",
			contextSourceTaskConversationSessionId: "task-conversation-session-agy-main",
		});
		expect(previewSpy.mock.calls.at(-1)?.[1]?.terminalAgentModelOverrideSettings).toBeUndefined();
		await click("创建会话");
		expect(
			vi.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation).mock.calls.at(-1)?.[1],
		).toMatchObject({
			agentId: "antigravity",
			contextSource: "current_main",
			contextSourceTaskConversationSessionId: "task-conversation-session-agy-main",
		});
		expect(
			vi.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation).mock.calls.at(-1)?.[1]
				?.terminalAgentModelOverrideSettings,
		).toBeUndefined();
	});
	it("旧版 agy 复刻返回 failed 后释放表单，允许切换为全新上下文并以新幂等键重提", async () => {
		const agyBase = target("antigravity");
		const agyUuid = "4a5195bb-824b-49ab-bd9b-bb67d0429d72";
		const agyTarget: SideSessionCreationWorkbenchTarget = {
			...agyBase,
			mainSessionSummary: {
				...agyBase.mainSessionSummary,
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "antigravity",
					nativeSessionId: agyUuid,
					transcriptPath: null,
					observedAt: 1,
				},
			},
		};
		agyTarget.taskSessions = { abcde: agyTarget.mainSessionSummary };
		vi.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation).mockResolvedValueOnce({
			ok: true,
			creation: {
				requestId: "req-old-agy",
				taskId: "abcde",
				taskIncarnationCreatedAt: 1,
				taskConversationSessionId: "session-old-agy",
				creatorTaskConversationSessionId: "abcde",
				contextSourceTaskConversationSessionId: "abcde",
				createdAt: 1,
				status: "failed",
				notice:
					"当前安装的 Antigravity (agy) 不支持原生 ACP session/fork，无法复刻会话。请升级 agy 或改用全新上下文。",
				unchangedEvidenceProbeCount: 0,
				nextEvidenceProbeAt: null,
			},
			summary: null,
		});
		await open(agyTarget);
		await text("低版本回退测试");
		await click("创建会话");
		expect(document.querySelector("fieldset")?.disabled).toBe(false);
		expect(document.body.textContent).toContain("不支持原生 ACP session/fork");
		const firstAttempt = vi
			.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation)
			.mock.calls.at(-1)?.[1];

		await chooseFreshContext();
		await click("创建会话");
		const secondAttempt = vi
			.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation)
			.mock.calls.at(-1)?.[1];
		expect(secondAttempt?.contextSource).toBe("fresh");
		expect(secondAttempt?.contextSourceTaskConversationSessionId).toBeUndefined();
		expect(secondAttempt?.initialMessage).toBe("低版本回退测试");
		expect(secondAttempt?.idempotencyKey).not.toBe(firstAttempt?.idempotencyKey);
	});

	it("提交时自动收起，对非终态轮询直至 started 并等待会话出现在列表后才调用 onCreated 并关闭", async () => {
		vi.useFakeTimers();
		try {
			const onCreated = vi.fn();
			vi.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation).mockResolvedValueOnce(
				creationResult("reserved", "正在排队"),
			);
			const lookupSpy = vi
				.spyOn(creationQueries, "lookupTaskConversationSessionCreation")
				.mockResolvedValueOnce(creationResult("awaiting_startup_evidence", "正在核验启动证据"))
				.mockResolvedValueOnce(creationResult("started", null));

			const value = { ...target(), onCreated };
			await open(value);
			await text("轮询测试消息");
			await click("创建会话");

			const dialog = document.body.querySelector<HTMLElement>('[data-non-modal-floating-form-window=""]');
			expect(dialog?.getAttribute("data-collapsed")).toBe("true");
			expect(document.body.querySelector('[data-floating-form-submission-stage-label=""]')?.textContent).toContain(
				"排队启动",
			);
			expect(onCreated).not.toHaveBeenCalled();

			await act(async () => {
				await vi.advanceTimersByTimeAsync(450);
			});
			expect(lookupSpy).toHaveBeenCalledTimes(1);
			expect(document.body.querySelector('[data-floating-form-submission-stage-label=""]')?.textContent).toContain(
				"核验会话启动证据",
			);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(450);
			});
			expect(lookupSpy).toHaveBeenCalledTimes(2);
			// 此时后端已 started，但新会话尚未推送到当前任务的 taskSessions 列表，仍在 sync_session 阶段等待。
			expect(document.body.querySelector('[data-floating-form-submission-stage-label=""]')?.textContent).toContain(
				"同步会话列表",
			);
			expect(onCreated).not.toHaveBeenCalled();

			const createdSessionSummary: RuntimeTaskSessionSummary = {
				...value.mainSessionSummary,
				taskId: "session",
			};
			await act(async () => {
				refreshSideSessionCreationWorkbenchContext({
					workspaceId: value.workspaceId,
					task: value.task,
					mainSessionSummary: value.mainSessionSummary,
					taskSessions: {
						...value.taskSessions,
						session: createdSessionSummary,
					},
				});
			});

			expect(onCreated).toHaveBeenCalledWith("session");
			expect(document.body.querySelector('[role="dialog"]')).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it("后端已 started 但新会话在同步超时内未进入列表时，标红展开并保留窗口，不调用 onCreated", async () => {
		vi.useFakeTimers();
		try {
			const onCreated = vi.fn();
			vi.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation).mockResolvedValueOnce(
				creationResult("started", null),
			);

			const value = { ...target(), onCreated };
			await open(value);
			await text("列表同步超时测试");
			await click("创建会话");

			const dialog = () => document.body.querySelector<HTMLElement>('[data-non-modal-floating-form-window=""]');
			expect(dialog()?.getAttribute("data-collapsed")).toBe("true");
			expect(onCreated).not.toHaveBeenCalled();

			await act(async () => {
				await vi.advanceTimersByTimeAsync(5200);
			});

			expect(onCreated).not.toHaveBeenCalled();
			expect(dialog()).not.toBeNull();
			expect(dialog()?.getAttribute("data-collapsed")).toBe("false");
			expect(
				document.body
					.querySelector('[data-floating-form-submission-bar=""]')
					?.getAttribute("data-submission-status"),
			).toBe("failed");
			expect(document.body.textContent).toContain("尚未同步到当前会话列表");
		} finally {
			vi.useRealTimers();
		}
	});

	it("后端已 started 但用户已切走到其他任务时，识别为 left_task 立即正常关闭而不误报同步超时", async () => {
		vi.useFakeTimers();
		try {
			const onCreated = vi.fn();
			vi.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation).mockResolvedValueOnce(
				creationResult("started", null),
			);

			const value = { ...target(), onCreated };
			await open(value);
			await text("切走任务测试");
			await click("创建会话");

			const dialog = () => document.body.querySelector<HTMLElement>('[data-non-modal-floating-form-window=""]');
			expect(dialog()?.getAttribute("data-collapsed")).toBe("true");

			// 模拟用户切换到另一张卡，Sessions 面板按新任务刷新上下文。
			await act(async () => {
				refreshSideSessionCreationWorkbenchContext({
					workspaceId: value.workspaceId,
					task: { ...value.task, id: "other-task-9" },
					mainSessionSummary: { ...value.mainSessionSummary, taskId: "other-task-9" },
					taskSessions: {},
				});
			});

			expect(dialog()).toBeNull();
			expect(onCreated).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		["/tmp/source.jsonl", "当前 Agent 不支持复刻主会话。"],
		[null, "当前 Agent 不支持复刻主会话，请使用全新上下文。"],
	] as const)("Kimi Peer 保留复刻限制，并根据转录 %s 提示可用选项", async (transcriptPath, reason) => {
		const value = target("kimi");
		value.mainSessionSummary.agentNativeConversationSessionIdentity = {
			sourceAgentId: "kimi",
			nativeSessionId: "source-native",
			transcriptPath,
			observedAt: 1,
		};
		await open(value);
		expect(document.body.textContent).toContain(reason);
		expect(document.body.textContent?.includes("首条消息不会附加上下文正文")).toBe(Boolean(transcriptPath));
		expect(document.body.textContent?.includes("留空时，部分 Agent 也可能主动读取")).toBe(Boolean(transcriptPath));
		if (transcriptPath) {
			vi.spyOn(imageUtils, "fileToTaskImage").mockResolvedValue({
				id: "img1",
				data: "abc",
				mimeType: "image/png",
				name: "peer-reference.png",
			});
			const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
			await act(async () => {
				const file = new File(["png"], "peer-reference.png", { type: "image/png" });
				Object.defineProperty(input, "files", { configurable: true, value: [file] });
				input.dispatchEvent(new Event("change", { bubbles: true }));
			});
			expect(document.body.textContent).toContain("peer-reference.png");
			expect(document.body.textContent).not.toContain("留空时");
		}
	});

	it("Claude 主会话切换到 Codex Peer 时提示独立文件，预览和提交保留来源与手写原文", async () => {
		const preview = vi
			.spyOn(creationQueries, "previewTaskConversationSessionCreation")
			.mockResolvedValue({ ok: true, resolvedSettings: null });
		const value = target("claude");
		value.mainSessionSummary.agentNativeConversationSessionIdentity = {
			sourceAgentId: "claude",
			nativeSessionId: "11111111-2222-4333-8444-555555555555",
			transcriptPath: "/tmp/source.jsonl",
			observedAt: 1,
		};
		await open(value);
		const hint = "首条消息不会附加上下文正文";
		expect(document.body.textContent).toContain("会话上下文：复刻当前主会话");
		expect(document.body.textContent).not.toContain(hint);
		await text("base branch sync");
		await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label$="Codex"]')?.click());
		const note = document.querySelector("[data-agent-prompt-composer] + p");
		expect(note?.textContent).toContain(hint);
		expect(note?.textContent).not.toContain("留空时");
		expect(note?.closest("[hidden]")).toBeNull();
		expect(document.body.textContent).toContain("所选 Agent 与主会话不同，无法复刻主会话。");
		expect(document.body.textContent).not.toContain("请使用全新上下文");
		await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label^="Claude Code"]')?.click());
		expect(document.body.textContent).toContain("会话上下文：复刻当前主会话");
		expect(document.body.textContent).not.toContain(hint);
		await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label$="Codex"]')?.click());
		const expected = {
			sessionRole: "task_collaborator",
			agentId: "codex",
			contextSource: "extracted_from_main",
			contextSourceTaskConversationSessionId: "abcde",
			initialMessage: "base branch sync",
		};
		await click("预览启动设置");
		expect(preview.mock.calls.at(-1)?.[1]).toMatchObject(expected);
		await click("创建会话");
		expect(
			vi.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation).mock.calls.at(-1)?.[1],
		).toMatchObject(expected);

		const settings = Array.from(document.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("会话上下文"),
		);
		await act(async () => settings?.click());
		const select = document
			.querySelector<HTMLOptionElement>('option[value="extracted_from_main"]')
			?.closest("select");
		if (!select) throw new Error("缺少会话上下文选择器");
		expect(select.value).toBe("extracted_from_main");
		await act(async () => {
			select.value = "fresh";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(document.body.textContent).not.toContain(hint);
	});

	it("跨 Agent 创建侧会话且主会话已有可读转录时，默认选中 extracted_from_main 并携带来源会话 ID 提交", async () => {
		const submitSpy = vi.mocked(creationQueries.submitOrRecoverTaskConversationSessionCreation);
		submitSpy.mockResolvedValueOnce(creationResult("started", null));

		const base = target();
		const crossAgentTarget = {
			...base,
			agentId: "antigravity" as const,
			mainSessionSummary: {
				...base.mainSessionSummary,
				agentId: "antigravity" as const,
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "antigravity",
					nativeSessionId: "11111111-2222-4333-8444-555555555555",
					transcriptPath: "/tmp/transcript_full.jsonl",
					observedAt: 1000,
				},
			},
		};
		await open(crossAgentTarget);
		const roleSelect = Array.from(document.body.querySelectorAll("select")).find((select) =>
			Array.from(select.options).some((option) => option.value === "by_the_way"),
		);
		expect(roleSelect).toBeDefined();
		await act(async () => {
			if (roleSelect) {
				roleSelect.value = "by_the_way";
				roleSelect.dispatchEvent(new Event("change", { bubbles: true }));
			}
		});
		await text("帮我查一下主会话上下文");
		await click("创建会话");

		const submitted = submitSpy.mock.calls.at(-1)?.[1];
		expect(submitted?.sessionRole).toBe("by_the_way");
		expect(submitted?.contextSource).toBe("extracted_from_main");
		expect(submitted?.contextSourceTaskConversationSessionId).toBe(crossAgentTarget.mainSessionSummary.taskId);
	});
});
