import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskEditorCreationProgressNotice } from "@/components/detail-panels/task-editor-creation-progress-notice";

const mockedSubmissions = vi.hoisted(() => ({
	records: [] as Array<{
		submissionId: string;
		workspaceId: string;
		taskId: string;
		taskIncarnationCreatedAtEpochMs: number;
		cardPersisted: boolean;
		relationsCompleted: boolean;
		startRequested: boolean;
		startCompleted: boolean;
		phase:
			| "saving_card"
			| "saving_relations"
			| "starting_agent"
			| "waiting_for_dependency"
			| "waiting_for_evidence"
			| "waiting_for_authorization"
			| "stopped"
			| "identity_conflict"
			| "completed";
		lastError: string | null;
		recoveryCondition: string | null;
		attemptsInCurrentRecoveryRound: number;
		acceptedAtEpochMs: number;
		updatedAtEpochMs: number;
	}>,
}));

vi.mock("@/runtime/task-editor-creation-submission-query", () => ({
	readTaskEditorCreationSubmissionsForTask: vi.fn(async () => mockedSubmissions.records),
	retryTaskEditorCreationSubmission: vi.fn(async () => null),
}));

describe("TaskEditorCreationProgressNotice", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		window.localStorage.clear();
		mockedSubmissions.records = [];
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	});

	it("suppresses stale recoveryCondition text on terminal phases and lets the user dismiss the notice", async () => {
		mockedSubmissions.records = [
			{
				submissionId: "sub-terminal-1",
				workspaceId: "ws-1",
				taskId: "task-1",
				taskIncarnationCreatedAtEpochMs: 1_000,
				cardPersisted: true,
				relationsCompleted: true,
				startRequested: true,
				startCompleted: false,
				phase: "identity_conflict",
				lastError: "启动准备期间任务已编辑，等待重新核验当前启动资格。",
				recoveryCondition: "项目、任务资格、账本或启动依赖变化，或运行时重启后，自动开始下一轮，最多三次。",
				attemptsInCurrentRecoveryRound: 1,
				acceptedAtEpochMs: 1_000,
				updatedAtEpochMs: 1_001,
			},
		];

		await act(async () => {
			root.render(
				<TaskEditorCreationProgressNotice
					workspaceId="ws-1"
					taskId="task-1"
					taskIncarnationCreatedAtEpochMs={1_000}
				/>,
			);
			await Promise.resolve();
		});

		expect(container.textContent).toContain("任务身份已变化，旧创建提交已停止");
		expect(container.textContent).not.toContain("自动开始下一轮，最多三次");
		const dismissButton = container.querySelector<HTMLButtonElement>('button[aria-label="关闭提示"]');
		expect(dismissButton).not.toBeNull();
		expect(dismissButton?.className).toContain("min-h-11");
		expect(dismissButton?.className).toContain("min-w-11");

		act(() => dismissButton?.click());
		expect(container.querySelector('[role="status"]')).toBeNull();

		// 重新挂载组件（模拟切任务再切回或刷新页面）后仍保持关闭。
		act(() => root.unmount());
		root = createRoot(container);
		await act(async () => {
			root.render(
				<TaskEditorCreationProgressNotice
					workspaceId="ws-1"
					taskId="task-1"
					taskIncarnationCreatedAtEpochMs={1_000}
				/>,
			);
			await Promise.resolve();
		});
		expect(container.querySelector('[role="status"]')).toBeNull();
	});

	it("merges localStorage writes across concurrently open views when dismissing different notices", async () => {
		mockedSubmissions.records = [
			{
				submissionId: "sub-terminal-a",
				workspaceId: "ws-1",
				taskId: "task-1",
				taskIncarnationCreatedAtEpochMs: 1_000,
				cardPersisted: true,
				relationsCompleted: true,
				startRequested: true,
				startCompleted: false,
				phase: "stopped",
				lastError: "用户已 Stop",
				recoveryCondition: null,
				attemptsInCurrentRecoveryRound: 1,
				acceptedAtEpochMs: 1_000,
				updatedAtEpochMs: 1_001,
			},
		];
		await act(async () => {
			root.render(
				<TaskEditorCreationProgressNotice
					workspaceId="ws-1"
					taskId="task-1"
					taskIncarnationCreatedAtEpochMs={1_000}
				/>,
			);
			await Promise.resolve();
		});
		// 模拟另一个标签页在当前组件挂载之后先关闭了 sub-terminal-b 并写入 localStorage。
		window.localStorage.setItem(
			"kanban:dismissed-terminal-creation-submission-ids",
			JSON.stringify(["sub-terminal-b"]),
		);
		const dismissButton = container.querySelector<HTMLButtonElement>('button[aria-label="关闭提示"]');
		act(() => dismissButton?.click());
		const stored = JSON.parse(
			window.localStorage.getItem("kanban:dismissed-terminal-creation-submission-ids") ?? "[]",
		) as string[];
		expect(stored).toContain("sub-terminal-a");
		expect(stored).toContain("sub-terminal-b");
	});

	it("keeps recoveryCondition and retry button for recoverable waiting phases", async () => {
		mockedSubmissions.records = [
			{
				submissionId: "sub-waiting-1",
				workspaceId: "ws-1",
				taskId: "task-1",
				taskIncarnationCreatedAtEpochMs: 1_000,
				cardPersisted: true,
				relationsCompleted: true,
				startRequested: true,
				startCompleted: false,
				phase: "waiting_for_dependency",
				lastError: "依赖暂不可用",
				recoveryCondition: "项目、任务资格、账本或启动依赖变化，或运行时重启后，自动开始下一轮，最多三次。",
				attemptsInCurrentRecoveryRound: 3,
				acceptedAtEpochMs: 1_000,
				updatedAtEpochMs: 1_001,
			},
		];

		await act(async () => {
			root.render(
				<TaskEditorCreationProgressNotice
					workspaceId="ws-1"
					taskId="task-1"
					taskIncarnationCreatedAtEpochMs={1_000}
				/>,
			);
			await Promise.resolve();
		});

		expect(container.textContent).toContain("自动开始下一轮，最多三次");
		expect(container.textContent).toContain("重试未完成步骤");
		expect(container.querySelector('button[aria-label="关闭提示"]')).toBeNull();
	});
});
