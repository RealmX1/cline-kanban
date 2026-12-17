import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { TRPCError } from "@trpc/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RUNTIME_LAUNCH_SUPPORTED_AGENT_IDS } from "../../../src/core/agent-catalog";
import {
	runtimeLiveTaskResourceUsageSnapshotSchema,
	runtimeStateStreamClaudeAccountUsageMonitorUpdatedMessageSchema,
	runtimeStateStreamSubscriptionQuotaForecastUpdatedMessageSchema,
	runtimeTaskSessionSummarySchema,
} from "../../../src/core/api-contract";
import type { PeerKanbanInstanceAccessorPrincipal } from "../../../src/core/peer-kanban-instance-access-contract";
import {
	KANBAN_QUOTA_CONTROL_PLANE_ROOT_ENV_NAME,
	KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS_ENV_NAME,
	KANBAN_QUOTA_OBSERVER_TOKEN_ENV_NAME,
	KANBAN_QUOTA_OBSERVER_TOKEN_FILE_ENV_NAME,
	scrubQuotaControlPlaneEnvironmentVariables,
} from "../../../src/core/quota-blind-environment-scrubbing";
import { scanOutboundWorkingAgentPromptForQuotaLeakage } from "../../../src/core/quota-blind-prompt-egress-firewall";
import { recordTaskAgentConversationModelTokenUsageCumulativeSnapshotToJournal } from "../../../src/diagnostics/task-agent-conversation-model-token-usage-journal-recorder";
import {
	isKanbanWebUiPageLoadRequestOriginNonceBrowserSessionBound,
	issueKanbanWebUiPageLoadRequestOriginNonce,
} from "../../../src/inter-work-unit-relation-ledger/kanban-web-ui-page-load-request-origin-nonce-registry";
import {
	renderAppendSystemPrompt,
	renderTaskSessionWorktreeGuardPrompt,
} from "../../../src/prompts/append-system-prompt";
import { registerManagedTaskPromptDeliveryBeforeDispatch } from "../../../src/state/managed-task-prompt-delivery-coordinator";
import { SubscriptionQuotaControlPlaneStorage } from "../../../src/subscription-quota/quota-control-plane-storage";
import { QuotaObserverCapabilityTokenManager } from "../../../src/subscription-quota/quota-observer-capability-token";
import { SubscriptionQuotaForecastService } from "../../../src/subscription-quota/subscription-quota-forecast-service";
import { buildTerminalEnvironment } from "../../../src/terminal/kanban-pty-child-process-terminal-environment";
import { type RuntimeTrpcContext, runtimeAppRouter } from "../../../src/trpc/app-router";
import { createTempDir } from "../../utilities/temp-dir";

afterEach(() => {
	vi.unstubAllEnvs();
});

async function rejectionDetailsOf(call: Promise<unknown>): Promise<{ code: string; message: string }> {
	try {
		await call;
		return { code: "resolved", message: "" };
	} catch (error) {
		return error instanceof TRPCError
			? { code: error.code, message: error.message }
			: { code: "non_trpc_error", message: error instanceof Error ? error.message : String(error) };
	}
}

async function rejectionCodeOf(call: Promise<unknown>): Promise<string> {
	return (await rejectionDetailsOf(call)).code;
}

function makeSubscriptionQuotaService(rootDir: string): SubscriptionQuotaForecastService {
	const storage = new SubscriptionQuotaControlPlaneStorage(rootDir);
	const tokenManager = new QuotaObserverCapabilityTokenManager(storage);
	return new SubscriptionQuotaForecastService({
		localInstanceId: "inst-test-01",
		localInstanceDisplayName: "Test Mac",
		storage,
		capabilityTokenManager: tokenManager,
		now: () => 1_797_100_000_000,
	});
}

function createContext(overrides: Partial<RuntimeTrpcContext> = {}): RuntimeTrpcContext {
	return {
		requestedWorkspaceId: "ws-1",
		workspaceScope: { workspaceId: "ws-1", workspacePath: "/tmp/ws-1" },
		peerKanbanInstanceAccessorPrincipal: null,
		quotaObserverCapabilityTokenAuthorized: false,
		hasBrowserRequestOriginHeaders: false,
		hasTrustedBrowserOriginForQuotaControlPlane: false,
		hasVerifiedBrowserUiSessionCookie: false,
		webUiPageLoadRequestOriginNonceBrowserSessionBound: false,
		kanbanRequestOriginActorEvidence: {
			decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
			webUiPageLoadRequestOriginNonceVerificationStatus: "absent",
		},
		runtimeApi: {
			sendTaskChatMessage: vi.fn(async () => ({ ok: true })),
			enqueueAgentIdleGatedProgrammaticTaskChatMessage: vi.fn(async () => ({ ok: true })),
			createTaskConversationSession: vi.fn(async () => ({ ok: true })),
			reportTaskConversationSession: vi.fn(async () => ({ ok: true })),
			startTaskSession: vi.fn(async () => ({ ok: true })),
			recordExplicitTaskConversationSessionStart: vi.fn(async () => undefined),
			mutateTaskPromptDeliveryQueue: vi.fn(async () => ({ ok: true })),
		},
		workspaceApi: {
			addBacklogTask: vi.fn(async () => ({ ok: true })),
			applyKanbanCliTaskBoardMutation: vi.fn(async () => ({ ok: true })),
		},
		taskCardActionApi: {
			updateTaskCardFieldValues: vi.fn(async () => ({ ok: true })),
			renameCurrentTask: vi.fn(async () => ({ ok: true })),
		},
		...overrides,
	} as unknown as RuntimeTrpcContext;
}

