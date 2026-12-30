import { looksLikePeerKanbanInstanceQualifiedWorkspaceId } from "@runtime-peer-kanban-instance-qualified-workspace-id";
import { ExternalLink, Maximize2, Minimize2, RefreshCw, X } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { useExpandedForegroundViewNavigation } from "@/expanded-foreground-view/expanded-foreground-view-context";
import { buildExpandedForegroundViewUrl } from "@/expanded-foreground-view/expanded-foreground-view-navigation";
import { ExpandedForegroundViewSurface } from "@/expanded-foreground-view/expanded-foreground-view-surface";
import { useExpandedForegroundViewSurface } from "@/expanded-foreground-view/use-expanded-foreground-view-surface";
import { useRecoverableForegroundRead } from "@/expanded-foreground-view/use-recoverable-foreground-read";
import { buildProjectTaskDeepLinkUrl } from "@/hooks/app-utils";
import { usePageActive } from "@/hooks/use-page-activity";
import type { useTaskVisualizationArtifacts } from "@/hooks/use-task-visualization-artifacts";
import { fetchVisualizationRevisions, prepareTaskVisualizationPreview } from "@/runtime/task-visualization-query";

export function TaskVisualizationArtifactsPanel({
	workspaceId,
	taskId,
	controller,
	headerNavigationContent,
	headerEndActions,
	onClosePreview,
	taskIncarnationCreatedAtEpochMs,
	detachedForeground = false,
	initialSelection,
}: {
	headerNavigationContent?: ReactNode;
	headerEndActions?: ReactNode;
	workspaceId: string | null;
	taskId: string;
	controller: ReturnType<typeof useTaskVisualizationArtifacts>;
	onClosePreview?: () => void;
	taskIncarnationCreatedAtEpochMs?: number;
	detachedForeground?: boolean;
	initialSelection?: { visualizationArtifactId: string; revisionId?: string };
}) {
	const remote = workspaceId !== null && looksLikePeerKanbanInstanceQualifiedWorkspaceId(workspaceId);
	const [assetWarning, setAssetWarning] = useState(false);
	const [renewedSelection, setRenewedSelection] = useState<number | null>(null);
	const iframeRef = useRef<HTMLIFrameElement>(null);
	const activePreparedPreview = useRef<{
		prepared: Awaited<ReturnType<typeof prepareTaskVisualizationPreview>>;
		selectionRequestKey: number;
	} | null>(null);
	const contentLoadTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
	const selectorRef = useRef<HTMLSelectElement>(null);
	const [isPanelIntersecting, setIsPanelIntersecting] = useState(false);
	const [isDocumentForeground, setIsDocumentForeground] = useState(
		() => document.visibilityState === "visible" && (remote || document.hasFocus()),
	);
	const [preparationRequestKey, setPreparationRequestKey] = useState<number | null>(null);
	const [prepared, setPrepared] = useState<
		(Awaited<ReturnType<typeof prepareTaskVisualizationPreview>> & { preparedSelectionRequestKey: number }) | null
	>(null);
	const [previewError, setPreviewError] = useState<string | null>(null);
	const [isPreparing, setIsPreparing] = useState(false);
	const navigation = useExpandedForegroundViewNavigation();
	const selection = controller.selection;
	const { visualizationArtifactId, revisionId, selectionRequestKey } = selection ?? {};
	const selectedArtifact = controller.artifacts.find(
		(artifact) => artifact.visualizationArtifactId === visualizationArtifactId,
	);
	const target = useMemo(
		() =>
			workspaceId && taskIncarnationCreatedAtEpochMs !== undefined
				? {
						viewKind: "task_visualization" as const,
						workspaceId,
						taskId,
						taskIncarnationCreatedAtEpochMs,
						visualizationArtifactId,
						revisionId:
							revisionId ??
							(prepared && prepared.artifact.visualizationArtifactId === visualizationArtifactId
								? prepared.artifact.revisionId
								: undefined),
					}
				: null,
		[
			workspaceId,
			taskId,
			taskIncarnationCreatedAtEpochMs,
			visualizationArtifactId,
			revisionId,
			prepared?.artifact.visualizationArtifactId,
			prepared?.artifact.revisionId,
		],
	);
	const surface = useExpandedForegroundViewSurface(target, detachedForeground);
	const panelRef = surface.elementRef;
	const isExpanded = surface.isExpanded;
	const preparedForNavigationRef = useRef(prepared);
	preparedForNavigationRef.current = prepared;
	const collapseForegroundRef = useRef(surface.close);
	collapseForegroundRef.current = () => {
		if (surface.isExpanded) surface.close();
	};
	const [hasAlignedExpandedSelection, setHasAlignedExpandedSelection] = useState(false);
	const [alignedInitialSelectionKey, setAlignedInitialSelectionKey] = useState<string | null>(null);
	const initialSelectionKey = JSON.stringify([workspaceId, taskId, initialSelection]);
	const requestedInitialSelection =
		initialSelection && alignedInitialSelectionKey !== initialSelectionKey
			? initialSelection
			: isExpanded && !hasAlignedExpandedSelection && navigation?.target?.viewKind === "task_visualization"
				? navigation.target
				: null;
	const panelExposed = isPanelIntersecting && (!navigation?.target || isExpanded);
	const pageActive = usePageActive();
	const isActiveForegroundPanel = pageActive && panelExposed && isDocumentForeground;
	useEffect(() => {
		if (!panelExposed) return;
		controller.setPanelVisible(true);
		return () => controller.setPanelVisible(false);
	}, [panelExposed, controller.setPanelVisible]);
	const readRevisions = useCallback(
		(signal: AbortSignal) =>
			fetchVisualizationRevisions(workspaceId ?? "", taskId, visualizationArtifactId ?? "", signal),
		[workspaceId, taskId, visualizationArtifactId],
	);
	const showHistory = Boolean(selectedArtifact && selectedArtifact.versionNumber > 1);
	const history = useRecoverableForegroundRead({
		identity: JSON.stringify([workspaceId, taskId, visualizationArtifactId, selectedArtifact?.versionNumber]),
		read: readRevisions,
		enabled: showHistory && isActiveForegroundPanel,
		timeoutMs: remote ? 21_000 : undefined,
		pauseWhileDocumentHidden: true,
	});
	const needsInitialSelectionAlignment =
		requestedInitialSelection?.visualizationArtifactId !== undefined &&
		(requestedInitialSelection.visualizationArtifactId !== visualizationArtifactId ||
			(requestedInitialSelection.revisionId !== undefined && requestedInitialSelection.revisionId !== revisionId));
	const initialSelectionError =
		requestedInitialSelection?.visualizationArtifactId !== undefined &&
		!controller.isLoading &&
		!controller.error &&
		!controller.artifacts.some(
			(artifact) => artifact.visualizationArtifactId === requestedInitialSelection.visualizationArtifactId,
		)
			? "未找到链接指定的可视化产物。"
			: null;
	const canPrepareSelection =
		selectionRequestKey !== undefined &&
		preparationRequestKey === selectionRequestKey &&
		!needsInitialSelectionAlignment;
	useEffect(() => {
		const receiveNavigation = (event: MessageEvent) => {
			const active = activePreparedPreview.current;
			const current = preparedForNavigationRef.current;
			if (
				current &&
				event.source === iframeRef.current?.contentWindow &&
				event.origin === "null" &&
				event.data?.type === "kanban_visualization_request_collapse_foreground_view" &&
				event.data.contentLoadConfirmationId === current.contentLoadConfirmationId &&
				event.data.workspaceId === current.artifact.workspaceId &&
				event.data.taskId === current.artifact.taskId &&
				event.data.visualizationArtifactId === current.artifact.visualizationArtifactId &&
				event.data.revisionId === current.artifact.revisionId
			)
				collapseForegroundRef.current();
			if (
				current &&
				event.source === iframeRef.current?.contentWindow &&
				event.origin === "null" &&
				event.data?.type === "kanban_visualization_content_failed" &&
				remote &&
				typeof event.data.status === "number" &&
				((event.data.contentLoadConfirmationId === current.contentLoadConfirmationId &&
					event.data.workspaceId === current.artifact.workspaceId &&
					event.data.taskId === current.artifact.taskId &&
					event.data.visualizationArtifactId === current.artifact.visualizationArtifactId &&
					event.data.revisionId === current.artifact.revisionId) ||
					(event.data.status === 410 &&
						typeof event.data.missingHandle === "string" &&
						/^[0-9a-f-]{36}$/u.test(event.data.missingHandle) &&
						current.contentRelativeUrl.startsWith(
							`/api/task-visualization-content/peer/${event.data.missingHandle}/`,
						)))
			) {
				if (event.data.status === 424) {
					setAssetWarning(true);
					return;
				}
				if (event.data.status === 410 && renewedSelection !== current.preparedSelectionRequestKey) {
					setRenewedSelection(current.preparedSelectionRequestKey);
					return;
				}
				if (contentLoadTimeout.current) clearTimeout(contentLoadTimeout.current);
				contentLoadTimeout.current = null;
				activePreparedPreview.current = null;
				setPrepared(null);
				setIsPreparing(false);
				const reasons: Record<number, string> = {
					401: "所属设备已拒绝授权，请重新配对。",
					403: "配对或授权已变更，请重新核对。",
					404: "指定资源不存在或已损坏。",
					410: "预览凭据已过期，请重试预览。",
					426: "两端协议版本不一致，请升级两端。",
					502: "所属设备返回了无效资源。",
				};
				setPreviewError(reasons[event.data.status] ?? "所属设备暂时不可达，请重试。");
				return;
			}
			if (
				active &&
				event.source === iframeRef.current?.contentWindow &&
				event.origin === "null" &&
				event.data?.type === "kanban_visualization_content_loaded" &&
				typeof active.prepared.contentLoadConfirmationId === "string" &&
				event.data.contentLoadConfirmationId === active.prepared.contentLoadConfirmationId &&
				event.data.workspaceId === active.prepared.artifact.workspaceId &&
				event.data.taskId === active.prepared.artifact.taskId &&
				event.data.visualizationArtifactId === active.prepared.artifact.visualizationArtifactId &&
				event.data.revisionId === active.prepared.artifact.revisionId
			) {
				if (contentLoadTimeout.current) clearTimeout(contentLoadTimeout.current);
				contentLoadTimeout.current = null;
				setIsPreparing(false);
				activePreparedPreview.current = null;
				controller.acknowledgeRenderedPreview(active.prepared.artifact, active.selectionRequestKey);
			}
			if (
				event.source === iframeRef.current?.contentWindow &&
				event.origin === "null" &&
				event.data?.type === "kanban_visualization_request_artifact_selector"
			)
				selectorRef.current?.focus();
		};
		window.addEventListener("message", receiveNavigation);
		return () => window.removeEventListener("message", receiveNavigation);
	}, [controller.acknowledgeRenderedPreview, remote, renewedSelection]);
	useEffect(() => {
		const panel = panelRef.current;
		if (!panel || typeof IntersectionObserver === "undefined") {
			setIsPanelIntersecting(true);
			return;
		}
		const observer = new IntersectionObserver((entries) => {
			const latestPanelIntersectionEntry = entries.at(-1);
			if (latestPanelIntersectionEntry) setIsPanelIntersecting(latestPanelIntersectionEntry.isIntersecting);
		});
		observer.observe(panel);
		return () => observer.disconnect();
	}, []);
	useEffect(() => {
		const updateForeground = () =>
			setIsDocumentForeground(document.visibilityState === "visible" && (remote || document.hasFocus()));
		updateForeground();
		document.addEventListener("visibilitychange", updateForeground);
		window.addEventListener("focus", updateForeground);
		window.addEventListener("blur", updateForeground);
		return () => {
			document.removeEventListener("visibilitychange", updateForeground);
			window.removeEventListener("focus", updateForeground);
			window.removeEventListener("blur", updateForeground);
		};
	}, [remote]);
	useEffect(() => {
		setHasAlignedExpandedSelection(false);
	}, [workspaceId, taskId, isExpanded]);
	useEffect(() => {
		if (!isActiveForegroundPanel) return;
		if (requestedInitialSelection?.visualizationArtifactId !== undefined) {
			if (controller.isLoading || controller.error) return;
			const artifact = controller.artifacts.find(
				(entry) => entry.visualizationArtifactId === requestedInitialSelection.visualizationArtifactId,
			);
			if (!artifact) return;
			setAlignedInitialSelectionKey(initialSelectionKey);
			setHasAlignedExpandedSelection(true);
			if (needsInitialSelectionAlignment)
				controller.selectArtifact({
					...artifact,
					revisionId: requestedInitialSelection.revisionId ?? artifact.revisionId,
				});
			return;
		}
		if (isExpanded) setHasAlignedExpandedSelection(true);
		controller.ensureDefaultSelection();
	}, [
		isActiveForegroundPanel,
		isExpanded,
		requestedInitialSelection,
		needsInitialSelectionAlignment,
		initialSelectionKey,
		controller.artifacts,
		controller.isLoading,
		controller.error,
		controller.selectArtifact,
		controller.ensureDefaultSelection,
	]);
	useEffect(() => {
		if (isActiveForegroundPanel && !needsInitialSelectionAlignment && selection)
			setPreparationRequestKey(selection.selectionRequestKey);
	}, [isActiveForegroundPanel, needsInitialSelectionAlignment, selection]);
	useEffect(() => {
		activePreparedPreview.current = null;
		setPrepared(null);
		setPreviewError(null);
		setAssetWarning(false);
		setIsPreparing(false);
		if (!workspaceId || !visualizationArtifactId || !canPrepareSelection) return;
		const abort = new AbortController();
		setIsPreparing(true);
		const failPreview = (reason: string) => {
			abort.abort();
			activePreparedPreview.current = null;
			setPrepared(null);
			setPreviewError(reason);
			setIsPreparing(false);
			controller.failAutomaticPreview(selectionRequestKey, reason);
		};
		contentLoadTimeout.current = setTimeout(() => failPreview("内容未在 30 秒内确认成功加载，请重试预览。"), 30_000);
		void prepareTaskVisualizationPreview(workspaceId, taskId, visualizationArtifactId, revisionId, abort.signal).then(
			(result) => {
				if (!abort.signal.aborted) {
					activePreparedPreview.current = { prepared: result, selectionRequestKey: selectionRequestKey ?? 0 };
					setPrepared({ ...result, preparedSelectionRequestKey: selectionRequestKey ?? 0 });
				}
			},
			(error: unknown) => {
				if (!abort.signal.aborted) {
					if (contentLoadTimeout.current) clearTimeout(contentLoadTimeout.current);
					contentLoadTimeout.current = null;
					failPreview(error instanceof Error ? error.message : String(error));
				}
			},
		);
		return () => {
			abort.abort();
			activePreparedPreview.current = null;
			if (contentLoadTimeout.current) clearTimeout(contentLoadTimeout.current);
			contentLoadTimeout.current = null;
		};
	}, [
		workspaceId,
		taskId,
		visualizationArtifactId,
		revisionId,
		selectionRequestKey,
		canPrepareSelection,
		renewedSelection,
		controller.failAutomaticPreview,
	]);
	useEffect(() => {
		if (!isExpanded || !hasAlignedExpandedSelection) return;
		if (!target || !navigation || navigation.target?.viewKind !== "task_visualization") return;
		if (!target.visualizationArtifactId) return;
		if (
			navigation.target.visualizationArtifactId !== target.visualizationArtifactId ||
			navigation.target.revisionId !== target.revisionId
		)
			navigation.open(target, navigation.ownerSurfaceId ?? undefined);
	}, [isExpanded, hasAlignedExpandedSelection, target, navigation]);
	const validPrepared =
		prepared?.artifact.workspaceId === workspaceId &&
		prepared.artifact.taskId === taskId &&
		prepared.artifact.visualizationArtifactId === visualizationArtifactId &&
		prepared.preparedSelectionRequestKey === selectionRequestKey
			? prepared
			: null;
	// 已经展示的动态页面也可能在 24 小时后继续请求资源。可见时续备同一修订。
	useEffect(() => {
		if (!remote || !validPrepared || !isActiveForegroundPanel) return;
		const remaining = validPrepared.contentAccessExpiresAtMs - Date.now();
		const timer = setTimeout(() => controller.selectArtifact(validPrepared.artifact), Math.max(1000, remaining));
		return () => clearTimeout(timer);
	}, [remote, validPrepared, isActiveForegroundPanel, controller.selectArtifact]);
	const hasNewRevision =
		validPrepared && selectedArtifact && validPrepared.artifact.revisionId !== selectedArtifact.revisionId;
	const attribution = controller.taskAttribution ?? validPrepared?.taskAttribution;
	const taskTitle =
		attribution?.workspaceId === workspaceId && attribution.taskId === taskId ? attribution.taskTitle : null;
	const selectArtifactFromPanel = (artifact: (typeof controller.artifacts)[number]) => {
		// 在同一次选择里同步独立页地址，避免把随后显式打开的其他链接当成旧选择。
		if (detachedForeground && window.location.pathname === "/task-visualization-preview") {
			const url = new URL(window.location.href);
			url.searchParams.set("visualizationArtifactId", artifact.visualizationArtifactId);
			url.searchParams.set("revisionId", artifact.revisionId);
			window.history.replaceState(window.history.state, "", url);
		}
		setAlignedInitialSelectionKey(initialSelectionKey);
		setHasAlignedExpandedSelection(isExpanded);
		controller.selectArtifact(artifact);
	};
	const retrySelectedRevision = () => {
		if (selectedArtifact)
			selectArtifactFromPanel({ ...selectedArtifact, revisionId: revisionId ?? selectedArtifact.revisionId });
	};
	const visualizationHeaderActions = (
		<>
			{validPrepared ? (
				<Tooltip content="在新标签页查看可视化" side="top">
					<a
						aria-label="在新标签页查看可视化"
						href={
							target && workspaceId
								? buildExpandedForegroundViewUrl(buildProjectTaskDeepLinkUrl(workspaceId, taskId), {
										...target,
										revisionId: validPrepared.artifact.revisionId,
									})
								: validPrepared.viewerRelativeUrl
						}
						target="_blank"
						rel="noopener noreferrer"
						className="inline-flex h-7 items-center gap-1 rounded-sm px-2 text-xs text-text-primary hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent"
					>
						<ExternalLink size={14} />
						<span className="hidden @min-[28rem]/visualization-panel:inline">新标签</span>
					</a>
				</Tooltip>
			) : null}
			<Tooltip content={isExpanded ? "退出全屏预览" : "全屏预览"} side="top">
				<Button
					variant="ghost"
					size="sm"
					className="h-7 px-2"
					aria-label={isExpanded ? "退出全屏预览" : "全屏预览"}
					onClick={isExpanded ? surface.close : surface.open}
				>
					{isExpanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
				</Button>
			</Tooltip>
			{onClosePreview ? (
				<Tooltip content="收起可视化预览" side="top">
					<Button
						variant="ghost"
						size="sm"
						className="h-7 px-2"
						aria-label="收起可视化预览"
						onClick={() => {
							if (isExpanded) surface.close();
							onClosePreview();
						}}
					>
						<X size={14} />
					</Button>
				</Tooltip>
			) : null}
		</>
	);
	return (
		<ExpandedForegroundViewSurface
			controller={surface}
			title="任务可视化"
			className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface-1"
		>
			<div className="@container/visualization-panel flex min-h-8 min-w-0 shrink-0 flex-wrap items-center gap-x-1 gap-y-0.5 border-b border-border px-2">
				{headerNavigationContent}
				{isExpanded || detachedForeground ? (
					<div
						role="note"
						aria-label="可视化任务署名"
						data-verification-anchor={`task-visualization-task-attribution:${workspaceId}:${taskId}`}
						className="flex max-w-24 min-w-0 items-center gap-1 overflow-hidden text-xs"
					>
						<span className="min-w-0 truncate text-text-secondary">
							任务 <code className="select-text text-text-primary">{taskId}</code>
						</span>
						<span className="min-w-0 truncate text-text-primary">{taskTitle ?? "任务名暂不可用"}</span>
					</div>
				) : null}
				<div className="ml-auto flex shrink-0 items-center gap-1">{visualizationHeaderActions}</div>
				{isExpanded ? null : headerEndActions}
			</div>
			<div className="flex h-8 min-w-0 shrink-0 items-center gap-1 border-b border-border px-2">
				<select
					ref={selectorRef}
					aria-label="选择可视化"
					className="h-7 min-w-0 flex-1 rounded-sm bg-surface-2 px-2 text-xs text-text-primary focus-visible:outline-2 focus-visible:outline-accent"
					value={visualizationArtifactId ?? ""}
					onChange={(event) => {
						const artifact = controller.artifacts.find(
							(entry) => entry.visualizationArtifactId === event.target.value,
						);
						if (artifact) selectArtifactFromPanel(artifact);
					}}
				>
					<option value="" disabled>
						选择可视化
					</option>
					{controller.artifacts.map((artifact) => (
						<option key={artifact.visualizationArtifactId} value={artifact.visualizationArtifactId}>
							{artifact.title} · 第 {artifact.versionNumber} 版
						</option>
					))}
				</select>
				{showHistory ? (
					<select
						aria-label="选择可视化版本"
						className="h-7 max-w-[40%] min-w-0 rounded-sm bg-surface-2 px-2 text-xs text-text-primary focus-visible:outline-2 focus-visible:outline-accent"
						value={revisionId ?? ""}
						disabled={!history.value?.length}
						onChange={(event) => {
							const artifact = history.value?.find((item) => item.revisionId === event.target.value);
							if (artifact) selectArtifactFromPanel(artifact);
						}}
					>
						{!history.value?.some((item) => item.revisionId === revisionId) ? (
							<option disabled value={revisionId ?? ""}>
								{history.loading ? "读取版本…" : "所选版本"}
							</option>
						) : null}
						{history.value?.map((item) => (
							<option key={item.revisionId} value={item.revisionId}>
								第 {item.versionNumber} 版{item.revisionId === selectedArtifact?.revisionId ? "（最新）" : ""}
							</option>
						))}
					</select>
				) : null}
				<Tooltip content={selectedArtifact ? "重新加载可视化" : "刷新可视化清单"} side="top">
					<Button
						variant="ghost"
						size="sm"
						className="h-7 px-2"
						aria-label={selectedArtifact ? "重新加载可视化" : "刷新可视化清单"}
						onClick={() => {
							void controller.refreshArtifacts();
							retrySelectedRevision();
						}}
					>
						<RefreshCw size={14} />
					</Button>
				</Tooltip>
			</div>
			{showHistory && history.error ? (
				<div role="alert" className="px-3 py-2 text-xs text-status-red">
					版本列表不可用：{history.error}
					<Button variant="ghost" size="sm" onClick={() => void history.refresh()}>
						重试
					</Button>
				</div>
			) : null}
			{controller.error ? (
				<div
					role="alert"
					className="flex items-center justify-between gap-2 border-b border-border px-3 py-2 text-xs text-status-red"
				>
					<span>清单暂不可用：{controller.error}</span>
					<Button variant="ghost" size="sm" onClick={() => void controller.refreshArtifacts()}>
						重试
					</Button>
				</div>
			) : null}
			{hasNewRevision && selectedArtifact ? (
				<div
					role="status"
					className="flex items-center justify-between gap-2 border-b border-border bg-surface-2 px-3 py-1 text-xs"
				>
					<span>
						当前第 {validPrepared?.artifact.versionNumber} 版，第 {selectedArtifact.versionNumber} 版已就绪
					</span>
					<Button variant="ghost" size="sm" onClick={() => selectArtifactFromPanel(selectedArtifact)}>
						加载最新版本
					</Button>
				</div>
			) : null}
			{assetWarning && validPrepared ? (
				<div
					role="status"
					className="flex items-center justify-between gap-2 px-3 py-1 text-xs text-text-secondary"
				>
					部分关联资源未能加载，图表可能显示不完整。
					<Button variant="ghost" size="sm" onClick={retrySelectedRevision}>
						重试资源
					</Button>
				</div>
			) : null}
			{initialSelectionError || previewError || controller.automaticPreviewError ? (
				<div role="alert" className="p-3 text-sm text-status-red">
					预览暂不可用：{initialSelectionError ?? previewError ?? controller.automaticPreviewError}
					<Button
						variant="ghost"
						size="sm"
						onClick={() =>
							initialSelectionError
								? void controller.refreshArtifacts()
								: selectedArtifact
									? retrySelectedRevision()
									: controller.retryDefaultSelection()
						}
					>
						重试预览
					</Button>
					{previewError &&
					selectedArtifact &&
					revisionId !== undefined &&
					revisionId !== selectedArtifact.revisionId ? (
						<Button variant="ghost" size="sm" onClick={() => selectArtifactFromPanel(selectedArtifact)}>
							加载最新版本
						</Button>
					) : null}
				</div>
			) : null}
			{isPreparing ? (
				<p role="status" className="p-3 text-sm text-text-secondary">
					正在读取可视化…
				</p>
			) : null}
			{validPrepared ? (
				<iframe
					ref={iframeRef}
					key={`${validPrepared.artifact.revisionId}:${selectionRequestKey}`}
					title={validPrepared.artifact.title}
					src={validPrepared.contentRelativeUrl}
					sandbox="allow-scripts allow-downloads"
					referrerPolicy="no-referrer"
					className="min-h-0 w-full flex-1 border-0 bg-white"
				/>
			) : !isPreparing &&
				!previewError &&
				!initialSelectionError &&
				!controller.automaticPreviewError &&
				!controller.error ? (
				<div className="flex min-h-0 flex-1 flex-col justify-center gap-2 p-4 text-sm text-text-secondary">
					<p>
						{controller.isLoading
							? "正在读取可视化清单…"
							: controller.artifacts.length
								? "选择一个可视化开始查看。"
								: "此任务还没有已发布的可视化。"}
					</p>
					{!controller.isLoading && controller.artifacts.length === 0 ? (
						<p className="text-xs">Agent 生成的 HTML 发布后会显示在这里。</p>
					) : null}
				</div>
			) : null}
		</ExpandedForegroundViewSurface>
	);
}
