import { AlertTriangle, Check, CheckCircle2, ChevronDown, ChevronUp, Circle, Copy, Maximize2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import {
	clampSubmissionProgressPercent,
	type FloatingFormSubmissionStageEntry,
	formatFloatingFormSubmissionProgressForClipboard,
	formatSubmissionElapsedDuration,
	type NonModalFloatingFormSubmissionProgress,
	safeSerializeSubmissionDiagnostics,
} from "@/components/floating-form-submission-progress";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import { writeTextToSystemClipboardWithInsecureContextFallback } from "@/utils/write-text-to-system-clipboard-with-insecure-context-fallback";

export interface NonModalFloatingFormSubmissionHeaderBarProps {
	title: string;
	ownershipLabel?: string | null;
	progress: NonModalFloatingFormSubmissionProgress;
	isFormCollapsed: boolean;
	onExpandForm: () => void;
}

function StageStatusIcon({ status }: { status: FloatingFormSubmissionStageEntry["status"] }) {
	switch (status) {
		case "completed":
			return <CheckCircle2 size={13} className="shrink-0 text-status-green" aria-hidden />;
		case "active":
			return <Spinner size={13} className="shrink-0 text-accent" />;
		case "failed":
			return <AlertTriangle size={13} className="shrink-0 text-status-red" aria-hidden />;
		case "pending":
			return <Circle size={12} className="shrink-0 text-text-tertiary" aria-hidden />;
	}
}

export function NonModalFloatingFormSubmissionHeaderBar({
	title,
	ownershipLabel,
	progress,
	isFormCollapsed,
	onExpandForm,
}: NonModalFloatingFormSubmissionHeaderBarProps) {
	const [detailsOpen, setDetailsOpen] = useState(false);
	const [copyState, setCopyState] = useState<"idle" | "copied" | "error">("idle");
	const [nowMs, setNowMs] = useState(() => Date.now());
	const copyResetTimerRef = useRef<number | null>(null);
	const detailsPanelId = useId();
	const previousSubmissionIdRef = useRef(progress.submissionId);

	useEffect(() => {
		if (previousSubmissionIdRef.current !== progress.submissionId) {
			previousSubmissionIdRef.current = progress.submissionId;
			setDetailsOpen(false);
			setCopyState("idle");
			setNowMs(Date.now());
		}
	}, [progress.submissionId]);

	useEffect(() => {
		if (progress.status !== "running") {
			setNowMs(progress.finishedAtMs ?? Date.now());
			return;
		}
		setNowMs(Date.now());
		const timer = window.setInterval(() => {
			setNowMs(Date.now());
		}, 1000);
		return () => {
			window.clearInterval(timer);
		};
	}, [progress.status, progress.finishedAtMs, progress.startedAtMs]);

	useEffect(() => {
		return () => {
			if (copyResetTimerRef.current !== null) {
				window.clearTimeout(copyResetTimerRef.current);
				copyResetTimerRef.current = null;
			}
		};
	}, []);

	const effectiveEndMs =
		progress.status === "running"
			? Math.max(nowMs, progress.startedAtMs)
			: (progress.finishedAtMs ?? Math.max(nowMs, progress.startedAtMs));
	const elapsedText = formatSubmissionElapsedDuration(progress.startedAtMs, effectiveEndMs);
	const clampedPercent = clampSubmissionProgressPercent(progress.progressPercent);
	const serializedDiagnostics = safeSerializeSubmissionDiagnostics(progress.diagnostics);

	const copyProgressDetailsToClipboard = () => {
		if (copyResetTimerRef.current !== null) {
			window.clearTimeout(copyResetTimerRef.current);
			copyResetTimerRef.current = null;
		}
		const payload = formatFloatingFormSubmissionProgressForClipboard({
			title,
			ownershipLabel,
			progress,
			nowMs: effectiveEndMs,
		});
		void writeTextToSystemClipboardWithInsecureContextFallback(payload).then(
			() => {
				setCopyState("copied");
				copyResetTimerRef.current = window.setTimeout(() => {
					setCopyState("idle");
					copyResetTimerRef.current = null;
				}, 2200);
			},
			() => {
				setCopyState("error");
				copyResetTimerRef.current = window.setTimeout(() => {
					setCopyState("idle");
					copyResetTimerRef.current = null;
				}, 3000);
			},
		);
	};

	const handleToggleDetails = () => {
		const nextOpen = !detailsOpen;
		setDetailsOpen(nextOpen);
		if (nextOpen) {
			copyProgressDetailsToClipboard();
		}
	};

	const isFailed = progress.status === "failed";
	const isCompleted = progress.status === "completed";

	return (
		<div
			className={cn(
				"shrink-0 border-b border-border bg-surface-2/80",
				isFailed && "bg-status-red/5",
				isCompleted && "bg-status-green/5",
			)}
			data-floating-form-submission-bar=""
			data-submission-status={progress.status}
			data-floating-form-submission-copy-state={copyState}
		>
			<button
				type="button"
				className="flex w-full flex-col gap-1.5 px-2.5 py-2 text-left transition-colors hover:bg-surface-3/60 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent"
				aria-expanded={detailsOpen}
				aria-controls={detailsPanelId}
				title="点击展开进度详情并自动复制"
				onClick={handleToggleDetails}
			>
				<div className="flex min-w-0 items-center gap-1.5 text-xs">
					{isFailed ? (
						<AlertTriangle size={14} className="shrink-0 text-status-red" aria-hidden />
					) : isCompleted ? (
						<Check size={14} className="shrink-0 text-status-green" aria-hidden />
					) : (
						<Spinner size={14} className="shrink-0 text-accent" />
					)}
					<span
						className={cn(
							"min-w-0 flex-1 truncate font-medium",
							isFailed ? "text-status-red" : "text-text-primary",
						)}
						data-floating-form-submission-stage-label=""
					>
						{progress.currentStageLabel}
					</span>
					{copyState === "copied" ? (
						<span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-status-green/15 px-1.5 py-0.5 text-[11px] font-medium text-status-green">
							<Check size={11} aria-hidden />
							已复制
						</span>
					) : copyState === "error" ? (
						<span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-status-red/15 px-1.5 py-0.5 text-[11px] font-medium text-status-red">
							复制失败
						</span>
					) : null}
					<span
						className="shrink-0 font-mono text-[11px] text-text-secondary tabular-nums"
						data-floating-form-submission-elapsed=""
					>
						{elapsedText}
					</span>
					{detailsOpen ? (
						<ChevronUp size={14} className="shrink-0 text-text-secondary" aria-hidden />
					) : (
						<ChevronDown size={14} className="shrink-0 text-text-secondary" aria-hidden />
					)}
				</div>
				<div
					role="progressbar"
					aria-label={progress.currentStageLabel}
					aria-valuemin={0}
					aria-valuemax={100}
					aria-valuenow={clampedPercent ?? undefined}
					className="relative h-1.5 w-full overflow-hidden rounded-full bg-surface-3"
				>
					{clampedPercent !== null ? (
						<div
							className={cn(
								"h-full rounded-full transition-[width] duration-200 ease-out",
								isFailed ? "bg-status-red" : isCompleted ? "bg-status-green" : "bg-accent",
							)}
							style={{ width: `${clampedPercent}%` }}
						/>
					) : isFailed ? (
						<div className="h-full w-full rounded-full bg-status-red/85" />
					) : (
						<div className="kb-floating-form-progress-indeterminate h-full w-2/5 rounded-full bg-accent" />
					)}
				</div>
			</button>

			{detailsOpen && (
				<div
					id={detailsPanelId}
					className="max-h-60 space-y-2 overflow-y-auto border-t border-border/80 bg-surface-1 px-2.5 py-2 text-xs text-text-secondary"
					data-floating-form-submission-details=""
				>
					{progress.detailSummary && (
						<p className="whitespace-pre-wrap break-words text-text-primary">{progress.detailSummary}</p>
					)}
					{progress.errorMessage && (
						<div className="rounded border border-status-red/40 bg-status-red/10 px-2 py-1.5 text-status-red">
							<p className="whitespace-pre-wrap break-words">{progress.errorMessage}</p>
						</div>
					)}
					{progress.stages && progress.stages.length > 0 && (
						<ol className="space-y-1">
							{progress.stages.map((stage) => {
								const stageElapsed =
									stage.startedAtMs !== undefined
										? formatSubmissionElapsedDuration(
												stage.startedAtMs,
												stage.completedAtMs ??
													(stage.status === "active" ? effectiveEndMs : stage.startedAtMs),
											)
										: null;
								return (
									<li key={stage.id} className="flex items-start gap-1.5">
										<span className="mt-0.5">
											<StageStatusIcon status={stage.status} />
										</span>
										<div className="min-w-0 flex-1">
											<div className="flex items-center justify-between gap-2">
												<span
													className={cn(
														"truncate",
														stage.status === "active" && "font-medium text-text-primary",
														stage.status === "failed" && "font-medium text-status-red",
													)}
												>
													{stage.label}
												</span>
												{stageElapsed && (
													<span className="shrink-0 font-mono text-[11px] text-text-tertiary tabular-nums">
														{stageElapsed}
													</span>
												)}
											</div>
											{stage.detail && (
												<p className="mt-0.5 whitespace-pre-wrap break-words text-[11px] text-text-tertiary">
													{stage.detail}
												</p>
											)}
										</div>
									</li>
								);
							})}
						</ol>
					)}
					{serializedDiagnostics && (
						<pre className="max-h-28 overflow-auto rounded border border-border bg-surface-0 px-2 py-1.5 font-mono text-[11px] text-text-secondary">
							{serializedDiagnostics}
						</pre>
					)}
					<div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-1.5">
						<span className="text-[11px] text-text-tertiary">
							{copyState === "copied"
								? "已自动复制进度详情到剪贴板"
								: copyState === "error"
									? "自动复制失败，可点击再次复制"
									: "展开详情时自动复制完整进度"}
						</span>
						<div className="flex items-center gap-1.5">
							<button
								type="button"
								className="inline-flex items-center gap-1 rounded border border-border bg-surface-2 px-2 py-1 text-[11px] text-text-primary hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent"
								onClick={copyProgressDetailsToClipboard}
							>
								<Copy size={12} aria-hidden />
								再次复制
							</button>
							{isFormCollapsed && (
								<button
									type="button"
									className="inline-flex items-center gap-1 rounded border border-border bg-surface-2 px-2 py-1 text-[11px] text-text-primary hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent"
									onClick={onExpandForm}
								>
									<Maximize2 size={12} aria-hidden />
									展开表单
								</button>
							)}
						</div>
					</div>
				</div>
			)}
		</div>
	);
}