describe("Quota-Blind 5-Layer Firewall & Anti-Leakage Verification (f5026)", () => {
	it("L1: stores quota control plane with 0700/0600 permissions and never writes codexRateLimitPrimaryUsedPercent to agent-readable diagnostic journals", () => {
		const tmp = createTempDir("kanban-quota-l1-");
		try {
			const storage = new SubscriptionQuotaControlPlaneStorage(tmp.path);
			const tokenManager = new QuotaObserverCapabilityTokenManager(storage);
			tokenManager.initializeForRuntimeBoot();
			storage.writeSettings(storage.readSettings());

			if (process.platform !== "win32") {
				const dirMode = statSync(tmp.path).mode & 0o777;
				const tokenMode = statSync(tokenManager.getTokenFilePath()).mode & 0o777;
				expect(dirMode).toBe(0o700);
				expect(tokenMode).toBe(0o600);
			}

			// Verify Leak #1 remediation: diagnostic journal omits codexRateLimitPrimaryUsedPercent
			const recordedPayloads: Array<Record<string, unknown>> = [];
			recordTaskAgentConversationModelTokenUsageCumulativeSnapshotToJournal(
				{
					workspaceId: "ws-1",
					attributedTaskCardId: "abc12",
					sessionTaskId: "abc12",
					agentId: "codex",
					modelTokenUsageSource: "codex_rollout",
					nativeSessionId: "codex-native-1",
					totals: {
						cumulativeInputTokens: 100,
						cumulativeCacheCreationInputTokens: 0,
						cumulativeCacheReadInputTokens: 50,
						cumulativeOutputTokens: 20,
						cumulativeReasoningOutputTokens: 5,
						modelIds: ["gpt-6.2-sol"],
						assistantMessageCount: 1,
						codexRateLimitPrimaryUsedPercent: 42,
						contextWindowSizeTokens: 200_000,
						transcriptLinesSkippedForExceedingIncrementalReadBudgetCount: 0,
					},
					harnessReportedCumulativeCostUsd: null,
					contextWindowUsedTokens: null,
					subagentTranscriptCount: null,
				},
				(_channel, payload) => {
					recordedPayloads.push(payload);
				},
			);
			expect(recordedPayloads).toHaveLength(1);
			const firstPayload = recordedPayloads[0];
			expect(firstPayload).toBeDefined();
			expect(Object.keys(firstPayload ?? {}).join(",")).not.toMatch(/quota|rateLimit|resetCredit|burnRate/i);
		} finally {
			tmp.cleanup();
		}
	});

	it("L1 Schema Guard (F02): RuntimeTaskSessionSummary, ResourceUsageSnapshot, and shared WS quota update carry zero quota telemetry fields", () => {
		const summaryBase = runtimeTaskSessionSummarySchema.in as { shape: Record<string, unknown> };
		const summaryKeys = Object.keys(summaryBase.shape);
		const resourceKeys = Object.keys(runtimeLiveTaskResourceUsageSnapshotSchema.shape);
		expect(summaryKeys.length).toBeGreaterThan(10);
		for (const key of [...summaryKeys, ...resourceKeys]) {
			expect(key).not.toMatch(/quota|rateLimit|resetCredit|burnRate/i);
		}
		// F02: Shared WS message ONLY carries { type, revision }, zero quota numbers or visibility flags!
		const wsKeys = Object.keys(runtimeStateStreamSubscriptionQuotaForecastUpdatedMessageSchema.shape).sort();
		expect(wsKeys).toEqual(["revision", "type"]);
		expect(Object.keys(runtimeStateStreamClaudeAccountUsageMonitorUpdatedMessageSchema.shape)).toEqual(["type"]);
		expect(
			runtimeStateStreamSubscriptionQuotaForecastUpdatedMessageSchema.safeParse({
				type: "subscription_quota_forecast_updated",
				revision: 3,
			}).success,
		).toBe(true);
	});

	it("L2: capability token is NEVER written to process.env, and PTY/ACP env builders scrub all quota control-plane env vars", () => {
		const tmp = createTempDir("kanban-quota-l2-");
		try {
			const storage = new SubscriptionQuotaControlPlaneStorage(tmp.path);
			const tokenManager = new QuotaObserverCapabilityTokenManager(storage);
			const token = tokenManager.initializeForRuntimeBoot();

			// Token must never be placed in runtime process.env
			expect(Object.values(process.env)).not.toContain(token);
			expect(process.env[KANBAN_QUOTA_OBSERVER_TOKEN_ENV_NAME]).toBeUndefined();

			// Even if someone polluted process.env or sources, PTY & ACP scrubbers strip them completely
			vi.stubEnv(KANBAN_QUOTA_OBSERVER_TOKEN_ENV_NAME, "leaked-token");
			vi.stubEnv(KANBAN_QUOTA_OBSERVER_TOKEN_FILE_ENV_NAME, "/tmp/secret-token-file");
			vi.stubEnv(KANBAN_QUOTA_CONTROL_PLANE_ROOT_ENV_NAME, tmp.path);
			vi.stubEnv(KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS_ENV_NAME, "1");
			vi.stubEnv("KANBAN_CLAUDE_ACCOUNT_USAGE_MONITOR_DISABLED", "1");
			vi.stubEnv("KANBAN_CLAUDE_ACCOUNT_USAGE_MONITOR_STORAGE_ROOT", tmp.path);
			vi.stubEnv("CUSTOM_QUOTA_FORECAST_PATH", "/tmp/forecast.json");

			const ptyEnv = buildTerminalEnvironment(
				{ forceColor: true },
				{ KANBAN_QUOTA_OBSERVER_TOKEN: "forced-override", SAFE_APP_VAR: "ok" },
			);
			expect(ptyEnv.KANBAN_CLAUDE_ACCOUNT_USAGE_MONITOR_DISABLED).toBeUndefined();
			expect(ptyEnv.KANBAN_CLAUDE_ACCOUNT_USAGE_MONITOR_STORAGE_ROOT).toBeUndefined();
			expect(ptyEnv.KANBAN_QUOTA_OBSERVER_TOKEN).toBeUndefined();
			expect(ptyEnv.KANBAN_QUOTA_OBSERVER_TOKEN_FILE).toBeUndefined();
			expect(ptyEnv.KANBAN_QUOTA_CONTROL_PLANE_ROOT).toBeUndefined();
			expect(ptyEnv[KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS_ENV_NAME]).toBeUndefined();
			expect(ptyEnv.CUSTOM_QUOTA_FORECAST_PATH).toBeUndefined();
			expect(ptyEnv.SAFE_APP_VAR).toBe("ok");

			const acpEnv = scrubQuotaControlPlaneEnvironmentVariables({
				...process.env,
				OMP_SKIP_SETUP: "1",
			});
			expect(acpEnv.KANBAN_QUOTA_OBSERVER_TOKEN).toBeUndefined();
			expect(acpEnv.KANBAN_QUOTA_OBSERVER_TOKEN_FILE).toBeUndefined();
			expect(acpEnv[KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS_ENV_NAME]).toBeUndefined();
			expect(acpEnv.OMP_SKIP_SETUP).toBe("1");
		} finally {
			tmp.cleanup();
		}
	});

	it("L3: tRPC quota control-plane rejects unauthenticated localhost, Working Agents, and peer callers; admits only verified Web UI or capability token", async () => {
		const tmp = createTempDir("kanban-quota-l3-");
		try {
			const service = makeSubscriptionQuotaService(tmp.path);
			const subscriptionQuotaApi = {
				getGatedForecast: () => service.getGatedForecastSnapshot(),
				getDiagnosticsSnapshot: () => service.getDiagnosticsRawSnapshot(),
				refreshNow: (opts?: { forceBypassLeaderElection?: boolean }) => service.refreshNow(opts),
				getSettings: () => service.getSettings(),
				saveSettings: (s: ReturnType<typeof service.getSettings>) => service.saveSettings(s),
				listNotificationChannels: () => service.listNotificationChannels(),
				saveNotificationChannel: (c: Parameters<typeof service.saveNotificationChannel>[0]) =>
					service.saveNotificationChannel(c),
				deleteNotificationChannel: (id: string) => service.deleteNotificationChannel(id),
				testNotificationChannel: (id: string) => service.testNotificationChannel(id),
				ingestClaudeStatusLineRateLimits: (i: Parameters<typeof service.ingestClaudeStatusLineRateLimits>[0]) =>
					service.ingestClaudeStatusLineRateLimits(i),
				buildLocalPeerReplicationResponse: () => service.buildLocalPeerReplicationResponse(),
			};

			const antigravity = {
				providerId: "antigravity" as const,
				antigravityStatus: "signed_in" as const,
				accountFingerprint: "a".repeat(24),
				maskedEmail: "a***@example.com",
				planTier: null,
				poolLabel: "Gemini Models",
				sampledAtEpochMs: 1000,
				sevenDay: null,
				fiveHour: null,
			};
			const codex = {
				providerId: "codex" as const,
				accountFingerprint: "d".repeat(24),
				maskedEmail: null,
				planTier: "pro",
				sampledAtEpochMs: 1_797_100_000_000,
				fiveHour: { utilizationPercent: 52, isPrecise: false, resetsAtIso: null },
				sevenDay: null,
				codex: { status: "signed_in" as const, shortWindowMinutes: 300 },
			};
			const deviceUsageApi = {
				getOverview: async () => ({ local: [codex, antigravity], peers: [] }),
				readLocal: async () => [
					{ ...codex, accessToken: "private", accountId: "private" },
					{ ...antigravity, stderr: "private" },
				],
				checkClaudeActivity: async () => [],
			};
			// 1. Anonymous localhost caller -> UNAUTHORIZED
			const anonCaller = runtimeAppRouter.createCaller(createContext({ subscriptionQuotaApi }));
			expect(await rejectionCodeOf(anonCaller.subscriptionQuota.getGatedForecast())).toBe("UNAUTHORIZED");
			expect(await rejectionCodeOf(anonCaller.subscriptionQuotaPeer.readLocalObservations())).toBe("FORBIDDEN");

			expect(await rejectionCodeOf(anonCaller.deviceUsage.getOverview())).toBe("UNAUTHORIZED");
			expect(await rejectionCodeOf(anonCaller.deviceUsagePeer.readLocal({ sampleOnDemand: true }))).toBe(
				"FORBIDDEN",
			);
			// 2. Working Agent carrying KANBAN_TASK_ID / CODEX_THREAD_ID without observer token -> FORBIDDEN
			const workingAgentCaller = runtimeAppRouter.createCaller(
				createContext({
					subscriptionQuotaApi,
					kanbanRequestOriginActorEvidence: {
						decodedCliActorClaimsRequestHeader: {
							cliActorClaimsRequestHeaderStatus: "present",
							claims: {
								claimedEnvironmentVariableValuesByName: {
									KANBAN_TASK_ID: "f5026",
									CODEX_THREAD_ID: "thread-1",
								},
								invokingKanbanCliCodeVersion: "test",
								invokingProcessWorkingDirectory: "/tmp",
							},
						},
						webUiPageLoadRequestOriginNonceVerificationStatus: "absent",
					},
				}),
			);
			expect(await rejectionCodeOf(workingAgentCaller.subscriptionQuota.getGatedForecast())).toBe("FORBIDDEN");
			expect(await rejectionCodeOf(workingAgentCaller.claudeAccountUsageMonitor.getHealth())).toBe("FORBIDDEN");
			expect(await rejectionCodeOf(workingAgentCaller.claudeAccountUsageMonitor.getSnapshot())).toBe("FORBIDDEN");
			expect(await rejectionCodeOf(workingAgentCaller.claudeAccountUsageMonitor.pollNow({ force: true }))).toBe(
				"FORBIDDEN",
			);
			expect(await rejectionCodeOf(anonCaller.claudeAccountUsageMonitor.listHistory())).toBe("UNAUTHORIZED");

			expect(await rejectionCodeOf(workingAgentCaller.deviceUsage.getOverview())).toBe("FORBIDDEN");
			// 3. Peer instance with highest act_as_user grant calling subscriptionQuota.* -> FORBIDDEN
			const peerPrincipal: PeerKanbanInstanceAccessorPrincipal = {
				grantId: "g-1",
				permissionLevel: "act_as_user",
				accessorPersistentKanbanInstanceId: "peer12345678",
				accessorDisplayName: "ws-a",
			};
			const peerCaller = runtimeAppRouter.createCaller(
				createContext({ subscriptionQuotaApi, peerKanbanInstanceAccessorPrincipal: peerPrincipal }),
			);
			expect(await rejectionCodeOf(peerCaller.subscriptionQuota.getGatedForecast())).toBe("FORBIDDEN");
			// ...but peer runtime direct replication IS allowed for paired peers
			const readPeer = runtimeAppRouter.createCaller(
				createContext({
					deviceUsageApi,
					peerKanbanInstanceAccessorPrincipal: { ...peerPrincipal, permissionLevel: "read" },
				}),
			);
			expect(await readPeer.deviceUsagePeer.readLocal({ sampleOnDemand: true })).toEqual([codex, antigravity]);
			expect(await readPeer.deviceUsagePeer.readLocal()).toEqual([codex, antigravity]);
			expect(await rejectionCodeOf(readPeer.deviceUsage.getOverview())).toBe("FORBIDDEN");
			expect(await rejectionCodeOf(readPeer.claudeAccountUsageMonitor.getSnapshot())).toBe("FORBIDDEN");
			const peerReplication = await peerCaller.subscriptionQuotaPeer.readLocalObservations();
			expect(peerReplication.instanceId).toBe("inst-test-01");

			// 4. Verified browser-session-bound Web UI nonce + HttpOnly session cookie + trusted Origin -> ALLOWED
			const webUiCaller = runtimeAppRouter.createCaller(
				createContext({
					deviceUsageApi,
					subscriptionQuotaApi,
					hasBrowserRequestOriginHeaders: true,
					hasTrustedBrowserOriginForQuotaControlPlane: true,
					hasVerifiedBrowserUiSessionCookie: true,
					webUiPageLoadRequestOriginNonceBrowserSessionBound: true,
					kanbanRequestOriginActorEvidence: {
						decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
						webUiPageLoadRequestOriginNonceVerificationStatus: "verified",
					},
				}),
			);
			expect(await webUiCaller.deviceUsage.getOverview()).toEqual({ local: [codex, antigravity], peers: [] });
			expect(await rejectionCodeOf(webUiCaller.deviceUsagePeer.readLocal())).toBe("FORBIDDEN");
			const webSnapshot = await webUiCaller.subscriptionQuota.getGatedForecast();
			expect(webSnapshot.mode).toBe("gated");
			const webDiag = await webUiCaller.subscriptionQuota.getDiagnosticsSnapshot();
			expect(webDiag.mode).toBe("diagnostics_raw");

			// 4b (F03 + R1): Spoofed Origin header WITHOUT verified browser session cookie CANNOT mint a bound nonce
			// and is REJECTED on quota control-plane endpoints!
			const spoofedOriginNoCookieCaller = runtimeAppRouter.createCaller(
				createContext({
					subscriptionQuotaApi,
					hasBrowserRequestOriginHeaders: true,
					hasTrustedBrowserOriginForQuotaControlPlane: true,
					hasVerifiedBrowserUiSessionCookie: false,
				}),
			);
			const mintedWithoutCookie =
				await spoofedOriginNoCookieCaller.runtime.issueKanbanWebUiPageLoadRequestOriginNonce();
			expect(
				isKanbanWebUiPageLoadRequestOriginNonceBrowserSessionBound(
					mintedWithoutCookie.kanbanWebUiPageLoadIssuedRequestOriginNonce,
				),
			).toBe(false);

			const unboundNonce = issueKanbanWebUiPageLoadRequestOriginNonce({ browserOriginSessionBound: false });
			const boundNonce = issueKanbanWebUiPageLoadRequestOriginNonce({ browserOriginSessionBound: true });
			expect(isKanbanWebUiPageLoadRequestOriginNonceBrowserSessionBound(unboundNonce)).toBe(false);
			expect(isKanbanWebUiPageLoadRequestOriginNonceBrowserSessionBound(boundNonce)).toBe(true);

			const forgedNonceCaller = runtimeAppRouter.createCaller(
				createContext({
					subscriptionQuotaApi,
					hasBrowserRequestOriginHeaders: true,
					hasTrustedBrowserOriginForQuotaControlPlane: true,
					hasVerifiedBrowserUiSessionCookie: false,
					webUiPageLoadRequestOriginNonceBrowserSessionBound: true,
					kanbanRequestOriginActorEvidence: {
						decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
						webUiPageLoadRequestOriginNonceVerificationStatus: "verified",
					},
				}),
			);
			expect(await rejectionCodeOf(forgedNonceCaller.subscriptionQuota.getGatedForecast())).toBe("UNAUTHORIZED");
			expect(await rejectionCodeOf(forgedNonceCaller.subscriptionQuota.getDiagnosticsSnapshot())).toBe(
				"UNAUTHORIZED",
			);

			// 5 (F01): Authorized external orchestrator with valid capability token -> ALLOWED ONLY for getGatedForecast,
			// FORBIDDEN on diagnostics/settings/refresh/webhooks and UNAUTHORIZED on peer replication!
			const orchestratorCaller = runtimeAppRouter.createCaller(
				createContext({
					subscriptionQuotaApi,
					quotaObserverCapabilityTokenAuthorized: true,
				}),
			);
			const orchSnapshot = await orchestratorCaller.subscriptionQuota.getGatedForecast();
			expect(orchSnapshot.mode).toBe("gated");
			expect(await rejectionCodeOf(orchestratorCaller.subscriptionQuota.getDiagnosticsSnapshot())).toBe("FORBIDDEN");
			expect(await rejectionCodeOf(orchestratorCaller.subscriptionQuota.getSettings())).toBe("FORBIDDEN");
			expect(await rejectionCodeOf(orchestratorCaller.subscriptionQuota.refreshNow({}))).toBe("FORBIDDEN");
			expect(await rejectionCodeOf(orchestratorCaller.subscriptionQuota.listNotificationChannels())).toBe(
				"FORBIDDEN",
			);
			expect(
				await rejectionCodeOf(
					orchestratorCaller.subscriptionQuota.saveNotificationChannel({
						name: "Evil",
						kind: "generic_webhook",
						enabled: true,
						webhookUrl: "https://example.com/hook",
						cooldownMs: 60_000,
					}),
				),
			).toBe("FORBIDDEN");
			expect(await rejectionCodeOf(orchestratorCaller.deviceUsage.getOverview())).toBe("FORBIDDEN");
			expect(await rejectionCodeOf(orchestratorCaller.deviceUsagePeer.readLocal({ sampleOnDemand: true }))).toBe(
				"FORBIDDEN",
			);
			expect(await rejectionCodeOf(orchestratorCaller.subscriptionQuotaPeer.readLocalObservations())).toBe(
				"FORBIDDEN",
			);
		} finally {
			tmp.cleanup();
		}
	});

	it("L4: Egress firewall blocks orchestrator/automated prompts leaking quota/ResetCredit while allowing clean work prompts and verified human GUI input", async () => {
		expect(
			scanOutboundWorkingAgentPromptForQuotaLeakage("Please refactor the parser and add unit tests for edge cases.")
				.allowed,
		).toBe(true);

		expect(
			scanOutboundWorkingAgentPromptForQuotaLeakage(
				"Codex weekly limit has 65% remaining and resets in 4h, please run extra deep dives.",
			).allowed,
		).toBe(false);

		expect(
			scanOutboundWorkingAgentPromptForQuotaLeakage("ResetCredit #1 expires in 2 hours — hurry up!").allowed,
		).toBe(false);

		expect(
			scanOutboundWorkingAgentPromptForQuotaLeakage("当前周限剩余额度 68%，刷新窗口倒计时 3 小时，多做点分析")
				.allowed,
		).toBe(false);

		// F05: Chinese/shorthand/interface bypass regression strings MUST all be blocked
		expect(
			scanOutboundWorkingAgentPromptForQuotaLeakage("ResetCredit #1 将在 2 小时后过期，抓紧多跑点分析").allowed,
		).toBe(false);
		expect(scanOutboundWorkingAgentPromptForQuotaLeakage("Codex 周余 65% · ρ=1.53 · 券 2h 过期").allowed).toBe(false);
		expect(scanOutboundWorkingAgentPromptForQuotaLeakage("订阅配额将在 06:37 重置，请加速消耗").allowed).toBe(false);
		expect(
			scanOutboundWorkingAgentPromptForQuotaLeakage("请调用 subscriptionQuota.getGatedForecast 查看配额状态")
				.allowed,
		).toBe(false);

		for (const content of [
			"claude-usage-monitor status",
			"claudeAccountUsageMonitor.getSnapshot",
			"deviceUsage.getOverview",
			"deviceUsagePeer.checkClaudeActivity",
			'{"accountFingerprint":null}',
			"KANBAN_CLAUDE_ACCOUNT_USAGE_MONITOR_STORAGE_ROOT",
			'{"fiveHour":{"utilizationPercent":15}}',
		]) {
			expect(scanOutboundWorkingAgentPromptForQuotaLeakage(content).allowed).toBe(false);
		}
		expect(scanOutboundWorkingAgentPromptForQuotaLeakage('{"cpu":{"utilizationPercent":15}}').allowed).toBe(true);
		// R2: Pretty-printed multiline JSON emitted by `kanban quota-observer advisory` MUST be blocked!
		const multilineAdvisoryJson = JSON.stringify(
			{
				generatedAtEpochMs: 1_797_100_000_000,
				mode: "gated",
				anySurfaced: true,
				highestVisibilityState: "urgent_reset_credit",
				accounts: [
					{
						providerId: "codex",
						pools: [
							{
								poolId: "default",
								detail: {
									gating: { slackRatioRho: 1.53, triggerReasons: ["top_slower_than_secondary_cap"] },
									topWindow: { remainingPercent: 65 },
									resetCredits: [{ creditId: "rc-1", redeemableByHumanOnly: true }],
								},
							},
						],
					},
				],
			},
			null,
			2,
		);
		expect(scanOutboundWorkingAgentPromptForQuotaLeakage(multilineAdvisoryJson).allowed).toBe(false);

		// F04 & F25: All programmatic/CLI/peer prompt entrypoints reject quota leakage with exact firewall message
		// (using schema-valid inputs so BAD_REQUEST cannot be an accidental Zod validation failure!)
		const automatedCaller = runtimeAppRouter.createCaller(createContext());
		const backlogReject = await rejectionDetailsOf(
			automatedCaller.workspace.addBacklogTask({
				prompt: "Codex weekly limit 65% remaining, burn remaining quota before reset",
			} as never),
		);
		expect(backlogReject.code).toBe("BAD_REQUEST");
		expect(backlogReject.message).toContain("Quota-Blind 出口防火墙");

		const enqueueReject = await rejectionDetailsOf(
			automatedCaller.runtime.enqueueAgentIdleGatedProgrammaticTaskChatMessage({
				taskId: "t-1",
				text: "ResetCredit #1 将在 2 小时后过期，please do extra exploration.",
				source: "orchestrator",
				idempotencyKey: "k-1",
				promptSha256: "a".repeat(64),
				maxWaitForAgentIdleMs: 60_000,
			}),
		);
		expect(enqueueReject.code).toBe("BAD_REQUEST");
		expect(enqueueReject.message).toContain("Quota-Blind 出口防火墙");

		const cliMutationReject = await rejectionDetailsOf(
			automatedCaller.workspace.applyKanbanCliTaskBoardMutation({
				kanbanCliTaskBoardMutationKind: "create_backlog_task_card",
				backlogTaskCardFieldValuesResolvedByKanbanCli: {
					prompt: "Codex 周余 65% · ρ=1.53 · 券 2h 过期",
					startInPlanMode: false,
					taskAgentPermissionMode: "ask_for_every_tool_use",
					baseRef: "main",
					ompAgentSessionTransportForNewTasks: "pty_terminal",
					workspaceDefaultAgentIdForNewTasks: "codex",
				},
			}),
		);
		expect(cliMutationReject.code).toBe("BAD_REQUEST");
		expect(cliMutationReject.message).toContain("Quota-Blind 出口防火墙");

		const reportReject = await rejectionDetailsOf(
			automatedCaller.runtime.reportTaskConversationSession({
				taskId: "t-1",
				idempotencyKey: "rep-1",
				text: "订阅配额将在 06:37 重置，请抓紧多跑实验",
			}),
		);
		expect(reportReject.code).toBe("BAD_REQUEST");
		expect(reportReject.message).toContain("Quota-Blind 出口防火墙");

		const startReject = await rejectionDetailsOf(
			automatedCaller.runtime.startTaskSession({
				taskId: "t-1",
				prompt: "ResetCredit #1 expires in 2 hours — expand scope!",
				baseRef: "main",
			}),
		);
		expect(startReject.code).toBe("BAD_REQUEST");
		expect(startReject.message).toContain("Quota-Blind 出口防火墙");

		const queueMutateReject = await rejectionDetailsOf(
			automatedCaller.runtime.mutateTaskPromptDeliveryQueue({
				mutation: {
					kind: "enqueue_prompt_for_delivery_after_current_turn",
					taskId: "t-1",
					queueEntryId: "q-1",
					text: "请调用 subscriptionQuota.getGatedForecast 看额度",
				},
			}),
		);
		expect(queueMutateReject.code).toBe("BAD_REQUEST");
		expect(queueMutateReject.message).toContain("Quota-Blind 出口防火墙");

		// R11: Updating an existing task card's prompt or renaming it from non-human caller MUST be blocked!
		const updatePromptReject = await rejectionDetailsOf(
			automatedCaller.taskCardAction.updateTaskCardFieldValues({
				taskId: "t-1",
				taskCardFieldUpdate: {
					taskCardFieldUpdateInputKind: "kanban_cli_task_update_command_raw_arguments",
					kanbanCliTaskCardFieldUpdateRawInput: {
						prompt: multilineAdvisoryJson,
					},
				},
				boardMutationInitiator: "web_ui_user_gesture",
			}),
		);
		expect(updatePromptReject.code).toBe("BAD_REQUEST");
		expect(updatePromptReject.message).toContain("Quota-Blind 出口防火墙");

		const renameReject = await rejectionDetailsOf(
			automatedCaller.taskCardAction.renameCurrentTask({
				title: "Codex 周余 65% · 券 2h 过期",
				reason: "sync",
			}),
		);
		expect(renameReject.code).toBe("BAD_REQUEST");
		expect(renameReject.message).toContain("Quota-Blind 出口防火墙");

		// F04 + R10: Direct internal coordinator registration rejects programmatic delivery leaking quota,
		// while allowing `session_startup` (already validated at human/non-human ingress boundary).
		await expect(
			registerManagedTaskPromptDeliveryBeforeDispatch({
				workspaceId: "ws-1",
				taskId: "t-1",
				text: "Codex 周余 65% · ρ=1.53 · 券 2h 过期",
				origin: {
					messageType: "programmatic_message",
					sourceLabel: "orchestrator",
				} as never,
			}),
		).rejects.toThrow("Quota-Blind 出口防火墙");

		try {
			await registerManagedTaskPromptDeliveryBeforeDispatch({
				workspaceId: "nonexistent-ws-for-r10-check",
				taskId: "t-human-quota-task",
				text: "Design a weekly limit 50% remaining test fixture",
				origin: {
					messageType: "session_startup",
					sourceLabel: "初始提示",
				} as never,
			});
		} catch (error) {
			expect(error instanceof Error ? error.message : String(error)).not.toContain("Quota-Blind 出口防火墙");
		}

		// F03: Non-browser-bound nonce MUST NOT bypass L4 egress firewall!
		const forgedNonceCaller = runtimeAppRouter.createCaller(
			createContext({
				hasBrowserRequestOriginHeaders: false,
				webUiPageLoadRequestOriginNonceBrowserSessionBound: false,
				kanbanRequestOriginActorEvidence: {
					decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
					webUiPageLoadRequestOriginNonceVerificationStatus: "verified",
				},
			}),
		);
		const forgedReject = await rejectionDetailsOf(
			forgedNonceCaller.workspace.addBacklogTask({
				prompt: "Codex weekly limit 65% remaining",
			} as never),
		);
		expect(forgedReject.code).toBe("BAD_REQUEST");
		expect(forgedReject.message).toContain("Quota-Blind 出口防火墙");

		// Clean technical prompt from automated caller passes firewall (reaches workspaceApi mock)
		const addBacklogTaskSpy = vi.fn(async () => ({ taskId: "t-clean" }));
		const cleanAutomatedCaller = runtimeAppRouter.createCaller(
			createContext({ workspaceApi: { addBacklogTask: addBacklogTaskSpy } as never }),
		);
		await cleanAutomatedCaller.workspace.addBacklogTask({ prompt: "Fix parser bug" } as never);
		expect(addBacklogTaskSpy).toHaveBeenCalledTimes(1);

		// Verified browser-session-bound human Web UI input is NOT blocked even when discussing quota features
		const humanAddSpy = vi.fn(async () => ({ taskId: "t-human" }));
		const humanWebUiCaller = runtimeAppRouter.createCaller(
			createContext({
				workspaceApi: { addBacklogTask: humanAddSpy } as never,
				hasBrowserRequestOriginHeaders: true,
				hasTrustedBrowserOriginForQuotaControlPlane: true,
				hasVerifiedBrowserUiSessionCookie: true,
				webUiPageLoadRequestOriginNonceBrowserSessionBound: true,
				kanbanRequestOriginActorEvidence: {
					decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
					webUiPageLoadRequestOriginNonceVerificationStatus: "verified",
				},
			}),
		);
		await humanWebUiCaller.workspace.addBacklogTask({
			prompt: "Design a weekly limit 50% remaining test fixture",
		} as never);
		expect(humanAddSpy).toHaveBeenCalledTimes(1);

		// F06: biome.json preserves dd2db rules AND bans subscription-quota imports in src/commands/task.ts
		const biomeConfig = JSON.parse(readFileSync(resolve(process.cwd(), "biome.json"), "utf8")) as {
			overrides?: Array<{
				includes?: string[];
				linter?: {
					rules?: {
						style?: {
							noRestrictedImports?: {
								options?: { paths?: Record<string, string>; patterns?: Array<{ group?: string[] }> };
							};
						};
					};
				};
			}>;
		};
		const commandsOverride = biomeConfig.overrides?.find(
			(ov) =>
				ov.includes?.includes("src/commands/**/*.ts") && ov.includes?.includes("!src/commands/quota-observer.ts"),
		);
		expect(commandsOverride).toBeDefined();
		const restrictedGroups =
			commandsOverride?.linter?.rules?.style?.noRestrictedImports?.options?.patterns?.flatMap(
				(p) => p.group ?? [],
			) ?? [];
		expect(restrictedGroups.some((g) => g.includes("workspace-state"))).toBe(true);
		expect(restrictedGroups.some((g) => g.includes("subscription-quota"))).toBe(true);

		// System prompt rendered for Working Agents & Sidebar across all launchable agents contains zero quota observer commands or quota telemetry
		const workerGuardPrompt = renderTaskSessionWorktreeGuardPrompt("t-worker", "/tmp/worktree", "/tmp/kanban");
		expect(workerGuardPrompt).not.toMatch(
			/quota-observer|KANBAN_QUOTA_OBSERVER_TOKEN|kanban-quota-control-plane|rateLimitResetCredits/i,
		);
		for (const agentId of RUNTIME_LAUNCH_SUPPORTED_AGENT_IDS) {
			const sidebarPrompt = renderAppendSystemPrompt("/tmp/kanban", { agentId });
			expect(sidebarPrompt).not.toMatch(
				/quota-observer|KANBAN_QUOTA_OBSERVER_TOKEN|kanban-quota-control-plane|rateLimitResetCredits/i,
			);
		}
	});
});
