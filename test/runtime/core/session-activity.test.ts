import { describe, expect, it } from "vitest";

import type { RuntimeBoardCard, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import {
	AGENT_OUTPUT_QUIET_THRESHOLD_MS,
	deriveDisplayLiveness,
	isAgentActivelyProducingOutput,
	isAgentOutputQuiet,
	isAgentOutputWithinActiveWindow,
	isNeverStartedPlaceholderWithoutRuntimeIdentity,
	isPeerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch,
	isTaskCardMainSessionNeverSuccessfullyLaunched,
	isUnownedNeverStartedTerminalPlaceholderSummary,
	nonPtySessionWouldEndWhenRuntimeExits,
	resolveInactivityReclaimedAgentSessionWakeEligibility,
	resolvePreferredTaskSessionSummary,
	type SessionFacets,
	VALIDATION_KEEP_WHILE_AGENT_OUTPUT_QUIET_MS,
} from "../../../src/core/session-activity";

const NOW = 1_700_000_000_000;

// 只构造活性判定关心的字段（state / lastOutputAt），其余按 schema 必填项给安全默认值。
function makeSummary(overrides: Partial<RuntimeTaskSessionSummary>): RuntimeTaskSessionSummary {
	return {
		taskId: "task-1",
		state: "running",
		agentId: "claude",
		workspacePath: null,
		pid: null,
		startedAt: null,
		updatedAt: NOW,
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		...overrides,
	};
}

describe("isAgentOutputWithinActiveWindow（共享新鲜度原语）", () => {
	it("窗口内 → true", () => {
		expect(isAgentOutputWithinActiveWindow(NOW - 1_000, NOW, 2_000)).toBe(true);
	});

	it("恰好等于窗口边界 → false（严格小于）", () => {
		expect(isAgentOutputWithinActiveWindow(NOW - 2_000, NOW, 2_000)).toBe(false);
	});

	it("超过窗口 → false", () => {
		expect(isAgentOutputWithinActiveWindow(NOW - 2_001, NOW, 2_000)).toBe(false);
	});

	it("lastOutputAt 为 null → false（从未产出 / 已死残留）", () => {
		expect(isAgentOutputWithinActiveWindow(null, NOW, 2_000)).toBe(false);
	});

	it("lastOutputAt 为 undefined → false", () => {
		expect(isAgentOutputWithinActiveWindow(undefined, NOW, 2_000)).toBe(false);
	});
});

describe("isAgentOutputQuiet（后端自动续跑静默门控）", () => {
	it("从未产出（null）→ true（视为静默，避免永久卡住注入）", () => {
		expect(isAgentOutputQuiet(null, NOW)).toBe(true);
	});

	it("默认阈值 2s 内有输出 → false（仍在工作）", () => {
		expect(isAgentOutputQuiet(NOW - (AGENT_OUTPUT_QUIET_THRESHOLD_MS - 1), NOW)).toBe(false);
	});

	it("距最近输出恰好 >= 默认 2s → true（已静默）", () => {
		expect(isAgentOutputQuiet(NOW - AGENT_OUTPUT_QUIET_THRESHOLD_MS, NOW)).toBe(true);
	});

	it("与旧实现逐点一致：quiet === (lastOutputAt===null || now-lastOutputAt>=2000)", () => {
		for (const delta of [0, 1, 1_999, 2_000, 2_001, 10_000]) {
			const lastOutputAt = NOW - delta;
			const legacy = lastOutputAt === null ? true : NOW - lastOutputAt >= AGENT_OUTPUT_QUIET_THRESHOLD_MS;
			expect(isAgentOutputQuiet(lastOutputAt, NOW)).toBe(legacy);
		}
		expect(isAgentOutputQuiet(null, NOW)).toBe(true);
	});

	it("自定义阈值参数生效", () => {
		expect(isAgentOutputQuiet(NOW - 3_000, NOW, 5_000)).toBe(false);
		expect(isAgentOutputQuiet(NOW - 6_000, NOW, 5_000)).toBe(true);
	});
});

describe("Validation 持续活动只读统一可信观测", () => {
	it.each([
		"accepted_user_input",
		"agent_output",
		"tool_activity",
		"context_compaction",
		"model_request_dispatch",
	] as const)("agent 回合最近有 %s 时仍有效活动", (activityKind) => {
		const summary = makeSummary({
			lastEffectiveAgentConversationActivityObservation: {
				observedAtMs: NOW - 1_000,
				evidenceKind: "structured_agent_session_event",
				activityKind,
			},
		});
		expect(isAgentActivelyProducingOutput(summary, NOW)).toBe(true);
	});
	it("实质 TUI 戳和每秒 PTY 字节均不能证明有效活动", () => {
		expect(
			isAgentActivelyProducingOutput(makeSummary({ lastOutputAt: NOW, lastSubstantiveOutputAt: NOW }), NOW),
		).toBe(false);
	});
	it("恰好 5 秒或更早的活动不打回 Validation", () => {
		for (const delta of [VALIDATION_KEEP_WHILE_AGENT_OUTPUT_QUIET_MS, 60_000]) {
			expect(
				isAgentActivelyProducingOutput(
					makeSummary({
						lastEffectiveAgentConversationActivityObservation: {
							observedAtMs: NOW - delta,
							evidenceKind: "persisted_agent_transcript",
							activityKind: "agent_output",
						},
					}),
					NOW,
				),
			).toBe(false);
		}
	});
	it("facet 权威，用户回合和 park 均不打回 Validation", () => {
		const activity = {
			observedAtMs: NOW,
			evidenceKind: "structured_agent_session_event" as const,
			activityKind: "tool_activity" as const,
		};
		const user = makeSummary({
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "review",
			lastEffectiveAgentConversationActivityObservation: activity,
		});
		expect(isAgentActivelyProducingOutput(user, NOW)).toBe(false);
		const parked = makeSummary({
			awaitingDispatchedBackgroundWork: { sinceMs: NOW },
			lastEffectiveAgentConversationActivityObservation: activity,
		});
		expect(isAgentActivelyProducingOutput(parked, NOW)).toBe(false);
	});
	it("没有会话或只有低可信观测时不打回", () => {
		expect(isAgentActivelyProducingOutput(undefined, NOW)).toBe(false);
		expect(
			isAgentActivelyProducingOutput(
				makeSummary({
					lastEffectiveAgentConversationActivityObservation: {
						observedAtMs: NOW,
						evidenceKind: "terminal_output_heuristic_classification",
						activityKind: "agent_output",
					},
				}),
				NOW,
			),
		).toBe(false);
	});
});

describe("deriveDisplayLiveness（展示叠加：live → computing / quiet）", () => {
	const agentLive: SessionFacets = { turnOwner: "agent", liveness: "live", userTurnKind: null };

	it("live 且最近一次输出在 5s 默认窗口内 → computing", () => {
		expect(deriveDisplayLiveness(agentLive, NOW - (VALIDATION_KEEP_WHILE_AGENT_OUTPUT_QUIET_MS - 1), NOW)).toBe(
			"computing",
		);
	});

	it("live 但最近一次输出超出默认窗口 → quiet（活着但静默）", () => {
		expect(deriveDisplayLiveness(agentLive, NOW - (VALIDATION_KEEP_WHILE_AGENT_OUTPUT_QUIET_MS + 1), NOW)).toBe(
			"quiet",
		);
	});

	it("live 恰好等于窗口边界 → quiet（新鲜度原语是严格小于）", () => {
		expect(deriveDisplayLiveness(agentLive, NOW - VALIDATION_KEEP_WHILE_AGENT_OUTPUT_QUIET_MS, NOW)).toBe("quiet");
	});

	it("live 但 lastOutputAt 为 null（从未产出 / 已死残留）→ quiet", () => {
		expect(deriveDisplayLiveness(agentLive, null, NOW)).toBe("quiet");
	});

	it("自定义 activeWindowMs 生效", () => {
		expect(deriveDisplayLiveness(agentLive, NOW - 3_000, NOW, { activeWindowMs: 5_000 })).toBe("computing");
		expect(deriveDisplayLiveness(agentLive, NOW - 6_000, NOW, { activeWindowMs: 5_000 })).toBe("quiet");
	});

	it("user 回合的 live 也按新鲜度拆分（helper 通用；agent 收窄交由消费者）", () => {
		const userLive: SessionFacets = { turnOwner: "user", liveness: "live", userTurnKind: "review" };
		expect(deriveDisplayLiveness(userLive, NOW, NOW)).toBe("computing");
		expect(deriveDisplayLiveness(userLive, NOW - 10_000, NOW)).toBe("quiet");
	});

	it("非 live 基值一律原样透传（与 lastOutputAt / nowMs 无关）", () => {
		const cases: { liveness: SessionFacets["liveness"]; facets: SessionFacets }[] = [
			{ liveness: "none", facets: { turnOwner: null, liveness: "none", userTurnKind: null } },
			{ liveness: "starting", facets: { turnOwner: "agent", liveness: "starting", userTurnKind: null } },
			{ liveness: "retrying", facets: { turnOwner: "agent", liveness: "retrying", userTurnKind: null } },
			{ liveness: "exited", facets: { turnOwner: "user", liveness: "exited", userTurnKind: "review" } },
			{ liveness: "failed", facets: { turnOwner: "user", liveness: "failed", userTurnKind: "error" } },
			{
				liveness: "interrupted",
				facets: { turnOwner: "user", liveness: "interrupted", userTurnKind: "interrupted" },
			},
		];
		for (const { liveness, facets } of cases) {
			// 即便 lastOutputAt 很新鲜，非 live 也不会被叠加成 computing。
			expect(deriveDisplayLiveness(facets, NOW, NOW)).toBe(liveness);
		}
	});
});

describe("nonPtySessionWouldEndWhenRuntimeExits", () => {
	const abortedAcpSession = makeSummary({
		agentId: "omp",
		sessionTransport: "acp_stdio_subprocess",
		state: "interrupted",
		turnOwner: "user",
		liveness: "interrupted",
		userTurnKind: "interrupted",
		pid: null,
	});

	it.each(["starting", "retrying"] as const)("ACP %s 时尚未登记连接仍计入交接", (liveness) => {
		const launchingAcpSession = makeSummary({
			agentId: "omp",
			sessionTransport: "acp_stdio_subprocess",
			turnOwner: "agent",
			liveness,
			userTurnKind: null,
		});
		expect(nonPtySessionWouldEndWhenRuntimeExits(launchingAcpSession, { hasLiveConnection: false })).toBe(true);
	});

	it("连接仍在时计入，即使回合已取消且进程号还没写上", () => {
		expect(nonPtySessionWouldEndWhenRuntimeExits(abortedAcpSession, { hasLiveConnection: true })).toBe(true);
	});

	it("连接已释放时不计入，即使 summary 还留着旧进程号", () => {
		expect(
			nonPtySessionWouldEndWhenRuntimeExits({ ...abortedAcpSession, pid: 40 }, { hasLiveConnection: false }),
		).toBe(false);
	});

	it("没有连接账本时，已取消且进程号仍在的 ACP 仍计入", () => {
		expect(nonPtySessionWouldEndWhenRuntimeExits({ ...abortedAcpSession, pid: 40 })).toBe(true);
		expect(nonPtySessionWouldEndWhenRuntimeExits(abortedAcpSession)).toBe(false);
	});
});

describe("isTaskCardMainSessionNeverSuccessfullyLaunched（start 与浏览器共用的开局判据）", () => {
	const placeholder = makeSummary({ state: "idle", agentId: null });
	it("没有主会话摘要：卡上无启动记录 → 从没启动过；有启动记录（硬中断丢了摘要）→ 有既往对话", () => {
		expect(isTaskCardMainSessionNeverSuccessfullyLaunched({}, null)).toBe(true);
		expect(
			isTaskCardMainSessionNeverSuccessfullyLaunched({ mostRecentlyLaunchedAgentSessionAgentId: "claude" }, null),
		).toBe(false);
	});
	it("首次 spawn 就失败的摘要（带 agent 与目录、无启动时间与原生身份）→ 仍是从没启动过，start 可重试", () => {
		expect(
			isTaskCardMainSessionNeverSuccessfullyLaunched(
				{},
				makeSummary({ state: "failed", agentId: "claude", workspacePath: "/isolated/worktree", startedAt: null }),
			),
		).toBe(true);
	});
	it("认领 fallback 卡：随卡迁来的来源启动记录不算本机对话；原生续接的认领卡仍算", () => {
		const transfer = (mainSessionContinuation: "native_resume" | "fresh_session" | "no_session") =>
			({
				role: "claimed_from_peer_instance",
				claimId: "claim-1",
				sourcePeerInstance: { persistentKanbanInstanceId: "source", displayName: "M2" },
				sourceTask: { workspaceId: "w", taskId: "task-1", taskIncarnationCreatedAtEpochMs: 1 },
				phase: "active",
				claimInitiator: { initiatorKind: "unidentified_local_client" },
				lastChangedAtEpochMs: 1,
				mainSessionContinuation,
			}) as NonNullable<RuntimeBoardCard["taskPeerInstanceOwnershipTransfer"]>;
		for (const continuation of ["fresh_session", "no_session"] as const) {
			const card = {
				mostRecentlyLaunchedAgentSessionAgentId: "kimi" as const,
				taskPeerInstanceOwnershipTransfer: transfer(continuation),
			};
			expect(isTaskCardMainSessionNeverSuccessfullyLaunched(card, null)).toBe(true);
			expect(isTaskCardMainSessionNeverSuccessfullyLaunched(card, placeholder)).toBe(true);
			// 在本机启动过之后，摘要上的证据照常算数。
			expect(
				isTaskCardMainSessionNeverSuccessfullyLaunched(card, makeSummary({ state: "idle", startedAt: 1 })),
			).toBe(false);
			// runtime 重启清掉了启动时间、agent 又不记原生身份：本机成功拉起过（有运行代际），卡片字段照常算数。
			expect(
				isTaskCardMainSessionNeverSuccessfullyLaunched(
					card,
					makeSummary({ state: "idle", pid: null, startedAt: null, runtimeSessionIncarnationId: "local-run" }),
				),
			).toBe(false);
		}
		expect(
			isTaskCardMainSessionNeverSuccessfullyLaunched(
				{
					mostRecentlyLaunchedAgentSessionAgentId: "claude",
					taskPeerInstanceOwnershipTransfer: transfer("native_resume"),
				},
				placeholder,
			),
		).toBe(false);
	});
	it("空白占位 + 卡上无启动记录 → 从没启动过；有启动记录 → 有既往对话", () => {
		expect(isTaskCardMainSessionNeverSuccessfullyLaunched({}, placeholder)).toBe(true);
		expect(
			isTaskCardMainSessionNeverSuccessfullyLaunched(
				{ mostRecentlyLaunchedAgentSessionAgentId: "claude" },
				placeholder,
			),
		).toBe(false);
	});
	it("认领导入的摘要（有 agent 与原生身份、无本机启动）→ 有既往对话", () => {
		expect(
			isTaskCardMainSessionNeverSuccessfullyLaunched(
				{},
				makeSummary({
					state: "idle",
					agentNativeConversationSessionIdentity: {
						sourceAgentId: "claude",
						nativeSessionId: "imported",
						transcriptPath: "/isolated/imported.jsonl",
						observedAt: 1,
					},
				}),
			),
		).toBe(false);
	});
});

describe("isPeerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch（731ea）", () => {
	const claimedCard = (
		transfer: Partial<NonNullable<RuntimeBoardCard["taskPeerInstanceOwnershipTransfer"]>> = {},
	): Pick<RuntimeBoardCard, "id" | "mainTaskConversationSessionId" | "taskPeerInstanceOwnershipTransfer"> => ({
		id: "task-1",
		taskPeerInstanceOwnershipTransfer: {
			role: "claimed_from_peer_instance",
			claimId: "claim-1",
			sourcePeerInstance: { persistentKanbanInstanceId: "source", displayName: "M2" },
			sourceTask: { workspaceId: "w", taskId: "task-1", taskIncarnationCreatedAtEpochMs: 1 },
			phase: "active",
			claimInitiator: { initiatorKind: "unidentified_local_client" },
			lastChangedAtEpochMs: 1,
			mainSessionContinuation: "native_resume",
			...transfer,
		} as NonNullable<RuntimeBoardCard["taskPeerInstanceOwnershipTransfer"]>,
	});
	const imported = (overrides: Partial<RuntimeTaskSessionSummary> = {}) =>
		makeSummary({
			state: "idle",
			runtimeSessionIncarnationId: null,
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "claude",
				nativeSessionId: "imported",
				transcriptPath: "/isolated/imported.jsonl",
				observedAt: 1,
			},
			...overrides,
		});

	it("已激活认领 + native_resume + 本机从未启动的主会话 → true，并让唤醒判据放行", () => {
		expect(isPeerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch(claimedCard(), imported())).toBe(true);
		expect(resolveInactivityReclaimedAgentSessionWakeEligibility(imported())).toEqual({
			eligible: false,
			reason: "no_reclamation_record_for_current_incarnation",
		});
		expect(
			resolveInactivityReclaimedAgentSessionWakeEligibility(imported(), "clean_inactivity_reclamation", {
				peerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch: true,
			}),
		).toEqual({ eligible: true });
	});

	it.each([
		["认领尚未激活", claimedCard({ phase: "awaiting_source_release" }), imported()],
		["fallback 成全新会话", claimedCard({ mainSessionContinuation: "fresh_session" }), imported()],
		["没有认领记录", { id: "task-1" }, imported()],
		["本机已启动过（有启动时间）", claimedCard(), imported({ startedAt: 5 })],
		["本机已有运行代际", claimedCard(), imported({ runtimeSessionIncarnationId: "incarnation-1" })],
		["没有原生身份", claimedCard(), imported({ agentNativeConversationSessionIdentity: null })],
		["不是主会话", claimedCard(), imported({ taskId: "task-conversation-session-x" })],
	])("%s → false", (_label, card, summary) => {
		expect(isPeerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch(card, summary)).toBe(false);
	});
});

