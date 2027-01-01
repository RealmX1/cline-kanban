import { resolveSessionFacets } from "@runtime-session-activity";
import { useCallback, useEffect, useState } from "react";
import { notifyError } from "@/components/app-toaster";
import { nativeChatSessionStatus } from "@/components/native-chat-session-status";
import { useSharedCoarseClockTimestampMs } from "@/hooks/use-shared-coarse-clock";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimeTaskSessionMode, RuntimeTaskSessionSummary } from "@/runtime/types";

export function useNativeChatControls({
	workspaceId,
	taskId,
	summary,
	onSummary,
	offline,
	readOnly,
	refreshKey,
}: {
	workspaceId: string | null;
	taskId: string;
	summary: RuntimeTaskSessionSummary | null;
	onSummary?: (summary: RuntimeTaskSessionSummary) => void;
	offline: boolean;
	readOnly: boolean;
	refreshKey?: number | string;
}) {
	const now = useSharedCoarseClockTimestampMs();
	const [inspection, setInspection] = useState<{ key: string; stopped: boolean; canWake: boolean }>();
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string>();
	const [revision, setRevision] = useState(0);
	const generation = summary?.runtimeSessionIncarnationId;
	const nativeSessionId = summary?.agentNativeConversationSessionIdentity?.nativeSessionId;
	const currentMode = summary?.mode;
	const inspectionKey = (s: RuntimeTaskSessionSummary | null) =>
		JSON.stringify([
			workspaceId,
			taskId,
			s?.runtimeSessionIncarnationId,
			s?.agentNativeConversationSessionIdentity?.nativeSessionId,
			refreshKey,
			offline,
			s ? resolveSessionFacets(s).liveness : null,
			s?.agentSessionRuntimeReclamationOutcome?.attemptedAt,
		]);
	const key = inspectionKey(summary);
	useEffect(() => setError(undefined), [taskId, generation, nativeSessionId, currentMode]);
	const checked = inspection?.key === key ? inspection : undefined;
	const status = onSummary ? nativeChatSessionStatus(summary, now, offline, checked?.stopped) : null;
	const inspect = useCallback(
		async (strict = true) => {
			if (!workspaceId || readOnly || offline || !onSummary) return;
			const result = await getRuntimeTrpcClient(workspaceId).runtime.inspectNativeChat.query({ taskId });
			if (
				result.summary.taskId !== taskId ||
				(strict &&
					(result.summary.runtimeSessionIncarnationId !== generation ||
						result.summary.agentNativeConversationSessionIdentity?.nativeSessionId !== nativeSessionId))
			)
				throw new Error("会话已更换，请重新打开任务。");
			return result;
		},
		[workspaceId, taskId, readOnly, offline, onSummary, generation, nativeSessionId],
	);
	const checkWake = status?.canCheckWake;
	const checkStop =
		summary && resolveSessionFacets(summary).liveness === "exited" && !offline && Boolean(onSummary) && !readOnly;
	useEffect(() => {
		if (!checkStop || checked) return;
		let cancelled = false;
		void inspect()
			.then((result) => {
				if (result && !cancelled) setInspection({ key, canWake: result.canWake, stopped: result.stopped });
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [inspect, checkStop, key, checked]);
	const recheck = async () => {
		setPending(true);
		try {
			const result = await inspect(false);
			if (result) {
				setInspection({ key: inspectionKey(result.summary), canWake: result.canWake, stopped: result.stopped });
				onSummary?.(result.summary);
				setRevision((n) => n + 1);
				setError(undefined);
				return true;
			}
		} catch (e) {
			setError(e instanceof Error ? e.message : "核验失败，请重试。");
		} finally {
			setPending(false);
		}
	};
	const changeMode = async (mode: RuntimeTaskSessionMode) => {
		if (
			!generation ||
			!nativeSessionId ||
			!currentMode ||
			mode === currentMode ||
			!workspaceId ||
			pending ||
			readOnly ||
			offline ||
			!onSummary
		)
			return;
		setPending(true);
		try {
			const result = await getRuntimeTrpcClient(workspaceId).runtime.setNativeChatMode.mutate({
				taskId,
				runtimeSessionIncarnationId: generation,
				nativeSessionId,
				currentMode,
				mode,
			});
			if (!result.ok || !result.summary) throw new Error(result.error ?? "模式切换失败");
			onSummary(result.summary);
		} catch (e) {
			setError("模式待核实，请重新检查。");
			notifyError(e instanceof Error ? e.message : "切换失败。");
		} finally {
			setPending(false);
		}
	};
	return { status, error, pending, revision, recheck, changeMode, canWake: checked?.canWake && checkWake, inspect };
}
