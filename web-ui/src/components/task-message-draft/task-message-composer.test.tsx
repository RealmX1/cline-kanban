import type { TaskMessageDraftKey } from "@runtime-contract";
import { act, type ReactElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrossProjectRecentlyActiveTaskSwitcherHostContextValue } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { TaskMessageComposer } from "@/components/task-message-draft/task-message-composer";
import { TaskMessageDraftBadge } from "@/components/task-message-draft/task-message-draft-badge";
import { TaskMessageRecoveryMenu } from "@/components/task-message-draft/task-message-recovery-menu";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { TaskMessageDraftTarget } from "@/hooks/use-task-message-draft";
import { taskMessageDraftDelivery } from "@/state/task-message-draft-delivery";
import { taskMessageDraftSession } from "@/state/task-message-draft-session";
import type * as PlatformModule from "@/utils/platform";
import * as recording from "@/voice/record";

const platform = vi.hoisted(() => ({ mac: null as boolean | null }));
vi.mock("@/utils/platform", async (importOriginal) => {
	const actual = (await importOriginal()) as typeof PlatformModule;
	return {
		...actual,
		get isMacPlatform() {
			return platform.mac ?? actual.isMacPlatform;
		},
	};
});

// 组件接的是全站共用的草稿实例；每个用例用新的任务 ID，互不影响。没有启动同步，所以不发网络请求。
let ordinal = 0;
const createTarget = (overrides: Partial<TaskMessageDraftTarget> = {}): TaskMessageDraftTarget => {
	const taskId = `composer-${++ordinal}`;
	return {
		workspaceId: "ws",
		taskId,
		taskCreatedAtEpochMs: ordinal,
		conversationSessionId: taskId,
		taskTitle: `任务 ${ordinal}`,
		...overrides,
	};
};
const textOf = (key: TaskMessageDraftKey) => taskMessageDraftSession.getView(key).text;

