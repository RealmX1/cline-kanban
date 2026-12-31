import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeTaskRetainedCommittedLineChangeHistory } from "@/runtime/types";
import { TaskRetainedCommittedLineChangeIndicator } from "./task-retained-committed-line-change-indicator";

const fetchHistory = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/task-retained-committed-line-change-history-query", () => ({
	fetchTaskRetainedCommittedLineChangeHistory: fetchHistory,
}));
const history: RuntimeTaskRetainedCommittedLineChangeHistory = {
	summary: {
		status: "complete",
		commitCount: 1,
		additions: 123,
		deletions: 45,
		historyVersion: "test-history",
		unavailableReason: null,
	},
	commits: [
		{
			commitSha: "1234567890abcdef",
			subject: "任务提交标题",
			committedAtMs: 1_700_000_000_000,
			additions: 123,
			deletions: 45,
		},
	],
};
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	fetchHistory.mockReset();
	fetchHistory.mockResolvedValue(history);
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});
afterEach(() => {
	act(() => root.unmount());
	container.remove();
});
function trigger(): HTMLButtonElement {
	const button = container.querySelector("button");
	if (!button) throw new Error("找不到累计指标");
	return button;
}

function createCommittedLineChangeIndicatorForTest(taskId: string, summary = history.summary) {
	return (
		<TaskRetainedCommittedLineChangeIndicator
			workspaceId="project-a"
			taskId={taskId}
			baseRef="main"
			summary={summary}
		/>
	);
}

