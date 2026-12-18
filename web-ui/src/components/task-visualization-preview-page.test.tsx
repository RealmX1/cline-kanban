import { act, type ReactNode } from "react";
import { createRoot as createReactRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TaskVisualizationPreviewPage } from "@/components/task-visualization-preview-page";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ExpandedForegroundViewProvider } from "@/expanded-foreground-view/expanded-foreground-view-provider";
import type { TaskVisualizationArtifact } from "@/runtime/types";
import { deliverTaskVisualizationStreamMessage } from "@/stores/task-visualization-browser-bridge";

function createRoot(container: HTMLElement) {
	const root = createReactRoot(container);
	return {
		render: (children: ReactNode) =>
			root.render(
				<TooltipProvider>
					<ExpandedForegroundViewProvider>{children}</ExpandedForegroundViewProvider>
				</TooltipProvider>,
			),
		unmount: () => root.unmount(),
	};
}

const queries = vi.hoisted(() => ({ list: vi.fn(), prepare: vi.fn() }));
vi.mock("@/runtime/task-visualization-query", () => ({
	fetchTaskVisualizationArtifacts: queries.list,
	fetchVisualizationRevisions: async () => [latestArtifact, firstArtifact],
	prepareTaskVisualizationPreview: queries.prepare,
}));

const firstArtifact: TaskVisualizationArtifact = {
	workspaceId: "workspace-a",
	taskId: "task-a",
	visualizationArtifactId: "a".repeat(64),
	revisionId: "b".repeat(64),
	versionNumber: 1,
	title: "任务图表",
	entryHtmlRelativePath: "chart.html",
	publishedAtMs: 1,
	sourceConversationSessionId: null,
};
const latestArtifact: TaskVisualizationArtifact = {
	...firstArtifact,
	revisionId: "c".repeat(64),
	versionNumber: 2,
	publishedAtMs: 2,
};
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	vi.stubGlobal("IntersectionObserver", undefined);
	vi.spyOn(document, "hasFocus").mockReturnValue(true);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	queries.list.mockReset().mockResolvedValue({
		artifacts: [latestArtifact],
		taskAttribution: { workspaceId: "workspace-a", taskId: "task-a", taskTitle: "真实任务名称" },
	});
	queries.prepare
		.mockReset()
		.mockImplementation(async (_workspaceId: string, _taskId: string, _artifactId: string, revisionId?: string) => {
			const artifact = revisionId === firstArtifact.revisionId ? firstArtifact : latestArtifact;
			if (revisionId !== undefined && revisionId !== artifact.revisionId) throw new Error("未找到指定修订。");
			return {
				artifact,
				contentAccessExpiresAtMs: 1000,
				contentRelativeUrl: `/content/${artifact.revisionId}/chart.html`,
				viewerRelativeUrl: `/task-visualization-preview?revisionId=${artifact.revisionId}`,
			};
		});
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	window.history.replaceState(null, "", "/");
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

async function renderViewer(revisionId?: string) {
	const query = new URLSearchParams({
		workspaceId: firstArtifact.workspaceId,
		taskId: firstArtifact.taskId,
		visualizationArtifactId: firstArtifact.visualizationArtifactId,
	});
	if (revisionId !== undefined) query.set("revisionId", revisionId);
	window.history.replaceState(null, "", `/task-visualization-preview?${query}`);
	await act(async () => root.render(<TaskVisualizationPreviewPage />));
}

