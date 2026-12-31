import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TopBar } from "@/components/top-bar";
import { TooltipProvider } from "@/components/ui/tooltip";

const { mockUseIsMobile } = vi.hoisted(() => ({ mockUseIsMobile: vi.fn(() => false) }));

// 默认必须是 desktop（false），否则本文件其余用例会跟着切到 mobile 形态。
vi.mock("@/hooks/use-is-mobile", () => ({
	useIsMobile: () => mockUseIsMobile(),
}));

function findButtonByText(container: HTMLElement, text: string): HTMLButtonElement | null {
	return (Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === text) ??
		null) as HTMLButtonElement | null;
}

function setInputValue(input: HTMLInputElement, value: string): void {
	const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
	descriptor?.set?.call(input, value);
	input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("TopBar script shortcut onboarding", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		mockUseIsMobile.mockReturnValue(false);
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("没有命令时明确显示添加入口，保存快捷命令及可选用途", async () => {
		const onCreateFirstShortcut = vi.fn(async () => ({ ok: true }));
		const onRunShortcut = vi.fn();

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TopBar
						openTargetOptions={[]}
						selectedOpenTargetId="vscode"
						onSelectOpenTarget={() => {}}
						onOpenWorkspace={() => {}}
						canOpenWorkspace={false}
						isOpeningWorkspace={false}
						shortcuts={[]}
						onRunShortcut={onRunShortcut}
						onCreateFirstShortcut={onCreateFirstShortcut}
					/>
				</TooltipProvider>,
			);
		});

		const runButton = findButtonByText(container, "添加快捷命令");
		expect(runButton).toBeInstanceOf(HTMLButtonElement);

		await act(async () => {
			runButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			runButton?.click();
		});

		expect(document.body.textContent).toContain("Set up your first script shortcut");

		const commandInput = Array.from(document.body.querySelectorAll("input")).find(
			(input) => input.placeholder === "npm run dev",
		) as HTMLInputElement | undefined;
		expect(commandInput).toBeDefined();
		expect(commandInput?.value).toBe("");

		const saveButton = findButtonByText(document.body, "Save");
		expect(saveButton).toBeInstanceOf(HTMLButtonElement);
		expect(saveButton?.disabled).toBe(true);

		await act(async () => {
			if (!commandInput) {
				return;
			}
			setInputValue(commandInput, "pnpm dev");
			const description = document.querySelector<HTMLInputElement>('input[aria-label="快捷命令用途"]');
			if (!description) throw new Error("缺少快捷命令用途输入框");
			setInputValue(description, "  预览前端  ");
		});
		expect(saveButton?.disabled).toBe(false);

		await act(async () => {
			saveButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			saveButton?.click();
		});

		expect(onCreateFirstShortcut).toHaveBeenCalledWith({
			label: "Run",
			command: "pnpm dev",
			description: "预览前端",
			icon: "play",
		});
		expect(onRunShortcut).not.toHaveBeenCalled();
	});

	it("聚焦与展开菜单都能查看用途、实际命令、目标及中断风险，选择不会执行", async () => {
		const run = vi.fn();
		const select = vi.fn();
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TopBar
						openTargetOptions={[]}
						selectedOpenTargetId="vscode"
						onSelectOpenTarget={() => {}}
						onOpenWorkspace={() => {}}
						canOpenWorkspace={false}
						isOpeningWorkspace={false}
						selectedTaskId="task-1"
						isTerminalOpen
						shortcuts={[
							{ label: "Run", command: "npm start", description: "本地预览" },
							{ label: "Dev", command: "node dev.mjs" },
						]}
						onRunShortcut={run}
						onSelectShortcutLabel={select}
					/>
				</TooltipProvider>,
			);
		});
		await act(async () => findButtonByText(container, "Run")?.focus());
		const tooltip = document.querySelector('[role="tooltip"]');
		for (const text of ["本地预览", "npm start", "任务 task-1 的底部终端", "Ctrl+C"]) {
			expect(tooltip?.textContent).toContain(text);
		}
		await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="选择快捷命令"]')?.click());
		const menu = document.querySelector('[aria-label="项目快捷命令"]');
		for (const text of ["本地预览", "npm start", "任务 task-1 的底部终端", "Ctrl+C", "node dev.mjs"]) {
			expect(menu?.textContent).toContain(text);
		}
		await act(async () => menu?.querySelector<HTMLButtonElement>('button[aria-pressed="false"]')?.click());
		expect(select).toHaveBeenCalledWith("Dev");
		expect(run).not.toHaveBeenCalled();
	});

	it.each([true, false])("执行中的快捷命令仍可聚焦查看详情且不能重复触发，手机模式 %s", async (mobile) => {
		mockUseIsMobile.mockReturnValue(mobile);
		const run = vi.fn();
		await act(async () =>
			root.render(
				<TooltipProvider>
					<TopBar
						openTargetOptions={[]}
						selectedOpenTargetId="vscode"
						onSelectOpenTarget={() => {}}
						onOpenWorkspace={() => {}}
						canOpenWorkspace={false}
						isOpeningWorkspace={false}
						shortcuts={[{ label: "Run", command: "npm start" }]}
						runningShortcutStage="等待提示符"
						onRunShortcut={run}
					/>
				</TooltipProvider>,
			),
		);
		const trigger = findButtonByText(container, "等待提示符…");
		await act(async () => trigger?.focus());
		expect(document.activeElement).toBe(trigger);
		const tooltip = document.querySelector('[role="tooltip"]');
		expect(tooltip?.textContent).toContain("等待提示符");
		expect(tooltip?.textContent).toContain("npm start");
		await act(async () => trigger?.click());
		expect(run).not.toHaveBeenCalled();
	});

	it("opens settings when the runtime hint is clicked", async () => {
		const onOpenSettings = vi.fn();

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TopBar
						openTargetOptions={[]}
						selectedOpenTargetId="vscode"
						onSelectOpenTarget={() => {}}
						onOpenWorkspace={() => {}}
						canOpenWorkspace={false}
						isOpeningWorkspace={false}
						runtimeHint="No agent configured"
						onOpenSettings={onOpenSettings}
					/>
				</TooltipProvider>,
			);
		});

		const runtimeHintButton = findButtonByText(container, "No agent configured");
		expect(runtimeHintButton).toBeInstanceOf(HTMLButtonElement);

		await act(async () => {
			runtimeHintButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			runtimeHintButton?.click();
		});

		expect(onOpenSettings).toHaveBeenCalledTimes(1);
	});

	it("renders no project switcher unless one is supplied", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TopBar
						openTargetOptions={[]}
						selectedOpenTargetId="vscode"
						onSelectOpenTarget={() => {}}
						onOpenWorkspace={() => {}}
						canOpenWorkspace={false}
						isOpeningWorkspace={false}
						workspacePath="/repos/alpha"
					/>
				</TooltipProvider>,
			);
		});

		expect(container.querySelector('[data-testid="top-bar-project-switcher-trigger"]')).toBeNull();
	});

	it("保留项目切换入口，移除顶栏目录路径", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TopBar
						openTargetOptions={[]}
						selectedOpenTargetId="vscode"
						onSelectOpenTarget={() => {}}
						onOpenWorkspace={() => {}}
						canOpenWorkspace={false}
						isOpeningWorkspace={false}
						workspacePath="/repos/alpha"
						projectSwitcher={{
							projects: [
								{
									id: "alpha",
									name: "alpha",
									path: "/repos/alpha",
									taskCounts: {
										backlog: 0,
										in_progress: 0,
										review: 0,
										validation: 0,
										trash: 0,
									},
									availability: { status: "available" },
									inProgressTaskDetails: [],
									crossProjectTaskSwitcherEntries: [],
								},
							],
							currentProjectId: "alpha",
							navigationCurrentProjectId: "alpha",
							lastVisitedEpochMsByProjectId: {},
							numericSlotGroupNumberByProjectId: new Map(),
							isProjectListLoading: false,
							isProjectSwitching: false,
							onSelectProject: () => {},
							onAddProject: () => {},
							onAssignProjectToNumericSlotGroupNumber: () => {},
							onClearNumericSlotGroupNumber: () => {},
							selectedBoardOrSingleProjectScope: "single_project_scope",
							onSelectBoardScopeAllProjects: () => {},
						}}
					/>
				</TooltipProvider>,
			);
		});

		const switcherTrigger = container.querySelector('[data-testid="top-bar-project-switcher-trigger"]');
		expect(switcherTrigger).not.toBeNull();
		expect(container.querySelector('[data-testid="workspace-path"]')).toBeNull();
		expect(
			container.querySelector('[data-verification-anchor="runtime-system-load-and-runtime-status"]'),
		).not.toBeNull();
	});

	it("renders no task spotlight search trigger unless a handler is supplied", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TopBar
						openTargetOptions={[]}
						selectedOpenTargetId="vscode"
						onSelectOpenTarget={() => {}}
						onOpenWorkspace={() => {}}
						canOpenWorkspace={false}
						isOpeningWorkspace={false}
						workspacePath="/repos/alpha"
					/>
				</TooltipProvider>,
			);
		});

		expect(container.querySelector('[data-testid="open-task-spotlight-search-button"]')).toBeNull();
	});

	it("opens task spotlight search from the top navigation and shows the shortcut badge", async () => {
		const onOpenTaskSpotlightSearch = vi.fn();
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TopBar
						openTargetOptions={[]}
						selectedOpenTargetId="vscode"
						onSelectOpenTarget={() => {}}
						onOpenWorkspace={() => {}}
						canOpenWorkspace={false}
						isOpeningWorkspace={false}
						workspacePath="/repos/alpha"
						onOpenTaskSpotlightSearch={onOpenTaskSpotlightSearch}
					/>
				</TooltipProvider>,
			);
		});

		const trigger = container.querySelector('[data-testid="open-task-spotlight-search-button"]');
		expect(trigger).toBeInstanceOf(HTMLButtonElement);
		// 常驻键帽徽标是这次要补的可发现性本体——顶栏此前没有任何 ⌘K 文案。
		expect(Array.from(trigger?.querySelectorAll("kbd") ?? []).map((kbd) => kbd.textContent)).toContain("K");

		await act(async () => (trigger as HTMLButtonElement).click());
		expect(onOpenTaskSpotlightSearch).toHaveBeenCalledTimes(1);
	});

	it("keeps the mobile task spotlight search trigger at the minimum touch target size", async () => {
		mockUseIsMobile.mockReturnValue(true);
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TopBar
						openTargetOptions={[]}
						selectedOpenTargetId="vscode"
						onSelectOpenTarget={() => {}}
						onOpenWorkspace={() => {}}
						canOpenWorkspace={false}
						isOpeningWorkspace={false}
						workspacePath="/repos/alpha"
						onOpenTaskSpotlightSearch={() => {}}
					/>
				</TooltipProvider>,
			);
		});

		// mobile 没有物理键盘，这个按钮是 Spotlight 的唯一入口，必须存在且可点得中。
		const trigger = container.querySelector('[data-testid="open-task-spotlight-search-button"]');
		expect(trigger).toBeInstanceOf(HTMLButtonElement);
		expect(trigger?.className).toContain("min-w-[44px]");
		expect(trigger?.className).toContain("min-h-[44px]");
	});

	it("toggles the focused task Changes sidebar from the top navigation", async () => {
		const onOpenTaskFiles = vi.fn();
		const onToggleTaskChangesSidebar = vi.fn();
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TopBar
						openTargetOptions={[]}
						selectedOpenTargetId="vscode"
						onSelectOpenTarget={() => {}}
						onOpenWorkspace={() => {}}
						canOpenWorkspace={false}
						isOpeningWorkspace={false}
						isTaskChangesSidebarOpen={false}
						onOpenTaskFiles={onOpenTaskFiles}
						onToggleTaskChangesSidebar={onToggleTaskChangesSidebar}
					/>
				</TooltipProvider>,
			);
		});

		await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="打开任务文件"]')?.click());
		expect(onOpenTaskFiles).toHaveBeenCalledTimes(1);
		const changesButton = container.querySelector('button[aria-label="Show task changes"]');
		expect(changesButton).toBeInstanceOf(HTMLButtonElement);
		await act(async () => (changesButton as HTMLButtonElement).click());
		expect(onToggleTaskChangesSidebar).toHaveBeenCalledTimes(1);
	});
	it.each([null, 0, 12])("验证入口保留零待核对状态并使用同一个点击区域：%s", async (pendingCount) => {
		const onOpenPostDeployVerification = vi.fn();
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TopBar
						openTargetOptions={[]}
						selectedOpenTargetId="vscode"
						onSelectOpenTarget={() => {}}
						onOpenWorkspace={() => {}}
						canOpenWorkspace={false}
						isOpeningWorkspace={false}
						postDeployVerificationPendingCount={pendingCount}
						onOpenPostDeployVerification={onOpenPostDeployVerification}
						bugReportTriggerButton={<button type="button">Report bug</button>}
						notificationCenter={<button type="button">Notifications</button>}
					/>
				</TooltipProvider>,
			);
		});
		const trigger = container.querySelector<HTMLButtonElement>(
			'[data-testid="open-post-deploy-verification-button"]',
		);
		if (pendingCount === null) {
			expect(trigger).toBeNull();
		} else {
			expect(trigger?.textContent).toBe(pendingCount > 0 ? String(pendingCount) : "");
			await act(async () => trigger?.click());
			expect(onOpenPostDeployVerification).toHaveBeenCalledTimes(1);
		}
		expect(findButtonByText(container, "Report bug")?.nextElementSibling).toBe(
			findButtonByText(container, "Notifications"),
		);
	});

	it("renders DeletedTaskHistoryIcon instead of Trash2 on the deleted task history top-bar button", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TopBar
						openTargetOptions={[]}
						selectedOpenTargetId="vscode"
						onSelectOpenTarget={() => {}}
						onOpenWorkspace={() => {}}
						canOpenWorkspace={false}
						isOpeningWorkspace={false}
						onOpenPermanentlyDeletedTaskHistory={() => {}}
					/>
				</TooltipProvider>,
			);
		});

		const entry = container.querySelector<HTMLButtonElement>(
			'[data-verification-anchor="permanently-deleted-task-history-top-bar-entry"]',
		);
		expect(entry).toBeInstanceOf(HTMLButtonElement);
		expect(entry?.querySelector("svg")).not.toBeNull();
		expect(entry?.querySelector("svg.lucide-trash-2")).toBeNull();
	});
});
