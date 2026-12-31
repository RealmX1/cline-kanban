import { describe, expect, it } from "vitest";
import {
	buildIdleContextCompactionIdempotencyKey,
	computeIdleContextCompactionTiming,
	evaluateSessionIdleContextCompactionEligibility,
	type IdleContextCompactionCardGuardContext,
	resolveCompactionRecovery,
	resolveEffectiveIdleContextCompactionSettingsForAgent,
} from "../../../src/core/agent-idle-context-compaction-policy";
import {
	createDefaultRuntimeIdleContextCompactionConfig,
	type RuntimeIdleContextCompactionConfig,
	type RuntimeTaskSessionSummary,
} from "../../../src/core/api-contract";
import { estimateMainAgentConversationPromptCacheWarmthForTaskOutsideAgentTurn } from "../../../src/core/cross-project-recently-active-task-switcher-section-assignment";
import { mergeSummaryWithFacets } from "../../../src/core/session-activity";

const MINUTE_MS = 60_000;

function makeSummary(overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	const baseAnchor = 1_700_000_000_000;
	return {
		taskId: "task-1",
		state: "awaiting_review",
		turnOwner: "user",
		liveness: "live",
		userTurnKind: "review",
		agentId: "antigravity",
		workspacePath: "/tmp/ws",
		pid: 12345,
		startedAt: baseAnchor - 10 * MINUTE_MS,
		updatedAt: baseAnchor,
		lastOutputAt: baseAnchor,
		reviewReason: "hook",
		exitCode: null,
		lastHookAt: baseAnchor,
		latestHookActivity: null,
		warningMessage: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		runtimeSessionIncarnationId: "inc-1",
		agentResponseGenerationTurnSequence: 4,
		restorationContinuationGuardState: "inactive",
		awaitingDispatchedBackgroundWork: null,
		lastAgentConversationPromptCacheReferenceObservation: {
			observedAtMs: baseAnchor,
			evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate",
			antigravityNativeResponse: {
				nativeSessionId: "87d4f9c0-1433-4ba9-95f0-335c4b15b7b5",
				stepIndex: 42,
				modelId: "gemini-4-neon-high",
			},
		},
		...overrides,
	};
}

function makeCardContext(
	overrides: Partial<IdleContextCompactionCardGuardContext> = {},
): IdleContextCompactionCardGuardContext {
	return {
		column: "review",
		isShelved: false,
		isStopped: false,
		isPeerTransferBlocked: false,
		hasActiveMainSessionHandover: false,
		hasQueuedPromptDelivery: false,
		hasBackgroundAgentExecutionRequiringRetention: false,
		...overrides,
	};
}

function makeEnabledConfig(
	overrides: Partial<RuntimeIdleContextCompactionConfig> = {},
): RuntimeIdleContextCompactionConfig {
	return {
		...createDefaultRuntimeIdleContextCompactionConfig(),
		mode: "enabled",
		...overrides,
	};
}

