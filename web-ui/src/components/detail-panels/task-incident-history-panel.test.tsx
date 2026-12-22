import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TaskIncidentHistoryPanel } from "@/components/detail-panels/task-incident-history-panel";
import type { RuntimeTaskIncidentEvent, RuntimeTaskIncidentHistoryResponse } from "@/runtime/types";

const getTaskIncidentHistoryQueryMock = vi.hoisted(() => vi.fn());

vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		runtime: { getTaskIncidentHistory: { query: getTaskIncidentHistoryQueryMock } },
	}),
}));

function incident(overrides: Partial<RuntimeTaskIncidentEvent>): RuntimeTaskIncidentEvent {
	return {
		sequence: 1,
		eventId: "event-1",
		occurredAt: Date.UTC(2026, 10, 28, 12, 0, 0),
		recordedAt: Date.UTC(2026, 10, 28, 12, 0, 0),
		workspaceId: "workspace-1",
		taskId: "task-1",
		conversationSessionId: "task-1",
		runtimeSessionIncarnationId: "incarnation-1",
		agentId: "claude",
		source: "summary_edge",
		kind: "session_warning_raised",
		severity: "warning",
		code: null,
		message: "续跑被拒绝：对话被后台会话占用",
		details: {},
		recorderRuntimeProcessInstanceId: null,
		recorderRuntimePort: 3484,
		...overrides,
	};
}

let root: Root | null = null;
let container: HTMLElement | null = null;

afterEach(() => {
	act(() => root?.unmount());
	container?.remove();
	root = null;
	container = null;
	getTaskIncidentHistoryQueryMock.mockReset();
});

async function renderPanel() {
	container = document.body.appendChild(document.createElement("div"));
	root = createRoot(container);
	await act(async () => {
		root?.render(<TaskIncidentHistoryPanel workspaceId="workspace-1" taskId="task-1" />);
	});
	return container;
}

async function expand(host: HTMLElement) {
	await act(async () => {
		host.querySelector<HTMLButtonElement>('button[aria-label="展开告警与失败记录"]')?.click();
	});
}

describe("TaskIncidentHistoryPanel", () => {
	it("折叠时不读取，展开后按任务拉取并逐条呈现种类、代码与原文", async () => {
		const response: RuntimeTaskIncidentHistoryResponse = {
			ok: true,
			entries: [
				incident({
					sequence: 2,
					eventId: "event-2",
					kind: "session_process_exited_nonzero",
					severity: "error",
					code: "137",
					message: "agent 进程以退出码 137 退出",
				}),
				incident({}),
			],
			nextBeforeSequence: null,
			totalCount: 2,
		};
		getTaskIncidentHistoryQueryMock.mockResolvedValue(response);
		const host = await renderPanel();
		expect(getTaskIncidentHistoryQueryMock).not.toHaveBeenCalled();
		await expand(host);
		expect(getTaskIncidentHistoryQueryMock).toHaveBeenCalledWith({ taskId: "task-1", limit: 50 });
		const dialogText = document.querySelector('[role="dialog"][aria-label="告警与失败记录"]')?.textContent ?? "";
		expect(dialogText).toContain("告警与失败记录（2）");
		expect(dialogText).toContain("异常退出");
		expect(dialogText).toContain("137");
		expect(dialogText).toContain("续跑被拒绝：对话被后台会话占用");
	});

	it("展开告警详情和原位放大共用同一份数据", async () => {
		getTaskIncidentHistoryQueryMock.mockResolvedValueOnce({
			ok: true,
			entries: [incident({ details: { exitCode: 137 } })],
			nextBeforeSequence: null,
			totalCount: 1,
		});
		await expand(await renderPanel());
		const detailButton = [...document.querySelectorAll("button")].find((button) => button.textContent === "展开详情");
		await act(async () => detailButton?.click());
		const detail = document.querySelector("aside pre");
		expect(detail?.textContent).toContain("137");
		await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="最大化窗口"]')?.click());
		expect(document.querySelectorAll("pre")).toHaveLength(1);
		expect(document.querySelector("aside pre")).toBe(detail);
		expect(getTaskIncidentHistoryQueryMock).toHaveBeenCalledTimes(1);
		await act(async () => document.querySelector<HTMLButtonElement>("aside button")?.click());
		expect(document.querySelector("aside")).toBeNull();
	});
	it("有更早的记录时可以加载更早一页，并接在后面", async () => {
		getTaskIncidentHistoryQueryMock
			.mockResolvedValueOnce({
				ok: true,
				entries: [incident({ sequence: 9, eventId: "newer", message: "较新的告警" })],
				nextBeforeSequence: 9,
				totalCount: 2,
			})
			.mockResolvedValueOnce({
				ok: true,
				entries: [incident({ sequence: 3, eventId: "older", message: "较早的告警" })],
				nextBeforeSequence: null,
				totalCount: 2,
			});
		const host = await renderPanel();
		await expand(host);
		const loadOlderButton = [...document.querySelectorAll("button")].find((button) =>
			button.textContent?.includes("加载更早的记录"),
		);
		await act(async () => loadOlderButton?.click());
		expect(getTaskIncidentHistoryQueryMock).toHaveBeenLastCalledWith({
			taskId: "task-1",
			limit: 50,
			beforeSequence: 9,
		});
		const dialogText = document.querySelector('[role="dialog"]')?.textContent ?? "";
		expect(dialogText.indexOf("较新的告警")).toBeLessThan(dialogText.indexOf("较早的告警"));
		expect(dialogText).not.toContain("加载更早的记录");
	});

	it("档案读不出时如实显示错误，不伪装成「没有告警」", async () => {
		getTaskIncidentHistoryQueryMock.mockResolvedValue({
			ok: false,
			entries: [],
			nextBeforeSequence: null,
			totalCount: 0,
			error: "database is locked",
		});
		const host = await renderPanel();
		await expand(host);
		const dialogText = document.querySelector('[role="dialog"]')?.textContent ?? "";
		expect(dialogText).toContain("读取失败：database is locked");
		expect(dialogText).not.toContain("还没有记录过告警");
	});
});
