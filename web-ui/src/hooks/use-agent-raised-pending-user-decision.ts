import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { notifyError } from "@/components/app-toaster";
import { discardBrowserAnswerDraftsForTaskExceptPendingDecision } from "@/hooks/use-agent-raised-pending-user-decision-answer-draft";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimeAgentRaisedPendingUserDecision,
	RuntimePendingUserDecisionQuestionAnswerDraft,
	RuntimeTaskHookActivity,
	RuntimeTaskSessionSummary,
} from "@/runtime/types";
import { isAbortError } from "@/utils/is-abort-error";

export type PendingUserDecisionQuestionAnswerDraft = RuntimePendingUserDecisionQuestionAnswerDraft;

const PASSIVE_REFRESH_RECOVERY_DELAYS_MS = [15_000, 30_000, 60_000] as const;

function notifyAnswerStatus(
	response: {
		delivered: boolean;
		answerDeliveryState?: RuntimeAgentRaisedPendingUserDecision["answerDeliveryState"];
		lastAnswerDeliveryFailureReason?: string | null;
	},
	recheck = false,
) {
	if (response.delivered)
		return toast.success(recheck ? "已核实答案送达。" : "答案已送达 agent，可在「问答记录」里回看。");
	switch (response.answerDeliveryState) {
		case "delivery_failed": {
			const reason = response.lastAnswerDeliveryFailureReason?.replace(/^Error:\s*/u, "");
			return toast.warning(
				(recheck ? "已确认未发送。" : "答案已保存，尚未送达。") + (reason?.trim() || "可在问题面板重试投递。"),
			);
		}
		case "answer_recorded":
			return toast.info("答案已保存，等待投递。");
		case "delivery_in_progress":
			return toast.info("正在投递，请稍候。");
		default:
			return toast.info("答案已保存，送达待确认。请先检查终端，避免重复发送。");
	}
}
function buildPassiveRefreshTriggerKey(input: {
	latestHookActivity: RuntimeTaskHookActivity | null;
	promptSubmissionAcceptance: RuntimeTaskSessionSummary["agentConversationPromptSubmissionAcceptance"] | undefined;
	turnOwner?: RuntimeTaskSessionSummary["turnOwner"] | null;
	liveness?: RuntimeTaskSessionSummary["liveness"] | null;
	userTurnKind?: RuntimeTaskSessionSummary["userTurnKind"] | null;
	runtimeSessionIncarnationId?: RuntimeTaskSessionSummary["runtimeSessionIncarnationId"] | null;
	nativeSessionId?: string | null;
	userQuestionLedgerRevision?: string | null;
}): string {
	const { latestHookActivity, promptSubmissionAcceptance } = input;
	return JSON.stringify([
		latestHookActivity
			? [
					latestHookActivity.hookEventName ?? null,
					latestHookActivity.toolName ?? null,
					latestHookActivity.notificationType ?? null,
					latestHookActivity.source ?? null,
					latestHookActivity.activityText ?? null,
					latestHookActivity.toolInputSummary ?? null,
					latestHookActivity.finalMessage ?? null,
				]
			: null,
		promptSubmissionAcceptance
			? [
					promptSubmissionAcceptance.status,
					promptSubmissionAcceptance.submissionId ?? null,
					promptSubmissionAcceptance.eventId ?? null,
					promptSubmissionAcceptance.attemptedAtMs,
					promptSubmissionAcceptance.confirmedAtMs ?? null,
				]
			: null,
		input.turnOwner ?? null,
		input.liveness ?? null,
		input.userTurnKind ?? null,
		input.runtimeSessionIncarnationId ?? null,
		input.nativeSessionId ?? null,
		input.userQuestionLedgerRevision ?? null,
	]);
}