it("可见但未聚焦的远端页面在隐藏后暂停到期续备", async () => {
	vi.useFakeTimers();
	try {
		vi.mocked(document.hasFocus).mockReturnValue(false);
		const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
		const item = { ...firstArtifact, workspaceId: "aaaaaaaaaaaa~workspace-a" };
		queries.list.mockResolvedValue({ artifacts: [item] });
		queries.prepare.mockResolvedValue({
			artifact: item,
			contentLoadConfirmationId: crypto.randomUUID(),
			contentRelativeUrl: "/preview/test",
			viewerRelativeUrl: "/viewer",
			contentAccessExpiresAtMs: Date.now() + 5000,
		});
		window.history.replaceState(
			null,
			"",
			`/task-visualization-preview?workspaceId=${item.workspaceId}&taskId=task-a`,
		);
		await act(async () => root.render(<TaskVisualizationPreviewPage />));
		expect(queries.prepare).toHaveBeenCalledTimes(1);
		visibility.mockReturnValue("hidden");
		await act(async () => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
		await act(async () => vi.advanceTimersByTimeAsync(6000));
		expect(queries.prepare).toHaveBeenCalledTimes(1);
	} finally {
		vi.useRealTimers();
	}
});

it("远端资源失败保留 iframe，凭据过期只自动重备原修订一次", async () => {
	const item = { ...firstArtifact, workspaceId: "aaaaaaaaaaaa~workspace-a" };
	queries.list.mockResolvedValue({ artifacts: [item] });
	const handle = crypto.randomUUID();
	const prepared = {
		artifact: item,
		contentLoadConfirmationId: crypto.randomUUID(),
		contentRelativeUrl: `/api/task-visualization-content/peer/${handle}/chart.html`,
		contentAccessExpiresAtMs: Date.now() + 60_000,
		viewerRelativeUrl: "/preview",
	};
	queries.prepare.mockResolvedValue(prepared);
	window.history.replaceState(null, "", `/task-visualization-preview?workspaceId=${item.workspaceId}&taskId=task-a`);
	await act(async () => root.render(<TaskVisualizationPreviewPage />));
	const frame = container.querySelector("iframe");
	const send = async (data: Record<string, unknown>) =>
		act(async () => {
			window.dispatchEvent(
				new MessageEvent("message", {
					source: container.querySelector("iframe")?.contentWindow,
					origin: "null",
					data: { type: "kanban_visualization_content_failed", ...data },
				}),
			);
		});
	await send({ status: 410, missingHandle: crypto.randomUUID() });
	expect(queries.prepare).toHaveBeenCalledTimes(1);
	await send({ ...item, status: 424, contentLoadConfirmationId: prepared.contentLoadConfirmationId });
	expect(container.querySelector("iframe")).toBe(frame);
	expect(container.textContent).toContain("部分关联资源");
	await send({ status: 410, missingHandle: handle });
	expect(queries.prepare).toHaveBeenCalledTimes(2);
	expect(queries.prepare.mock.calls[1]?.[3]).toBe(item.revisionId);
	await send({ ...item, status: 410, contentLoadConfirmationId: prepared.contentLoadConfirmationId });
	expect(queries.prepare).toHaveBeenCalledTimes(2);
	expect(container.textContent).toContain("已过期");
});

it("独立页遵循旧修订链接，加载最新版本后才切换内容及新标签链接", async () => {
	await renderViewer(firstArtifact.revisionId);
	expect(queries.prepare).toHaveBeenCalledTimes(1);
	expect(container.querySelector("iframe")?.getAttribute("src")).toBe(
		`/content/${firstArtifact.revisionId}/chart.html`,
	);
	expect(container.textContent).toContain("当前第 1 版，第 2 版已就绪");
	expect(container.querySelector('a[target="_blank"]')?.getAttribute("href")).toContain(
		`revisionId=${firstArtifact.revisionId}`,
	);
	const loadLatestButton = Array.from(container.querySelectorAll("button")).find(
		(button) => button.textContent === "加载最新版本",
	);
	expect(loadLatestButton).toBeDefined();
	await act(async () => loadLatestButton?.click());
	expect(container.querySelector("iframe")?.getAttribute("src")).toBe(
		`/content/${latestArtifact.revisionId}/chart.html`,
	);
	expect(container.querySelector('a[target="_blank"]')?.getAttribute("href")).toContain(
		`revisionId=${latestArtifact.revisionId}`,
	);
	expect(container.textContent).not.toContain("加载最新版本");
});

it("切换历史修订和手动刷新保持指定旧版", async () => {
	await renderViewer();
	const select = container.querySelector<HTMLSelectElement>('[aria-label="选择可视化版本"]');
	expect(select?.options.length).toBe(2);
	if (!select) throw new Error("缺少版本选择器");
	await act(async () => {
		select.value = firstArtifact.revisionId;
		select.dispatchEvent(new Event("change", { bubbles: true }));
	});
	await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="重新加载可视化"]')?.click());
	expect(container.querySelector("iframe")?.getAttribute("src")).toContain(firstArtifact.revisionId);
	expect(new URL(window.location.href).searchParams.get("revisionId")).toBe(firstArtifact.revisionId);
});

