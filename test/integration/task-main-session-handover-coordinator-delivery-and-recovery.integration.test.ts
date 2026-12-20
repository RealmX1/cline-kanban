import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { mergeSummaryWithFacets, resolveSessionFacets } from "../../src/core/session-activity";
import {
	getTaskMessageInjectionLedgerPath,
	readTaskMessageInjectionLedger,
} from "../../src/core/task-message-injection-ledger";
import { completeTaskMainSessionHandoverAfterUserMessage } from "../../src/state/complete-task-main-session-handover-after-user-message";
import { loadWorkspaceState, mutateWorkspaceState, saveWorkspaceState } from "../../src/state/workspace-state";
import { createRuntimeApi } from "../../src/trpc/runtime-api";
import { createWorkspaceApi } from "../../src/trpc/workspace-api";
import { TASK_MUTATION_INTENT_FOR_TEST_FIXTURE } from "../utilities/task-mutation-intent-for-test-fixture";
import {
	failFirstReport,
	findFixtureTaskCard,
	fixture,
	readReportDeliveryLedger,
	request,
} from "./helpers/task-main-session-handover-coordinator-test-harness";

// 冷却仍由夹具时钟控制。这里只等待异步恢复和磁盘写回，不主动驱动重启后的自动接续。
type HandoverFixture = Parameters<Parameters<typeof fixture>[0]>[0];

async function waitForAcceptedReport(
	f: HandoverFixture,
	resumed: ReturnType<HandoverFixture["create"]>,
	sweep?: () => Promise<unknown>,
) {
	const read = async () => (await resumed.getStatus(f.scope, { taskId: "task-1" })).record;
	try {
		await vi.waitFor(
			async () => {
				await sweep?.();
				expect((await read())?.status).toBe("awaiting_user_message");
			},
			{ timeout: 10_000 },
		);
	} catch (error) {
		const record = await read();
		throw new Error(
			`交接恢复状态 ${JSON.stringify({
				status: record?.status,
				automaticRecovery: record?.automaticRecovery,
				queries: f.queryReportAcceptance.mock.calls.length,
				sends: f.sendTaskChatMessage.mock.calls.length,
			})}`,
			{ cause: error },
		);
	}
}