function isHighPriorityPendingDecisionHookActivity(latestHookActivity: RuntimeTaskHookActivity | null): boolean {
	if (!latestHookActivity) return false;
	const hookEventName = latestHookActivity.hookEventName?.toLowerCase() ?? "";
	const toolName = latestHookActivity.toolName?.toLowerCase() ?? "";
	const notificationType = latestHookActivity.notificationType?.toLowerCase() ?? "";
	return (
		toolName === "askuserquestion" ||
		toolName === "request_user_input" ||
		toolName.includes("ask_user") ||
		hookEventName === "permissionrequest" ||
		hookEventName.includes("permission") ||
		notificationType.includes("permission") ||
		notificationType.includes("question") ||
		notificationType.includes("input")
	);
}

export function useAgentRaisedPendingUserDecision(input: {
	workspaceId: string | null;
	taskId: string;
	runtimeSessionLatestHookActivity: RuntimeTaskHookActivity | null;
	runtimeSessionPromptSubmissionAcceptance?: RuntimeTaskSessionSummary["agentConversationPromptSubmissionAcceptance"];
	runtimeSessionTurnOwner?: RuntimeTaskSessionSummary["turnOwner"] | null;
	runtimeSessionLiveness?: RuntimeTaskSessionSummary["liveness"] | null;
	runtimeSessionUserTurnKind?: RuntimeTaskSessionSummary["userTurnKind"] | null;
	runtimeSessionIncarnationId?: RuntimeTaskSessionSummary["runtimeSessionIncarnationId"] | null;
	runtimeSessionNativeSessionId?: string | null;
	runtimeSessionUserQuestionLedgerRevision?: string | null;
}) {
	const queryIdentity = `${input.workspaceId ?? ""}\u0000${input.taskId}`;
	const isMountedRef = useRef(true);
	const latestQueryIdentityRef = useRef(queryIdentity);
	latestQueryIdentityRef.current = queryIdentity;
	const latestHookActivityRef = useRef(input.runtimeSessionLatestHookActivity);
	latestHookActivityRef.current = input.runtimeSessionLatestHookActivity;
	const latestUserTurnKindRef = useRef(input.runtimeSessionUserTurnKind ?? null);
	latestUserTurnKindRef.current = input.runtimeSessionUserTurnKind ?? null;
	const latestUserQuestionLedgerRevisionRef = useRef(input.runtimeSessionUserQuestionLedgerRevision ?? null);
	latestUserQuestionLedgerRevisionRef.current = input.runtimeSessionUserQuestionLedgerRevision ?? null;
	const previousPassiveUserTurnKindByQueryIdentityRef = useRef<{
		queryIdentity: string;
		userTurnKind: RuntimeTaskSessionSummary["userTurnKind"] | null;
		userQuestionLedgerRevision: string | null;
	} | null>(null);
	const refreshRequestSequenceRef = useRef(0);
	const inFlightRequestRef = useRef<{ queryIdentity: string; controller: AbortController } | null>(null);
	const pendingPassiveRefreshRef = useRef<{ queryIdentity: string; bypassBackoff: boolean } | null>(null);
	const passiveFailureBackoffRef = useRef<{ queryIdentity: string; untilMs: number } | null>(null);
	const passiveConsecutiveFailureCountRef = useRef(0);
	const passiveRecoveryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const clearPassiveRecoveryTimer = useCallback(() => {
		if (passiveRecoveryTimerRef.current !== null) {
			clearTimeout(passiveRecoveryTimerRef.current);
			passiveRecoveryTimerRef.current = null;
		}
	}, []);
	const [decisionResult, setDecisionResult] = useState<{
		queryIdentity: string;
		decision: RuntimeAgentRaisedPendingUserDecision | null;
		transcriptRecoveryNotice?: string | null;
	}>({ queryIdentity, decision: null });
	const [isLoading, setIsLoading] = useState(false);
	const [isSubmitting, setIsSubmitting] = useState(false);
	const decision = decisionResult.queryIdentity === queryIdentity ? decisionResult.decision : null;
	const transcriptRecoveryNotice =
		decisionResult.queryIdentity === queryIdentity ? (decisionResult.transcriptRecoveryNotice ?? null) : null;

	const passiveRefreshTriggerKey = useMemo(
		() =>
			buildPassiveRefreshTriggerKey({
				latestHookActivity: input.runtimeSessionLatestHookActivity,
				promptSubmissionAcceptance: input.runtimeSessionPromptSubmissionAcceptance,
				turnOwner: input.runtimeSessionTurnOwner,
				liveness: input.runtimeSessionLiveness,
				userTurnKind: input.runtimeSessionUserTurnKind,
				runtimeSessionIncarnationId: input.runtimeSessionIncarnationId,
				nativeSessionId: input.runtimeSessionNativeSessionId,
				userQuestionLedgerRevision: input.runtimeSessionUserQuestionLedgerRevision,
			}),
		[
			input.runtimeSessionLatestHookActivity,
			input.runtimeSessionPromptSubmissionAcceptance,
			input.runtimeSessionTurnOwner,
			input.runtimeSessionLiveness,
			input.runtimeSessionUserTurnKind,
			input.runtimeSessionIncarnationId,
			input.runtimeSessionNativeSessionId,
			input.runtimeSessionUserQuestionLedgerRevision,
		],
	);

	useEffect(() => {
		isMountedRef.current = true;
		return () => {
			isMountedRef.current = false;
			clearPassiveRecoveryTimer();
			passiveConsecutiveFailureCountRef.current = 0;
			inFlightRequestRef.current?.controller.abort();
			inFlightRequestRef.current = null;
			pendingPassiveRefreshRef.current = null;
			refreshRequestSequenceRef.current += 1;
		};
	}, [clearPassiveRecoveryTimer]);

	useEffect(() => {
		return () => {
			clearPassiveRecoveryTimer();
			passiveConsecutiveFailureCountRef.current = 0;
			if (inFlightRequestRef.current?.queryIdentity === queryIdentity) {
				inFlightRequestRef.current.controller.abort();
				inFlightRequestRef.current = null;
			}
			if (pendingPassiveRefreshRef.current?.queryIdentity === queryIdentity) {
				pendingPassiveRefreshRef.current = null;
			}
			if (passiveFailureBackoffRef.current?.queryIdentity === queryIdentity) {
				passiveFailureBackoffRef.current = null;
			}
			refreshRequestSequenceRef.current += 1;
		};
	}, [clearPassiveRecoveryTimer, queryIdentity]);

	const runRefresh = useCallback(
		async (options: {
			mode: "passive" | "explicit";
			force?: boolean;
			bypassBackoff?: boolean;
			notifyOnError?: boolean;
		}) => {
			if (!isMountedRef.current || latestQueryIdentityRef.current !== queryIdentity) {
				return;
			}
			if (!input.workspaceId) {
				clearPassiveRecoveryTimer();
				passiveConsecutiveFailureCountRef.current = 0;
				inFlightRequestRef.current?.controller.abort();
				inFlightRequestRef.current = null;
				pendingPassiveRefreshRef.current = null;
				passiveFailureBackoffRef.current = null;
				refreshRequestSequenceRef.current += 1;
				setDecisionResult({ queryIdentity, decision: null });
				setIsLoading(false);
				return;
			}
			if (options.mode === "passive" && !options.force) {
				if (
					!options.bypassBackoff &&
					passiveFailureBackoffRef.current?.queryIdentity === queryIdentity &&
					Date.now() < passiveFailureBackoffRef.current.untilMs
				) {
					return;
				}
				if (inFlightRequestRef.current?.queryIdentity === queryIdentity) {
					const existingBypassBackoff =
						pendingPassiveRefreshRef.current?.queryIdentity === queryIdentity &&
						pendingPassiveRefreshRef.current.bypassBackoff;
					pendingPassiveRefreshRef.current = {
						queryIdentity,
						bypassBackoff: existingBypassBackoff || Boolean(options.bypassBackoff),
					};
					return;
				}
			}
			if (options.force) {
				clearPassiveRecoveryTimer();
				passiveConsecutiveFailureCountRef.current = 0;
				if (pendingPassiveRefreshRef.current?.queryIdentity === queryIdentity) {
					pendingPassiveRefreshRef.current = null;
				}
				if (passiveFailureBackoffRef.current?.queryIdentity === queryIdentity) {
					passiveFailureBackoffRef.current = null;
				}
				inFlightRequestRef.current?.controller.abort();
				inFlightRequestRef.current = null;
			}

			const controller = new AbortController();
			inFlightRequestRef.current = { queryIdentity, controller };
			const refreshRequestSequence = refreshRequestSequenceRef.current + 1;
			refreshRequestSequenceRef.current = refreshRequestSequence;
			const isCurrentRequest = () =>
				isMountedRef.current &&
				!controller.signal.aborted &&
				latestQueryIdentityRef.current === queryIdentity &&
				refreshRequestSequenceRef.current === refreshRequestSequence;
			let succeeded = false;
			setIsLoading(true);
			try {
				const response = await getRuntimeTrpcClient(
					input.workspaceId,
				).runtime.listAgentRaisedPendingUserDecisions.query(
					{
						taskId: input.taskId,
					},
					{
						signal: controller.signal,
						context: { sendAsIndependentHttpRequest: true },
					},
				);
				if (isCurrentRequest()) {
					succeeded = true;
					clearPassiveRecoveryTimer();
					passiveConsecutiveFailureCountRef.current = 0;
					if (passiveFailureBackoffRef.current?.queryIdentity === queryIdentity) {
						passiveFailureBackoffRef.current = null;
					}
					// 同任务存在多条开放记录（如旧题投递失败后又出现新待答问题）时，优先展示最新未作答的待答问题，
					// 避免已过时的旧投递失败记录永久遮挡当前问题。
					const matchingDecisions = response.decisions.filter((candidate) => candidate.taskId === input.taskId);
					const pendingDecision =
						matchingDecisions.filter((candidate) => candidate.recordedAnswerQuestionAnswers === null).at(-1) ??
						matchingDecisions.at(-1) ??
						null;
					discardBrowserAnswerDraftsForTaskExceptPendingDecision(
						input.workspaceId,
						input.taskId,
						pendingDecision?.recordedAnswerQuestionAnswers === null ? pendingDecision.decisionId : null,
					);
					setDecisionResult({
						queryIdentity,
						decision: pendingDecision,
						transcriptRecoveryNotice: response.transcriptRecoveryNotice ?? null,
					});
				}
			} catch (error) {
				if (isCurrentRequest() && !isAbortError(error)) {
					if (options.mode === "passive") {
						const failureIndex = passiveConsecutiveFailureCountRef.current;
						passiveConsecutiveFailureCountRef.current = failureIndex + 1;
						const backoffDelayMs =
							PASSIVE_REFRESH_RECOVERY_DELAYS_MS[
								Math.min(failureIndex, PASSIVE_REFRESH_RECOVERY_DELAYS_MS.length - 1)
							] ?? 60_000;
						passiveFailureBackoffRef.current = {
							queryIdentity,
							untilMs: Date.now() + backoffDelayMs,
						};
						// 有界自动恢复：避免单次瞬时超时导致 Agent 停在待答问题上却永远不补查，同时上限 3 次杜绝无限轮询。
						if (failureIndex < PASSIVE_REFRESH_RECOVERY_DELAYS_MS.length) {
							clearPassiveRecoveryTimer();
							passiveRecoveryTimerRef.current = setTimeout(() => {
								passiveRecoveryTimerRef.current = null;
								void runRefresh({ mode: "passive", bypassBackoff: true });
							}, backoffDelayMs);
						}
					} else if (options.notifyOnError) {
						notifyError(error instanceof Error ? error.message : String(error));
					}
				}
			} finally {
				if (inFlightRequestRef.current?.controller === controller) {
					inFlightRequestRef.current = null;
				}
				if (
					isMountedRef.current &&
					latestQueryIdentityRef.current === queryIdentity &&
					refreshRequestSequenceRef.current === refreshRequestSequence
				) {
					setIsLoading(false);
				}
				if (
					isMountedRef.current &&
					!controller.signal.aborted &&
					latestQueryIdentityRef.current === queryIdentity &&
					inFlightRequestRef.current === null
				) {
					const pending = pendingPassiveRefreshRef.current;
					if (pending?.queryIdentity === queryIdentity) {
						pendingPassiveRefreshRef.current = null;
						if (succeeded || pending.bypassBackoff) {
							void runRefresh({ mode: "passive", bypassBackoff: pending.bypassBackoff });
						}
					}
				}
			}
		},
		[clearPassiveRecoveryTimer, input.taskId, input.workspaceId, queryIdentity],
	);

	const refresh = useCallback(() => runRefresh({ mode: "explicit", force: true, notifyOnError: true }), [runRefresh]);

	const refreshAfterExplicitMutation = useCallback(
		() => runRefresh({ mode: "explicit", force: true, notifyOnError: false }),
		[runRefresh],
	);

	useEffect(() => {
		// Hook ingest 先把 durable decision 落盘，再经 applyHookActivity 发出 task_sessions_updated；
		// 无 command hook 的 harness（如 Antigravity）则通过会话语义 facet（turnOwner / liveness / userTurnKind）、
		// 活体代次与原生会话身份变化触发同步。基于语义指纹触发，避免每次 task_sessions_updated 引发请求风暴。
		const previous = previousPassiveUserTurnKindByQueryIdentityRef.current;
		const previousUserTurnKind = previous?.queryIdentity === queryIdentity ? previous.userTurnKind : null;
		const previousLedgerRevision =
			previous?.queryIdentity === queryIdentity ? previous.userQuestionLedgerRevision : null;
		const currentUserTurnKind = latestUserTurnKindRef.current;
		const currentLedgerRevision = latestUserQuestionLedgerRevisionRef.current;
		previousPassiveUserTurnKindByQueryIdentityRef.current = {
			queryIdentity,
			userTurnKind: currentUserTurnKind,
			userQuestionLedgerRevision: currentLedgerRevision,
		};
		const questionTurnTransitioned =
			previousUserTurnKind !== currentUserTurnKind &&
			(previousUserTurnKind === "question" || currentUserTurnKind === "question");
		const ledgerRevisionChanged =
			previousLedgerRevision !== currentLedgerRevision &&
			(previousLedgerRevision !== null || currentLedgerRevision !== null);
		void runRefresh({
			mode: "passive",
			bypassBackoff:
				isHighPriorityPendingDecisionHookActivity(latestHookActivityRef.current) ||
				questionTurnTransitioned ||
				currentUserTurnKind === "question" ||
				ledgerRevisionChanged,
		});
	}, [queryIdentity, runRefresh, passiveRefreshTriggerKey]);

	useEffect(() => {
		if (!decision?.recordedAnswerQuestionAnswers || typeof decision.answerDeliveryNextReconciliationAt !== "number")
			return;
		const timer = setTimeout(
			() => void runRefresh({ mode: "passive", bypassBackoff: true }),
			Math.max(1000, decision.answerDeliveryNextReconciliationAt - Date.now()),
		);
		return () => clearTimeout(timer);
	}, [
		decision?.decisionId,
		decision?.answerDeliveryNextReconciliationAt,
		decision?.recordedAnswerQuestionAnswers,
		runRefresh,
	]);

	const answer = useCallback(
		async (orderedQuestionAnswers: PendingUserDecisionQuestionAnswerDraft[]) => {
			if (!input.workspaceId || !decision) {
				return false;
			}
			setIsSubmitting(true);
			try {
				const firstAnswer = orderedQuestionAnswers[0];
				const response = await getRuntimeTrpcClient(
					input.workspaceId,
				).runtime.answerAgentRaisedPendingUserDecision.mutate({
					decisionId: decision.decisionId,
					selectedOptionIds: firstAnswer?.selectedOptionIds ?? [],
					freeformText: firstAnswer?.freeformText ?? null,
					orderedQuestionAnswers,
				});
				if (!response.ok) {
					throw new Error(response.error ?? "无法提交待答问题");
				}
				notifyAnswerStatus(response);
				await refreshAfterExplicitMutation();
				return true;
			} catch (error) {
				notifyError(error instanceof Error ? error.message : String(error));
				// 失败多半是面板手里的记录已不是最新（例如同一问题在终端里已答完）：重新拉取，让面板如实反映账本，
				// 而不是停在一个再怎么点都不会成功的旧状态上。
				await refreshAfterExplicitMutation();
				return false;
			} finally {
				setIsSubmitting(false);
			}
		},
		[decision, input.workspaceId, refreshAfterExplicitMutation],
	);

	const reconcileDelivery = useCallback(async () => {
		if (!input.workspaceId || !decision || isSubmitting) return false;
		setIsSubmitting(true);
		try {
			const response = await getRuntimeTrpcClient(
				input.workspaceId,
			).runtime.reconcileAgentRaisedPendingUserDecisionAnswerDelivery.mutate({ decisionId: decision.decisionId });
			if (!response.ok) throw new Error(response.error ?? "无法核验答案送达");
			notifyAnswerStatus(response, true);
			await refreshAfterExplicitMutation();
			return true;
		} catch (error) {
			notifyError(error instanceof Error ? error.message : String(error));
			return false;
		} finally {
			setIsSubmitting(false);
		}
	}, [input.workspaceId, decision, isSubmitting, refreshAfterExplicitMutation]);
	const confirmHandled = useCallback(async () => {
		if (!input.workspaceId || !decision || isSubmitting) return false;
		setIsSubmitting(true);
		try {
			const response = await getRuntimeTrpcClient(
				input.workspaceId,
			).runtime.confirmAgentRaisedPendingUserDecisionAnswerHandled.mutate({ decisionId: decision.decisionId });
			if (!response.ok) throw new Error(response.error ?? "无法确认问题已处理");
			toast.success("已记录你在终端确认处理，可在问答记录中回看。");
			await refreshAfterExplicitMutation();
			return true;
		} catch (error) {
			notifyError(error instanceof Error ? error.message : String(error));
			await refreshAfterExplicitMutation();
			return false;
		} finally {
			setIsSubmitting(false);
		}
	}, [input.workspaceId, decision, isSubmitting, refreshAfterExplicitMutation]);

	const dismiss = useCallback(async () => {
		if (!input.workspaceId || !decision) {
			return false;
		}
		setIsSubmitting(true);
		try {
			const response = await getRuntimeTrpcClient(
				input.workspaceId,
			).runtime.dismissAgentRaisedPendingUserDecision.mutate({
				decisionId: decision.decisionId,
			});
			if (!response.ok) {
				throw new Error(response.error ?? "无法取消待答问题");
			}
			// 仅当当前仍停留在发起取消的同一任务/项目时，才作废本任务的在途查询与清空面板；
			// 避免取消请求在切换至其他任务后才回包时误伤新任务的请求序号与恢复定时器。
			if (isMountedRef.current && latestQueryIdentityRef.current === queryIdentity) {
				clearPassiveRecoveryTimer();
				if (inFlightRequestRef.current?.queryIdentity === queryIdentity) {
					inFlightRequestRef.current.controller.abort();
					inFlightRequestRef.current = null;
				}
				if (pendingPassiveRefreshRef.current?.queryIdentity === queryIdentity) {
					pendingPassiveRefreshRef.current = null;
				}
				refreshRequestSequenceRef.current += 1;
				setIsLoading(false);
				setDecisionResult({ queryIdentity, decision: null });
			}
			return true;
		} catch (error) {
			notifyError(error instanceof Error ? error.message : String(error));
			if (isMountedRef.current && latestQueryIdentityRef.current === queryIdentity) {
				await refreshAfterExplicitMutation();
			}
			return false;
		} finally {
			if (isMountedRef.current) {
				setIsSubmitting(false);
			}
		}
	}, [clearPassiveRecoveryTimer, decision, input.workspaceId, queryIdentity, refreshAfterExplicitMutation]);

	return {
		decision,
		isLoading,
		isSubmitting,
		answer,
		dismiss,
		reconcileDelivery,
		confirmHandled,
		refresh,
		transcriptRecoveryNotice,
	};
}