it("没有修订参数的旧链接打开最新版本", async () => {
	await renderViewer();
	expect(container.querySelector('[aria-label="可视化任务署名"]')?.textContent).toContain("真实任务名称");
	expect(document.title).toContain("task-a · 真实任务名称");
	expect(container.querySelector("iframe")?.getAttribute("src")).toBe(
		`/content/${latestArtifact.revisionId}/chart.html`,
	);
});

it.each(["d".repeat(64), ""])("无效修订参数 %j 显示错误，不静默打开最新版", async (revisionId) => {
	await renderViewer(revisionId);
	expect(container.querySelector('[role="alert"]')?.textContent).toContain("未找到指定修订。");
	expect(container.querySelector("iframe")).toBeNull();
});

it("首次发布只在面板可见后默认展示，普通更新保留当前 iframe", async () => {
	let reportPanelIntersections = (..._states: boolean[]) => {};
	vi.stubGlobal(
		"IntersectionObserver",
		class {
			constructor(callback: IntersectionObserverCallback) {
				reportPanelIntersections = (...states) =>
					callback(
						states.map((isIntersecting) => ({ isIntersecting }) as IntersectionObserverEntry),
						this as unknown as IntersectionObserver,
					);
			}
			observe() {}
			disconnect() {}
		},
	);
	queries.list.mockResolvedValue({ artifacts: [] });
	window.history.replaceState(null, "", "/task-visualization-preview?workspaceId=workspace-a&taskId=task-a");
	await act(async () => root.render(<TaskVisualizationPreviewPage />));
	const notifyPublication = () =>
		deliverTaskVisualizationStreamMessage({
			type: "task_visualization_artifacts_updated",
			workspaceId: "workspace-a",
			taskId: "task-a",
		});
	queries.list.mockResolvedValue({ artifacts: [firstArtifact] });
	await act(async () => notifyPublication());
	expect(queries.prepare).not.toHaveBeenCalled();
	await act(async () => reportPanelIntersections(true, false));
	expect(queries.prepare).not.toHaveBeenCalled();
	await act(async () => reportPanelIntersections(true));
	const frame = container.querySelector("iframe");
	expect(frame).not.toBeNull();
	await act(async () => reportPanelIntersections(false));
	expect(container.querySelector("iframe")).toBe(frame);
	queries.list.mockResolvedValue({ artifacts: [latestArtifact] });
	await act(async () => notifyPublication());
	expect(container.querySelector("iframe")).toBe(frame);
	expect(container.textContent).toContain("当前第 1 版，第 2 版已就绪");
});

it("显式无效产物链接保留错误，重试不静默替换", async () => {
	await renderViewer();
	queries.prepare.mockClear();
	window.history.replaceState(
		null,
		"",
		"/task-visualization-preview?workspaceId=workspace-a&taskId=task-a&visualizationArtifactId=missing",
	);
	await act(async () => root.render(<TaskVisualizationPreviewPage />));
	expect(container.textContent).toContain("未找到链接指定的可视化产物");
	const retry = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "重试预览");
	expect(retry).toBeDefined();
	await act(async () => retry?.click());
	expect(queries.prepare).not.toHaveBeenCalled();
	expect(container.textContent).toContain("未找到链接指定的可视化产物");
});
