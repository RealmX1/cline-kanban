import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeTaskSessionSummary } from "../../src/core/api-contract";
import { notificationIntelligenceSettingsSchema } from "../../src/core/notification-intelligence-settings-contract";
import {
	createNotificationAssessmentService,
	isNotificationSpeechSuppressedBecauseAgentEventWasDeliveredLate,
	LATE_DELIVERED_AGENT_EVENT_NOTIFICATION_SPEECH_SUPPRESSION_THRESHOLD_MS,
} from "../../src/notifications/notification-assessment-service";
import {
	closeDefaultNotificationLifecycleArchive,
	getNotificationLifecycleArchive,
} from "../../src/notifications/notification-lifecycle-archive";

const modelRequest = vi.hoisted(() => vi.fn());
const settingsRead = vi.hoisted(() => vi.fn());
const resolveAssessmentCredential = vi.hoisted(() => vi.fn());
vi.mock("../../src/model-provider-access/kanban-model-provider-settings", () => ({
	readNotificationIntelligenceSettings: settingsRead,
}));
vi.mock("../../src/model-provider-access/task-assistance-model-provider-routing", () => ({
	readAuxiliaryAiPurposeAvailability: resolveAssessmentCredential,
	requestTaskAssistanceJsonObject: modelRequest,
}));
vi.mock("../../src/state/notification-feed-builder", () => ({
	buildNotificationFeedEntries: async () => [{ taskTitle: "修复通知", repoName: "test" }],
}));
function summary(): RuntimeTaskSessionSummary {
	return {
		taskId: "task",
		state: "awaiting_review",
		turnOwner: "user",
		liveness: "live",
		userTurnKind: "review",
		agentId: "claude",
		workspacePath: "/isolated",
		pid: null,
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: 1,
		lastHookAt: null,
		latestHookActivity: null,
		reviewReason: "hook",
		exitCode: null,
		runtimeSessionIncarnationId: "incarnation-a",
		agentResponseGenerationTurnSequence: 1,
	};
}
beforeEach(() => {
	settingsRead.mockResolvedValue(notificationIntelligenceSettingsSchema.parse({ assessmentEnabled: true }));
	modelRequest.mockReset();
	resolveAssessmentCredential.mockReset().mockResolvedValue({
		status: "available",
		configuration: { route: { preferred: null, fallback: null }, systemPrompt: undefined },
	});
});
describe("智能通知状态机", () => {
	it.each(["capture", "enrichment"])("持久登记要求不把档案失败当作完成（失败阶段=%s）", async (failureStage) => {
		const archive = getNotificationLifecycleArchive();
		const capture = vi.spyOn(archive, "capture");
		const update = vi.spyOn(archive, "update");
		const error = new Error("通知档案暂不可写");
		if (failureStage === "capture") capture.mockRejectedValueOnce(error);
		else update.mockRejectedValueOnce(error);
		const publish = vi.fn(async () => undefined);
		const publishUnarchived = vi.fn(async () => undefined);
		const service = createNotificationAssessmentService({ publish, publishUnarchived, getSummary: () => undefined });
		const notification = {
			workspaceId: "assessment",
			taskId: "task",
			candidateId: `durable-registration-${failureStage}`,
			userTurnKind: "review" as const,
		};
		const options = { waitForAssessmentCompletion: false, requireDurableRegistration: true };
		try {
			await expect(service.enqueue(notification, options)).rejects.toThrow(error);
			expect(publishUnarchived).not.toHaveBeenCalled();
			expect(modelRequest).not.toHaveBeenCalled();
			expect((await archive.get(notification.candidateId))?.candidate.notificationProcessingStatus).toBe(
				failureStage === "capture" ? undefined : "captured",
			);
			modelRequest.mockResolvedValue({
				status: "completed",
				parsedJsonObject: { decision: "completed_turn_or_user_handoff", reason: "完成", summaryText: "完成" },
			});
			await service.enqueue(notification, options);
			await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
			expect(modelRequest).toHaveBeenCalledTimes(1);
		} finally {
			service.close();
			capture.mockRestore();
			update.mockRestore();
		}
	});
	it("关闭或同候选登记未结束时，不确认持久登记", async () => {
		let finishCapture: () => void = () => undefined;
		let observeCaptureStarted: () => void = () => undefined;
		const captureStarted = new Promise<void>((resolve) => {
			observeCaptureStarted = resolve;
		});
		const archive = getNotificationLifecycleArchive();
		const originalCapture = archive.capture.bind(archive);
		const capture = vi.spyOn(archive, "capture").mockImplementationOnce(async (notification) => {
			observeCaptureStarted();
			await new Promise<void>((resolve) => {
				finishCapture = resolve;
			});
			return await originalCapture(notification);
		});
		modelRequest.mockResolvedValue({
			status: "completed",
			parsedJsonObject: { decision: "completed_turn_or_user_handoff", reason: "完成", summaryText: "完成" },
		});
		const publish = vi.fn(async () => undefined);
		const service = createNotificationAssessmentService({ publish, getSummary: () => undefined });
		const notification = {
			workspaceId: "assessment",
			taskId: "task",
			candidateId: "concurrent-durable-registration",
			userTurnKind: "review" as const,
		};
		const options = { waitForAssessmentCompletion: false, requireDurableRegistration: true };
		const first = service.enqueue(notification, options);
		try {
			await captureStarted;
			await expect(service.enqueue(notification, options)).rejects.toThrow("登记");
		} finally {
			finishCapture();
			await first;
			await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
			service.close();
			capture.mockRestore();
		}
		await expect(service.enqueue(notification, options)).rejects.toThrow("关闭");
	});
	it.each(["eligible", "evaluating"])("持久登记后在 %s 阶段重启，保留候选且不重复评估或发布", async (phase) => {
		const settings = notificationIntelligenceSettingsSchema.parse({ assessmentEnabled: true });
		let finishSettingsRead: (value: typeof settings) => void = () => undefined;
		const assessmentSettings = new Promise<typeof settings>((resolve) => {
			finishSettingsRead = resolve;
		});
		let finishAssessment: (value: unknown) => void = () => undefined;
		const assessmentResponse = new Promise<unknown>((resolve) => {
			finishAssessment = resolve;
		});
		const completedResponse = {
			status: "completed",
			parsedJsonObject: { decision: "completed_turn_or_user_handoff", reason: "完成", summaryText: "完成" },
		};
		if (phase === "eligible") {
			settingsRead.mockResolvedValueOnce(settings).mockImplementationOnce(() => assessmentSettings);
			modelRequest.mockResolvedValue(completedResponse);
		} else modelRequest.mockImplementation(() => assessmentResponse);
		const publish = vi.fn(async () => undefined);
		const dependencies = { publish, getSummary: () => undefined };
		const first = createNotificationAssessmentService(dependencies);
		const notification = {
			workspaceId: "assessment",
			taskId: "task",
			candidateId: `registration-restart-${phase}`,
			userTurnKind: "review" as const,
		};
		let restarted: ReturnType<typeof createNotificationAssessmentService> | undefined;
		try {
			await first.enqueue(notification, { waitForAssessmentCompletion: false, requireDurableRegistration: true });
			if (phase === "evaluating") await vi.waitFor(() => expect(modelRequest).toHaveBeenCalledTimes(1));
			expect(
				(await getNotificationLifecycleArchive().get(notification.candidateId))?.candidate
					.notificationProcessingStatus,
			).toBe(phase);
			expect(publish).not.toHaveBeenCalled();
			first.close();
			finishSettingsRead(settings);
			if (phase === "eligible") await vi.waitFor(() => expect(resolveAssessmentCredential).toHaveBeenCalledTimes(1));
			await closeDefaultNotificationLifecycleArchive();
			restarted = createNotificationAssessmentService(dependencies);
			await restarted.recover();
			if (phase === "evaluating") {
				const archive = getNotificationLifecycleArchive();
				const deferred = await archive.get(notification.candidateId);
				expect(deferred?.candidate.notificationProcessingStatus).toBe("deferred");
				expect(deferred?.events).toContainEqual(
					expect.objectContaining({
						eventType: "notification_deferred",
						details: { reason: "runtime_restarted_during_assessment" },
					}),
				);
				await archive.update(
					notification.candidateId,
					{ deferredNotificationFallbackDeadlineAt: 1 },
					"test_deadline_elapsed",
					{},
				);
				await restarted.recover();
			}
			await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
			finishAssessment(completedResponse);
			await restarted.recover();
			await restarted.enqueue(notification, {
				waitForAssessmentCompletion: false,
				requireDurableRegistration: true,
			});
			expect(modelRequest).toHaveBeenCalledTimes(1);
			expect(publish).toHaveBeenCalledTimes(1);
		} finally {
			first.close();
			restarted?.close();
			finishSettingsRead(settings);
			finishAssessment(completedResponse);
		}
	});
	it("持久登记后可先返回，模型挂起期间不阻塞 hook 且同一候选只评估一次", async () => {
		let finishAssessment: (result: unknown) => void = () => undefined;
		modelRequest.mockImplementation(
			() =>
				new Promise((resolve) => {
					finishAssessment = resolve;
				}),
		);
		const publish = vi.fn(async () => undefined);
		const service = createNotificationAssessmentService({ publish, getSummary: () => undefined });
		const notification = {
			workspaceId: "assessment",
			taskId: "task",
			candidateId: "background-hook-assessment",
			userTurnKind: "review" as const,
		};
		try {
			await service.enqueue(notification, { waitForAssessmentCompletion: false });
			const registered = await getNotificationLifecycleArchive().get(notification.candidateId);
			expect(registered?.candidate.notificationProcessingStatus).toMatch(/eligible|evaluating/u);
			await vi.waitFor(() => expect(modelRequest).toHaveBeenCalledTimes(1));
			expect(publish).not.toHaveBeenCalled();
			await service.enqueue(notification, { waitForAssessmentCompletion: false });
			expect(modelRequest).toHaveBeenCalledTimes(1);
			finishAssessment({
				status: "completed",
				parsedJsonObject: { decision: "completed_turn_or_user_handoff", reason: "完成", summaryText: "完成" },
			});
			await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
		} finally {
			service.close();
		}
	});
	it("凭据读取异常只保留一次基础提醒，持久失败态阻止重启后重试", async () => {
		resolveAssessmentCredential.mockRejectedValue(new Error("credential store locked"));
		const publishUnarchived = vi.fn(async () => undefined);
		const dependencies = { publish: vi.fn(async () => undefined), publishUnarchived, getSummary: () => undefined };
		const service = createNotificationAssessmentService(dependencies);
		const notification = {
			workspaceId: "assessment",
			taskId: "task",
			candidateId: "credential-read-failure",
			userTurnKind: "review" as const,
		};
		try {
			await service.enqueue(notification);
			await service.recover();
			await service.recover();
			const failed = await getNotificationLifecycleArchive().get(notification.candidateId);
			expect(failed?.candidate.notificationProcessingStatus).toBe("assessment_failed");
			expect(failed?.events.some((event) => event.eventType === "notification_assessment_failed")).toBe(true);
			expect(publishUnarchived).toHaveBeenCalledTimes(1);
		} finally {
			service.close();
		}
		await closeDefaultNotificationLifecycleArchive();
		const restarted = createNotificationAssessmentService(dependencies);
		try {
			await restarted.recover();
			await restarted.enqueue(notification);
			expect(resolveAssessmentCredential).toHaveBeenCalledTimes(1);
			expect(modelRequest).not.toHaveBeenCalled();
			expect(publishUnarchived).toHaveBeenCalledTimes(1);
		} finally {
			restarted.close();
		}
	});

	it.each(["ai_assessment_requested", "ai_assessment_decided"])(
		"%s 写入故障期间不重复提醒或付费请求，恢复后只补写失败态",
		async (failedEventType) => {
			const archive = getNotificationLifecycleArchive();
			const originalUpdate = archive.update.bind(archive);
			let writesUnavailable = true;
			const update = vi.spyOn(archive, "update").mockImplementation(async (...args) => {
				if (writesUnavailable && [failedEventType, "notification_assessment_failed"].includes(args[2]))
					throw new Error("SQLITE_BUSY");
				return await originalUpdate(...args);
			});
			modelRequest.mockResolvedValue({
				status: "completed",
				parsedJsonObject: { decision: "completed_turn_or_user_handoff", reason: "完成", summaryText: "完成" },
			});
			const publishUnarchived = vi.fn(async () => undefined);
			const dependencies = { publish: vi.fn(async () => undefined), publishUnarchived, getSummary: () => undefined };
			const service = createNotificationAssessmentService(dependencies);
			const notification = {
				workspaceId: "assessment",
				taskId: "task",
				candidateId: `archive-write-failure-${failedEventType}`,
				userTurnKind: "review" as const,
			};
			try {
				await service.enqueue(notification);
				for (let cycle = 0; cycle < 3; cycle++) await service.recover();
				await service.enqueue(notification);
				expect(publishUnarchived).toHaveBeenCalledTimes(1);
				expect(resolveAssessmentCredential).toHaveBeenCalledTimes(1);
				expect(modelRequest).toHaveBeenCalledTimes(failedEventType === "ai_assessment_requested" ? 0 : 1);
				writesUnavailable = false;
				await service.recover();
				expect((await archive.get(notification.candidateId))?.candidate.notificationProcessingStatus).toBe(
					"assessment_failed",
				);
			} finally {
				service.close();
				update.mockRestore();
			}
			const restarted = createNotificationAssessmentService(dependencies);
			try {
				await restarted.recover();
				await restarted.enqueue(notification);
				expect(publishUnarchived).toHaveBeenCalledTimes(1);
				expect(resolveAssessmentCredential).toHaveBeenCalledTimes(1);
				expect(modelRequest).toHaveBeenCalledTimes(failedEventType === "ai_assessment_requested" ? 0 : 1);
			} finally {
				restarted.close();
			}
		},
	);

	it("等待子任务不进入面板，期限届满仅一次不确定提醒并保留判断", async () => {
		modelRequest.mockResolvedValue({
			status: "completed",
			parsedJsonObject: {
				decision: "awaiting_background_work",
				reason: "仍在等待 subagent",
				summaryText: "正在等待子任务",
				spokenSummaryText: "正在等待子任务。",
			},
		});
		const publish = vi.fn(async () => undefined);
		const service = createNotificationAssessmentService({ publish, getSummary: () => undefined });
		const candidateId = "wait-for-subagent";
		try {
			await service.enqueue({
				workspaceId: "assessment",
				taskId: "task",
				candidateId,
				userTurnKind: "review",
				finalMessage: "waiting for subagent",
			});
			const archive = getNotificationLifecycleArchive();
			const deferred = await archive.get(candidateId);
			expect(deferred?.candidate.notificationProcessingStatus).toBe("deferred");
			expect(publish).not.toHaveBeenCalled();
			expect(deferred?.events.some((event) => event.eventType === "ai_assessment_decided")).toBe(true);
			await archive.update(candidateId, { deferredNotificationFallbackDeadlineAt: 1 }, "test_deadline_elapsed", {});
			await service.recover();
			await service.recover();
			expect(publish).toHaveBeenCalledTimes(1);
			// 评估时写的「还在等」朗读版与兜底文案矛盾，兜底播报只念兜底文案。
			expect(publish).toHaveBeenCalledWith(
				expect.objectContaining({
					summaryText: "尚未确认完成，可能需要查看。",
					notificationPanelVisibility: "visible",
					spokenSummaryTextForNotificationSpeech: null,
					notificationSpeechAnnouncementScript: {
						leadInText: "项目 test，任务：修复通知。",
						bodyText: "尚未确认完成，可能需要查看。",
					},
				}),
			);
		} finally {
			service.close();
		}
	});
	it.each([
		["带朗读版摘要", "通知语音模块已修复，需要你 review。", "通知语音模块已修复，需要你 review。"],
		["弱模型漏给朗读版时回退面板摘要并规整", undefined, "已修复 notification speech synthesis。"],
		["朗读版类型错误也不让评估失败", 42, "已修复 notification speech synthesis。"],
	])("prompt v2：%s", async (_case, spokenSummaryText, expectedBodyText) => {
		modelRequest.mockImplementation(async (_request, schema) => ({
			status: "completed",
			parsedJsonObject: schema.parse({
				decision: "completed_turn_or_user_handoff",
				reason: "完成",
				summaryText: "已修复 `src/notifications/notification-speech-synthesis.ts`。",
				spokenSummaryText,
			}),
		}));
		const publish = vi.fn(async () => undefined);
		const service = createNotificationAssessmentService({ publish, getSummary: () => undefined });
		const candidateId = `prompt-v2-${String(spokenSummaryText)}`;
		try {
			await service.enqueue({ workspaceId: "assessment", taskId: "task", candidateId, userTurnKind: "review" });
			expect(publish).toHaveBeenCalledWith(
				expect.objectContaining({
					summaryText: "已修复 `src/notifications/notification-speech-synthesis.ts`。",
					notificationSpeechAnnouncementScript: {
						leadInText: "项目 test，任务：修复通知。",
						bodyText: expectedBodyText,
					},
				}),
			);
			const requested = (await getNotificationLifecycleArchive().get(candidateId))?.events.find(
				(event) => event.eventType === "ai_assessment_requested",
			)?.details as { promptVersion: number; systemPrompt: string };
			expect(requested.promptVersion).toBe(2);
			expect(requested.systemPrompt).toContain("spokenSummaryText");
			expect(requested.systemPrompt).toContain("relative to the repository root");
		} finally {
			service.close();
		}
	});
	it("触发通知的 agent 事件晚到超过阈值：照常发布，候选证据里带着晚到时长，据此不朗读", async () => {
		const publish = vi.fn(async (_candidate: { evidence?: Record<string, unknown> }) => undefined);
		const service = createNotificationAssessmentService({ publish, getSummary: () => summary() });
		try {
			await service.enqueue({
				workspaceId: "assessment",
				taskId: "task",
				candidateId: "delivered-late-after-runtime-restart",
				userTurnKind: "permission",
				summary: summary(),
				agentEventDeliveredLateToRuntimeByMilliseconds: 2 * 60 * 60 * 1000,
			});
			expect(publish).toHaveBeenCalledTimes(1);
			const publishedCandidate = publish.mock.calls[0]?.[0];
			expect(isNotificationSpeechSuppressedBecauseAgentEventWasDeliveredLate(publishedCandidate?.evidence)).toBe(
				true,
			);
			expect(
				isNotificationSpeechSuppressedBecauseAgentEventWasDeliveredLate({
					agentEventDeliveredLateToRuntimeByMilliseconds:
						LATE_DELIVERED_AGENT_EVENT_NOTIFICATION_SPEECH_SUPPRESSION_THRESHOLD_MS,
				}),
			).toBe(false);
			expect(isNotificationSpeechSuppressedBecauseAgentEventWasDeliveredLate(undefined)).toBe(false);
		} finally {
			service.close();
		}
	});
	it("权限请求跳过 AI；迟到的完成判断不能覆盖新一轮", async () => {
		let current = summary();
		const publish = vi.fn(async () => undefined);
		const service = createNotificationAssessmentService({ publish, getSummary: () => current });
		try {
			await service.enqueue({
				workspaceId: "assessment",
				taskId: "task",
				candidateId: "permission",
				userTurnKind: "permission",
				summary: current,
			});
			expect(modelRequest).not.toHaveBeenCalled();
			expect(publish).toHaveBeenCalledTimes(1);
			modelRequest.mockImplementation(async () => {
				current = { ...current, agentResponseGenerationTurnSequence: 2 };
				return {
					status: "completed",
					parsedJsonObject: { decision: "completed_turn_or_user_handoff", reason: "完成", summaryText: "完成" },
				};
			});
			await service.enqueue({
				workspaceId: "assessment",
				taskId: "task",
				candidateId: "late",
				userTurnKind: "review",
				summary: current,
			});
			expect(publish).toHaveBeenCalledTimes(1);
			expect((await getNotificationLifecycleArchive().get("late"))?.candidate.notificationProcessingStatus).toBe(
				"superseded",
			);
		} finally {
			service.close();
		}
	});
	it("同一信号并发到达只调用一次模型，关闭后不再投递", async () => {
		const publish = vi.fn(async () => undefined);
		const service = createNotificationAssessmentService({ publish, getSummary: () => undefined });
		modelRequest.mockImplementation(async () => {
			service.close();
			return {
				status: "completed",
				parsedJsonObject: { decision: "completed_turn_or_user_handoff", reason: "完成", summaryText: "完成" },
			};
		});
		const notification = {
			workspaceId: "assessment",
			taskId: "task",
			candidateId: "concurrent",
			userTurnKind: "review" as const,
		};
		await Promise.all([service.enqueue(notification), service.enqueue(notification)]);
		expect(modelRequest).toHaveBeenCalledTimes(1);
		expect(publish).not.toHaveBeenCalled();
	});

	it("重启后的持久化进展使旧延期失效", async () => {
		modelRequest.mockResolvedValue({ status: "unavailable", unavailableReason: "request_failed" });
		const publish = vi.fn(async () => undefined);
		const first = createNotificationAssessmentService({ publish, getSummary: () => summary() });
		await first.enqueue({
			workspaceId: "assessment",
			taskId: "task",
			candidateId: "restart-progress",
			userTurnKind: "review",
		});
		first.close();
		const resumed = createNotificationAssessmentService({
			publish,
			getSummary: async () => ({ ...summary(), agentResponseGenerationTurnSequence: 2 }),
		});
		try {
			await resumed.recover();
			expect(
				(await getNotificationLifecycleArchive().get("restart-progress"))?.candidate.notificationProcessingStatus,
			).toBe("superseded");
			expect(publish).not.toHaveBeenCalled();
		} finally {
			resumed.close();
		}
	});

	it("模型请求失败进入兜底，重启不再次调用付费模型", async () => {
		modelRequest.mockResolvedValue({ status: "unavailable", unavailableReason: "request_failed" });
		const service = createNotificationAssessmentService({
			publish: async () => undefined,
			getSummary: () => undefined,
		});
		try {
			await service.enqueue({
				workspaceId: "assessment",
				taskId: "task",
				candidateId: "failed-model",
				userTurnKind: "review",
			});
			await service.recover();
			expect(modelRequest).toHaveBeenCalledTimes(1);
			expect(
				(await getNotificationLifecycleArchive().get("failed-model"))?.candidate
					.deferredNotificationFallbackDeadlineAt,
			).not.toBeNull();
		} finally {
			service.close();
		}
	});
	it.each([false, true])("交接后前主会话的迟到 AI 判断不会发布通知，包括失败兜底（抛错=%s）", async (throwFailure) => {
		let current = summary();
		const publish = vi.fn(async () => undefined);
		const publishUnarchived = vi.fn(async () => undefined);
		const service = createNotificationAssessmentService({ publish, publishUnarchived, getSummary: () => current });
		modelRequest.mockImplementation(async () => {
			current = {
				...current,
				taskConversationSessionMetadata: {
					workspaceTaskId: "task",
					taskConversationSessionRole: "task_collaborator",
					taskConversationSessionRoleAtCreation: "main",
					taskConversationSessionContextSource: "main",
					parentTaskConversationSessionId: null,
					mainSessionOriginTurnNumber: null,
					mainSessionOriginUserMessagePreview: null,
					latestUserMessagePreview: null,
				},
			};
			if (throwFailure) throw new Error("模拟交接期间通知判断失败");
			return {
				status: "completed",
				parsedJsonObject: { decision: "completed_turn_or_user_handoff", reason: "完成", summaryText: "完成" },
			};
		});
		try {
			await service.enqueue({
				workspaceId: "assessment",
				taskId: "task",
				candidateId: `former-main-${throwFailure}`,
				userTurnKind: "review",
				summary: current,
			});
			expect(publish).not.toHaveBeenCalled();
			expect(publishUnarchived).not.toHaveBeenCalled();
		} finally {
			service.close();
		}
	});
});