describe("任务页长消息输入栏", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
	});
	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
		platform.mac = null;
		vi.restoreAllMocks();
	});

	const render = async (element: ReactElement) =>
		await act(async () => root.render(<TooltipProvider>{element}</TooltipProvider>));
	const findButton = (label: string) =>
		[...document.querySelectorAll("button")].find(
			(button) => button.textContent === label || button.getAttribute("aria-label") === label,
		);
	const textarea = () => container.querySelector("textarea");
	const expand = async () =>
		await act(async () => container.querySelector<HTMLButtonElement>("button[aria-expanded=false]")?.click());
	const type = async (text: string) =>
		await act(async () => {
			const element = textarea();
			if (!element) throw new Error("输入栏没有展开");
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(element, text);
			element.dispatchEvent(new Event("input", { bubbles: true }));
		});
	const press = async (init: KeyboardEventInit) => {
		const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
		await act(async () => textarea()?.dispatchEvent(event));
		return event;
	};

	it("浮层每次进卡展开但不抢焦点，收起保留草稿，点击恢复才聚焦", async () => {
		const target = createTarget();
		function Overlay() {
			const [isExpanded, onExpandedChange] = useState(true);
			return (
				<TaskMessageComposer
					target={target}
					isAgentTurnRunning
					terminalOverlay={{ isExpanded, onExpandedChange }}
				/>
			);
		}
		await render(<Overlay key="first" />);
		expect(textarea()).not.toBeNull();
		expect(document.activeElement).not.toBe(textarea());
		await type("写到一半");
		await act(async () => findButton("收起输入栏")?.click());
		expect(textarea()).toBeNull();
		await render(<Overlay key="first" />);
		expect(textarea()).toBeNull();
		await expand();
		expect(document.activeElement).toBe(textarea());
		expect(textarea()?.value).toBe("写到一半");
		await press({ key: "Escape", isComposing: true });
		expect(textarea()).not.toBeNull();
		await press({ key: "Escape" });
		expect(textarea()).toBeNull();
		await render(<Overlay key="second" />);
		expect(textarea()?.value).toBe("写到一半");
		const send = vi.spyOn(taskMessageDraftDelivery, "send").mockReturnValue(true);
		await act(async () => findButton("本轮结束后发")?.click());
		expect(send).toHaveBeenCalledExactlyOnceWith(expect.anything(), "after_agent_turn");
	});

	it.each([true, false])(
		"仅终端浮层响应录音快捷键，组字、长按和多余修饰键不会开录（Mac %s）",
		async (isMacPlatform) => {
			platform.mac = isMacPlatform;
			const target = createTarget();
			const chord = { key: "m", code: "KeyM", ctrlKey: true, altKey: true };
			const stop = vi.fn();
			const start = vi.spyOn(recording, "startRecording").mockReturnValue(stop);
			await render(<TaskMessageComposer target={target} isAgentTurnRunning={false} />);
			await expand();
			expect((await press(chord)).defaultPrevented).toBe(false);
			await render(
				<TaskMessageComposer
					target={target}
					isAgentTurnRunning={false}
					terminalOverlay={{ isExpanded: true, onExpandedChange: vi.fn(), voiceShortcutEnabled: false }}
				/>,
			);
			expect((await press(chord)).defaultPrevented).toBe(false);
			expect(findButton("开始录音")?.hasAttribute("aria-keyshortcuts")).toBe(false);
			await render(
				<TaskMessageComposer
					target={target}
					isAgentTurnRunning={false}
					terminalOverlay={{ isExpanded: true, onExpandedChange: vi.fn() }}
				/>,
			);
			for (const extra of [
				{ isComposing: true },
				{ shiftKey: true },
				{ metaKey: true },
				{ key: "n" },
				{ altKey: false },
			]) {
				expect((await press({ ...chord, ...extra })).defaultPrevented).toBe(false);
			}
			const altGr = new KeyboardEvent("keydown", { ...chord, bubbles: true, cancelable: true });
			vi.spyOn(altGr, "getModifierState").mockImplementation((key) => key === "AltGraph");
			if (!isMacPlatform) {
				await act(async () => textarea()!.dispatchEvent(altGr));
				expect(altGr.defaultPrevented).toBe(false);
			}
			expect((await press({ ...chord, repeat: true })).defaultPrevented).toBe(true);
			expect(start).not.toHaveBeenCalled();
			if (!isMacPlatform) expect((await press({ ...chord, key: "," })).defaultPrevented).toBe(false);
			expect((await press({ ...chord, key: isMacPlatform ? "µ" : "m" })).defaultPrevented).toBe(true);
			expect(start).toHaveBeenCalledTimes(1);
			expect(findButton("取消录音")).toBeDefined();
			await press({ ...chord, repeat: true });
			expect(stop).not.toHaveBeenCalled();
			await press(chord);
			expect(stop).toHaveBeenCalledTimes(1);
		},
	);

	it("拖动结束时面板隐藏、反向取整或没有移动均保留放大前的高度", async () => {
		await render(
			<TaskMessageComposer
				target={createTarget()}
				isAgentTurnRunning
				terminalOverlay={{ isExpanded: true, onExpandedChange: vi.fn() }}
			/>,
		);
		const handle = container.querySelector<HTMLElement>('[role="separator"]')!;
		const row = textarea()!.parentElement!.parentElement!;
		let height = 96;
		vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 320, height));
		const drag = async (delta: number, endHeight: number) => {
			await act(async () => {
				handle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientY: 200 }));
			});
			height = endHeight;
			await act(async () => {
				window.dispatchEvent(new MouseEvent("mouseup", { clientY: 200 - delta }));
			});
		};
		await drag(16, 112);
		expect(handle.getAttribute("aria-valuenow")).toBe("112");
		await act(async () => findButton("放大输入区")!.click());
		for (const [delta, endHeight] of [
			[8, 0],
			[8, 199],
			[0, 201],
		] as const) {
			height = 200;
			await drag(delta, endHeight);
			expect(findButton("缩小输入区")).toBeDefined();
		}
		await act(async () => findButton("缩小输入区")!.click());
		expect(handle.getAttribute("aria-valuenow")).toBe("112");
		await act(async () => {
			handle.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Home" }));
		});
	});

	it("行内入口默认收起；写过的内容收起后仍能看到；Esc 只收起输入栏", async () => {
		const target = createTarget();
		await render(<TaskMessageComposer target={target} isAgentTurnRunning={false} />);
		expect(textarea()).toBeNull();
		await expand();
		await type("写到一半");
		expect(textOf(target)).toBe("写到一半");
		// 详情页用 defaultPrevented 判断 Esc 已被处理，否则会连任务页一起关掉。
		expect((await press({ key: "Escape" })).defaultPrevented).toBe(true);
		expect(textarea()).toBeNull();
		expect(container.textContent).toContain("写到一半");
	});

	it("Enter 换行，Ctrl/⌘+Enter 发送；输入法组字时不发送", async () => {
		const send = vi.spyOn(taskMessageDraftDelivery, "send").mockReturnValue(true);
		const target = createTarget();
		await render(<TaskMessageComposer target={target} isAgentTurnRunning={false} />);
		await expand();
		await type("正文");
		expect((await press({ key: "Enter" })).defaultPrevented).toBe(false);
		await press({ key: "Enter", ctrlKey: true, isComposing: true });
		expect(send).not.toHaveBeenCalled();
		await press({ key: "Enter", ctrlKey: true });
		expect(send).toHaveBeenCalledExactlyOnceWith(
			{
				workspaceId: target.workspaceId,
				taskId: target.taskId,
				taskCreatedAtEpochMs: target.taskCreatedAtEpochMs,
				conversationSessionId: target.conversationSessionId,
			},
			"immediate",
		);
	});

	it("「本轮结束后发」只在 agent 回合进行中出现", async () => {
		const send = vi.spyOn(taskMessageDraftDelivery, "send").mockReturnValue(true);
		const target = createTarget();
		await render(<TaskMessageComposer target={target} isAgentTurnRunning={false} />);
		await expand();
		await type("正文");
		expect(findButton("本轮结束后发")).toBeUndefined();
		await render(<TaskMessageComposer target={target} isAgentTurnRunning />);
		await act(async () => findButton("本轮结束后发")?.click());
		expect(send).toHaveBeenCalledExactlyOnceWith(expect.anything(), "after_agent_turn");
	});

	it("不能发送时说明原因，仍可继续写", async () => {
		const send = vi.spyOn(taskMessageDraftDelivery, "send").mockReturnValue(true);
		const target = createTarget();
		await render(<TaskMessageComposer target={target} isAgentTurnRunning={false} sendBlockedReason="任务还没开始" />);
		await expand();
		await type("先写着");
		expect(textOf(target)).toBe("先写着");
		expect(container.textContent).toContain("任务还没开始");
		expect(findButton("发送")?.disabled).toBe(true);
		await press({ key: "Enter", ctrlKey: true });
		expect(send).not.toHaveBeenCalled();
	});

	it("不能发送的任务上，结果未知的消息不能重发，仍可确认已收到", async () => {
		const target = createTarget();
		taskMessageDraftSession.setText(target, target.taskTitle, "不知道送到没有");
		const message = taskMessageDraftSession.beginDelivery(target, "immediate", "unknown-1");
		taskMessageDraftSession.updateOutgoingMessage(target, message?.deliveryRequestId ?? "", {
			phase: "outcome_unknown",
		});
		await render(<TaskMessageComposer target={target} isAgentTurnRunning={false} sendBlockedReason="任务已结案" />);
		expect(findButton("没收到，重新发")?.disabled).toBe(true);
		await act(async () => findButton("会话里已有，清除")?.click());
		expect(taskMessageDraftSession.getView(target).outgoingMessages).toEqual([]);
	});

	it("确定没送达、暂时放不回输入框的消息：说明没有送达，腾出空间后可以放回", async () => {
		const target = createTarget();
		taskMessageDraftSession.setText(target, target.taskTitle, "甲".repeat(499_990));
		taskMessageDraftSession.beginDelivery(target, "immediate", "returned-1");
		taskMessageDraftSession.setText(target, target.taskTitle, "又写了一段占着位置的内容");
		taskMessageDraftSession.returnToEditor(target, "returned-1", "任务已结案");
		await render(<TaskMessageComposer target={target} isAgentTurnRunning={false} />);
		expect(container.textContent).toContain("没有送达");
		expect(container.textContent).not.toContain("不确定是否送达");
		expect(findButton("会话里已有，清除")).toBeUndefined();
		expect(findButton("放回输入框")?.disabled).toBe(true);
		await act(async () => taskMessageDraftSession.setText(target, target.taskTitle, ""));
		await act(async () => findButton("放回输入框")?.click());
		expect(textOf(target)).toHaveLength(499_990);
	});

	it("撤回没能确认时如实说明，消息留着继续核对", async () => {
		vi.spyOn(taskMessageDraftDelivery, "cancel").mockResolvedValue("unconfirmed");
		const target = createTarget();
		taskMessageDraftSession.setText(target, target.taskTitle, "想撤回");
		taskMessageDraftSession.beginDelivery(target, "after_agent_turn", "cancel-1");
		taskMessageDraftSession.updateOutgoingMessage(target, "cancel-1", { phase: "accepted" });
		await render(<TaskMessageComposer target={target} isAgentTurnRunning={false} />);
		await act(async () => findButton("撤回")?.click());
		expect(container.textContent).toContain("没能确认撤回");
		expect(container.textContent).toContain("想撤回");
	});

	it("排队消息有进度说明时，不再另写一个「本轮结束后发」", async () => {
		const target = createTarget();
		taskMessageDraftSession.setText(target, target.taskTitle, "排着队");
		taskMessageDraftSession.beginDelivery(target, "after_agent_turn", "waiting-1");
		taskMessageDraftSession.updateOutgoingMessage(target, "waiting-1", { phase: "accepted" });
		await render(<TaskMessageComposer target={target} isAgentTurnRunning={false} />);
		expect(container.textContent).toContain("已排队，本轮结束后发");
		vi.spyOn(taskMessageDraftDelivery, "getProgressDescription").mockReturnValue("等 agent 再完成一轮后发送");
		await render(<TaskMessageComposer target={target} isAgentTurnRunning={false} />);
		expect(container.textContent).toContain("等 agent 再完成一轮后发送");
		expect(container.textContent).not.toContain("本轮结束后发");
	});

	it("已结案的任务只有留着没发的内容时才显示", async () => {
		const target = createTarget();
		const element = <TaskMessageComposer target={target} isAgentTurnRunning={false} isShownOnlyWithUnsentContent />;
		await render(element);
		expect(container.querySelector("[data-testid=task-message-composer]")).toBeNull();
		await act(async () => taskMessageDraftSession.setText(target, target.taskTitle, "结案前没发出去的话"));
		expect(container.textContent).toContain("结案前没发出去的话");
	});

	it("换到另一张卡，看不到上一张卡的草稿", async () => {
		const first = createTarget();
		const second = createTarget();
		await render(<TaskMessageComposer key={first.taskId} target={first} isAgentTurnRunning={false} />);
		await expand();
		await type("只属于第一张卡");
		await render(<TaskMessageComposer key={second.taskId} target={second} isAgentTurnRunning={false} />);
		expect(container.textContent).not.toContain("只属于第一张卡");
		await expand();
		expect(textarea()?.value).toBe("");
		expect(textOf(first)).toBe("只属于第一张卡");
	});

	it("有草稿的卡带标记；同一任务 ID 重建的卡不继承", async () => {
		const target = createTarget();
		const badges = (
			<>
				<TaskMessageDraftBadge
					workspaceId={target.workspaceId}
					taskId={target.taskId}
					taskCreatedAtEpochMs={target.taskCreatedAtEpochMs}
				/>
				<TaskMessageDraftBadge workspaceId={target.workspaceId} taskId={target.taskId} taskCreatedAtEpochMs={-1} />
			</>
		);
		await render(badges);
		expect(container.querySelector("[data-task-message-draft-indicator]")).toBeNull();
		await act(async () => taskMessageDraftSession.setText(target, target.taskTitle, "没发的话"));
		expect(
			container.querySelector('[data-task-message-draft-indicator="unsent_text"]')?.getAttribute("aria-label"),
		).toBe("草稿");
	});

	it("找回菜单列出没发的草稿和刚建的任务，点一行打开那张卡", async () => {
		const draftTarget = createTarget({ workspaceId: "ws-other", taskTitle: "旧标题" });
		const createdTarget = createTarget({ taskTitle: "刚建的任务" });
		taskMessageDraftSession.setText(draftTarget, draftTarget.taskTitle, "找回我");
		taskMessageDraftSession.recordTaskCreated(createdTarget, createdTarget.taskTitle);
		const onOpenTaskInProject = vi.fn();
		await render(
			<TaskMessageRecoveryMenu
				host={
					{
						projects: [
							{
								id: "ws-other",
								name: "另一个项目",
								crossProjectTaskSwitcherEntries: [
									{
										taskId: draftTarget.taskId,
										createdAt: draftTarget.taskCreatedAtEpochMs,
										title: "改过的标题",
									},
								],
							},
						],
						onOpenTaskInProject,
					} as unknown as CrossProjectRecentlyActiveTaskSwitcherHostContextValue
				}
			/>,
		);
		await act(async () =>
			document.querySelector<HTMLElement>("[data-testid=task-message-recovery-menu-trigger]")?.click(),
		);
		const rows = [
			...document.querySelectorAll<HTMLButtonElement>("[data-testid=task-message-recovery-menu] section button"),
		];
		expect(rows.some((row) => row.textContent?.includes("刚建的任务"))).toBe(true);
		const draftRow = rows.find((row) => row.textContent?.includes("找回我"));
		expect(draftRow?.textContent).toContain("改过的标题");
		expect(draftRow?.textContent).toContain("另一个项目");
		await act(async () => draftRow?.click());
		expect(onOpenTaskInProject).toHaveBeenCalledExactlyOnceWith(
			"ws-other",
			draftTarget.taskId,
			draftTarget.taskCreatedAtEpochMs,
		);
	});
});