describe("agent-idle-context-compaction-policy", () => {
	it("defaults to mode=off, 250K min tokens, 6m lead time, and skips Claude Code natively", () => {
		const defaults = createDefaultRuntimeIdleContextCompactionConfig();
		expect(defaults.mode).toBe("off");
		expect(defaults.defaultMinContextTokens).toBe(250_000);
		expect(defaults.leadTimeBeforeExpiryMinutes).toBe(6);

		const enabled = makeEnabledConfig();
		expect(resolveEffectiveIdleContextCompactionSettingsForAgent(enabled, "claude")).toMatchObject({
			enabled: false,
			skipReason: "native_idle_compaction_managed_by_harness",
		});
		expect(resolveEffectiveIdleContextCompactionSettingsForAgent(enabled, "antigravity")).toMatchObject({
			enabled: true,
			minContextTokens: 350_000,
			requiresStrictReadiness: true,
			leadTimeBeforeExpiryMs: 6 * MINUTE_MS,
		});
		expect(resolveEffectiveIdleContextCompactionSettingsForAgent(enabled, "codex")).toMatchObject({
			enabled: true,
			minContextTokens: 350_000,
			requiresStrictReadiness: true,
		});
		expect(resolveEffectiveIdleContextCompactionSettingsForAgent(enabled, "kimi")).toMatchObject({
			enabled: false,
			skipReason: "harness_unsupported",
		});
	});

	it("only relaxes for verified in-place recovery and respects higher overrides", () => {
		const config = makeEnabledConfig();
		expect(resolveEffectiveIdleContextCompactionSettingsForAgent(config, "codex", "same_session")).toMatchObject({
			minContextTokens: 250_000,
			requiresStrictReadiness: false,
		});
		for (const recovery of ["fork_only", "lossy", "unknown"] as const) {
			expect(resolveEffectiveIdleContextCompactionSettingsForAgent(config, "codex", recovery)).toMatchObject({
				minContextTokens: 350_000,
				requiresStrictReadiness: true,
			});
		}
		config.harnessOverrides.codex = { minContextTokens: 410_000 };
		expect(resolveEffectiveIdleContextCompactionSettingsForAgent(config, "codex").minContextTokens).toBe(410_000);
	});
	it("ties in-place recovery to the verified live host and clears old usage on compaction or relaunch", () => {
		const summary = makeSummary({
			agentId: "codex",
			contextUsage: {
				usedTokens: 260_000,
				windowTokens: null,
				source: "last_input",
				observedAtMs: 1,
				recovery: "same_session",
			},
		});
		expect(resolveCompactionRecovery(makeSummary({ antigravityCliVersionAtLaunch: "1.5.32" }))).toBe("same_session");
		expect(resolveCompactionRecovery(makeSummary({ antigravityCliVersionAtLaunch: "1.5.33" }))).toBe("unknown");
		expect(
			resolveCompactionRecovery(
				makeSummary({
					antigravityCliVersionAtLaunch: "1.5.32",
					lastAgentConversationPromptCacheReferenceObservation: null,
				}),
			),
		).toBe("unknown");
		const endpoint = {
			socketPath: "/tmp/socket",
			workspaceId: "ws",
			conversationSessionId: summary.taskId,
			runtimeSessionIncarnationId: "inc-1",
			cliVersion: "0.180.0",
			compactionRecovery: "revert_before_turn" as const,
		};
		expect(resolveCompactionRecovery({ ...summary, codexNativeSessionControlEndpoint: endpoint })).toBe(
			"same_session",
		);
		expect(
			resolveCompactionRecovery({
				...summary,
				codexNativeSessionControlEndpoint: { ...endpoint, cliVersion: "0.172.0", compactionRecovery: undefined },
			}),
		).toBe("unknown");
		expect(
			resolveCompactionRecovery({
				...summary,
				codexNativeSessionControlEndpoint: { ...endpoint, runtimeSessionIncarnationId: "inc-2" },
			}),
		).toBe("unknown");
		expect(
			resolveCompactionRecovery({
				...summary,
				codexNativeSessionControlEndpoint: { ...endpoint, conversationSessionId: "another" },
			}),
		).toBe("unknown");
		expect(
			resolveCompactionRecovery({
				...summary,
				codexNativeSessionControlEndpoint: { ...endpoint, cliVersion: undefined },
			}),
		).toBe("same_session");
		expect(mergeSummaryWithFacets(summary, { runtimeSessionIncarnationId: "inc-2" }).contextUsage).toBeUndefined();
		expect(
			mergeSummaryWithFacets(summary, {
				lastAgentConversationPromptCacheReferenceObservation: {
					observedAtMs: summary.updatedAt,
					evidenceKind:
						"manual_compact_command_completed_main_conversation_prompt_cache_replaced_without_follow_up_request",
				},
			}).contextUsage,
		).toBeUndefined();
	});
	it("triggers at min(cacheExpiry - 6m, reclamationEligible - 6m) and skips cold caches", () => {
		const baseAnchor = 1_700_000_000_000;
		const config = makeEnabledConfig();
		const settings = resolveEffectiveIdleContextCompactionSettingsForAgent(config, "codex");
		const codexSummary = makeSummary({
			agentId: "codex",
			startedAt: baseAnchor - 5 * MINUTE_MS,
			lastAgentConversationPromptCacheReferenceObservation: {
				observedAtMs: baseAnchor,
				evidenceKind: "user_prompt_submit_hook_event_accepted",
			},
		});

		// Default 60m reclamation vs 120m cache -> triggers at 54m!
		const reclamationEligibleAt = baseAnchor + 60 * MINUTE_MS;
		const beforeDue = computeIdleContextCompactionTiming({
			summary: codexSummary,
			effectiveSettings: settings,
			reclamationEligibleAtEpochMs: reclamationEligibleAt,
			nowEpochMs: baseAnchor + 53 * MINUTE_MS,
		});
		expect(beforeDue).toMatchObject({
			status: "scheduled",
			targetAtEpochMs: baseAnchor + 54 * MINUTE_MS,
			isDue: false,
		});

		const atDue = computeIdleContextCompactionTiming({
			summary: codexSummary,
			effectiveSettings: settings,
			reclamationEligibleAtEpochMs: reclamationEligibleAt,
			nowEpochMs: baseAnchor + 54 * MINUTE_MS,
		});
		expect(atDue).toMatchObject({ status: "scheduled", isDue: true });

		// Cold cache (past 120m TTL) MUST fail-closed and skip!
		const afterCold = computeIdleContextCompactionTiming({
			summary: codexSummary,
			effectiveSettings: settings,
			reclamationEligibleAtEpochMs: reclamationEligibleAt,
			nowEpochMs: baseAnchor + 121 * MINUTE_MS,
		});
		expect(afterCold).toMatchObject({ status: "skip", reason: "cache_already_cold" });
	});

	it("blocks all modal user decision kinds, errors, interrupts, parked, shelved, done, backlog, queued, and handover", () => {
		const baseAnchor = 1_700_000_000_000;
		const config = makeEnabledConfig();
		const nowDue = baseAnchor + 55 * MINUTE_MS;
		const reclamationEligibleAt = baseAnchor + 60 * MINUTE_MS;

		const eligible = evaluateSessionIdleContextCompactionEligibility({
			summary: makeSummary(),
			config,
			cardContext: makeCardContext(),
			reclamationEligibleAtEpochMs: reclamationEligibleAt,
			nowEpochMs: nowDue,
		});
		expect(eligible.eligible).toBe(true);

		for (const modalKind of ["question", "plan_review", "permission", "needs_input"] as const) {
			const res = evaluateSessionIdleContextCompactionEligibility({
				summary: makeSummary({ userTurnKind: modalKind }),
				config,
				cardContext: makeCardContext(),
				reclamationEligibleAtEpochMs: reclamationEligibleAt,
				nowEpochMs: nowDue,
			});
			expect(res).toMatchObject({ eligible: false, reason: "awaiting_modal_user_decision" });
		}

		expect(
			evaluateSessionIdleContextCompactionEligibility({
				summary: makeSummary({ userTurnKind: "error" }),
				config,
				cardContext: makeCardContext(),
				reclamationEligibleAtEpochMs: reclamationEligibleAt,
				nowEpochMs: nowDue,
			}),
		).toMatchObject({ eligible: false, reason: "session_in_error_turn" });

		expect(
			evaluateSessionIdleContextCompactionEligibility({
				summary: makeSummary({ userTurnKind: "interrupted" }),
				config,
				cardContext: makeCardContext(),
				reclamationEligibleAtEpochMs: reclamationEligibleAt,
				nowEpochMs: nowDue,
			}),
		).toMatchObject({ eligible: false, reason: "session_interrupted" });

		expect(
			evaluateSessionIdleContextCompactionEligibility({
				summary: makeSummary(),
				config,
				cardContext: makeCardContext({ isShelved: true }),
				reclamationEligibleAtEpochMs: reclamationEligibleAt,
				nowEpochMs: nowDue,
			}),
		).toMatchObject({ eligible: false, reason: "task_shelved" });

		expect(
			evaluateSessionIdleContextCompactionEligibility({
				summary: makeSummary(),
				config,
				cardContext: makeCardContext({ column: "done" }),
				reclamationEligibleAtEpochMs: reclamationEligibleAt,
				nowEpochMs: nowDue,
			}),
		).toMatchObject({ eligible: false, reason: "task_done" });

		// Kanban 真实 Done 列 ID 为 "trash"，且缺失宿主卡片（column: null）必须 fail-closed 拦截
		expect(
			evaluateSessionIdleContextCompactionEligibility({
				summary: makeSummary(),
				config,
				cardContext: makeCardContext({ column: "trash" }),
				reclamationEligibleAtEpochMs: reclamationEligibleAt,
				nowEpochMs: nowDue,
			}),
		).toMatchObject({ eligible: false, reason: "task_done" });

		expect(
			evaluateSessionIdleContextCompactionEligibility({
				summary: makeSummary(),
				config,
				cardContext: makeCardContext({ column: null }),
				reclamationEligibleAtEpochMs: reclamationEligibleAt,
				nowEpochMs: nowDue,
			}),
		).toMatchObject({ eligible: false, reason: "task_card_unavailable" });

		expect(
			evaluateSessionIdleContextCompactionEligibility({
				summary: makeSummary(),
				config,
				cardContext: makeCardContext({ hasQueuedPromptDelivery: true }),
				reclamationEligibleAtEpochMs: reclamationEligibleAt,
				nowEpochMs: nowDue,
			}),
		).toMatchObject({ eligible: false, reason: "queued_prompt_delivery_pending" });

		expect(
			evaluateSessionIdleContextCompactionEligibility({
				summary: makeSummary(),
				config,
				cardContext: makeCardContext({ hasActiveMainSessionHandover: true }),
				reclamationEligibleAtEpochMs: reclamationEligibleAt,
				nowEpochMs: nowDue,
			}),
		).toMatchObject({ eligible: false, reason: "main_session_handover_active" });

		expect(
			evaluateSessionIdleContextCompactionEligibility({
				summary: makeSummary({
					lastAgentConversationPromptCacheReferenceObservation: {
						observedAtMs: baseAnchor,
						evidenceKind:
							"manual_compact_command_completed_main_conversation_prompt_cache_replaced_without_follow_up_request",
					},
				}),
				config,
				cardContext: makeCardContext(),
				reclamationEligibleAtEpochMs: reclamationEligibleAt,
				nowEpochMs: nowDue,
			}),
		).toMatchObject({ eligible: false, reason: "already_compacted_without_follow_up_turn" });
	});

	it("builds deterministic idempotency key from task, incarnation, and turn sequence", () => {
		expect(
			buildIdleContextCompactionIdempotencyKey({
				taskId: "17ec7",
				runtimeSessionIncarnationId: "inc-99",
				turnSequence: 7,
				cacheAnchorAtEpochMs: 12345,
			}),
		).toBe("17ec7:inc-99:7");
	});

	it("merges and displays Compacted cache status for Antigravity without stale planner response overwrite", () => {
		const baseAnchor = 1_700_000_000_000;
		const compactedAt = baseAnchor + 55 * MINUTE_MS;
		const initial = makeSummary({
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "antigravity",
				nativeSessionId: "87d4f9c0-1433-4ba9-95f0-335c4b15b7b5",
				transcriptPath: "/tmp/transcript_full.jsonl",
				observedAt: baseAnchor,
			},
		});
		const afterCompact = mergeSummaryWithFacets(initial, {
			updatedAt: compactedAt,
			lastAgentConversationPromptCacheReferenceObservation: {
				observedAtMs: compactedAt,
				evidenceKind:
					"manual_compact_command_completed_main_conversation_prompt_cache_replaced_without_follow_up_request",
				mainAgentConversationContextTokenCountAfterCompactionReportedByHarness: 42_000,
			},
		});
		expect(afterCompact.lastAgentConversationPromptCacheReferenceObservation).toMatchObject({
			observedAtMs: compactedAt,
			evidenceKind:
				"manual_compact_command_completed_main_conversation_prompt_cache_replaced_without_follow_up_request",
			mainAgentConversationContextTokenCountAfterCompactionReportedByHarness: 42_000,
		});

		// Stale pre-compaction planner response MUST NOT overwrite the Compacted state
		const afterStalePoll = mergeSummaryWithFacets(afterCompact, {
			updatedAt: compactedAt + 1_000,
			lastAgentConversationPromptCacheReferenceObservation:
				initial.lastAgentConversationPromptCacheReferenceObservation,
		});
		expect(afterStalePoll.lastAgentConversationPromptCacheReferenceObservation?.evidenceKind).toBe(
			"manual_compact_command_completed_main_conversation_prompt_cache_replaced_without_follow_up_request",
		);

		const warmth = estimateMainAgentConversationPromptCacheWarmthForTaskOutsideAgentTurn(
			{
				turnOwner: "user",
				liveness: "live",
				agentId: "antigravity",
				lastSubstantiveOutputAt: compactedAt,
				lastAgentConversationPromptCacheReferenceObservation:
					afterStalePoll.lastAgentConversationPromptCacheReferenceObservation,
				agentProcessStartedAt: initial.startedAt,
			},
			compactedAt + 60_000,
		);
		expect(warmth?.promptCacheWarmthAnchorSource).toBe(
			"manual_compaction_replaced_main_conversation_without_follow_up_request",
		);
		expect(warmth?.mainAgentConversationContextTokenCountAfterCompactionReportedByHarness).toBe(42_000);
	});
});
