import { resolve } from "node:path";
import { z } from "zod";
import { loadTaskConversationHistoryPage } from "../agent-session-history/task-conversation-history-page";
import { withRunningCodexAppServerControlSocketConnection } from "../codex-native-session-protocol/codex-app-server-control-socket-request-connection";
import {
	type CodexAppServerRequestPort,
	readCodexConversationTurns,
} from "../codex-native-session-protocol/codex-native-conversation-history";
import type { RuntimeBoardCard, RuntimeTaskSessionSummary } from "../core/api-contract";
import { mergeSummaryWithFacets } from "../core/session-activity";
import { areSubmittedPromptTextsEqualForReceiptConfirmation } from "../core/submitted-prompt-text-receipt-equality";
import type { TaskMainSessionHandoverReportAcceptanceProbe } from "../core/task-main-session-handover-contract";
import { TaskMainSessionHandoverExecutionProhibitedError } from "./codex-main-session-handover-native-fork";

const nativeReportHistoryPageSchema = z.object({
	data: z.array(
		z.object({
			id: z.string(),
			items: z.array(
				z.object({
					id: z.string(),
					type: z.string(),
					content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
				}),
			),
		}),
	),
	nextCursor: z.string().nullable(),
});

function isExactSubmittedHandoverReport(text: string, prompt: string) {
	// TUI 原生 /plan 消费前缀；某些版本的持久历史保留原命令。两者均要求完整正文逐字一致。
	return text === prompt || (prompt.startsWith("/plan ") && text === prompt.slice(6));
}

export async function queryCodexMainSessionHandoverReportAcceptanceWithPort(
	port: CodexAppServerRequestPort,
	probe: TaskMainSessionHandoverReportAcceptanceProbe,
	prompt: string,
): Promise<TaskMainSessionHandoverReportAcceptanceProbe> {
	if (probe.historicalAcceptanceEvidence) return probe;
	const thread = z
		.object({ thread: z.object({ id: z.string(), cwd: z.string() }) })
		.parse(await port.request("thread/read", { threadId: probe.nativeSessionId, includeTurns: false })).thread;
	if (thread.id !== probe.nativeSessionId || resolve(thread.cwd) !== resolve(probe.workingDirectoryPath))
		throw new TaskMainSessionHandoverExecutionProhibitedError("报告接受补证的原生身份或目录归属不符。");
	let page: z.infer<typeof nativeReportHistoryPageSchema>;
	try {
		page = nativeReportHistoryPageSchema.parse(
			await port.request("thread/turns/list", {
				threadId: probe.nativeSessionId,
				cursor: probe.nativeHistoryCursor,
				limit: 100,
				sortDirection: "desc",
				itemsView: "full",
			}),
		);
	} catch (error) {
		if (
			probe.nativeHistoryCursor !== null ||
			!(error instanceof Error) ||
			!error.message.includes("list_turns is not supported yet")
		)
			throw error;
		page = { data: await readCodexConversationTurns(port, probe.nativeSessionId), nextCursor: null };
	}
	for (const turn of page.data) {
		for (const item of turn.items) {
			if (
				item.type !== "userMessage" ||
				!item.content?.length ||
				item.content.some((part) => !["text", "input_text"].includes(part.type) || part.text === undefined) ||
				!isExactSubmittedHandoverReport(item.content.map((part) => part.text).join(""), prompt)
			)
				continue;
			return {
				...probe,
				historicalAcceptanceEvidence: {
					sourceReference: `codex-native:${probe.nativeSessionId}:${turn.id}:${item.id}`,
					observedAt: Date.now(),
				},
			};
		}
	}
	if (page.nextCursor && probe.seenNativeHistoryCursors.includes(page.nextCursor))
		throw new Error("原生报告接受查询出现循环分页，保留查询进度等待恢复。");
	return {
		...probe,
		nativeHistoryCursor: page.nextCursor,
		seenNativeHistoryCursors: page.nextCursor ? [...probe.seenNativeHistoryCursors, page.nextCursor] : [],
	};
}

// 控制端点不可用时沿原绑定读取持久历史；不启动进程，不发送输入，也不重写原失败账本。
export async function queryCodexMainSessionHandoverReportAcceptance(input: {
	workspaceId: string;
	card: RuntimeBoardCard;
	summary: RuntimeTaskSessionSummary;
	probe: TaskMainSessionHandoverReportAcceptanceProbe;
	prompt: string;
}): Promise<TaskMainSessionHandoverReportAcceptanceProbe> {
	let probe = input.probe;
	if (probe.historicalAcceptanceEvidence) return probe;
	const endpoint = input.summary.codexNativeSessionControlEndpoint;
	if (
		endpoint?.workspaceId === input.workspaceId &&
		endpoint.conversationSessionId === input.summary.taskId &&
		endpoint.runtimeSessionIncarnationId === input.summary.runtimeSessionIncarnationId
	) {
		try {
			probe = await withRunningCodexAppServerControlSocketConnection(
				async (port) => await queryCodexMainSessionHandoverReportAcceptanceWithPort(port, probe, input.prompt),
				{ socketPath: endpoint.socketPath, requestTimeoutMs: 2_000 },
			);
			if (probe.historicalAcceptanceEvidence) return probe;
		} catch (error) {
			if (error instanceof TaskMainSessionHandoverExecutionProhibitedError) throw error;
			// 等价来源是已绑定的原生持久记录；控制端点的暂时故障不需要人提供机器信息。
		}
	}
	const historicalSummary: RuntimeTaskSessionSummary = mergeSummaryWithFacets(
		{
			...input.summary,
			agentId: "codex",
			workspacePath: probe.workingDirectoryPath,
			codexConversationStorageHomeDirectoryPath: probe.codexConversationStorageHomeDirectoryPath,
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "codex",
				nativeSessionId: probe.nativeSessionId,
				transcriptPath: probe.transcriptPath,
				observedAt: 0,
			},
		},
		{ turnOwner: null, liveness: "none", userTurnKind: null },
	);
	let resolvedTranscriptPath: string | null = null;
	const page = await loadTaskConversationHistoryPage({
		card: input.card,
		sessions: { [historicalSummary.taskId]: historicalSummary },
		request: {
			workspaceTaskId: input.card.id,
			taskConversationSessionId: historicalSummary.taskId,
			cursor: probe.transcriptHistoryCursor,
		},
		onVerifiedTranscriptSegment: (path) => {
			resolvedTranscriptPath ??= path;
		},
	});
	// 不可用页不提供接受证据；丢弃可能过期的游标，下次仍按原绑定重新只读核验。
	if (page.availability === "unavailable") return { ...probe, transcriptHistoryCursor: null };
	for (const message of page.messages) {
		if (message.role === "user" && isExactSubmittedHandoverReport(message.content, input.prompt))
			return {
				...probe,
				historicalAcceptanceEvidence: {
					sourceReference: `codex-transcript:${probe.nativeSessionId}:${message.id}`,
					observedAt: Date.now(),
				},
			};
	}
	return {
		...probe,
		transcriptPath: resolvedTranscriptPath ?? probe.transcriptPath,
		transcriptHistoryCursor: page.nextCursor,
	};
}

