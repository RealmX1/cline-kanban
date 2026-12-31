import { describe, expect, it } from "vitest";
import { mergeSummaryWithFacets } from "../../src/core/session-activity";
import {
	existingPeerAgentIds,
	existingTargetCases,
	fixture,
	installExistingPeer,
	request,
} from "./helpers/task-main-session-handover-coordinator-test-harness";

// 真实 Git 和工作区快照可能在并行集成测试中排队，外层预算须覆盖准备、恢复与清理。
describe.sequential("主会话交接的持久控制与会话身份", { timeout: 45_000 }, () => {
	it.each(
		existingPeerAgentIds.flatMap((sourceAgentId) =>
			existingTargetCases.map((target) => ({
				sourceAgentId,
				...target,
				// 每个目标和通道均保留一次真实同源冷启动、一次跨来源活体切换。
				realGit:
					sourceAgentId ===
					(target.live
						? existingPeerAgentIds[
								(existingPeerAgentIds.indexOf(target.agentId) + 1) % existingPeerAgentIds.length
							]
						: target.agentId),
			})),
		),
	)(
		"$sourceAgentId → 既有 $agentId/$sessionTransport（活体=$live）保留身份与独立设置，不再次 fork",
		async ({ sourceAgentId, agentId, sessionTransport, live, realGit }) =>
			fixture(
				async (f) => {
					f.live["task-1"] = {
						...f.source,
						agentId: sourceAgentId,
						agentNativeConversationSessionIdentity: {
							sourceAgentId,
							nativeSessionId: "source-native-id",
							transcriptPath: null,
							observedAt: 1,
						},
					};
					const peer = installExistingPeer(f, agentId, sessionTransport);
					if (live) f.liveProcessSessionIds.add(peer.taskId);
					const coordinator = f.create();
					const input = {
						...request,
						destination: {
							kind: "existing_agent_session" as const,
							agentId,
							taskConversationSessionId: peer.taskId,
						},
					};
					await coordinator.request(f.scope, input);
					await coordinator.request(f.scope, input);
					await coordinator.sweep();
					await coordinator.sweep();
					const record = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
					expect(record?.status, record?.errorMessage ?? undefined).toBe("awaiting_user_message");
					expect(record?.existingTargetSessionBinding).toMatchObject({
						agentId,
						nativeSessionId: "selected-exact-native-id",
						sessionTransport,
						launchSettingsSnapshot: JSON.parse(
							JSON.stringify(peer.taskConversationSessionMetadata?.taskConversationSessionLaunchSettings),
						),
					});
					expect(f.startTaskSession).toHaveBeenCalledTimes(live ? 0 : 1);
					if (!live)
						expect(f.startTaskSession.mock.calls[0][1]).toMatchObject({
							taskId: peer.taskId,
							agentId,
							priorAgentConversationResumption: {
								resumptionCause: "main_session_handover_existing_target_resume" as const,
							},
							expectedExistingMainSessionHandoverTargetBinding: record?.existingTargetSessionBinding,
							requestedAgentSessionTransport: sessionTransport,
							startInPlanMode: false,
							taskAgentPermissionMode: "ask_for_every_tool_use",
							terminalAgentModelOverrideSettings:
								peer.taskConversationSessionMetadata?.taskConversationSessionLaunchSettings
									?.terminalAgentModelOverrideSettings,
						});
					expect(f.manager.stopTaskSession).not.toHaveBeenCalled();
					expect(f.acp.stopTaskSession).not.toHaveBeenCalled();
					expect(f.prepareNativeFork).not.toHaveBeenCalled();
					expect(f.prepareTranscriptNativeFork).not.toHaveBeenCalled();
					expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(1);
					expect(f.sendTaskChatMessage.mock.calls[0][1].taskId).toBe(peer.taskId);
					expect(
						f.live[peer.taskId].taskConversationSessionMetadata?.taskConversationSessionLaunchSettings,
					).toEqual(peer.taskConversationSessionMetadata?.taskConversationSessionLaunchSettings);
				},
				realGit ? "real" : "metadata-only",
			),
	);

	it.each(
		(["pty_terminal", "acp_stdio_subprocess"] as const).flatMap((sessionTransport) =>
			(["exploratory", "operational", undefined] as const).map((taskConversationMode) => ({
				sessionTransport,
				taskConversationMode,
			})),
		),
	)(
		"冷恢复 $sessionTransport peer 保留 $taskConversationMode 会话模式与固定绑定",
		async ({ sessionTransport, taskConversationMode }) =>
			fixture(async (f) => {
				const peer = installExistingPeer(f, "omp", sessionTransport);
				f.live[peer.taskId] = { ...peer, taskConversationMode };
				f.live["task-1"] = mergeSummaryWithFacets(f.source, {
					turnOwner: "agent",
					liveness: "live",
					userTurnKind: null,
				});
				const coordinator = f.create();
				await coordinator.request(f.scope, {
					...request,
					destination: { kind: "existing_agent_session", agentId: "omp", taskConversationSessionId: peer.taskId },
				});
				await coordinator.close();
				// 模拟跨运行时恢复：服务注册表为空，只保留接单时持久化的 peer。
				delete f.live[peer.taskId];
				f.live["task-1"] = f.source;
				const recovered = f.create();
				await f.startAndWaitForRecovery(recovered, 20_000);
				await recovered.sweep();
				const expectedMode = taskConversationMode ?? "operational";
				expect(f.live[peer.taskId]?.taskConversationMode ?? "operational").toBe(expectedMode);
				const record = (await recovered.getStatus(f.scope, { taskId: "task-1" })).record;
				expect(record?.status, record?.errorMessage ?? undefined).toBe("awaiting_user_message");
				expect(record?.existingTargetSessionBinding).toMatchObject({ taskConversationMode: expectedMode });
				expect(f.startTaskSession).toHaveBeenCalledOnce();
				expect(f.startTaskSession.mock.calls[0][1]).toMatchObject({
					taskId: peer.taskId,
					taskConversationMode: expectedMode,
					requestedAgentSessionTransport: sessionTransport,
					priorAgentConversationResumption: {
						resumptionCause: "main_session_handover_existing_target_resume" as const,
					},
				});
				expect(f.live[peer.taskId]?.agentNativeConversationSessionIdentity?.nativeSessionId).toBe(
					"selected-exact-native-id",
				);
				expect(f.sendTaskChatMessage).toHaveBeenCalledOnce();
			}),
	);
});