describe.sequential("主会话交接的持久控制与会话身份", () => {
	it.each(["用户 Stop", "主绑定变化"] as const)("报告提交前 %s 时结算为确定未投递，重启不再发送", async (gate) =>
		fixture(async (f) => {
			const coordinator = f.create();
			let executionProhibited = false;
			f.broadcastState.mockImplementation(async () => {
				const card = findFixtureTaskCard((await loadWorkspaceState(f.scope.workspacePath)).board);
				if (executionProhibited || !card.taskMainSessionHandover?.reportAcceptanceProbe) return;
				executionProhibited = true;
				if (gate === "用户 Stop") await coordinator.pauseForExplicitStop(f.scope.workspaceId, "task-1");
				else
					await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
						board: {
							...state.board,
							columns: state.board.columns.map((column) => ({
								...column,
								cards: column.cards.map((entry) =>
									entry.id === "task-1" ? { ...entry, mainTaskConversationSessionId: "task-1" } : entry,
								),
							})),
						},
						value: null,
					}));
			});
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			expect(executionProhibited).toBe(true);
			expect((await readReportDeliveryLedger(f))[0]).toMatchObject({
				terminal_delivery_status: "delivery_failed",
				terminal_delivery_failure_reason: "cancelled_before_delivery",
			});
			expect(
				(await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.automaticRecovery?.classification,
			).toBe("execution_prohibited");
			await coordinator.close();
			f.advanceRecoveryClock(60_000);
			const resumed = f.create();
			resumed.start();
			await expect(resumed.retry(f.scope, { taskId: "task-1" })).rejects.toThrow();
			await resumed.close();
			expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
		}),
	);

	it("真实 runtime 交接发送前门禁拒绝返回明确未提交证明，不触及 transport", async () =>
		fixture(async (f) => {
			const unexpectedTransportAccess = vi.fn(async (): Promise<never> => {
				throw new Error("发送前门禁拒绝后不应访问 transport");
			});
			const api = createRuntimeApi({
				getActiveWorkspaceId: () => f.scope.workspaceId,
				loadScopedRuntimeConfig: unexpectedTransportAccess,
				setActiveRuntimeConfig: vi.fn(),
				getScopedTerminalManager: unexpectedTransportAccess,
				getScopedAcpTaskSessionService: unexpectedTransportAccess,
				resolveInteractiveShellCommand: () => {
					throw new Error("发送前门禁拒绝后不应启动 shell");
				},
				runCommand: unexpectedTransportAccess,
				getUpdateStatus: vi.fn(),
				runUpdateNow: unexpectedTransportAccess,
			});
			const rejected = await api.sendTaskChatMessage(
				f.scope,
				{
					taskId: "task-1",
					text: "尚未请求交接，不应发送报告",
					source: "task_main_session_handover",
					idempotencyKey: `${request.requestId}:report:0`,
				},
				{ decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" } },
			);
			expect(rejected).toMatchObject({
				ok: false,
				terminalDelivery: { status: "delivery_failed", reason: "cancelled_before_delivery" },
			});
			expect(unexpectedTransportAccess).not.toHaveBeenCalled();
		}));

	it("交接到 Claude 时把输入框保护原因保留在交接状态和发送账本", async () =>
		fixture(async (f) => {
			const failureNote = "无法区分终端界面提示和未发送的草稿，消息没有写入。";
			f.sendTaskChatMessage.mockResolvedValueOnce({
				ok: true,
				summary: null,
				terminalDelivery: {
					status: "delivery_failed",
					reason: "terminal_input_box_contended_but_unstashable",
					failureNote,
				},
			});
			const coordinator = f.create();
			await coordinator.request(f.scope, {
				...request,
				destination: { kind: "new_agent_session", agentId: "claude" },
			});
			await coordinator.sweep();
			await coordinator.sweep();
			expect((await readReportDeliveryLedger(f))[0]?.terminal_delivery_failure_detail).toBe(failureNote);
			expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.errorMessage).toContain(
				failureNote,
			);
		}));

	it.each([false, true])(
		"明确未提交回执允许保留失败账本并安全重试（重启=%s）",
		async (restart) =>
			fixture(async (f) => {
				f.sendTaskChatMessage.mockResolvedValueOnce({
					ok: false,
					summary: null,
					error: "尚未提交即被拒绝",
					terminalDelivery: { status: "delivery_failed", reason: "cancelled_before_delivery" },
				});
				const coordinator = f.create();
				await coordinator.request(f.scope, request);
				await coordinator.sweep();
				const firstFailure = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
				expect(firstFailure?.status).toBe("failed");
				expect((await readReportDeliveryLedger(f))[0]).toMatchObject({
					terminal_delivery_status: "delivery_failed",
					terminal_delivery_failure_reason: "cancelled_before_delivery",
				});
				f.advanceRecoveryClock(15_000);
				const resumed = restart ? f.create() : coordinator;
				if (restart) {
					await coordinator.close();
					resumed.start();
				}
				// 15 秒重验冷却由注入时钟控制；这里仅等待多次持久化后的终态可见，保留全部投递语义断言。
				try {
					await vi.waitFor(
						async () => {
							await resumed.sweep();
							expect((await resumed.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
								"awaiting_user_message",
							);
						},
						{ timeout: 10_000 },
					);
				} catch (error) {
					const record = (await resumed.getStatus(f.scope, { taskId: "task-1" })).record;
					throw new Error(
						`交接重试终态：${JSON.stringify({ status: record?.status, errorMessage: record?.errorMessage, automaticRecovery: record?.automaticRecovery, sendCalls: f.sendTaskChatMessage.mock.calls.length })}`,
						{ cause: error },
					);
				}
				const recovered = (await resumed.getStatus(f.scope, { taskId: "task-1" })).record;
				expect(recovered?.failureHistory).toEqual(firstFailure?.failureHistory);
				expect(recovered?.reportDeliveryAttempt).toBe(1);
				expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(2);
				expect(f.sendTaskChatMessage.mock.calls.map((call) => call[1].idempotencyKey)).toEqual([
					`${request.requestId}:report:0`,
					`${request.requestId}:report:1`,
				]);
				expect((await readReportDeliveryLedger(f)).map((entry) => entry.terminal_delivery_status)).toEqual([
					"delivery_failed",
					"delivered_and_submit_confirmed",
				]);
			}),
		20_000,
	);

	it.each(["抛出异常", "没有回执", "无回执的失败响应", "确认尚未完成"] as const)(
		"投递%s只读补证，结束请求后不假装仍在投递也不重发",
		async (outcome) =>
			fixture(async (f) => {
				if (outcome === "抛出异常") f.sendTaskChatMessage.mockRejectedValueOnce(new Error("提交结果未知"));
				else
					f.sendTaskChatMessage.mockResolvedValueOnce({
						ok: outcome !== "无回执的失败响应",
						summary: null,
						...(outcome === "确认尚未完成"
							? { terminalDelivery: { status: "accepted_pending_submit_confirmation" as const, reason: null } }
							: {}),
					});
				const coordinator = f.create();
				await coordinator.request(f.scope, request);
				await coordinator.sweep();
				await coordinator.sweep();
				expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe("failed");
				f.advanceRecoveryClock(15_000);
				await coordinator.sweep();
				expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe("failed");
				await expect(coordinator.retry(f.scope, { taskId: "task-1" })).rejects.toThrow("上次投递可能已经发生");
				expect((await readReportDeliveryLedger(f))[0]?.terminal_delivery_status).toBe(
					"accepted_pending_submit_confirmation",
				);
				await coordinator.close();
				f.advanceRecoveryClock(15_000);
				f.queryReportAcceptance.mockImplementationOnce(async (input) => ({
					...input.probe,
					historicalAcceptanceEvidence: {
						sourceReference: "native-history:late-unknown-acceptance",
						observedAt: Date.now(),
					},
				}));
				const resumed = f.create();
				resumed.start();
				await waitForAcceptedReport(f, resumed);
				expect(f.sendTaskChatMessage).toHaveBeenCalledOnce();
			}),
	);

	it.each([false, true])("排队回执等待完整报告接受证明，迟到证明接续且不重发（重启=%s）", async (restart) =>
		fixture(async (f) => {
			f.sendTaskChatMessage.mockResolvedValueOnce({
				ok: true,
				summary: null,
				terminalDelivery: { status: "delivered_queued_behind_active_agent_turn", reason: null },
			});
			const coordinator = f.create();
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			await coordinator.sweep();
			expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
				"report_delivery_pending",
			);
			expect(f.queryReportAcceptance).toHaveBeenCalledOnce();
			if (restart) await coordinator.close();
			f.advanceRecoveryClock(15_000);
			f.queryReportAcceptance.mockImplementationOnce(async (input) => ({
				...input.probe,
				historicalAcceptanceEvidence: {
					sourceReference: "native-history:late-queued-acceptance",
					observedAt: Date.now(),
				},
			}));
			const resumed = restart ? f.create() : coordinator;
			if (restart) resumed.start();
			await waitForAcceptedReport(f, resumed, () => resumed.sweep());
			expect(f.sendTaskChatMessage).toHaveBeenCalledOnce();
			expect((await readReportDeliveryLedger(f))[0]?.terminal_delivery_status).toBe(
				"delivered_queued_behind_active_agent_turn",
			);
		}),
	);

	it("迟到的原生接受证明跨重启自动接续，原失败账本保留且不重发", async () =>
		fixture(async (f) => {
			const { coordinator, failed } = await failFirstReport(f);
			expect(f.queryReportAcceptance).toHaveBeenCalledOnce();
			f.advanceRecoveryClock(14_999);
			await coordinator.sweep();
			expect(f.queryReportAcceptance).toHaveBeenCalledOnce();
			await coordinator.close();
			f.advanceRecoveryClock(1);
			f.queryReportAcceptance.mockImplementationOnce(async (input) => ({
				...input.probe,
				historicalAcceptanceEvidence: { sourceReference: "native-history:late-acceptance", observedAt: Date.now() },
			}));
			const resumed = f.create();
			resumed.start();
			await waitForAcceptedReport(f, resumed);
			const recovered = (await resumed.getStatus(f.scope, { taskId: "task-1" })).record;
			assert(recovered);
			expect(recovered.failureHistory?.length).toBeGreaterThan(0);
			expect(recovered.errorMessage).toBeNull();
			expect(recovered.reportAcceptanceProbe?.historicalAcceptanceEvidence?.sourceReference).toBe(
				"native-history:late-acceptance",
			);
			expect(f.sendTaskChatMessage).toHaveBeenCalledOnce();
			const state = await loadWorkspaceState(f.scope.workspacePath);
			expect(
				(await readTaskMessageInjectionLedger(getTaskMessageInjectionLedgerPath(state.statePath))).find(
					(entry) => entry.task_id === failed.targetTaskConversationSessionId,
				)?.terminal_delivery_status,
			).toBe("delivery_failed");
		}));

	it("历史接受虽已确认，当前目录归属变化仍禁止接续并保留接受事实", async () =>
		fixture(async (f) => {
			const { coordinator, failed } = await failFirstReport(f);
			f.live[failed.targetTaskConversationSessionId] = {
				...f.live[failed.targetTaskConversationSessionId],
				workspacePath: "/other-task-working-directory",
			};
			f.queryReportAcceptance.mockImplementationOnce(async (input) => ({
				...input.probe,
				historicalAcceptanceEvidence: {
					sourceReference: "historical-acceptance-before-ownership-drift",
					observedAt: Date.now(),
				},
			}));
			f.advanceRecoveryClock(15_000);
			await coordinator.sweep();
			const result = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
			expect(result?.status).toBe("failed");
			expect(result?.automaticRecovery?.classification).toBe("execution_prohibited");
			expect(result?.reportAcceptanceProbe?.historicalAcceptanceEvidence?.sourceReference).toBe(
				"historical-acceptance-before-ownership-drift",
			);
			expect(f.sendTaskChatMessage).toHaveBeenCalledOnce();
		}));

	it.each(["nativeHistoryCursor", "transcriptHistoryCursor"] as const)(
		"分页扫描跨重启继续，页尾仅完成一轮预算且外部变化后恢复：%s",
		async (cursorField) =>
			fixture(async (f) => {
				f.queryReportAcceptance.mockImplementation(async ({ probe }) => {
					const page = Number(probe[cursorField] ?? 0);
					return { ...probe, [cursorField]: page < 3 ? String(page + 1) : null };
				});
				const { coordinator, failed } = await failFirstReport(f);
				await coordinator.close();
				f.advanceRecoveryClock(15_000);
				const resumed = f.create();
				resumed.start();
				await vi.waitFor(() => expect(f.queryReportAcceptance).toHaveBeenCalledTimes(2));
				await resumed.sweep();
				for (let page = 2; page < 12; page += 1) {
					f.advanceRecoveryClock(14_999);
					await resumed.sweep();
					expect(f.queryReportAcceptance).toHaveBeenCalledTimes(page);
					f.advanceRecoveryClock(1);
					await resumed.sweep();
				}
				expect(f.queryReportAcceptance).toHaveBeenCalledTimes(12);
				const exhausted = (await resumed.getStatus(f.scope, { taskId: "task-1" })).record;
				expect(exhausted?.automaticRecovery?.attemptCount).toBe(3);
				expect(exhausted?.automaticRecovery?.nextAttemptAt).toBeNull();
				f.advanceRecoveryClock(60_000);
				await resumed.sweep();
				expect(f.queryReportAcceptance).toHaveBeenCalledTimes(12);
				f.live[failed.targetTaskConversationSessionId] = {
					...f.live[failed.targetTaskConversationSessionId],
					runtimeSessionIncarnationId: "changed-native-control-generation",
				};
				f.queryReportAcceptance.mockImplementationOnce(async ({ probe }) => ({
					...probe,
					historicalAcceptanceEvidence: { sourceReference: "native-history:new-evidence", observedAt: Date.now() },
				}));
				await resumed.sweep();
				expect(f.queryReportAcceptance).toHaveBeenCalledTimes(13);
				expect((await resumed.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
					"awaiting_user_message",
				);
				expect(f.sendTaskChatMessage).toHaveBeenCalledOnce();
			}),
	);

	it.each(["重复游标", "循环游标", "读取错误"] as const)(
		"分页进度异常不得无限续期，跨重启保留预算和循环历史：%s",
		async (scenario) =>
			fixture(async (f) => {
				f.queryReportAcceptance.mockImplementation(async ({ probe }) => {
					if (scenario === "读取错误") throw new Error("原生历史暂不可读");
					return {
						...probe,
						transcriptHistoryCursor: scenario === "循环游标" && probe.transcriptHistoryCursor === "a" ? "b" : "a",
					};
				});
				const { coordinator } = await failFirstReport(f);
				await coordinator.close();
				f.advanceRecoveryClock(15_000);
				const resumed = f.create();
				resumed.start();
				await vi.waitFor(() => expect(f.queryReportAcceptance).toHaveBeenCalledTimes(2));
				await resumed.sweep();
				for (let retry = 0; retry < 10; retry += 1) {
					f.advanceRecoveryClock(15_000);
					await resumed.sweep();
				}
				const exhausted = (await resumed.getStatus(f.scope, { taskId: "task-1" })).record;
				expect(exhausted?.automaticRecovery?.attemptCount).toBe(3);
				expect(exhausted?.automaticRecovery?.nextAttemptAt).toBeNull();
				expect(f.queryReportAcceptance).toHaveBeenCalledTimes(
					scenario === "循环游标" ? 7 : scenario === "重复游标" ? 4 : 3,
				);
				expect(f.sendTaskChatMessage).toHaveBeenCalledOnce();
			}),
	);

	it("同一证据最多补查三次，预算跨重启保留；证据变化后自动恢复", async () =>
		fixture(async (f) => {
			const { coordinator, failed } = await failFirstReport(f);
			for (let index = 0; index < 2; index++) {
				f.advanceRecoveryClock(15_000);
				await coordinator.sweep();
			}
			expect(f.queryReportAcceptance).toHaveBeenCalledTimes(3);
			await coordinator.close();
			f.advanceRecoveryClock(60_000);
			const resumed = f.create();
			resumed.start();
			await vi.waitFor(async () =>
				expect(
					(await resumed.getStatus(f.scope, { taskId: "task-1" })).record?.automaticRecovery?.attemptCount,
				).toBe(3),
			);
			await resumed.sweep();
			expect(f.queryReportAcceptance).toHaveBeenCalledTimes(3);
			f.live[failed.targetTaskConversationSessionId] = {
				...f.live[failed.targetTaskConversationSessionId],
				runtimeSessionIncarnationId: "new-native-control-generation",
			};
			await vi.waitFor(async () => {
				await resumed.sweep();
				expect(
					f.queryReportAcceptance,
					JSON.stringify((await resumed.getStatus(f.scope, { taskId: "task-1" })).record),
				).toHaveBeenCalledTimes(4);
			});
			expect(f.sendTaskChatMessage).toHaveBeenCalledOnce();
		}));

	it("用户 Stop 可中断切主前的异步准备，重启或重试都不能自行接续", async () =>
		fixture(async (f) => {
			const coordinator = f.create();
			f.beforeLoadingScopedRuntimeConfig.mockImplementationOnce(
				async () => await coordinator.pauseForExplicitStop(f.scope.workspaceId, "task-1"),
			);
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			const stopped = await coordinator.getStatus(f.scope, { taskId: "task-1" });
			expect(stopped.record?.automaticRecovery?.classification).toBe("execution_prohibited");
			f.advanceRecoveryClock(60_000);
			await coordinator.sweep();
			expect(f.startTaskSession).not.toHaveBeenCalled();
			await expect(coordinator.retry(f.scope, { taskId: "task-1" })).rejects.toThrow("Stop");
		}));

	it("显式恢复新建接任会话，重复确认幂等，原会话、材料与失败账本均保留", async () =>
		fixture(async (f) => {
			const { coordinator, failed, recoveryInput } = await failFirstReport(f);
			await expect(coordinator.retry(f.scope, { taskId: "task-1" })).rejects.toThrow("上次投递可能已经发生");
			const originalState = await loadWorkspaceState(f.scope.workspacePath);
			const first = await coordinator.recoverWithNewCodexSession(f.scope, recoveryInput);
			const duplicate = await coordinator.recoverWithNewCodexSession(f.scope, recoveryInput);
			expect(duplicate.record?.targetTaskConversationSessionId).toBe(first.record?.targetTaskConversationSessionId);
			await coordinator.sweep();
			await coordinator.sweep();
			const state = await loadWorkspaceState(f.scope.workspacePath);
			const card = findFixtureTaskCard(state.board);
			expect(card.mainTaskConversationSessionId).not.toBe(failed.targetTaskConversationSessionId);
			expect(card.taskMainSessionHandover?.status).toBe("awaiting_user_message");
			expect(card.taskMainSessionHandover?.reportDeliveryAttempt).toBe(1);
			expect(card.taskMainSessionHandover?.materialDirectoryPath).toBe(failed.materialDirectoryPath);
			expect(state.sessions["task-1"].agentNativeConversationSessionIdentity).toEqual(
				originalState.sessions["task-1"].agentNativeConversationSessionIdentity,
			);
			expect(state.sessions[failed.targetTaskConversationSessionId].agentNativeConversationSessionIdentity).toEqual(
				originalState.sessions[failed.targetTaskConversationSessionId].agentNativeConversationSessionIdentity,
			);
			const recovery = card.taskMainSessionHandover?.recoveryReceipts?.[0];
			expect(recovery?.requestId).toBe(recoveryInput.requestId);
			const receipt = JSON.parse(await readFile(recovery?.receiptFilePath as string, "utf8"));
			expect(receipt.previousHandoverRecord).toEqual(failed);
			const ledger = await readTaskMessageInjectionLedger(getTaskMessageInjectionLedgerPath(state.statePath));
			expect(ledger.find((entry) => entry.task_id === failed.targetTaskConversationSessionId)).toMatchObject({
				terminal_delivery_status: "delivery_failed",
				terminal_delivery_failure_reason: "submit_confirmation_budget_exhausted",
			});
			expect(f.startTaskSession).toHaveBeenCalledTimes(2);
			expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(2);
		}));

	it("不同恢复请求并发时仅一个取得主绑定，过期确认不创建额外会话", async () =>
		fixture(async (f) => {
			const { coordinator, recoveryInput } = await failFirstReport(f);
			const outcomes = await Promise.allSettled([
				coordinator.recoverWithNewCodexSession(f.scope, recoveryInput),
				f.create().recoverWithNewCodexSession(f.scope, {
					...recoveryInput,
					requestId: "55555555-5555-4555-8555-555555555555",
				}),
			]);
			expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
			expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1);
			await coordinator.sweep();
			expect(f.startTaskSession).toHaveBeenCalledTimes(2);
		}));

	it("切主前收到迟到身份 hook 时保留最新旧会话身份，不写回先前快照", async () =>
		fixture(async (f) => {
			const { coordinator, failed, recoveryInput } = await failFirstReport(f);
			const targetId = failed.targetTaskConversationSessionId;
			const latestNativeId = "77777777-7777-4777-8777-777777777777";
			f.beforeLoadingScopedRuntimeConfig.mockImplementationOnce(async () => {
				f.live[targetId] = {
					...f.live[targetId],
					lastOutputAt: 123,
					agentNativeConversationSessionIdentity: {
						sourceAgentId: "codex",
						nativeSessionId: latestNativeId,
						transcriptPath: null,
						observedAt: 123,
					},
				};
			});
			await coordinator.recoverWithNewCodexSession(f.scope, recoveryInput);
			await coordinator.sweep();
			const state = await loadWorkspaceState(f.scope.workspacePath);
			expect(state.sessions[targetId].agentNativeConversationSessionIdentity?.nativeSessionId).toBe(latestNativeId);
			expect(state.sessions[targetId].lastOutputAt).toBe(123);
		}));

	it("恢复凭据已落盘但主绑定尚未切换时，重启后复用预留目标", async () =>
		fixture(async (f) => {
			const { coordinator, failed, recoveryInput } = await failFirstReport(f);
			await coordinator.close();
			const reservedTarget = "task-conversation-session-66666666-6666-4666-8666-666666666666";
			const directory = join(failed.materialDirectoryPath as string, "recovery-attempts");
			mkdirSync(directory, { recursive: true });
			const receiptFilePath = join(directory, `${recoveryInput.requestId}.json`);
			writeFileSync(
				receiptFilePath,
				JSON.stringify({
					taskId: "task-1",
					requestId: recoveryInput.requestId,
					replacedTargetTaskConversationSessionId: failed.targetTaskConversationSessionId,
					replacementTargetTaskConversationSessionId: reservedTarget,
					previousReportDeliveryAttempt: 0,
					receiptFilePath,
					createdAt: Date.now(),
					previousHandoverRecord: failed,
				}),
			);
			const recovered = f.create();
			await recovered.recoverWithNewCodexSession(f.scope, recoveryInput);
			await recovered.sweep();
			expect(
				(await recovered.getStatus(f.scope, { taskId: "task-1" })).record?.targetTaskConversationSessionId,
			).toBe(reservedTarget);
			expect(f.startTaskSession.mock.calls[1][1].taskId).toBe(reservedTarget);
		}));

	it("重建绑定后首次启动失败，重启不重放旧汇报，确定未投递的新目标可重试", async () =>
		fixture(async (f) => {
			const { coordinator, recoveryInput } = await failFirstReport(f);
			f.startTaskSession.mockResolvedValueOnce({ ok: false, summary: null, error: "模拟重建后首次启动失败" });
			await coordinator.recoverWithNewCodexSession(f.scope, recoveryInput);
			await coordinator.sweep();
			const beforeRestart = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
			expect(beforeRestart?.status).toBe("failed");
			await coordinator.close();
			const recovered = f.create();
			await recovered.sweep();
			expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(1);
			const duplicate = await recovered.recoverWithNewCodexSession(f.scope, recoveryInput);
			expect(duplicate.record?.targetTaskConversationSessionId).toBe(beforeRestart?.targetTaskConversationSessionId);
			await recovered.retry(f.scope, { taskId: "task-1" });
			await recovered.sweep();
			await recovered.sweep();
			expect(f.startTaskSession.mock.calls[2][1].taskId).toBe(beforeRestart?.targetTaskConversationSessionId);
			expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(2);
		}));

	it("旧接任会话仍在生成时拒绝重建，保持主绑定和会话历史", async () =>
		fixture(async (f) => {
			const { coordinator, failed, recoveryInput } = await failFirstReport(f);
			f.live[failed.targetTaskConversationSessionId] = mergeSummaryWithFacets(
				f.live[failed.targetTaskConversationSessionId],
				{ turnOwner: "agent", liveness: "live", userTurnKind: null },
			);
			await expect(coordinator.recoverWithNewCodexSession(f.scope, recoveryInput)).rejects.toThrow("仍在生成");
			const state = await loadWorkspaceState(f.scope.workspacePath);
			expect(findFixtureTaskCard(state.board).mainTaskConversationSessionId).toBe(
				failed.targetTaskConversationSessionId,
			);
			expect(f.startTaskSession).toHaveBeenCalledTimes(1);
		}));

	it("默认新建 Codex，保留 Claude 历史与权限，报告后等待；旧整板保存不能夺回主绑定", async () =>
		fixture(async (f) => {
			const coordinator = f.create();
			const preview = await coordinator.prepare(f.scope, { taskId: "task-1" });
			expect(preview.material.lastAgentMessage?.text).toContain("已完成第一部分");
			expect(preview.material.planReferences).toHaveLength(1);
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			await coordinator.sweep();
			let state = await loadWorkspaceState(f.scope.workspacePath);
			const card = state.board.columns.flatMap((column) => column.cards)[0];
			expect(card.mainTaskConversationSessionId).toMatch(/^task-conversation-session-/u);
			expect(card.taskMainSessionHandover?.status).toBe("awaiting_user_message");
			expect(state.sessions["task-1"].agentId).toBe("claude");
			expect(state.sessions["task-1"].agentNativeConversationSessionIdentity?.nativeSessionId).toBe(
				f.source.agentNativeConversationSessionIdentity?.nativeSessionId,
			);
			expect(state.sessions[card.mainTaskConversationSessionId as string].agentId).toBe("codex");
			expect(f.startTaskSession).toHaveBeenCalledTimes(1);
			expect(f.startTaskSession.mock.calls[0][1]).toMatchObject({
				taskAgentPermissionMode: "bypass_all_permission_prompts",
				prompt: "",
			});
			expect(f.sendTaskChatMessage.mock.calls[0][1].text).toContain("/plan KANBAN_MAIN_SESSION_HANDOVER_REPORT:");
			expect(
				await readFile(join(card.taskMainSessionHandover?.materialDirectoryPath as string, "HANDOVER.md"), "utf8"),
			).toContain("先检查真实实现");
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			expect(f.startTaskSession).toHaveBeenCalledTimes(1);
			await saveWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, {
				board: f.board,
				sessions: { "task-1": f.source },
			});
			state = await loadWorkspaceState(f.scope.workspacePath);
			expect(state.board.columns.flatMap((column) => column.cards)[0].mainTaskConversationSessionId).toBe(
				card.mainTaskConversationSessionId,
			);
			expect(state.sessions[card.mainTaskConversationSessionId as string]).toBeDefined();
			const targetSession = state.sessions[card.mainTaskConversationSessionId as string];
			await saveWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, {
				board: f.board,
				sessions: {
					"task-1": f.source,
					[targetSession.taskId]: { ...targetSession, taskConversationSessionMetadata: undefined },
				},
			});
			const afterLegacyMetadataSave = await loadWorkspaceState(f.scope.workspacePath);
			expect(afterLegacyMetadataSave.sessions[targetSession.taskId].taskConversationSessionMetadata).toMatchObject({
				workspaceTaskId: "task-1",
				taskConversationSessionRole: "main",
				taskConversationSessionRoleAtCreation: "task_collaborator",
			});

			await completeTaskMainSessionHandoverAfterUserMessage({
				...f.scope,
				taskConversationSessionId: card.mainTaskConversationSessionId as string,
				promptText: "KANBAN_MAIN_SESSION_HANDOVER_REPORT:首轮材料",
			});
			expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
				"awaiting_user_message",
			);
			await completeTaskMainSessionHandoverAfterUserMessage({
				...f.scope,
				taskConversationSessionId: card.mainTaskConversationSessionId as string,
				promptText: "继续检查下一部分",
			});
			expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe("completed");
		}));

	it("Last turn 真实差异跟随持久主绑定，兼容旧卡并且不回退到前主 checkpoint", async () =>
		fixture(async (f) => {
			const api = createWorkspaceApi({
				ensureTerminalManagerForWorkspace: async () => f.manager,
				loadScopedRuntimeConfig: vi.fn(),
				broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
				broadcastRuntimeProjectsUpdated: vi.fn(),
				buildWorkspaceStateSnapshot: vi.fn(),
				listProjectRuntimeSessionSummaries: () => Object.values(f.live),
			});
			const changePath = join(f.scope.workspacePath, "last-turn-implementation.txt");
			const checkpoint = (sessionId: string, turn: number, text: string) => {
				writeFileSync(changePath, text);
				const commit = f.repository.commitAllRepositoryFilesAtDate({
					message: `${sessionId} 第 ${turn} 轮`,
					authorAndCommitterIsoDate: "2026-10-18T00:00:00Z",
				});
				return { turn, ref: `refs/kanban/checkpoints/${sessionId}/turn/${turn}`, commit, createdAt: turn };
			};
			f.live["task-1"] = {
				...f.source,
				previousTurnCheckpoint: checkpoint("task-1", 1, "Claude 前一轮"),
				latestTurnCheckpoint: checkpoint("task-1", 2, "Claude 最新轮"),
			};
			const loadLastTurn = () =>
				api.loadChanges(f.scope, { taskId: "task-1", baseRef: "main", worktreeMode: "inplace", mode: "last_turn" });
			const legacyDiff = await loadLastTurn();
			expect(legacyDiff.repoRoot).toBe(f.scope.workspacePath);
			expect(legacyDiff.files).toMatchObject([
				{ path: "last-turn-implementation.txt", oldText: "Claude 前一轮", newText: "Claude 最新轮" },
			]);

			const coordinator = f.create();
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			await coordinator.sweep();
			const state = await loadWorkspaceState(f.scope.workspacePath);
			const card = state.board.columns.flatMap((column) => column.cards)[0];
			const mainSessionId = card.mainTaskConversationSessionId as string;
			expect(mainSessionId).not.toBe("task-1");
			f.live[mainSessionId] = {
				...f.live[mainSessionId],
				previousTurnCheckpoint: checkpoint(mainSessionId, 1, "Codex 前一轮"),
				latestTurnCheckpoint: checkpoint(mainSessionId, 2, "Codex 最新轮"),
			};
			const handedOverDiff = await loadLastTurn();
			expect(handedOverDiff.repoRoot).toBe(f.scope.workspacePath);
			expect(handedOverDiff.files).toMatchObject([
				{ path: "last-turn-implementation.txt", oldText: "Codex 前一轮", newText: "Codex 最新轮" },
			]);

			f.live[mainSessionId] = mergeSummaryWithFacets(f.live[mainSessionId], {
				turnOwner: "agent",
				liveness: "live",
				userTurnKind: null,
			});
			writeFileSync(changePath, "Codex 正在实现");
			expect((await loadLastTurn()).files).toMatchObject([
				{ path: "last-turn-implementation.txt", oldText: "Codex 最新轮", newText: "Codex 正在实现" },
			]);

			f.live[mainSessionId] = {
				...f.live[mainSessionId],
				previousTurnCheckpoint: null,
				latestTurnCheckpoint: null,
			};
			expect((await loadLastTurn()).files).toEqual([]);
		}));

	it("等待源会话结束生成，关闭协调器并重建后仍会自动交接", async () =>
		fixture(async (f) => {
			f.live["task-1"] = mergeSummaryWithFacets(f.source, {
				turnOwner: "agent",
				liveness: "live",
				userTurnKind: null,
			});
			const coordinator = f.create();
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			expect(f.startTaskSession).not.toHaveBeenCalled();
			expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
				"waiting_for_sessions_to_stop",
			);
			await coordinator.close();
			f.live["task-1"] = mergeSummaryWithFacets(f.live["task-1"], {
				turnOwner: "user",
				liveness: "live",
				userTurnKind: "review",
			});
			const recovered = f.create();
			recovered.start();
			await vi.waitFor(() => expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(1), { timeout: 15_000 });
			await vi.waitFor(async () => {
				await recovered.sweep();
				expect((await recovered.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
					"awaiting_user_message",
				);
			});
		}));

	it("忙碌时取消不会启动 Codex，原主会话保持绑定", async () =>
		fixture(async (f) => {
			f.live["task-1"] = mergeSummaryWithFacets(f.source, {
				turnOwner: "agent",
				liveness: "live",
				userTurnKind: null,
			});
			const coordinator = f.create();
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			await coordinator.cancel(f.scope, { taskId: "task-1" });
			await coordinator.sweep();
			expect(f.startTaskSession).not.toHaveBeenCalled();
			expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe("cancelled");
			expect(resolveSessionFacets(f.live["task-1"]).turnOwner).toBe("agent");
		}));
});