export async function queryTaskMainSessionHandoverReportAcceptance(
	input: Parameters<typeof queryCodexMainSessionHandoverReportAcceptance>[0] & {
		expectedReportDeliveryKey?: string;
	},
): Promise<TaskMainSessionHandoverReportAcceptanceProbe> {
	const agentId = input.probe.targetAgentId ?? "codex";
	if (agentId === "codex") return await queryCodexMainSessionHandoverReportAcceptance(input);
	if (
		input.summary.agentId !== agentId ||
		input.summary.agentNativeConversationSessionIdentity?.sourceAgentId !== agentId ||
		input.summary.agentNativeConversationSessionIdentity.nativeSessionId !== input.probe.nativeSessionId ||
		!input.summary.workspacePath ||
		resolve(input.summary.workspacePath) !== resolve(input.probe.workingDirectoryPath)
	)
		throw new TaskMainSessionHandoverExecutionProhibitedError("报告接受补证的目标 Agent、原生身份或目录归属不符。");
	if (input.probe.historicalAcceptanceEvidence) return input.probe;
	const acceptance = input.summary.agentConversationPromptSubmissionAcceptance;
	if (
		input.summary.sessionTransport === "acp_stdio_subprocess" &&
		input.expectedReportDeliveryKey &&
		acceptance?.status === "accepted" &&
		acceptance.confirmedAtMs !== undefined &&
		acceptance.eventId === input.expectedReportDeliveryKey &&
		acceptance.nativeSessionId === input.probe.nativeSessionId &&
		acceptance.runtimeSessionIncarnationId === input.summary.runtimeSessionIncarnationId
	) {
		return {
			...input.probe,
			historicalAcceptanceEvidence: {
				sourceReference: `acp-native:${input.probe.nativeSessionId}:${acceptance.eventId}`,
				observedAt: acceptance.confirmedAtMs,
			},
		};
	}
	let resolvedTranscriptPath: string | null = null;
	const page = await loadTaskConversationHistoryPage({
		card: input.card,
		sessions: { [input.summary.taskId]: input.summary },
		request: {
			workspaceTaskId: input.card.id,
			taskConversationSessionId: input.summary.taskId,
			cursor: input.probe.transcriptHistoryCursor,
		},
		onVerifiedTranscriptSegment: (path) => {
			resolvedTranscriptPath ??= path;
		},
	});
	// 不可用页不提供接受证据；丢弃可能过期的游标，下次仍按原绑定重新只读核验。
	if (page.availability === "unavailable") return { ...input.probe, transcriptHistoryCursor: null };
	// 历史页已还原 Claude 粘贴包装；终端换行与首尾空白差异按回执判等口径抹平。
	const accepted = page.messages.find(
		(message) =>
			message.role === "user" &&
			areSubmittedPromptTextsEqualForReceiptConfirmation(message.content, input.prompt, { agentId }),
	);
	return {
		...input.probe,
		transcriptPath: resolvedTranscriptPath ?? input.probe.transcriptPath,
		transcriptHistoryCursor: page.nextCursor,
		historicalAcceptanceEvidence: accepted
			? {
					sourceReference: `${agentId}-native-history:${input.probe.nativeSessionId}:${accepted.id}`,
					observedAt: Date.now(),
				}
			: null,
	};
}

// Cursor 新接任只允许 fresh，会话中报告以外的原生用户正文才可能解除等待；导出读取器已排除子会话。
export async function queryCursorMainSessionHandoverAcceptedHumanFollowup(input: {
	card: RuntimeBoardCard;
	summary: RuntimeTaskSessionSummary;
}): Promise<string | null> {
	if (input.summary.agentId !== "cursor") return null;
	const page = await loadTaskConversationHistoryPage({
		card: input.card,
		sessions: { [input.summary.taskId]: input.summary },
		request: { workspaceTaskId: input.card.id, taskConversationSessionId: input.summary.taskId },
	});
	if (page.availability !== "available") return null;
	return (
		[...page.messages]
			.reverse()
			.find(
				(message) =>
					message.role === "user" &&
					message.content.trim() &&
					!message.content.includes("KANBAN_MAIN_SESSION_HANDOVER_REPORT:") &&
					!message.content.trimStart().startsWith("<task-notification>"),
			)?.content ?? null
	);
}
