import type {
	RuntimeTaskInterruptionEvidence,
	RuntimeTaskSessionLiveness,
	RuntimeTaskSessionReviewReason,
	RuntimeTaskSessionState,
	RuntimeTaskSessionSummary,
	RuntimeTaskSessionUserTurnKind,
} from "../core/api-contract";
import {
	deriveSessionFacetsFromLegacyState,
	deriveUserTurnKind,
	isAwaitingUserReviewTurn,
	resolveSessionFacets,
} from "../core/session-activity";

export type SessionTransitionEvent =
	// userTurnKindOverride：harness 采集增强（如 Claude permission）覆写更细人轴；仅 user 回合生效。
	// reviewReason：翻入审查回合的成因，默认 "hook"（agent 自然完成）；用户手动触发时传 "manual_review"。
	// 它既被 stamp 进 summary.reviewReason，又作为 buildFacetPatch 的派生上下文，使 userTurnKind 与成因自洽。
	| {
			type: "hook.to_review";
			reviewReason?: RuntimeTaskSessionReviewReason;
			userTurnKindOverride?: RuntimeTaskSessionUserTurnKind;
			// harness 明确报告本轮因错误结束（Claude 的 StopFailure）：失败记录与 facet 同一次写入落定。
			agentTurnFailure?: { failureType: string; observedAtMs: number };
	  }
	| {
			type: "agent.terminal-status-user-turn";
			startupBlocker?: RuntimeTaskSessionSummary["startupBlocker"];
			reviewReason: "attention" | "error" | "hook";
			userTurnKindOverride?: "permission" | "question";
	  }
	| { type: "hook.to_in_progress" }
	| { type: "agent.prompt-ready" }
	| {
			type: "process.exit";
			startupBlocker?: RuntimeTaskSessionSummary["startupBlocker"];
			exitCode: number | null;
			interrupted: boolean;
			preserveExistingUserTurn?: boolean;
			interruptionEvidence?: RuntimeTaskInterruptionEvidence;
	  };

export interface SessionTransitionResult {
	changed: boolean;
	patch: Partial<RuntimeTaskSessionSummary>;
	clearAttentionBuffer: boolean;
}

// manual_review（「移至 Review」手动钉住）与 idle_stall（scanForStalls 对「完工不退出」终端会话的自愈翻入）
// 现也可翻回 running：agent 在活跃产出时下一笔 to_in_progress / prompt-ready 即解锁，卡片回 In Progress。
// 空闲 / 卡死的 manual_review / idle_stall 卡不会被误翻回——它根本不发 hook、且 prompt-ready 探测仅对
// reviewReason==="attention" 触发（见 agent-session-adapters.ts），加之看板 Review 列已补活跃度 offset
// （use-board-interactions.ts），无实质产出者天然留在 review。idle_stall 必与本 allowlist 及 hook 闸
// （hook-event-task-transition-gate.ts）的 to_in_progress 放行集同步，缺一则自愈进 review 的终端会话永卡 review。
function canReturnToRunning(reason: RuntimeTaskSessionReviewReason): boolean {
	return (
		reason === "attention" ||
		reason === "hook" ||
		reason === "error" ||
		reason === "interrupted" ||
		reason === "manual_review" ||
		reason === "idle_stall"
	);
}

// Stage 4 全写侧反转：reducer 的转换补丁不再写 legacy `state`，而是从「目标 state + 当刻上下文」经
// 单源派生规则 deriveSessionFacetsFromLegacyState 产出完整三 facet（facet 是写时主真相源，state 由
// mergeSummaryWithFacets 的 projectLegacyState 投影）。process.exit 必须传 pid:null（后退出值），使
// 终端 agent 的 awaiting → liveness=exited、Cline → live（harness-aware，见 deriveSessionFacetsFromLegacyState）。
// userTurnKindOverride 仅在 user 回合覆写人轴（采集增强），其余沿用单源派生的 userTurnKind。
function buildFacetPatch(
	summary: RuntimeTaskSessionSummary,
	state: RuntimeTaskSessionState,
	context: { reviewReason: RuntimeTaskSessionReviewReason; pid: number | null },
	userTurnKindOverride?: RuntimeTaskSessionUserTurnKind,
): Partial<RuntimeTaskSessionSummary> {
	const facets = deriveSessionFacetsFromLegacyState(state, {
		reviewReason: context.reviewReason,
		pid: context.pid,
		connectionRetryActive: summary.connectionRetry != null,
		agentId: summary.agentId,
	});
	const userTurnKind =
		userTurnKindOverride !== undefined && facets.turnOwner === "user" ? userTurnKindOverride : facets.userTurnKind;
	return {
		turnOwner: facets.turnOwner,
		liveness: facets.liveness,
		userTurnKind,
	};
}

