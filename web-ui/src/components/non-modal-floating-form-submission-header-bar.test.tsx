import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	formatFloatingFormSubmissionProgressForClipboard,
	formatSubmissionElapsedDuration,
	type NonModalFloatingFormSubmissionProgress,
	useFloatingFormSubmissionProgress,
} from "@/components/floating-form-submission-progress";
import { NonModalFloatingFormWindow } from "@/components/non-modal-floating-form-window";

const actEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

describe("NonModalFloatingFormWindow 首行同行归属与提交进度条", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
		actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(async () => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		await act(async () => {
			root.unmount();
		});
		container.remove();
		actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
	});

	it("精确格式化秒级、分级、小时级已耗时", () => {
		expect(formatSubmissionElapsedDuration(10_000, 10_000)).toBe("0s");
		expect(formatSubmissionElapsedDuration(10_000, 24_900)).toBe("14s");
		expect(formatSubmissionElapsedDuration(10_000, 75_000)).toBe("1m 05s");
		expect(formatSubmissionElapsedDuration(0, 3_725_000)).toBe("1h 02m 05s");
	});

	it("将归属项目名渲染在标题首行右侧同行而不是标题下方", async () => {
		await act(async () => {
			root.render(
				<NonModalFloatingFormWindow open onOpenChange={() => {}} title="创建任务" ownershipLabel="Alpha Project">
					<div>表单正文</div>
				</NonModalFloatingFormWindow>,
			);
		});

		const titleEl = document.body.querySelector("h2");
		const ownershipEl = document.body.querySelector('[data-floating-form-ownership-label=""]');
		expect(titleEl?.textContent).toBe("创建任务");
		expect(ownershipEl?.textContent).toBe("Alpha Project");
		expect(ownershipEl?.tagName).toBe("SPAN");
		expect(titleEl?.parentElement).toBe(ownershipEl?.parentElement);
		expect(titleEl?.parentElement?.className).toContain("flex");
		expect(titleEl?.parentElement?.className).toContain("items-center");
	});

	it("提交进入 running 时自动收起，但不反复打断用户手动展开；每秒刷新耗时并支持点击展开详情且自动复制", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-09T12:00:00.000Z"));
		const writeText = vi.fn(async (_text: string) => undefined);
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: { writeText },
		});

		const initialProgress: NonModalFloatingFormSubmissionProgress = {
			submissionId: "sub-1",
			status: "running",
			currentStageLabel: "正在克隆远程仓库…",
			progressPercent: 45,
			startedAtMs: Date.now(),
			detailSummary: "仓库：https://example.com/demo.git",
			stages: [
				{
					id: "clone_repo",
					label: "克隆远程仓库并注册项目",
					status: "active",
					startedAtMs: Date.now(),
				},
				{
					id: "sync_and_switch",
					label: "同步项目列表并切换到新项目",
					status: "pending",
				},
			],
			diagnostics: { mode: "clone", target: "/repos/demo" },
		};

		let updateProgress!: (next: NonModalFloatingFormSubmissionProgress | null) => void;
		function Harness() {
			const [progress, setProgress] = useState<NonModalFloatingFormSubmissionProgress | null>(null);
			updateProgress = setProgress;
			return (
				<NonModalFloatingFormWindow
					open
					onOpenChange={() => {}}
					title="Add Project"
					ownershipLabel="demo-repo"
					submissionProgress={progress}
				>
					<input aria-label="路径输入" />
				</NonModalFloatingFormWindow>
			);
		}

		await act(async () => {
			root.render(<Harness />);
		});
		const dialog = () => document.body.querySelector<HTMLElement>('[data-non-modal-floating-form-window=""]');
		expect(dialog()?.getAttribute("data-collapsed")).toBe("false");

		await act(async () => {
			updateProgress(initialProgress);
		});
		expect(dialog()?.getAttribute("data-collapsed")).toBe("true");
		expect(document.body.querySelector('[data-floating-form-submission-stage-label=""]')?.textContent).toBe(
			"正在克隆远程仓库…",
		);
		expect(document.body.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("45");
		expect(document.body.querySelector('[data-floating-form-submission-elapsed=""]')?.textContent).toBe("0s");

		await act(async () => {
			vi.advanceTimersByTime(5000);
		});
		expect(document.body.querySelector('[data-floating-form-submission-elapsed=""]')?.textContent).toBe("5s");

		// 点击进度条展开详情并自动复制剪贴板，同时表单正文仍保持收起。
		const progressToggleButton = document.body.querySelector<HTMLButtonElement>(
			'[data-floating-form-submission-bar=""] > button',
		);
		expect(progressToggleButton?.getAttribute("aria-expanded")).toBe("false");
		await act(async () => {
			progressToggleButton?.click();
		});
		expect(progressToggleButton?.getAttribute("aria-expanded")).toBe("true");
		expect(dialog()?.getAttribute("data-collapsed")).toBe("true");
		const detailsPanel = document.body.querySelector('[data-floating-form-submission-details=""]');
		expect(detailsPanel?.textContent).toContain("克隆远程仓库并注册项目");
		expect(detailsPanel?.textContent).toContain("仓库：https://example.com/demo.git");
		expect(writeText).toHaveBeenCalledTimes(1);
		const copiedPayload = writeText.mock.calls[0]?.[0] ?? "";
		expect(copiedPayload).toContain("表单：Add Project");
		expect(copiedPayload).toContain("归属：demo-repo");
		expect(copiedPayload).toContain("当前阶段：正在克隆远程仓库…");
		expect(copiedPayload).toContain("已耗时：5s");
		expect(
			document.body
				.querySelector('[data-floating-form-submission-bar=""]')
				?.getAttribute("data-floating-form-submission-copy-state"),
		).toBe("copied");

		// 手动点击「展开表单」后，同一次提交后续阶段更新不得再次强行收起。
		const expandFormButton = Array.from(detailsPanel?.querySelectorAll("button") ?? []).find((button) =>
			button.textContent?.includes("展开表单"),
		);
		await act(async () => {
			expandFormButton?.click();
		});
		expect(dialog()?.getAttribute("data-collapsed")).toBe("false");

		await act(async () => {
			updateProgress({
				...initialProgress,
				currentStageLabel: "正在同步项目列表并切换到新项目…",
				progressPercent: 80,
			});
		});
		expect(dialog()?.getAttribute("data-collapsed")).toBe("false");
		expect(document.body.querySelector('[data-floating-form-submission-stage-label=""]')?.textContent).toBe(
			"正在同步项目列表并切换到新项目…",
		);
	});

	it("提交失败时自动展开表单并冻结耗时；自动收起后若清空进度条也自动恢复展开", async () => {
		vi.useFakeTimers();
		const startedAtMs = new Date("2026-12-09T12:00:00.000Z").getTime();
		vi.setSystemTime(startedAtMs);

		let updateProgress!: (next: NonModalFloatingFormSubmissionProgress | null) => void;
		function Harness() {
			const [progress, setProgress] = useState<NonModalFloatingFormSubmissionProgress | null>(null);
			updateProgress = setProgress;
			return (
				<NonModalFloatingFormWindow open onOpenChange={() => {}} title="添加项目" submissionProgress={progress}>
					<div>正文</div>
				</NonModalFloatingFormWindow>
			);
		}

		await act(async () => {
			root.render(<Harness />);
		});
		const dialog = () => document.body.querySelector<HTMLElement>('[data-non-modal-floating-form-window=""]');

		await act(async () => {
			updateProgress({
				submissionId: "sub-fail",
				status: "running",
				currentStageLabel: "正在校验路径…",
				progressPercent: null,
				startedAtMs,
			});
		});
		expect(dialog()?.getAttribute("data-collapsed")).toBe("true");
		expect(document.body.querySelector('[role="progressbar"]')?.hasAttribute("aria-valuenow")).toBe(false);

		await act(async () => {
			vi.advanceTimersByTime(4000);
		});
		await act(async () => {
			updateProgress({
				submissionId: "sub-fail",
				status: "failed",
				currentStageLabel: "正在校验路径…",
				startedAtMs,
				finishedAtMs: startedAtMs + 4000,
				errorMessage: "路径不存在",
			});
		});
		expect(dialog()?.getAttribute("data-collapsed")).toBe("false");
		expect(document.body.querySelector('[data-floating-form-submission-elapsed=""]')?.textContent).toBe("4s");

		await act(async () => {
			vi.advanceTimersByTime(10_000);
		});
		expect(document.body.querySelector('[data-floating-form-submission-elapsed=""]')?.textContent).toBe("4s");

		// 新提交自动收起后，若因需用户确认而清空 progress，应自动恢复展开而非停留在空收起态。
		await act(async () => {
			updateProgress({
				submissionId: "sub-confirm",
				status: "running",
				currentStageLabel: "正在校验路径…",
				startedAtMs: startedAtMs + 14_000,
			});
		});
		expect(dialog()?.getAttribute("data-collapsed")).toBe("true");
		await act(async () => {
			updateProgress(null);
		});
		expect(dialog()?.getAttribute("data-collapsed")).toBe("false");
		expect(
			formatFloatingFormSubmissionProgressForClipboard({
				title: "测试",
				progress: {
					submissionId: "s",
					status: "completed",
					currentStageLabel: "完成",
					progressPercent: 100,
					startedAtMs: 0,
					finishedAtMs: 3000,
				},
			}),
		).toContain("已耗时：3s");
	});

	it("useFloatingFormSubmissionProgress：阶段回退清除后续 active、重复 fail 保持 finishedAtMs、clearIfRunning 仅清理 running", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-09T12:00:00.000Z"));
		let api!: ReturnType<typeof useFloatingFormSubmissionProgress>;
		function HookHarness() {
			api = useFloatingFormSubmissionProgress();
			return null;
		}
		await act(async () => {
			root.render(<HookHarness />);
		});

		await act(async () => {
			api.begin({
				currentStageLabel: "阶段一",
				stages: [
					{ id: "s1", label: "阶段一" },
					{ id: "s2", label: "阶段二" },
					{ id: "s3", label: "阶段三" },
				],
			});
		});
		await act(async () => {
			api.advanceStage("s3", { currentStageLabel: "阶段三" });
		});
		expect(api.progress?.stages?.map((stage) => stage.status)).toEqual(["completed", "completed", "active"]);

		// 回退到阶段一后，阶段二和阶段三必须回到 pending，不能留下多个 active。
		await act(async () => {
			api.advanceStage("s1", { currentStageLabel: "回到阶段一" });
		});
		expect(api.progress?.stages?.map((stage) => stage.status)).toEqual(["active", "pending", "pending"]);

		// 失败时定格 finishedAtMs；后续相同错误再次 fail() 不得漂移 finishedAtMs。
		await act(async () => {
			vi.advanceTimersByTime(3000);
		});
		await act(async () => {
			api.fail("网络失败");
		});
		const firstFinishedAtMs = api.progress?.finishedAtMs;
		expect(firstFinishedAtMs).toBeTypeOf("number");

		await act(async () => {
			vi.advanceTimersByTime(7000);
		});
		await act(async () => {
			api.fail("网络失败");
		});
		expect(api.progress?.finishedAtMs).toBe(firstFinishedAtMs);

		// clearIfRunning 不应抹掉 failed 状态，但会清除 running 状态。
		await act(async () => {
			api.clearIfRunning();
		});
		expect(api.progress?.status).toBe("failed");

		await act(async () => {
			api.begin({ currentStageLabel: "再次运行" });
		});
		expect(api.progress?.status).toBe("running");
		await act(async () => {
			api.clearIfRunning();
		});
		expect(api.progress).toBeNull();
	});
});