describe("isUnownedNeverStartedTerminalPlaceholderSummary 与 resolvePreferredTaskSessionSummary", () => {
	const barePlaceholder = (overrides: Partial<RuntimeTaskSessionSummary> = {}) =>
		makeSummary({
			taskId: "task-conversation-session-target",
			state: "idle",
			agentId: null,
			workspacePath: null,
			pid: null,
			startedAt: null,
			lastOutputAt: null,
			lastHookAt: null,
			exitCode: null,
			latestTurnCheckpoint: null,
			...overrides,
		});

	it("裸 ensureEntry 占位（含显式 null 身份/代际）返回 true；携带归属元数据、原生身份、运行代际或 agentId 时返回 false", () => {
		expect(isUnownedNeverStartedTerminalPlaceholderSummary(barePlaceholder())).toBe(true);
		expect(
			isUnownedNeverStartedTerminalPlaceholderSummary(
				barePlaceholder({
					runtimeSessionIncarnationId: null,
					agentNativeConversationSessionIdentity: null,
				}),
			),
		).toBe(true);
		const metadataStampedPlaceholder = barePlaceholder({
			taskConversationSessionMetadata: {
				workspaceTaskId: "other-task",
				taskConversationSessionRole: "main",
				taskConversationSessionContextSource: "started_from_scratch",
				parentTaskConversationSessionId: null,
				mainSessionOriginTurnNumber: null,
				mainSessionOriginUserMessagePreview: null,
				latestUserMessagePreview: null,
			},
		});
		expect(isUnownedNeverStartedTerminalPlaceholderSummary(metadataStampedPlaceholder)).toBe(false);
		expect(isNeverStartedPlaceholderWithoutRuntimeIdentity(metadataStampedPlaceholder)).toBe(true);
		expect(
			isUnownedNeverStartedTerminalPlaceholderSummary(
				barePlaceholder({
					agentNativeConversationSessionIdentity: {
						sourceAgentId: "antigravity",
						nativeSessionId: "native-1",
						transcriptPath: null,
						observedAt: 1,
					},
				}),
			),
		).toBe(false);
		expect(
			isUnownedNeverStartedTerminalPlaceholderSummary(barePlaceholder({ runtimeSessionIncarnationId: "inc-1" })),
		).toBe(false);
		expect(isUnownedNeverStartedTerminalPlaceholderSummary(barePlaceholder({ agentId: "antigravity" }))).toBe(false);
	});

	it("优先返回非空白壳的持久化记录（即使内存占位被贴过元数据）；全为空白壳时优先带元数据壳再回退首个非空候选", () => {
		const placeholder = barePlaceholder();
		const metadataStampedPlaceholder = barePlaceholder({
			taskConversationSessionMetadata: {
				workspaceTaskId: "other-task",
				taskConversationSessionRole: "main",
				taskConversationSessionContextSource: "started_from_scratch",
				parentTaskConversationSessionId: null,
				mainSessionOriginTurnNumber: null,
				mainSessionOriginUserMessagePreview: null,
				latestUserMessagePreview: null,
			},
		});
		const persisted = barePlaceholder({
			agentId: "antigravity",
			workspacePath: "/repo/worktree",
			taskConversationSessionMetadata: {
				workspaceTaskId: "host-task",
				taskConversationSessionRole: "main",
				taskConversationSessionContextSource: "started_from_scratch",
				parentTaskConversationSessionId: null,
				mainSessionOriginTurnNumber: null,
				mainSessionOriginUserMessagePreview: null,
				latestUserMessagePreview: null,
			},
		});
		expect(resolvePreferredTaskSessionSummary(null, placeholder, persisted)).toBe(persisted);
		expect(resolvePreferredTaskSessionSummary(null, metadataStampedPlaceholder, persisted)).toBe(persisted);
		expect(resolvePreferredTaskSessionSummary(placeholder, metadataStampedPlaceholder, undefined)).toBe(
			metadataStampedPlaceholder,
		);
		expect(resolvePreferredTaskSessionSummary(null, placeholder, undefined)).toBe(placeholder);
		expect(resolvePreferredTaskSessionSummary(null, undefined)).toBeUndefined();
	});
});
