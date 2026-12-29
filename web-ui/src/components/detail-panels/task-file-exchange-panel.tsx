import { Copy, Download, FolderInput, Inbox, Package, RefreshCw, ShieldCheck, Upload } from "lucide-react";
import { type DragEvent, type ReactElement, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { showAppToast } from "@/components/app-toaster";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import {
	buildFileExchangeDownloadUrl,
	type FileExchangeInboxManifestItem,
	type FileExchangeListResult,
	type FileExchangeOutboxManifestItem,
	fileExchangeQueries,
} from "@/runtime/file-exchange-query";
import { writeTextToSystemClipboardWithInsecureContextFallback } from "@/utils/write-text-to-system-clipboard-with-insecure-context-fallback";

export interface TaskFileExchangePanelProps {
	workspaceId: string | null;
	taskId: string;
	taskIncarnationCreatedAtEpochMs: number;
	isRemotePeerProject: boolean;
	isVisible: boolean;
	canUploadToTaskInbox: boolean;
	uploadDisabledReason?: string | null;
	canUploadToWorkspaceInbox: boolean;
	headerNavigationContent?: ReactNode;
	headerEndActions?: ReactNode;
}

type ActiveFileExchangeTab = "task_inbox" | "task_outbox" | "workspace_inbox";

function formatFileSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function formatShortTime(epochMs: number): string {
	try {
		return new Date(epochMs).toLocaleString("zh-CN", {
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
		});
	} catch {
		return "";
	}
}

type WorkspaceInboxSettings = Awaited<ReturnType<typeof fileExchangeQueries.getWorkspaceInboxSettings>>["settings"];
const WORKSPACE_INBOX_MODE_LABELS: Record<WorkspaceInboxSettings["effectiveMode"], string> = {
	disabled: "已关闭",
	runtime_home_only: "仅受管目录（公开仓默认）",
	repo_subdir: "仓库内受管子目录",
};

function workspaceInboxModeLabel(settings: WorkspaceInboxSettings) {
	if (settings.effectiveMode !== "disabled" && settings.shadowWorkspaceRootPath) return "私有 Shadow 工作区目录";
	return WORKSPACE_INBOX_MODE_LABELS[settings.effectiveMode];
}

export function TaskFileExchangePanel({
	workspaceId,
	taskId,
	taskIncarnationCreatedAtEpochMs,
	isRemotePeerProject,
	isVisible,
	canUploadToTaskInbox,
	uploadDisabledReason = null,
	canUploadToWorkspaceInbox,
	headerNavigationContent,
	headerEndActions,
}: TaskFileExchangePanelProps): ReactElement {
	const [activeTab, setActiveTab] = useState<ActiveFileExchangeTab>("task_inbox");
	const [data, setData] = useState<FileExchangeListResult | null>(null);
	const [workspaceInboxSettings, setWorkspaceInboxSettings] = useState<WorkspaceInboxSettings | null>(null);
	const [isLoading, setIsLoading] = useState(false);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);
	const [isUploading, setIsUploading] = useState(false);
	const [isUpdatingWsMode, setIsUpdatingWsMode] = useState(false);
	const [isDragOver, setIsDragOver] = useState(false);
	const [uploadNote, setUploadNote] = useState("");
	const taskFileInputRef = useRef<HTMLInputElement | null>(null);
	const workspaceFileInputRef = useRef<HTMLInputElement | null>(null);
	const refreshRequestIdRef = useRef(0);

	const refresh = useCallback(async () => {
		if (!workspaceId) return;
		const requestId = refreshRequestIdRef.current + 1;
		refreshRequestIdRef.current = requestId;
		setIsLoading(true);
		setErrorMessage(null);
		try {
			const [listResult, wsSettings] = await Promise.all([
				fileExchangeQueries.list(workspaceId, { scope: "all", taskId }),
				fileExchangeQueries.getWorkspaceInboxSettings(workspaceId).catch(() => null),
			]);
			if (refreshRequestIdRef.current !== requestId) return;
			setData(listResult);
			setWorkspaceInboxSettings(wsSettings?.settings ?? null);
		} catch (error) {
			if (refreshRequestIdRef.current !== requestId) return;
			setErrorMessage(error instanceof Error ? error.message : String(error));
		} finally {
			if (refreshRequestIdRef.current === requestId) {
				setIsLoading(false);
			}
		}
	}, [workspaceId, taskId]);

	const handleChangeWorkspaceInboxMode = useCallback(
		async (nextMode: "disabled" | "runtime_home_only" | "repo_subdir") => {
			if (!workspaceId || isRemotePeerProject) return;
			setIsUpdatingWsMode(true);
			setErrorMessage(null);
			try {
				const updated = await fileExchangeQueries.setWorkspaceInboxSettings(workspaceId, { mode: nextMode });
				setWorkspaceInboxSettings(updated.settings);
				showAppToast({
					intent: "success",
					message: `Workspace Inbox 模式已更新为${workspaceInboxModeLabel(updated.settings)}`,
				});
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				setErrorMessage(msg);
				showAppToast({ intent: "danger", message: msg });
			} finally {
				setIsUpdatingWsMode(false);
			}
		},
		[workspaceId, isRemotePeerProject],
	);

	const effectiveCanUploadToWorkspaceInbox =
		canUploadToWorkspaceInbox && workspaceInboxSettings?.effectiveMode !== "disabled";

	useEffect(() => {
		if (!isVisible || !workspaceId) return;
		void refresh();
	}, [isVisible, workspaceId, refresh]);

	const handleUploadFiles = useCallback(
		async (files: File[], targetKind: "task_inbox" | "workspace_inbox") => {
			if (!workspaceId || files.length === 0) return;
			setIsUploading(true);
			setErrorMessage(null);
			let succeededCount = 0;
			let lastError: string | null = null;
			try {
				for (const file of files) {
					try {
						await fileExchangeQueries.uploadFile({
							workspaceId,
							...(targetKind === "task_inbox"
								? {
										targetKind,
										taskId,
										expectedTargetTaskIncarnationCreatedAtEpochMs: taskIncarnationCreatedAtEpochMs,
									}
								: { targetKind }),
							file,
							note: uploadNote.trim() || undefined,
						});
						succeededCount += 1;
					} catch (error) {
						lastError = error instanceof Error ? error.message : String(error);
					}
				}
				if (succeededCount > 0) {
					showAppToast({
						intent: "success",
						message: `已上传 ${succeededCount} 个文件到${targetKind === "task_inbox" ? "任务只读 Inbox" : "项目 Workspace Inbox"}。`,
					});
					setUploadNote("");
					setActiveTab(targetKind);
					await refresh();
				}
				if (lastError) {
					setErrorMessage(lastError);
					showAppToast({ intent: "danger", message: lastError });
				}
			} finally {
				setIsUploading(false);
			}
		},
		[workspaceId, taskId, taskIncarnationCreatedAtEpochMs, uploadNote, refresh],
	);

	const handleDrop = useCallback(
		(event: DragEvent<HTMLDivElement>) => {
			event.preventDefault();
			setIsDragOver(false);
			const targetKind: "task_inbox" | "workspace_inbox" =
				activeTab === "workspace_inbox" ? "workspace_inbox" : "task_inbox";
			const allowed = targetKind === "task_inbox" ? canUploadToTaskInbox : effectiveCanUploadToWorkspaceInbox;
			if (!allowed || isUploading) return;
			const droppedFiles = Array.from(event.dataTransfer.files ?? []);
			if (droppedFiles.length > 0) {
				void handleUploadFiles(droppedFiles, targetKind);
			}
		},
		[activeTab, canUploadToTaskInbox, effectiveCanUploadToWorkspaceInbox, isUploading, handleUploadFiles],
	);

	const handleCopyPath = useCallback(async (text: string) => {
		try {
			await writeTextToSystemClipboardWithInsecureContextFallback(text);
			showAppToast({ intent: "success", message: "已复制只读路径" });
		} catch (error) {
			showAppToast({
				intent: "danger",
				message: `复制失败：${error instanceof Error ? error.message : String(error)}`,
			});
		}
	}, []);

	const taskInbox = data?.taskInbox ?? [];
	const taskOutbox = data?.taskOutbox ?? [];
	const workspaceInbox = data?.workspaceInbox ?? [];

	const renderInboxList = (
		entries: FileExchangeInboxManifestItem[],
		scope: "task_inbox" | "workspace_inbox",
		emptyText: string,
	) => {
		if (entries.length === 0) {
			return <p className="py-6 text-center text-xs text-text-tertiary">{emptyText}</p>;
		}
		return (
			<div className="flex flex-col gap-2">
				{entries.map((entry) => (
					<div key={entry.transferId} className="rounded-md border border-border bg-surface-1 p-2.5 text-xs">
						<div className="flex flex-wrap items-center justify-between gap-1.5">
							<div className="flex min-w-0 items-center gap-1.5">
								<span className="font-mono text-[11px] font-medium text-text-primary">{entry.transferId}</span>
								<span className="rounded bg-surface-3 px-1.5 py-0.5 text-[10px] text-text-secondary">
									{entry.sourceAttribution.instanceDisplayName ?? entry.sourceAttribution.originKind}
									{entry.sourceAttribution.taskId ? ` / ${entry.sourceAttribution.taskId}` : ""}
								</span>
							</div>
							<span className="text-[11px] text-text-tertiary">
								{entry.fileCount} 文件 · {formatFileSize(entry.totalBytes)} ·{" "}
								{formatShortTime(entry.receivedAtEpochMs)}
							</span>
						</div>
						{entry.note ? <p className="mt-1 text-[11px] text-text-secondary">备注：{entry.note}</p> : null}
						<div className="mt-1 flex items-center justify-between gap-2 text-[10px] text-text-tertiary">
							<span className="truncate font-mono" title={entry.landedDirectoryPath}>
								SHA-256: {entry.payloadSha256.slice(0, 12)}… · {entry.landedDirectoryPath}
							</span>
							<button
								type="button"
								onClick={() => void handleCopyPath(entry.landedDirectoryPath)}
								className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-text-secondary hover:bg-surface-3 hover:text-text-primary"
								title="复制只读目录路径"
							>
								<Copy className="h-3 w-3" />
								复制路径
							</button>
						</div>
						<ul className="mt-2 flex flex-col gap-1 border-t border-border/60 pt-1.5">
							{entry.files.map((file) => (
								<li key={file.relativePath} className="flex items-center justify-between gap-2 text-[11px]">
									<span className="truncate font-mono text-text-primary" title={file.relativePath}>
										{file.relativePath}
									</span>
									<div className="flex shrink-0 items-center gap-2">
										<span className="text-[10px] text-text-tertiary">{formatFileSize(file.byteLength)}</span>
										{workspaceId ? (
											<a
												href={buildFileExchangeDownloadUrl({
													workspaceId,
													scope,
													taskId: scope === "task_inbox" ? taskId : null,
													entryId: entry.transferId,
													relativePath: file.relativePath,
												})}
												download
												className="inline-flex items-center gap-1 rounded border border-border bg-surface-2 px-1.5 py-0.5 text-[11px] text-text-primary hover:bg-surface-3"
											>
												<Download className="h-3 w-3" />
												下载
											</a>
										) : null}
									</div>
								</li>
							))}
						</ul>
					</div>
				))}
			</div>
		);
	};

	const renderOutboxList = (entries: FileExchangeOutboxManifestItem[]) => {
		if (entries.length === 0) {
			return (
				<p className="py-6 text-center text-xs text-text-tertiary">
					暂无已发布的 Outbox 包（可在任务内运行 <code className="font-mono">kanban task file publish</code>{" "}
					发布）。
				</p>
			);
		}
		return (
			<div className="flex flex-col gap-2">
				{entries.map((entry) => (
					<div key={entry.packageId} className="rounded-md border border-border bg-surface-1 p-2.5 text-xs">
						<div className="flex flex-wrap items-center justify-between gap-1.5">
							<div className="flex min-w-0 items-center gap-1.5">
								<span className="font-mono text-[11px] font-medium text-text-primary">{entry.packageId}</span>
								{entry.label ? (
									<span className="rounded bg-surface-3 px-1.5 py-0.5 text-[10px] text-text-secondary">
										{entry.label}
									</span>
								) : null}
							</div>
							<span className="text-[11px] text-text-tertiary">
								{entry.fileCount} 文件 · {formatFileSize(entry.totalBytes)} ·{" "}
								{formatShortTime(entry.createdAtEpochMs)}
							</span>
						</div>
						{entry.note ? <p className="mt-1 text-[11px] text-text-secondary">备注：{entry.note}</p> : null}
						<div className="mt-1 flex items-center justify-between gap-2 text-[10px] text-text-tertiary">
							<span className="font-mono">SHA-256: {entry.archiveSha256.slice(0, 12)}…</span>
							{workspaceId ? (
								<a
									href={buildFileExchangeDownloadUrl({
										workspaceId,
										scope: "task_outbox_archive",
										taskId,
										entryId: entry.packageId,
									})}
									download
									className="inline-flex items-center gap-1 rounded border border-border bg-surface-2 px-1.5 py-0.5 text-[10px] text-text-primary hover:bg-surface-3"
								>
									<Download className="h-3 w-3" />
									整包下载 (.kpa)
								</a>
							) : null}
						</div>
						<ul className="mt-2 flex flex-col gap-1 border-t border-border/60 pt-1.5">
							{entry.files.map((file) => (
								<li key={file.relativePath} className="flex items-center justify-between gap-2 text-[11px]">
									<span className="truncate font-mono text-text-primary" title={file.relativePath}>
										{file.relativePath}
									</span>
									<div className="flex shrink-0 items-center gap-2">
										<span className="text-[10px] text-text-tertiary">{formatFileSize(file.byteLength)}</span>
										{workspaceId ? (
											<a
												href={buildFileExchangeDownloadUrl({
													workspaceId,
													scope: "task_outbox",
													taskId,
													entryId: entry.packageId,
													relativePath: file.relativePath,
												})}
												download
												className="inline-flex items-center gap-1 rounded border border-border bg-surface-2 px-1.5 py-0.5 text-[11px] text-text-primary hover:bg-surface-3"
											>
												<Download className="h-3 w-3" />
												下载
											</a>
										) : null}
									</div>
								</li>
							))}
						</ul>
					</div>
				))}
			</div>
		);
	};

	return (
		<div
			data-testid="task-file-exchange-panel"
			className={cn(
				"flex h-full min-h-0 flex-col bg-surface-0 text-text-primary",
				isDragOver ? "ring-2 ring-inset ring-accent" : "",
			)}
			onDragOver={(event) => {
				event.preventDefault();
				setIsDragOver(true);
			}}
			onDragLeave={(event) => {
				if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
				setIsDragOver(false);
			}}
			onDrop={handleDrop}
		>
			<div className="flex h-8 shrink-0 items-center justify-between gap-1 border-b border-border px-2">
				<div className="flex min-w-0 items-center gap-1.5">
					{headerNavigationContent ?? <span className="text-xs font-medium">文件交换</span>}
					{isRemotePeerProject ? (
						<span className="rounded bg-surface-3 px-1.5 py-0.5 text-[10px] text-text-secondary">跨实例直通</span>
					) : null}
				</div>
				<div className="flex shrink-0 items-center gap-1">
					<Button
						type="button"
						variant="ghost"
						size="xs"
						aria-label="刷新文件交换列表"
						disabled={isLoading || !workspaceId}
						onClick={() => void refresh()}
					>
						<RefreshCw className={cn("h-3.5 w-3.5", isLoading ? "animate-spin" : "")} />
					</Button>
					{headerEndActions}
				</div>
			</div>

			{/* 顶部上传动作栏 */}
			<div className="flex flex-col gap-2 border-b border-border bg-surface-1/60 p-2.5">
				<div className="flex flex-wrap items-center gap-1.5">
					<input
						ref={taskFileInputRef}
						type="file"
						multiple
						className="hidden"
						onChange={(event) => {
							const files = Array.from(event.target.files ?? []);
							event.target.value = "";
							if (files.length > 0) void handleUploadFiles(files, "task_inbox");
						}}
					/>
					<input
						ref={workspaceFileInputRef}
						type="file"
						multiple
						className="hidden"
						onChange={(event) => {
							const files = Array.from(event.target.files ?? []);
							event.target.value = "";
							if (files.length > 0) void handleUploadFiles(files, "workspace_inbox");
						}}
					/>
					<Button
						type="button"
						variant="default"
						size="xs"
						disabled={!workspaceId || !canUploadToTaskInbox || isUploading}
						onClick={() => taskFileInputRef.current?.click()}
					>
						{isUploading ? <Spinner size={12} /> : <Upload className="mr-1 h-3 w-3" />}
						上传到任务 Inbox
					</Button>
					<Button
						type="button"
						variant="ghost"
						size="xs"
						disabled={!workspaceId || !effectiveCanUploadToWorkspaceInbox || isUploading}
						onClick={() => workspaceFileInputRef.current?.click()}
					>
						<FolderInput className="mr-1 h-3 w-3" />
						上传到 Workspace Inbox
					</Button>
				</div>
				<div className="flex items-center gap-2">
					<input
						type="text"
						value={uploadNote}
						onChange={(event) => setUploadNote(event.target.value)}
						placeholder="可选上传备注（支持拖放文件到此面板）"
						aria-label="文件上传备注"
						maxLength={200}
						className="w-full rounded border border-border bg-surface-0 px-2 py-1 text-xs text-text-primary placeholder:text-text-tertiary focus-visible:outline-1 focus-visible:outline-accent"
					/>
				</div>
				{uploadDisabledReason ? (
					<p className="text-[11px] text-text-tertiary" role="note">
						{uploadDisabledReason}
					</p>
				) : (
					<p className="flex items-center gap-1 text-[10px] text-text-tertiary">
						<ShieldCheck className="h-3 w-3 shrink-0" />
						双隔离只读落盘（去 +x、凭据自动硬拦截），绝不直写任务 Git 工作树。
					</p>
				)}
			</div>

			{/* 作用域切换标签 */}
			<div className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-1.5 text-xs">
				<button
					type="button"
					onClick={() => setActiveTab("task_inbox")}
					className={cn(
						"inline-flex items-center gap-1 rounded px-2 py-1 text-xs",
						activeTab === "task_inbox"
							? "bg-surface-3 font-medium text-text-primary"
							: "text-text-secondary hover:bg-surface-2",
					)}
				>
					<Inbox className="h-3 w-3" />
					任务 Inbox ({taskInbox.length})
				</button>
				<button
					type="button"
					onClick={() => setActiveTab("task_outbox")}
					className={cn(
						"inline-flex items-center gap-1 rounded px-2 py-1 text-xs",
						activeTab === "task_outbox"
							? "bg-surface-3 font-medium text-text-primary"
							: "text-text-secondary hover:bg-surface-2",
					)}
				>
					<Package className="h-3 w-3" />
					任务 Outbox ({taskOutbox.length})
				</button>
				<button
					type="button"
					onClick={() => setActiveTab("workspace_inbox")}
					className={cn(
						"inline-flex items-center gap-1 rounded px-2 py-1 text-xs",
						activeTab === "workspace_inbox"
							? "bg-surface-3 font-medium text-text-primary"
							: "text-text-secondary hover:bg-surface-2",
					)}
				>
					<FolderInput className="h-3 w-3" />
					Workspace Inbox ({workspaceInbox.length})
				</button>
			</div>

			{errorMessage ? (
				<div className="mx-2.5 mt-2 rounded border border-status-red/40 bg-status-red/10 px-2.5 py-1.5 text-xs text-status-red">
					{errorMessage}
				</div>
			) : null}

			<div className="min-h-0 flex-1 overflow-y-auto p-2.5">
				{activeTab === "workspace_inbox" && workspaceInboxSettings ? (
					<div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-surface-1 px-2.5 py-1.5 text-[11px] text-text-secondary">
						<span>
							项目接收模式：
							<strong>{workspaceInboxModeLabel(workspaceInboxSettings)}</strong>
							{workspaceInboxSettings.effectiveMode === "repo_subdir" &&
							!workspaceInboxSettings.shadowWorkspaceRootPath ? (
								<code className="ml-1.5 rounded bg-surface-3 px-1 py-px font-mono text-[10px]">
									{workspaceInboxSettings.repoRelativeDir}/
								</code>
							) : null}
						</span>
						{!isRemotePeerProject ? (
							<select
								aria-label="项目 Workspace Inbox 模式"
								value={workspaceInboxSettings.effectiveMode}
								disabled={isUpdatingWsMode}
								onChange={(event) => {
									const val = event.target.value;
									if (val === "disabled" || val === "runtime_home_only" || val === "repo_subdir") {
										void handleChangeWorkspaceInboxMode(val);
									}
								}}
								className="rounded border border-border bg-surface-0 px-1.5 py-0.5 text-[11px] text-text-primary"
							>
								<option value="runtime_home_only">仅受管目录（公开仓默认）</option>
								<option value="repo_subdir">仓库内受管子目录</option>
								<option value="disabled">已关闭</option>
							</select>
						) : null}
					</div>
				) : null}

				{isLoading && !data ? (
					<div className="flex items-center justify-center py-8">
						<Spinner size={16} />
					</div>
				) : activeTab === "task_inbox" ? (
					renderInboxList(taskInbox, "task_inbox", "当前任务 Inbox 暂无接收文件。")
				) : activeTab === "task_outbox" ? (
					renderOutboxList(taskOutbox)
				) : (
					renderInboxList(workspaceInbox, "workspace_inbox", "当前项目 Workspace Inbox 暂无接收文件。")
				)}
			</div>
		</div>
	);
}