export function reduceSessionTransition(
	summary: RuntimeTaskSessionSummary,
	event: SessionTransitionEvent,
): SessionTransitionResult {
	switch (event.type) {
		case "hook.to_review":
		case "agent.terminal-status-user-turn": {
			const facets = resolveSessionFacets(summary);
			const reviewReason = event.reviewReason ?? "hook";
			const userTurnKind = event.userTurnKindOverride ?? deriveUserTurnKind(reviewReason);
			const updatesCurrentLiveUserTurn =
				event.type === "agent.terminal-status-user-turn" &&
				facets.turnOwner === "user" &&
				facets.liveness === "live" &&
				facets.userTurnKind !== userTurnKind;
			// 旧门控 `state !== "running"` → facet 真相源 `turnOwner !== "agent"`（running ⟺ agent 回合）。
			if (facets.turnOwner !== "agent" && !updatesCurrentLiveUserTurn) {
				return { changed: false, patch: {}, clearAttentionBuffer: false };
			}
			// 默认 "hook"（agent 自然完成）；手动「移至 Review」按钮传 "manual_review"。reviewReason 同时
			// stamp 进 summary 并喂给 buildFacetPatch，使 userTurnKind 经 deriveUserTurnKind 与成因自洽。
			return {
				changed: true,
				patch: {
					reviewReason,
					...(event.type === "agent.terminal-status-user-turn" && event.startupBlocker
						? { startupBlocker: event.startupBlocker }
						: {}),
					...buildFacetPatch(
						summary,
						"awaiting_review",
						{ reviewReason, pid: summary.pid },
						event.userTurnKindOverride,
					),
					...(event.type === "hook.to_review" && event.agentTurnFailure
						? {
								agentTurnFailureReportedByHarness: {
									...event.agentTurnFailure,
									runtimeSessionIncarnationId: summary.runtimeSessionIncarnationId ?? null,
									turnSequence: summary.agentResponseGenerationTurnSequence ?? 0,
								},
							}
						: {}),
				},
				clearAttentionBuffer: true,
			};
		}
		case "hook.to_in_progress":
		case "agent.prompt-ready": {
			// 旧门控 `state !== "awaiting_review"` → facet 真相源 `!isAwaitingUserReviewTurn`（涵盖
			// live↔exited 折叠、零行为漂移）；canReturnToRunning(reviewReason) 子句不动。
			if (!isAwaitingUserReviewTurn(resolveSessionFacets(summary)) || !canReturnToRunning(summary.reviewReason)) {
				return { changed: false, patch: {}, clearAttentionBuffer: false };
			}
			return {
				changed: true,
				patch: {
					reviewReason: null,
					...buildFacetPatch(summary, "running", { reviewReason: null, pid: summary.pid }),
				},
				clearAttentionBuffer: true,
			};
		}
		case "process.exit": {
			const facets = resolveSessionFacets(summary);
			// 空闲回收 / 显式停进程发生在已交棒的 user 回合时，SIGTERM（143）不是代理异常崩溃：
			// 保持原有 userTurnKind 与 reviewReason，只将 liveness 从 live 降为 exited，避免健康待审会话被误标成 error。
			if (event.preserveExistingUserTurn && !event.interrupted && facets.turnOwner === "user") {
				const preservedLiveness: RuntimeTaskSessionLiveness =
					facets.liveness === "interrupted" || facets.liveness === "failed" ? facets.liveness : "exited";
				return {
					changed: true,
					patch: {
						reviewReason: summary.reviewReason,
						exitCode: event.exitCode,
						pid: null,
						turnOwner: "user",
						liveness: preservedLiveness,
						userTurnKind: facets.userTurnKind,
					},
					clearAttentionBuffer: false,
				};
			}
			let reason: RuntimeTaskSessionReviewReason = event.exitCode === 0 ? "exit" : "error";
			if (event.interrupted) {
				reason = "interrupted";
			}
			// 退出后 pid 必为 null（非 summary.pid，reducer 此刻 pid 仍非 null）：终端 agent 的 awaiting
			// → liveness=exited 的命门，误用 summary.pid 会把已退进程误标 live、悄毁本重构存在意义的区分。
			const exitState: RuntimeTaskSessionState = reason === "interrupted" ? "interrupted" : "awaiting_review";
			return {
				changed: true,
				patch: {
					reviewReason: reason,
					...(event.startupBlocker ? { startupBlocker: event.startupBlocker } : {}),
					exitCode: event.exitCode,
					pid: null,
					...(event.interruptionEvidence ? { interruptionEvidence: event.interruptionEvidence } : {}),
					...buildFacetPatch(summary, exitState, { reviewReason: reason, pid: null }),
				},
				clearAttentionBuffer: false,
			};
		}
		default: {
			return { changed: false, patch: {}, clearAttentionBuffer: false };
		}
	}
}
