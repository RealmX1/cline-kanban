import { act, type ReactNode, useState } from "react";
import { createRoot as createReactRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { VERIFICATION_ANCHOR_ATTR } from "@/components/post-deploy-verification/verification-anchor-registry";
import { TooltipProvider } from "@/components/ui/tooltip";
import type {
	FocusViewDesktopPanelArrangementPreference,
	TaskWorkbenchModule,
} from "@/resize/focus-view-desktop-panel-arrangement";
import { TaskWorkbench } from "./task-workbench";

function createRoot(container: HTMLElement) {
	const root = createReactRoot(container);
	return {
		render: (children: ReactNode) => root.render(<TooltipProvider>{children}</TooltipProvider>),
		unmount: () => root.unmount(),
	};
}

it("默认展示 Relations 与独立 Queue；模块换格、隐藏再显示和布局切换保留同一输入节点及草稿", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	localStorage.clear();
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	function Harness() {
		const [arrangement, setArrangement] =
			useState<FocusViewDesktopPanelArrangementPreference>("agent_above_workbench_below");
		return (
			<TaskWorkbench<TaskWorkbenchModule>
				isBelowAgent={arrangement === "agent_above_workbench_below"}
				arrangementPreference={arrangement}
				onArrangementPreferenceChange={setArrangement}
				slotRatio={0.5}
				onSlotRatioChange={() => {}}
				moduleSelectionRequest={{ slot: 1, module: "cross_task_relations", requestKey: 1, persistSelection: false }}
				queueNotice={<span>2 Queue</span>}
				queueVerificationAnchorKey="queued-prompt-queue-tab:task-1"
				modules={{
					cross_task_relations: <input aria-label="关系草稿" defaultValue="未发送内容" />,
					prompt_queue: <span>队列内容</span>,
					task_sessions: <span>会话内容</span>,
					task_progress: <span>任务进度内容</span>,
					prompt_tools: <span>提示词内容</span>,
					task_files: <span>文件内容</span>,
					file_exchange: null,
					exploration_map: <span>地图内容</span>,
					task_visualizations: <span>可视化内容</span>,
				}}
			/>
		);
	}
	try {
		await act(async () => root.render(<Harness />));
		// 默认格位为 Relations（格位 1）和 Queue（格位 2）。
		expect(
			container.querySelector('[data-task-workbench-module="cross_task_relations"]')?.hasAttribute("hidden"),
		).toBe(false);
		expect(container.querySelector('[data-task-workbench-module="prompt_queue"]')?.hasAttribute("hidden")).toBe(
			false,
		);
		expect(container.querySelector('[data-task-workbench-module="task_sessions"]')?.hasAttribute("hidden")).toBe(
			true,
		);
		// Queue 已在默认格位可见：格位 1 不重复渲染 queueNotice，重启提醒锚点唯一落在 Queue 格位选择器上。
		expect(container.querySelector('[aria-label="打开任务消息队列"]')).toBeNull();
		const queueAnchorsWhenVisible = container.querySelectorAll(
			`[${VERIFICATION_ANCHOR_ATTR}="queued-prompt-queue-tab:task-1"]`,
		);
		expect(queueAnchorsWhenVisible).toHaveLength(1);
		expect(
			container.querySelector('[data-task-workbench-module="prompt_queue"]')?.contains(queueAnchorsWhenVisible[0]!),
		).toBe(true);

		const input = container.querySelector("input")!;
		const select = async (label: string, value: string) => {
			if (label === "任务专注视图布局") {
				await act(async () =>
					container
						.querySelector<HTMLButtonElement>('[aria-label="工作台布局"]')!
						.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 })),
				);
				const options = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
				expect(options.map((option) => option.textContent)).toEqual(["自动", "左右", "上下"]);
				await act(async () => options[1]!.click());
				return;
			}
			return act(async () => {
				const element = document.querySelector<HTMLSelectElement>(`[aria-label="${label}"]`)!;
				element.value = value;
				element.dispatchEvent(new Event("change", { bubbles: true }));
			});
		};
		expect(container.querySelector<HTMLSelectElement>('[aria-label="工作台格位 1"]')?.value).toBe(
			"cross_task_relations",
		);
		await select("工作台格位 1", "prompt_queue");
		expect(
			container.querySelector('[data-task-workbench-module="cross_task_relations"]')?.getAttribute("style"),
		).toContain("second");
		await select("工作台格位 2", "task_progress");
		expect(container.querySelector('[data-task-workbench-module="task_progress"]')?.hasAttribute("hidden")).toBe(
			false,
		);
		await select("工作台格位 2", "task_sessions");
		expect(
			container.querySelector('[data-task-workbench-module="cross_task_relations"]')?.hasAttribute("hidden"),
		).toBe(true);
		await select("工作台格位 1", "prompt_tools");
		// 两个格位都切离 Queue 后，格位 1 显示 queueNotice 并唯一承接重启提醒锚点，点击可切回独立 Queue。
		const queueNoticeButton = container.querySelector<HTMLButtonElement>('[aria-label="打开任务消息队列"]');
		expect(queueNoticeButton).not.toBeNull();
		expect(container.querySelectorAll(`[${VERIFICATION_ANCHOR_ATTR}="queued-prompt-queue-tab:task-1"]`)).toHaveLength(
			1,
		);
		expect(queueNoticeButton?.getAttribute(VERIFICATION_ANCHOR_ATTR)).toBe("queued-prompt-queue-tab:task-1");
		await act(async () => queueNoticeButton!.click());
		expect(container.querySelector('[data-task-workbench-module="prompt_queue"]')?.hasAttribute("hidden")).toBe(
			false,
		);
		expect(container.querySelector('[aria-label="打开任务消息队列"]')).toBeNull();

		await select("工作台格位 2", "cross_task_relations");
		await select("任务专注视图布局", "agent_left_workbench_right");
		expect(container.querySelector("input")).toBe(input);
		expect(input.value).toBe("未发送内容");
		expect(localStorage.getItem("kanban.task-workbench-module-slots.v2")).toContain("cross_task_relations");
	} finally {
		act(() => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});

