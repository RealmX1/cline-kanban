import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskFileExchangePanel } from "@/components/detail-panels/task-file-exchange-panel";
import type * as FileExchangeQuery from "@/runtime/file-exchange-query";

const fileExchangeQueryMocks = vi.hoisted(() => ({
	list: vi.fn(),
	getWorkspaceInboxSettings: vi.fn<typeof FileExchangeQuery.fileExchangeQueries.getWorkspaceInboxSettings>(),
	setWorkspaceInboxSettings: vi.fn(),
	uploadFile: vi.fn(),
}));

const toastMock = vi.hoisted(() => vi.fn());

vi.mock("@/runtime/file-exchange-query", async () => {
	const actual = await vi.importActual<typeof FileExchangeQuery>("@/runtime/file-exchange-query");
	return {
		...actual,
		fileExchangeQueries: fileExchangeQueryMocks,
	};
});

vi.mock("@/components/app-toaster", () => ({
	showAppToast: toastMock,
}));

describe("TaskFileExchangePanel", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		vi.clearAllMocks();
	});

	afterEach(async () => {
		await act(async () => {
			root.unmount();
		});
		container.remove();
	});

	it("渲染 Task Inbox、Task Outbox 与 Workspace Inbox 并生成精确下载链接", async () => {
		fileExchangeQueryMocks.list.mockResolvedValue({
			ok: true,
			workspaceId: "peer12345678~ws-alpha",
			taskId: "t-1",
			taskInbox: [
				{
					transferId: "tx-001",
					targetKind: "task_inbox",
					workspaceId: "ws-alpha",
					taskId: "t-1",
					label: null,
					note: "来自 MBP 的评测结果",
					receivedAtEpochMs: 1_700_000_000_000,
					expiresAtEpochMs: 1_701_209_600_000,
					pinned: false,
					totalBytes: 2048,
					payloadSha256: "ab".repeat(32),
					fileCount: 1,
					storageMode: "task_inbox_runtime_home",
					landedDirectoryPath: "/tmp/inbox/tx-001/files",
					files: [{ relativePath: "eval/report.json", byteLength: 2048, sha256: "cd".repeat(32) }],
					sourceAttribution: {
						originKind: "peer_instance",
						instanceId: "inst-mbp",
						instanceDisplayName: "M2-Max MBP",
						workspaceId: "ws-src",
						taskId: "t-src",
						actorKind: "cli",
						declaredSummary: null,
					},
				},
			],
			taskOutbox: [
				{
					packageId: "pkg-001",
					workspaceId: "ws-alpha",
					taskId: "t-1",
					label: "phase0-facts",
					note: null,
					createdAtEpochMs: 1_700_000_001_000,
					expiresAtEpochMs: 1_701_209_601_000,
					pinned: false,
					totalBytes: 512,
					archiveByteLength: 400,
					archiveSha256: "ef".repeat(32),
					fileCount: 1,
					files: [{ relativePath: "facts.md", byteLength: 512, sha256: "12".repeat(32) }],
					sourceAttribution: {
						originKind: "local_task",
						instanceId: "inst-remote",
						instanceDisplayName: "ws-a",
						workspaceId: "ws-alpha",
						taskId: "t-1",
						actorKind: "cli",
						declaredSummary: null,
					},
				},
			],
			workspaceInbox: [],
		});
		fileExchangeQueryMocks.getWorkspaceInboxSettings.mockResolvedValue({
			ok: true,
			workspaceId: "ws-alpha",
			settings: {
				configuredMode: "runtime_home_only",
				effectiveMode: "runtime_home_only",
				repoRelativeDir: ".kanban-inbox",
				repositoryVisibility: "public",
				repositoryVisibilityReason: "public",
				openRepoGuardApplied: false,
				shadowWorkspaceRootPath: null,
			},
		});

		await act(async () => {
			root.render(
				<TaskFileExchangePanel
					workspaceId="peer12345678~ws-alpha"
					taskId="t-1"
					taskIncarnationCreatedAtEpochMs={1_700_000_000_000}
					isRemotePeerProject
					isVisible
					canUploadToTaskInbox
					canUploadToWorkspaceInbox
				/>,
			);
		});

		expect(container.textContent).toContain("跨实例直通");
		expect(container.textContent).toContain("tx-001");
		expect(container.textContent).toContain("M2-Max MBP");
		expect(container.textContent).toContain("eval/report.json");
		const inboxLink = container.querySelector<HTMLAnchorElement>("a[download]");
		expect(inboxLink?.getAttribute("href")).toContain("/api/file-exchange/download?");
		expect(inboxLink?.getAttribute("href")).toContain("scope=task_inbox");
		expect(inboxLink?.getAttribute("href")).toContain("entryId=tx-001");

		// 切换到任务 Outbox 标签并校验下载链接。
		const outboxTab = Array.from(container.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("任务 Outbox"),
		);
		expect(outboxTab).toBeDefined();
		await act(async () => {
			outboxTab!.click();
		});
		expect(container.textContent).toContain("pkg-001");
		expect(container.textContent).toContain("phase0-facts");
		const outboxLink = container.querySelector<HTMLAnchorElement>("a[download]");
		expect(outboxLink?.getAttribute("href")).toContain("scope=task_outbox");
		expect(outboxLink?.getAttribute("href")).toContain("entryId=pkg-001");

		// 切换到 Workspace Inbox 标签，验证公开仓安全默认模式显示。
		const wsTab = Array.from(container.querySelectorAll("button")).find((btn) =>
			btn.textContent?.trim().startsWith("Workspace Inbox ("),
		);
		expect(wsTab).toBeDefined();
		await act(async () => {
			wsTab?.click();
		});
		expect(container.textContent).toContain("仅受管目录（公开仓默认）");
	});

	it("上传受限时禁用上传按钮并展示明确原因", async () => {
		fileExchangeQueryMocks.list.mockResolvedValue({
			ok: true,
			workspaceId: "ws-local",
			taskId: "t-done",
			taskInbox: [],
			taskOutbox: [],
			workspaceInbox: [],
		});
		fileExchangeQueryMocks.getWorkspaceInboxSettings.mockResolvedValue({
			ok: true,
			workspaceId: "ws-local",
			settings: {
				configuredMode: "repo_subdir",
				effectiveMode: "repo_subdir",
				repoRelativeDir: ".kanban-inbox",
				repositoryVisibility: "private",
				repositoryVisibilityReason: "private",
				openRepoGuardApplied: false,
				shadowWorkspaceRootPath: null,
			},
		});

		await act(async () => {
			root.render(
				<TaskFileExchangePanel
					workspaceId="ws-local"
					taskId="t-done"
					taskIncarnationCreatedAtEpochMs={1_700_000_000_000}
					isRemotePeerProject={false}
					isVisible
					canUploadToTaskInbox={false}
					canUploadToWorkspaceInbox
					uploadDisabledReason="当前任务处于只读列（Done），不允许继续向任务 Inbox 写入文件。"
				/>,
			);
		});

		const buttons = Array.from(container.querySelectorAll("button"));
		const taskUploadBtn = buttons.find((b) => b.textContent?.includes("上传到任务 Inbox"));
		const wsUploadBtn = buttons.find((b) => b.textContent?.includes("上传到 Workspace Inbox"));
		expect(taskUploadBtn?.disabled).toBe(true);
		expect(wsUploadBtn?.disabled).toBe(false);
		expect(container.textContent).toContain("当前任务处于只读列（Done）");
	});

	it("拖过子元素保持高亮，只有上传任务 Inbox 携带任务代次，项目 Inbox 显示实际 Shadow 落点", async () => {
		const workspaceId = "peer12345678~ws-alpha";
		const taskId = "t-1";
		const createdAt = 1_700_000_000_000;
		fileExchangeQueryMocks.list.mockResolvedValue({
			ok: true,
			workspaceId,
			taskId,
			taskInbox: [],
			taskOutbox: [],
			workspaceInbox: [],
		});
		fileExchangeQueryMocks.getWorkspaceInboxSettings.mockResolvedValue({
			ok: true,
			workspaceId,
			settings: {
				configuredMode: "repo_subdir",
				effectiveMode: "repo_subdir",
				repoRelativeDir: ".kanban-inbox",
				repositoryVisibility: "private",
				repositoryVisibilityReason: "private",
				openRepoGuardApplied: false,
				shadowWorkspaceRootPath: "/tmp/shadow",
			},
		});
		await act(async () =>
			root.render(
				<TaskFileExchangePanel
					workspaceId={workspaceId}
					taskId={taskId}
					taskIncarnationCreatedAtEpochMs={createdAt}
					isRemotePeerProject
					isVisible
					canUploadToTaskInbox
					canUploadToWorkspaceInbox
				/>,
			),
		);
		const panel = container.querySelector<HTMLElement>('[data-testid="task-file-exchange-panel"]')!;
		const workspaceTab = Array.from(panel.querySelectorAll("button")).find((button) =>
			button.textContent?.trim().startsWith("Workspace Inbox ("),
		)!;
		await act(async () => {
			panel.dispatchEvent(new Event("dragover", { bubbles: true }));
			panel.dispatchEvent(new MouseEvent("dragleave", { bubbles: true, relatedTarget: workspaceTab }));
		});
		expect(panel.classList.contains("ring-accent")).toBe(true);
		const file = new File(["hello"], "notes.txt");
		async function drop() {
			const event = new Event("drop", { bubbles: true, cancelable: true });
			Object.defineProperty(event, "dataTransfer", { value: { files: [file] } });
			await act(async () => {
				panel.dispatchEvent(event);
			});
		}
		await drop();
		expect(panel.classList.contains("ring-accent")).toBe(false);
		expect(fileExchangeQueryMocks.uploadFile).toHaveBeenCalledWith({
			workspaceId,
			targetKind: "task_inbox",
			taskId,
			expectedTargetTaskIncarnationCreatedAtEpochMs: createdAt,
			file,
			note: undefined,
		});
		await act(async () => workspaceTab.click());
		expect(container.textContent).toContain("私有 Shadow 工作区目录");
		expect(container.textContent).not.toContain(".kanban-inbox/");
		await drop();
		expect(fileExchangeQueryMocks.uploadFile).toHaveBeenLastCalledWith({
			workspaceId,
			targetKind: "workspace_inbox",
			file,
			note: undefined,
		});
	});
});
