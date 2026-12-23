import { useCallback, useRef, useState } from "react";

export type FloatingFormSubmissionStatus = "running" | "failed" | "completed";

export interface FloatingFormSubmissionStageEntry {
	id: string;
	label: string;
	status: "pending" | "active" | "completed" | "failed";
	startedAtMs?: number;
	completedAtMs?: number;
	detail?: string | null;
}

export interface NonModalFloatingFormSubmissionProgress {
	/** 每次新提交的唯一 ID，保证同一次提交只自动收起一次，不打断用户后续手动展开/收起。 */
	submissionId: string;
	status: FloatingFormSubmissionStatus;
	currentStageLabel: string;
	/** 0–100；缺省或 null 时展示平滑不确定进度条。 */
	progressPercent?: number | null;
	startedAtMs: number;
	finishedAtMs?: number | null;
	/** 默认 true：新 submissionId 进入 running 时自动收起浮窗。 */
	autoCollapseOnStart?: boolean;
	/** 默认 true：进入 failed 时自动展开浮窗正文以便查看错误并重试。 */
	autoExpandOnFailure?: boolean;
	stages?: readonly FloatingFormSubmissionStageEntry[];
	detailSummary?: string | null;
	errorMessage?: string | null;
	diagnostics?: Record<string, unknown>;
}

export interface FloatingFormSubmissionStageSeed {
	id: string;
	label: string;
	detail?: string | null;
}

export interface BeginFloatingFormSubmissionProgressOptions {
	submissionId?: string;
	currentStageLabel: string;
	activeStageId?: string;
	stages?: readonly FloatingFormSubmissionStageSeed[];
	progressPercent?: number | null;
	autoCollapseOnStart?: boolean;
	autoExpandOnFailure?: boolean;
	detailSummary?: string | null;
	diagnostics?: Record<string, unknown>;
	startedAtMs?: number;
}

export interface AdvanceFloatingFormSubmissionStagePatch {
	currentStageLabel?: string;
	detail?: string | null;
	detailSummary?: string | null;
	progressPercent?: number | null;
	diagnostics?: Record<string, unknown>;
	addStageLabelIfMissing?: string;
}

export interface UpdateFloatingFormSubmissionProgressPatch {
	currentStageLabel?: string;
	progressPercent?: number | null;
	detailSummary?: string | null;
	errorMessage?: string | null;
	autoCollapseOnStart?: boolean;
	autoExpandOnFailure?: boolean;
	stages?: readonly FloatingFormSubmissionStageEntry[];
	diagnostics?: Record<string, unknown>;
	mergeDiagnostics?: Record<string, unknown>;
}

export interface FailFloatingFormSubmissionProgressPatch {
	currentStageLabel?: string;
	progressPercent?: number | null;
	stageId?: string;
	detailSummary?: string | null;
	autoExpandOnFailure?: boolean;
	diagnostics?: Record<string, unknown>;
}

export interface CompleteFloatingFormSubmissionProgressPatch {
	currentStageLabel?: string;
	detailSummary?: string | null;
	diagnostics?: Record<string, unknown>;
}