it("区域选择进入内容标题行，布局变化保留模块和 iframe 身份", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	localStorage.clear();
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	const renderWorkbench = (isMobile: boolean) => (
		<TaskWorkbench<TaskWorkbenchModule>
			isBelowAgent={!isMobile}
			arrangementPreference="automatic"
			onArrangementPreferenceChange={() => {}}
			slotRatio={0.5}
			onSlotRatioChange={() => {}}
			mobileModuleLayout={
				isMobile
					? { visibleModules: ["cross_task_relations"], heightFillingModule: "cross_task_relations" }
					: undefined
			}
			firstModuleHeaderEndActions={<button type="button" aria-label="隐藏任务工作台" />}
			modules={{
				task_progress: null,
				cross_task_relations: (headerNavigationContent, headerEndActions) => (
					<>
						<header>
							{headerNavigationContent}
							<button type="button">添加关系</button>
							{headerEndActions}
						</header>
						<input defaultValue="草稿" />
						<iframe title="持续预览" />
					</>
				),
				prompt_queue: null,
				task_sessions: null,
				exploration_map: null,
				prompt_tools: null,
				task_visualizations: () => null,
				task_files: null,
				file_exchange: null,
			}}
		/>
	);
	try {
		await act(async () => root.render(renderWorkbench(false)));
		const module = container.querySelector('[data-task-workbench-module="cross_task_relations"]')!;
		expect(module.querySelectorAll("header")).toHaveLength(1);
		expect(module.querySelector('header [aria-label="工作台格位 1"]')).not.toBeNull();
		expect(
			module.querySelector("header")?.lastElementChild?.querySelector("button")?.getAttribute("aria-label"),
		).toBe("隐藏任务工作台");
		const input = module.querySelector("input");
		const frame = module.querySelector("iframe");
		await act(async () => root.render(renderWorkbench(true)));
		expect(container.querySelector('[aria-label="隐藏任务工作台"]')).toBeNull();
		await act(async () => root.render(renderWorkbench(false)));
		expect(module.querySelector("input")).toBe(input);
		expect(module.querySelector("iframe")).toBe(frame);
		await act(async () => {
			const selector = module.querySelector<HTMLSelectElement>('[aria-label="工作台格位 1"]')!;
			selector.value = "task_visualizations";
			selector.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(container.querySelector('[data-task-workbench-module="task_visualizations"] select')).not.toBeNull();
		expect(
			container.querySelector('[data-task-workbench-module="task_visualizations"] [aria-label="隐藏任务工作台"]'),
		).not.toBeNull();
		expect(module.querySelector('[aria-label="隐藏任务工作台"]')).toBeNull();
	} finally {
		act(() => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});