describe("已提交累计指标", () => {
	it("总计常驻且仅在悬浮时读取明细，点击不打开宿主卡片", async () => {
		const openCard = vi.fn();
		act(() =>
			root.render(
				<div onClick={openCard} role="presentation">
					{createCommittedLineChangeIndicatorForTest("task-hover")}
				</div>,
			),
		);
		expect(trigger().textContent).toBe("+123 −45");
		expect(trigger().getAttribute("aria-label")).toBe("已提交 +123 −45");
		expect(trigger().querySelector("svg")).not.toBeNull();
		expect(fetchHistory).not.toHaveBeenCalled();
		await act(async () => trigger().dispatchEvent(new Event("pointerover", { bubbles: true })));
		expect(document.body.textContent).toContain("任务提交标题");
		expect(fetchHistory).toHaveBeenCalledWith("project-a", { taskId: "task-hover", baseRef: "main" });
		act(() => trigger().click());
		expect(openCard).not.toHaveBeenCalled();
	});

	it("零值常驻，未知历史不显示为零", () => {
		act(() =>
			root.render(
				createCommittedLineChangeIndicatorForTest("task-zero", {
					...history.summary,
					additions: 0,
					deletions: 0,
					commitCount: 0,
				}),
			),
		);
		expect(trigger().textContent).toBe("+0 −0");
		act(() =>
			root.render(
				<TaskRetainedCommittedLineChangeIndicator workspaceId="project-a" taskId="task-zero" baseRef="main" />,
			),
		);
		expect(trigger().textContent).toBe("?");
		expect(trigger().getAttribute("aria-label")).toBe("已提交累计暂无法确认");
	});

	it("当前统计失败时先说明历史数据的时效，刷新恢复后同步更新卡片和浮层", async () => {
		const taskId = "task-recovery";
		act(() =>
			root.render(
				createCommittedLineChangeIndicatorForTest(taskId, {
					status: "unavailable",
					commitCount: null,
					additions: null,
					deletions: null,
					historyVersion: "unavailable:commit_statistics_unavailable",
					unavailableReason: "commit_statistics_unavailable",
				}),
			),
		);
		await act(async () => trigger().dispatchEvent(new Event("pointerover", { bubbles: true })));
		const details = document.querySelector('[role="dialog"]');
		expect(trigger().textContent).toBe("?");
		expect(details?.textContent).toContain("暂时无法统计所有提交的增删行数。");
		expect(details?.textContent).toMatch(/以下为最后保存的记录，可能未包含最新提交。.*1 次提交 · \+123 −45/);
		expect(details?.textContent).not.toContain("卡片总计正在刷新");

		const updated = { ...history.summary, historyVersion: "updated", additions: 124 };
		fetchHistory.mockResolvedValue({ summary: updated, commits: [{ ...history.commits[0], additions: 124 }] });
		await act(async () => root.render(createCommittedLineChangeIndicatorForTest(taskId, updated)));
		expect(trigger().textContent).toBe("+124 −45");
		expect(details?.textContent).toContain("1 次提交 · +124 −45");
		expect(details?.textContent).not.toContain("最后保存");
		expect(details?.textContent).not.toContain("暂时无法统计");
	});

	it.each([
		["git_probe_unavailable", "暂时无法读取任务的 Git 状态"],
		["legacy_history_unavailable", "缺少历史提交归属记录，无法确认任务累计。"],
		["task_commit_ownership_history_incomplete", "提交归属记录不完整"],
		["unknown_reason", "当前累计暂无法确认"],
	])("当前摘要和明细均不可用时解释 %s，不暗示有历史数据", async (reason, message) => {
		const summary = {
			status: "unavailable" as const,
			commitCount: null,
			additions: null,
			deletions: null,
			historyVersion: `unavailable:${reason}`,
			unavailableReason: reason,
		};
		fetchHistory.mockResolvedValue({ summary, commits: [] });
		act(() => root.render(createCommittedLineChangeIndicatorForTest(reason, summary)));
		await act(async () => trigger().click());
		const details = document.querySelector('[role="dialog"]');
		expect(trigger().textContent).toBe("?");
		expect(details?.textContent).toContain(message);
		expect(details?.textContent).toContain("暂无可显示的提交明细");
		expect(details?.textContent).not.toContain("最后保存");
		expect(details?.textContent).not.toContain("次提交");
	});

	it("摘要缺少行数时即使明细版本相同，也不能把历史值当作当前累计", async () => {
		act(() =>
			root.render(
				createCommittedLineChangeIndicatorForTest("task-partial", { ...history.summary, additions: null }),
			),
		);
		await act(async () => trigger().click());
		expect(trigger().textContent).toBe("?");
		expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
			"当前累计暂无法确认。以下为最后保存的记录",
		);
	});

	it("没有摘要时使用已有的 Git 探测错误，空的旧记录不代表当前没有提交", async () => {
		fetchHistory.mockResolvedValue({
			summary: { ...history.summary, commitCount: 0, additions: 0, deletions: 0 },
			commits: [],
		});
		act(() =>
			root.render(
				<TaskRetainedCommittedLineChangeIndicator
					workspaceId="project-a"
					taskId="task-no-summary"
					baseRef="main"
					trackingStatus="git_probe_unavailable"
				/>,
			),
		);
		await act(async () => trigger().click());
		const text = document.querySelector('[role="dialog"]')?.textContent;
		expect(text).toContain("暂时无法读取任务的 Git 状态。以下为最后保存的记录");
		expect(text).toContain("0 次提交 · +0 −0");
		expect(text).toContain("这份记录中没有已提交改动");
		expect(text).not.toContain("尚无已提交改动");
	});

	it("只有通用历史错误时补充提交归属原因，明细数字不完整时不展示残缺总计", async () => {
		fetchHistory.mockResolvedValue({ ...history, summary: { ...history.summary, additions: null } });
		act(() =>
			root.render(
				<TaskRetainedCommittedLineChangeIndicator
					workspaceId="project-a"
					taskId="task-history-incomplete"
					baseRef="main"
					trackingStatus="task_commit_ownership_history_incomplete"
					summary={{
						status: "unavailable",
						commitCount: null,
						additions: null,
						deletions: null,
						historyVersion: "unavailable:task_commit_history_unavailable",
						unavailableReason: "task_commit_history_unavailable",
					}}
				/>,
			),
		);
		await act(async () => trigger().click());
		const text = document.querySelector('[role="dialog"]')?.textContent;
		expect(text).toContain("提交归属记录不完整");
		expect(text).toContain("暂无可显示的提交明细");
		expect(text).not.toContain("次提交");
		expect(text).not.toContain("最后保存");
	});

	it("完整摘要与明细版本不同时仍优先提示刷新", async () => {
		const previous = { ...history.summary, historyVersion: "previous", additions: 120 };
		act(() => root.render(createCommittedLineChangeIndicatorForTest("task-refresh", previous)));
		await act(async () => trigger().click());
		const details = document.querySelector('[role="dialog"]');
		expect(trigger().textContent).toBe("+120 −45");
		expect(details?.textContent).toMatch(/卡片总计正在刷新。.*1 次提交 · \+123 −45/);
		expect(details?.textContent).not.toContain("最后保存");
	});

	it("摘要使用 K 缩写，无障碍标签与展开明细保留准确行数", async () => {
		const largeHistory: RuntimeTaskRetainedCommittedLineChangeHistory = {
			summary: { ...history.summary, additions: 12_345, deletions: 1_234 },
			commits: [{ ...history.commits[0]!, additions: 12_345, deletions: 1_234 }],
		};
		fetchHistory.mockResolvedValue(largeHistory);
		act(() => root.render(createCommittedLineChangeIndicatorForTest("task-large-counts", largeHistory.summary)));
		expect(trigger().textContent).toBe("+12K −1.2K");
		expect(trigger().getAttribute("aria-label")).toBe("已提交 +12345 −1234");
		await act(async () => trigger().click());
		const details = document.querySelector('[role="dialog"]');
		expect(details?.textContent).toContain("1 次提交 · +12345 −1234");
		expect(details?.querySelector("li")?.textContent).toContain("+12345 −1234");
	});

	it.each(["additions", "deletions"] as const)("%s 未知时不格式化为零", (unknownCountField) => {
		act(() =>
			root.render(
				createCommittedLineChangeIndicatorForTest("task-unknown-count", {
					...history.summary,
					[unknownCountField]: null,
				}),
			),
		);
		expect(trigger().textContent).toBe("?");
		expect(trigger().getAttribute("aria-label")).toBe("已提交累计暂无法确认");
	});

	it("支持触屏点击，加载失败可重试", async () => {
		fetchHistory.mockRejectedValueOnce(new Error("离线"));
		act(() => root.render(createCommittedLineChangeIndicatorForTest("task-retry")));
		await act(async () => trigger().click());
		expect(document.body.textContent).toContain("明细加载失败");
		const retryButton = [...document.body.querySelectorAll("button")].find((button) => button.textContent === "重试");
		expect(retryButton).toBeDefined();
		await act(async () => retryButton?.click());
		expect(document.body.textContent).toContain("任务提交标题");
		expect(fetchHistory).toHaveBeenCalledTimes(2);
	});

	it.each(["ArrowDown", "Enter"])("键盘 %s 进入明细后，Escape 关闭并恢复按钮焦点", async (key) => {
		act(() => root.render(createCommittedLineChangeIndicatorForTest("task-keyboard")));
		await act(async () => trigger().focus());
		act(() => trigger().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
		expect(document.activeElement?.getAttribute("aria-label")).toBe("任务已提交增删行明细");
		await act(async () =>
			document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
		);
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		expect(document.activeElement).toBe(trigger());
		expect(trigger().getAttribute("aria-expanded")).toBe("false");
	});

	it("悬浮展开和移出关闭都保留外部焦点", async () => {
		vi.useFakeTimers();
		try {
			act(() =>
				root.render(
					<>
						{createCommittedLineChangeIndicatorForTest("task-hover-focus")}
						<button type="button">外部操作</button>
					</>,
				),
			);
			const outsideButton = container.querySelectorAll("button")[1];
			if (!outsideButton) throw new Error("找不到外部按钮");
			act(() => outsideButton.focus());
			await act(async () => trigger().dispatchEvent(new Event("pointerover", { bubbles: true })));
			expect(document.querySelector('[role="dialog"]')).not.toBeNull();
			expect(document.activeElement).toBe(outsideButton);
			await act(async () =>
				outsideButton.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
			);
			expect(document.querySelector('[role="dialog"]')).toBeNull();
			expect(document.activeElement).toBe(outsideButton);
			await act(async () => trigger().dispatchEvent(new Event("pointerover", { bubbles: true })));
			act(() => trigger().dispatchEvent(new Event("pointerout", { bubbles: true })));
			await act(async () => vi.advanceTimersByTime(200));
			expect(document.querySelector('[role="dialog"]')).toBeNull();
			expect(document.activeElement).toBe(outsideButton);
		} finally {
			vi.useRealTimers();
		}
	});

	it("点击外部关闭明细后保留外部按钮焦点", async () => {
		act(() =>
			root.render(
				<>
					{createCommittedLineChangeIndicatorForTest("task-outside-focus")}
					<button type="button">外部操作</button>
				</>,
			),
		);
		await act(async () => trigger().focus());
		act(() => trigger().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
		expect(document.activeElement?.getAttribute("aria-label")).toBe("任务已提交增删行明细");
		const outsideButton = container.querySelectorAll("button")[1];
		if (!outsideButton) throw new Error("找不到外部按钮");
		await act(async () => {
			outsideButton.dispatchEvent(new Event("pointerdown", { bubbles: true }));
			outsideButton.focus();
			outsideButton.click();
		});
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		expect(document.activeElement).toBe(outsideButton);
	});
});