export function formatSubmissionElapsedDuration(startedAtMs: number, nowMs: number): string {
	const totalSeconds = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
	if (totalSeconds < 60) {
		return `${totalSeconds}s`;
	}
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	if (hours > 0) {
		return `${hours}h ${String(minutes).padStart(2, "0")}m ${String(seconds).padStart(2, "0")}s`;
	}
	return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

export function clampSubmissionProgressPercent(percent: number | null | undefined): number | null {
	if (percent === null || percent === undefined || !Number.isFinite(percent)) {
		return null;
	}
	return Math.max(0, Math.min(100, Math.round(percent)));
}

export function computeSubmissionStageProgressPercent(
	stages: readonly FloatingFormSubmissionStageEntry[] | undefined,
	status: FloatingFormSubmissionStatus,
): number | null {
	if (status === "completed") {
		return 100;
	}
	if (!stages || stages.length === 0) {
		return null;
	}
	const total = stages.length;
	let completedCount = 0;
	let activeCount = 0;
	for (const stage of stages) {
		if (stage.status === "completed") {
			completedCount += 1;
		} else if (stage.status === "active") {
			activeCount += 1;
		}
	}
	if (status === "running" && total === 1 && completedCount === 0) {
		return null;
	}
	if (status === "failed") {
		return Math.min(95, Math.max(10, Math.round(((completedCount + 0.5) / total) * 100)));
	}
	return Math.min(95, Math.max(8, Math.round(((completedCount + (activeCount > 0 ? 0.35 : 0)) / total) * 100)));
}

function formatSubmissionStatusLabel(status: FloatingFormSubmissionStatus): string {
	switch (status) {
		case "running":
			return "进行中";
		case "failed":
			return "失败";
		case "completed":
			return "已完成";
	}
}

function formatStageStatusLabel(status: FloatingFormSubmissionStageEntry["status"]): string {
	switch (status) {
		case "completed":
			return "已完成";
		case "active":
			return "进行中";
		case "failed":
			return "失败";
		case "pending":
			return "待执行";
	}
}

export function safeSerializeSubmissionDiagnostics(diagnostics: Record<string, unknown> | undefined): string | null {
	if (!diagnostics) {
		return null;
	}
	const entries = Object.entries(diagnostics).filter(([, value]) => value !== undefined);
	if (entries.length === 0) {
		return null;
	}
	const filtered = Object.fromEntries(entries);
	try {
		return JSON.stringify(filtered, null, 2);
	} catch {
		return Object.entries(filtered)
			.map(([key, value]) => `${key}: ${String(value)}`)
			.join("\n");
	}
}

export function formatFloatingFormSubmissionProgressForClipboard(input: {
	title: string;
	ownershipLabel?: string | null;
	progress: NonModalFloatingFormSubmissionProgress;
	nowMs?: number;
}): string {
	const { title, ownershipLabel, progress } = input;
	const nowMs = input.nowMs ?? Date.now();
	const endMs =
		progress.status === "running"
			? Math.max(nowMs, progress.startedAtMs)
			: (progress.finishedAtMs ?? Math.max(nowMs, progress.startedAtMs));
	const lines: string[] = [
		`表单：${title}`,
		...(ownershipLabel ? [`归属：${ownershipLabel}`] : []),
		`状态：${formatSubmissionStatusLabel(progress.status)}`,
		`当前阶段：${progress.currentStageLabel}`,
	];
	const clampedPercent = clampSubmissionProgressPercent(progress.progressPercent);
	if (clampedPercent !== null) {
		lines.push(`进度：${clampedPercent}%`);
	}
	lines.push(`已耗时：${formatSubmissionElapsedDuration(progress.startedAtMs, endMs)}`);
	lines.push(`提交 ID：${progress.submissionId}`);
	if (progress.detailSummary) {
		lines.push(`摘要：${progress.detailSummary}`);
	}
	if (progress.errorMessage) {
		lines.push(`错误：${progress.errorMessage}`);
	}
	if (progress.stages && progress.stages.length > 0) {
		lines.push("阶段记录：");
		for (const stage of progress.stages) {
			const stageElapsed =
				stage.startedAtMs !== undefined
					? ` (${formatSubmissionElapsedDuration(
							stage.startedAtMs,
							stage.completedAtMs ?? (stage.status === "active" ? endMs : stage.startedAtMs),
						)})`
					: "";
			const detailSuffix = stage.detail ? ` — ${stage.detail}` : "";
			lines.push(`- [${formatStageStatusLabel(stage.status)}] ${stage.label}${stageElapsed}${detailSuffix}`);
		}
	}
	const serializedDiagnostics = safeSerializeSubmissionDiagnostics(progress.diagnostics);
	if (serializedDiagnostics) {
		lines.push("诊断信息：");
		lines.push(serializedDiagnostics);
	}
	return lines.join("\n");
}

function buildInitialStages(
	seeds: readonly FloatingFormSubmissionStageSeed[] | undefined,
	activeStageId: string | undefined,
	startedAtMs: number,
): FloatingFormSubmissionStageEntry[] | undefined {
	if (!seeds || seeds.length === 0) {
		return undefined;
	}
	const resolvedActiveIndex = activeStageId !== undefined ? seeds.findIndex((seed) => seed.id === activeStageId) : 0;
	const activeIndex = resolvedActiveIndex >= 0 ? resolvedActiveIndex : 0;
	return seeds.map((seed, index) => {
		if (index < activeIndex) {
			return {
				id: seed.id,
				label: seed.label,
				status: "completed",
				startedAtMs,
				completedAtMs: startedAtMs,
				detail: seed.detail ?? null,
			};
		}
		if (index === activeIndex) {
			return {
				id: seed.id,
				label: seed.label,
				status: "active",
				startedAtMs,
				detail: seed.detail ?? null,
			};
		}
		return {
			id: seed.id,
			label: seed.label,
			status: "pending",
			detail: seed.detail ?? null,
		};
	});
}

function mergeDiagnosticsRecord(
	previous: Record<string, unknown> | undefined,
	incoming: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
	if (!incoming) {
		return previous;
	}
	return {
		...(previous ?? {}),
		...incoming,
	};
}

export interface FloatingFormSubmissionProgressController {
	progress: NonModalFloatingFormSubmissionProgress | null;
	begin: (options: BeginFloatingFormSubmissionProgressOptions) => string;
	advanceStage: (stageId: string, patch?: AdvanceFloatingFormSubmissionStagePatch) => void;
	update: (patch: UpdateFloatingFormSubmissionProgressPatch) => void;
	fail: (errorMessage: string, patch?: FailFloatingFormSubmissionProgressPatch) => void;
	complete: (patch?: CompleteFloatingFormSubmissionProgressPatch) => void;
	clear: () => void;
	clearIfRunning: () => void;
}

export function useFloatingFormSubmissionProgress(): FloatingFormSubmissionProgressController {
	const [progress, setProgress] = useState<NonModalFloatingFormSubmissionProgress | null>(null);
	const sequenceRef = useRef(0);

	const begin = useCallback((options: BeginFloatingFormSubmissionProgressOptions): string => {
		sequenceRef.current += 1;
		const startedAtMs = options.startedAtMs ?? Date.now();
		const submissionId = options.submissionId ?? `submission-${startedAtMs}-${sequenceRef.current}`;
		const stages = buildInitialStages(options.stages, options.activeStageId, startedAtMs);
		const progressPercent =
			options.progressPercent !== undefined
				? options.progressPercent
				: computeSubmissionStageProgressPercent(stages, "running");
		setProgress({
			submissionId,
			status: "running",
			currentStageLabel: options.currentStageLabel,
			progressPercent,
			startedAtMs,
			finishedAtMs: null,
			autoCollapseOnStart: options.autoCollapseOnStart ?? true,
			autoExpandOnFailure: options.autoExpandOnFailure ?? true,
			stages,
			detailSummary: options.detailSummary ?? null,
			errorMessage: null,
			diagnostics: options.diagnostics,
		});
		return submissionId;
	}, []);

	const advanceStage = useCallback((stageId: string, patch?: AdvanceFloatingFormSubmissionStagePatch) => {
		const nowMs = Date.now();
		setProgress((previous) => {
			if (!previous) {
				return previous;
			}
			const existingStages = previous.stages ? [...previous.stages] : [];
			let targetIndex = existingStages.findIndex((stage) => stage.id === stageId);
			if (targetIndex < 0 && patch?.addStageLabelIfMissing) {
				existingStages.push({
					id: stageId,
					label: patch.addStageLabelIfMissing,
					status: "pending",
				});
				targetIndex = existingStages.length - 1;
			}
			const nextStages =
				targetIndex >= 0
					? existingStages.map((stage, index): FloatingFormSubmissionStageEntry => {
							if (index < targetIndex) {
								return {
									...stage,
									status: stage.status === "failed" ? "failed" : "completed",
									startedAtMs: stage.startedAtMs ?? nowMs,
									completedAtMs: stage.completedAtMs ?? nowMs,
								};
							}
							if (index === targetIndex) {
								return {
									...stage,
									label: patch?.currentStageLabel ?? stage.label,
									status: "active",
									startedAtMs: stage.startedAtMs ?? nowMs,
									completedAtMs: undefined,
									detail: patch?.detail !== undefined ? patch.detail : stage.detail,
								};
							}
							if (stage.status !== "pending") {
								return {
									...stage,
									status: "pending",
									completedAtMs: undefined,
								};
							}
							return stage;
						})
					: previous.stages;
			const targetStage = targetIndex >= 0 ? nextStages?.[targetIndex] : undefined;
			const nextProgressPercent =
				patch?.progressPercent !== undefined
					? patch.progressPercent
					: computeSubmissionStageProgressPercent(nextStages, "running");
			return {
				...previous,
				status: "running",
				finishedAtMs: null,
				errorMessage: null,
				currentStageLabel: patch?.currentStageLabel ?? targetStage?.label ?? previous.currentStageLabel,
				progressPercent: nextProgressPercent,
				stages: nextStages,
				detailSummary: patch?.detailSummary !== undefined ? patch.detailSummary : previous.detailSummary,
				diagnostics: mergeDiagnosticsRecord(previous.diagnostics, patch?.diagnostics),
			};
		});
	}, []);

	const update = useCallback((patch: UpdateFloatingFormSubmissionProgressPatch) => {
		setProgress((previous) => {
			if (!previous) {
				return previous;
			}
			const nextStages = patch.stages ?? previous.stages;
			const nextDiagnostics =
				patch.diagnostics !== undefined
					? patch.diagnostics
					: mergeDiagnosticsRecord(previous.diagnostics, patch.mergeDiagnostics);
			return {
				...previous,
				currentStageLabel: patch.currentStageLabel ?? previous.currentStageLabel,
				progressPercent: patch.progressPercent !== undefined ? patch.progressPercent : previous.progressPercent,
				detailSummary: patch.detailSummary !== undefined ? patch.detailSummary : previous.detailSummary,
				errorMessage: patch.errorMessage !== undefined ? patch.errorMessage : previous.errorMessage,
				autoCollapseOnStart: patch.autoCollapseOnStart ?? previous.autoCollapseOnStart,
				autoExpandOnFailure: patch.autoExpandOnFailure ?? previous.autoExpandOnFailure,
				stages: nextStages,
				diagnostics: nextDiagnostics,
			};
		});
	}, []);

	const fail = useCallback((errorMessage: string, patch?: FailFloatingFormSubmissionProgressPatch) => {
		const nowMs = Date.now();
		setProgress((previous) => {
			if (!previous) {
				return previous;
			}
			const preservedFinishedAtMs =
				previous.status === "failed" && previous.errorMessage === errorMessage && previous.finishedAtMs != null
					? previous.finishedAtMs
					: nowMs;
			const nextStages = previous.stages?.map((stage): FloatingFormSubmissionStageEntry => {
				const shouldMarkFailed =
					patch?.stageId !== undefined ? stage.id === patch.stageId : stage.status === "active";
				if (!shouldMarkFailed) {
					return stage;
				}
				return {
					...stage,
					status: "failed",
					startedAtMs: stage.startedAtMs ?? preservedFinishedAtMs,
					completedAtMs:
						stage.status === "failed" ? (stage.completedAtMs ?? preservedFinishedAtMs) : preservedFinishedAtMs,
					detail: stage.detail ?? errorMessage,
				};
			});
			const nextProgressPercent =
				patch?.progressPercent !== undefined
					? patch.progressPercent
					: (previous.progressPercent ?? computeSubmissionStageProgressPercent(nextStages, "failed"));
			return {
				...previous,
				status: "failed",
				finishedAtMs: preservedFinishedAtMs,
				currentStageLabel: patch?.currentStageLabel ?? previous.currentStageLabel,
				progressPercent: nextProgressPercent,
				autoExpandOnFailure: patch?.autoExpandOnFailure ?? previous.autoExpandOnFailure ?? true,
				stages: nextStages,
				detailSummary: patch?.detailSummary !== undefined ? patch.detailSummary : previous.detailSummary,
				errorMessage,
				diagnostics: mergeDiagnosticsRecord(previous.diagnostics, patch?.diagnostics),
			};
		});
	}, []);

	const complete = useCallback((patch?: CompleteFloatingFormSubmissionProgressPatch) => {
		const nowMs = Date.now();
		setProgress((previous) => {
			if (!previous) {
				return previous;
			}
			const nextStages = previous.stages?.map(
				(stage): FloatingFormSubmissionStageEntry => ({
					...stage,
					status: stage.status === "failed" ? "failed" : "completed",
					startedAtMs: stage.startedAtMs ?? nowMs,
					completedAtMs: stage.completedAtMs ?? nowMs,
				}),
			);
			return {
				...previous,
				status: "completed",
				finishedAtMs: nowMs,
				currentStageLabel: patch?.currentStageLabel ?? previous.currentStageLabel,
				progressPercent: 100,
				stages: nextStages,
				detailSummary: patch?.detailSummary !== undefined ? patch.detailSummary : previous.detailSummary,
				errorMessage: null,
				diagnostics: mergeDiagnosticsRecord(previous.diagnostics, patch?.diagnostics),
			};
		});
	}, []);

	const clear = useCallback(() => {
		setProgress(null);
	}, []);

	const clearIfRunning = useCallback(() => {
		setProgress((previous) => (previous?.status === "running" ? null : previous));
	}, []);

	return {
		progress,
		begin,
		advanceStage,
		update,
		fail,
		complete,
		clear,
		clearIfRunning,
	};
}
