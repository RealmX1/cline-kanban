import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { withRunningCodexAppServerControlSocketConnection } from "../codex-native-session-protocol/codex-app-server-control-socket-request-connection";
import {
	type CodexAppServerRequestPort,
	readCodexConversationTurnPageWithCapabilityFallback,
} from "../codex-native-session-protocol/codex-native-conversation-history";
import type {
	CodexNativePromptAcceptanceHistoryQueryProgress,
	CodexNativePromptDeliveryEvidence,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";
import type {
	CodexNativePromptDeliveryJournal,
	CodexNativePromptDeliveryJournalState,
} from "../core/codex-native-prompt-delivery-journal";

export type { CodexNativePromptDeliveryEvidence };

const CONFIRMATION_BUDGET_MS = 15_000;
const CONFIRMATION_RECHECK_MS = 250;
const loadedPageSchema = z.object({ data: z.array(z.string()), nextCursor: z.string().nullable() });
const nativeMessageSchema = z.object({
	id: z.string().min(1),
	type: z.string(),
	clientId: z.string().nullish(),
	name: z.unknown(),
	namespace: z.unknown(),
	output: z.unknown(),
	content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
});
const nativeTurnsPageSchema = z.object({
	data: z.array(
		z.object({
			id: z.string().min(1),
			status: z.enum(["completed", "inProgress", "interrupted", "failed"]),
			items: z.array(nativeMessageSchema),
		}),
	),
	nextCursor: z.string().nullable(),
});
const threadIdentitySchema = z.object({ thread: z.object({ id: z.string(), cwd: z.string() }) });
const submittedTurnSchema = z.object({ turn: z.object({ id: z.string() }) });

async function isThreadAlreadyLoaded(
	port: CodexAppServerRequestPort,
	threadId: string,
	mayContinuePreflight: () => boolean,
): Promise<boolean> {
	let cursor: string | null = null;
	const seenCursors = new Set<string>();
	do {
		const page = loadedPageSchema.parse(await port.request("thread/loaded/list", { cursor, limit: 100 }));
		if (page.data.includes(threadId)) return true;
		cursor = page.nextCursor;
		if (cursor !== null) {
			if (seenCursors.has(cursor)) return false;
			seenCursors.add(cursor);
		}
	} while (cursor !== null && seenCursors.size < 100 && mayContinuePreflight());
	return false;
}

async function canonicalWorkingDirectory(path: string): Promise<string> {
	return realpath(path).catch(() => resolve(path));
}

export type CodexNativePromptDeliveryResult =
	| { status: "confirmed"; evidence: CodexNativePromptDeliveryEvidence }
	| { status: "tool_output_confirmed"; nativeTurnId: string; nativeItemId: string; currentTurnInProgress: boolean }
	| { status: "unavailable" | "not_ready" | "cancelled" }
	| { status: "unconfirmed" };

export interface CodexNativePromptDeliveryInput {
	summary: RuntimeTaskSessionSummary;
	workspaceId: string;
	text: string;
	clientUserMessageId: string;
	/** 本次投递新分配，尚未尝试原生写入。复用旧 ID 或补证时不能凭此跳过历史。 */
	clientUserMessageIdIsFresh?: boolean;
	isCurrent: () => boolean;
	beforeSubmit: () => Promise<boolean>;
	validateImmediatelyBeforeNativeTurnStartRequest?: () => Promise<boolean>;
	mayInvokeNativeTurnStartRequest?: () => boolean;
	onRequestAttempted: (observation?: { predecessorNativeTurnId: string | null }) => void | Promise<void>;
	/** 只有实际调用 turn/start 后才允许释放所属端的写入互斥。 */
	onRequestInvoked?: () => void;
	/** 请求没有发出，且已撤销写前意图。未知结果或已发出的请求不能恢复首写资格。 */
	onRequestNotInvoked?: () => void;
	// 只改变等待策略；真实 userMessage 核验与“不重复 turn/start”仍由本模块负责。
	confirmationDeadlineAtEpochMs?: () => Promise<number>;
	onNativeTurnStarted?: (nativeTurnId: string) => Promise<void>;
	previouslySubmitted?: { predecessorNativeTurnId: string | null; nativeTurnId: string | null };
	deliveryJournal?: CodexNativePromptDeliveryJournal;
	ownedCommandResult?: boolean;
	reconcileAcceptanceOnly?: boolean;
	expectedHistoricalPromptSha256?: string;
	historicalNativeConversation?: { nativeSessionId: string; workingDirectoryPath: string };
	confirmationBudgetMs?: number;
	now?: () => number;
	waitMilliseconds?: (milliseconds: number) => Promise<void>;
}

export async function deliverCodexNativePromptWithoutChangingComposer(
	input: CodexNativePromptDeliveryInput,
): Promise<CodexNativePromptDeliveryResult> {
	const { summary } = input;
	const workingDirectoryPath = input.historicalNativeConversation?.workingDirectoryPath ?? summary.workspacePath;
	const endpoint = summary.codexNativeSessionControlEndpoint;
	const identity = summary.agentNativeConversationSessionIdentity;
	if ((input.expectedHistoricalPromptSha256 || input.historicalNativeConversation) && !input.reconcileAcceptanceOnly)
		return { status: "unconfirmed" };
	const requestedNativeSessionId = input.historicalNativeConversation?.nativeSessionId ?? identity?.nativeSessionId;
	let persisted: CodexNativePromptDeliveryJournalState | undefined;
	if (input.deliveryJournal) {
		if (!workingDirectoryPath || !requestedNativeSessionId) return { status: "unconfirmed" };
		try {
			const canonicalWorkingDirectoryPath = await canonicalWorkingDirectory(workingDirectoryPath);
			if (!input.isCurrent()) return { status: "unconfirmed" };
			persisted = await input.deliveryJournal.prepare({
				clientUserMessageId: input.clientUserMessageId,
				workspaceId: input.workspaceId,
				conversationSessionId: summary.taskId,
				nativeSessionId: requestedNativeSessionId,
				workingDirectoryPath: canonicalWorkingDirectoryPath,
				text: input.text,
				...(input.expectedHistoricalPromptSha256
					? { historicalPromptSha256: input.expectedHistoricalPromptSha256 }
					: {}),
			});
		} catch {
			return { status: "unconfirmed" };
		}
	}
	if (
		summary.agentId !== "codex" ||
		!workingDirectoryPath ||
		identity?.sourceAgentId !== "codex" ||
		!identity.nativeSessionId ||
		!endpoint ||
		endpoint.workspaceId !== input.workspaceId ||
		endpoint.conversationSessionId !== summary.taskId ||
		endpoint.runtimeSessionIncarnationId !== summary.runtimeSessionIncarnationId
	)
		return { status: persisted?.requestMayHaveBeenSent ? "unconfirmed" : "unavailable" };
	const nativeSessionId = requestedNativeSessionId ?? identity.nativeSessionId;
	const now = input.now ?? Date.now;
	const waitMilliseconds =
		input.waitMilliseconds ?? ((milliseconds) => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds)));
	const clientUserMessageId = persisted?.clientUserMessageId ?? input.clientUserMessageId;
	let requestAttempted = Boolean(persisted?.requestMayHaveBeenSent) || input.previouslySubmitted !== undefined;
	const freshSubmission =
		!requestAttempted &&
		!input.reconcileAcceptanceOnly &&
		(persisted !== undefined || input.clientUserMessageIdIsFresh === true);
	let returnedTurnId: string | null = persisted?.returnedTurnId ?? input.previouslySubmitted?.nativeTurnId ?? null;
	let previousTurnId: string | null =
		persisted?.previousTurnId ?? input.previouslySubmitted?.predecessorNativeTurnId ?? null;
	let acceptanceHistoryQueryProgress = requestAttempted ? persisted?.acceptanceHistoryQueryProgress : undefined;
	const rememberAcceptanceHistoryQueryProgress = async (progress: CodexNativePromptAcceptanceHistoryQueryProgress) => {
		if (!input.isCurrent()) return;
		await input.deliveryJournal?.recordAcceptanceHistoryQueryProgress(progress);
		acceptanceHistoryQueryProgress = progress;
	};
	let currentDeliveryPhaseDeadlineEpochMs = now() + (input.confirmationBudgetMs ?? CONFIRMATION_BUDGET_MS);
	const currentDeadline = async () =>
		requestAttempted && input.confirmationDeadlineAtEpochMs
			? await input.confirmationDeadlineAtEpochMs()
			: currentDeliveryPhaseDeadlineEpochMs;
	const readTurnsPage = async (port: CodexAppServerRequestPort, cursor: string | null) =>
		nativeTurnsPageSchema.parse(
			await readCodexConversationTurnPageWithCapabilityFallback(port, nativeSessionId, {
				cursor,
				limit: 10,
				sortDirection: "desc",
				itemsView: "full",
			}),
		);
	let toolNamespace = persisted?.ownedToolOutputNamespace;
	const matchesBody = (body: string) =>
		input.expectedHistoricalPromptSha256
			? createHash("sha256").update(body).digest("hex") === input.expectedHistoricalPromptSha256
			: body === input.text;
	const findAcceptance = (turns: z.infer<typeof nativeTurnsPageSchema>["data"], latestPage: boolean) => {
		for (const turn of turns) {
			for (const item of turn.items) {
				if (toolNamespace) {
					if (
						item.type === "functionCallOutput" &&
						item.name === "kanban_command_result" &&
						item.namespace === toolNamespace &&
						typeof item.output === "string" &&
						matchesBody(item.output) &&
						(!returnedTurnId || returnedTurnId === turn.id)
					)
						return {
							status: "tool_output_confirmed" as const,
							nativeItemId: item.id,
							nativeTurnId: turn.id,
							currentTurnInProgress: latestPage && turn === turns[0] && turn.status === "inProgress",
						};
					continue;
				}
				const content = item.content ?? [];
				if (
					item.type !== "userMessage" ||
					!content.length ||
					content.some((part) => !["text", "input_text"].includes(part.type) || part.text === undefined) ||
					!matchesBody(content.map((part) => part.text).join(""))
				)
					continue;
				// 新版的原生 item.id 和客户端 clientId 是两个身份。明确冲突时，即使同回合有同文也不能认领。
				if (
					item.clientId != null
						? item.clientId !== clientUserMessageId
						: item.id !== clientUserMessageId && !(returnedTurnId === turn.id && turn.id !== previousTurnId)
				)
					continue;
				return {
					clientUserMessageId,
					nativeSessionId,
					nativeTurnId: turn.id,
					nativeUserMessageId: item.id,
				};
			}
		}
		return null;
	};
	const queryAcceptance = async (port: CodexAppServerRequestPort, observationDeadlineEpochMs?: number) => {
		// 续查状态属于已提交的原 operation；提交前仍必须重新读取最新页来判断发送资格。
		let cursor = requestAttempted ? (acceptanceHistoryQueryProgress?.nextCursor ?? null) : null;
		let latestTurns: z.infer<typeof nativeTurnsPageSchema>["data"] = [];
		const seen = new Set(cursor === null ? [] : acceptanceHistoryQueryProgress?.queriedCursorSha256s);
		let queriedPageCount = 0;
		do {
			let page: z.infer<typeof nativeTurnsPageSchema>;
			try {
				page = await readTurnsPage(port, cursor);
			} catch (error) {
				if (!input.isCurrent()) return { evidence: null, latestTurns, complete: false };
				if (!requestAttempted) {
					if (persisted || freshSubmission) return { evidence: null, latestTurns, complete: false };
					throw error;
				}
				// cursor 可能在原生历史变更后失效；只重置查询进度，当前结果仍是未知。
				await rememberAcceptanceHistoryQueryProgress({
					nextCursor: null,
					queriedCursorSha256s: [],
					lastQueryStatus: "cursor_read_failed",
				});
				return { evidence: null, latestTurns, complete: false };
			}
			if (!input.isCurrent()) return { evidence: null, latestTurns, complete: false };
			queriedPageCount += 1;
			if (cursor === null) latestTurns = page.data;
			const evidence = findAcceptance(page.data, cursor === null);
			if (evidence) {
				if (evidence.status === "tool_output_confirmed") {
					if (!toolNamespace || !input.deliveryJournal?.recordToolOutputAcceptance)
						return { evidence: null, latestTurns, complete: false };
					await input.deliveryJournal.recordToolOutputAcceptance(
						toolNamespace,
						evidence.nativeTurnId,
						evidence.nativeItemId,
					);
				} else await input.deliveryJournal?.recordAcceptance(evidence);
				return { evidence, latestTurns, complete: true };
			}
			// 未写的 journal 或本次人工投递新分配的 ID 只需最新页判活和定位前驱。
			// 调用后仍须完整分页核验，旧 ID 和历史补证也不能跳页。
			if (!requestAttempted && freshSubmission && page.data.length > 0)
				return { evidence: null, latestTurns, complete: true };
			if (cursor !== null) seen.add(createHash("sha256").update(cursor).digest("hex"));
			cursor = page.nextCursor;
			if (cursor !== null && seen.has(createHash("sha256").update(cursor).digest("hex"))) {
				if (requestAttempted)
					await rememberAcceptanceHistoryQueryProgress({
						nextCursor: null,
						queriedCursorSha256s: [],
						lastQueryStatus: "cursor_cycle_detected",
					});
				return { evidence: null, latestTurns, complete: false };
			}
			if (requestAttempted)
				await rememberAcceptanceHistoryQueryProgress({
					nextCursor: cursor,
					queriedCursorSha256s: cursor === null ? [] : [...seen],
					lastQueryStatus: cursor === null ? "history_exhausted" : "pending",
				});
			if (cursor !== null) {
				if (queriedPageCount >= 1000 || now() >= (observationDeadlineEpochMs ?? (await currentDeadline())))
					return { evidence: null, latestTurns, complete: false };
			}
		} while (cursor !== null && input.isCurrent());
		return { evidence: null, latestTurns, complete: cursor === null };
	};
	// 停机跨过确认截止也补查历史接受；只扩大有界查询预算，不重新取得发送资格。
	let needsRestartAcceptanceObservation = requestAttempted;
	while (needsRestartAcceptanceObservation || now() < (await currentDeadline())) {
		if (!input.isCurrent()) return { status: requestAttempted ? "unconfirmed" : "cancelled" };
		let needsOneAcceptanceRead = needsRestartAcceptanceObservation;
		needsRestartAcceptanceObservation = false;
		try {
			return await withRunningCodexAppServerControlSocketConnection<CodexNativePromptDeliveryResult>(
				async (port) => {
					if (
						!(await isThreadAlreadyLoaded(
							port,
							nativeSessionId,
							() => input.isCurrent() && (requestAttempted || now() < currentDeliveryPhaseDeadlineEpochMs),
						))
					)
						return { status: requestAttempted ? "unconfirmed" : "unavailable" };
					const thread = threadIdentitySchema.parse(
						await port.request("thread/read", { threadId: nativeSessionId, includeTurns: false }),
					).thread;
					if (
						thread.id !== nativeSessionId ||
						(await canonicalWorkingDirectory(thread.cwd)) !==
							(await canonicalWorkingDirectory(workingDirectoryPath))
					)
						return { status: requestAttempted ? "unconfirmed" : "unavailable" };
					if (!requestAttempted) {
						const queried = await queryAcceptance(port);
						const alreadyAccepted = queried.evidence;
						if (alreadyAccepted && input.isCurrent())
							return alreadyAccepted.status === "tool_output_confirmed"
								? alreadyAccepted
								: { status: "confirmed", evidence: alreadyAccepted };
						if (input.reconcileAcceptanceOnly) return { status: "unconfirmed" };
						if (!queried.complete) return { status: freshSubmission ? "not_ready" : "unconfirmed" };
						const turns = queried.latestTurns;
						if (
							input.ownedCommandResult &&
							port.verifiedStandaloneToolOutput &&
							persisted &&
							input.deliveryJournal?.recordToolOutputAcceptance
						)
							toolNamespace = `kanban_${clientUserMessageId.replaceAll("-", "")}`;
						if (!toolNamespace && turns.some((turn) => turn.status === "inProgress"))
							return { status: "not_ready" };
						previousTurnId = turns[0]?.id ?? null;
						if (!input.isCurrent() || !(await input.beforeSubmit()) || !input.isCurrent())
							return { status: "cancelled" };
						// 提交前的持久查询等待由原意图 TTL 约束，不占用实际提交后的确认预算。
						currentDeliveryPhaseDeadlineEpochMs = now() + (input.confirmationBudgetMs ?? CONFIRMATION_BUDGET_MS);
						// 一旦开始调用，超时、断线、协议错误都只能读回核对。绝不重发，也不切回 PTY。
						requestAttempted = true;
						if (toolNamespace) await input.deliveryJournal?.recordRequestIntent(previousTurnId, toolNamespace);
						else await input.deliveryJournal?.recordRequestIntent(previousTurnId);
						if (!input.isCurrent()) return { status: "unconfirmed" };
						await input.onRequestAttempted({ predecessorNativeTurnId: previousTurnId });
						if (!input.isCurrent()) return { status: "unconfirmed" };
						// 意图落盘和回执登记期间，生产方可能已撤下本次通知。
						if (
							(input.validateImmediatelyBeforeNativeTurnStartRequest &&
								!(await input.validateImmediatelyBeforeNativeTurnStartRequest())) ||
							!input.isCurrent() ||
							input.mayInvokeNativeTurnStartRequest?.() === false
						) {
							if (input.deliveryJournal && !input.deliveryJournal.recordRequestNotInvoked)
								return { status: "unconfirmed" };
							// 本进程仍持有调用栈，确定尚未调用原生请求时才能撤回写前意图。
							await input.deliveryJournal?.recordRequestNotInvoked?.();
							input.onRequestNotInvoked?.();
							requestAttempted = false;
							return { status: "cancelled" };
						}
						try {
							const pendingResponse = port
								.request(
									"turn/start",
									toolNamespace
										? {
												threadId: nativeSessionId,
												input: [],
												toolOutput: {
													name: "kanban_command_result",
													namespace: toolNamespace,
													output: input.text,
												},
											}
										: {
												threadId: nativeSessionId,
												// 声明由独立 UserMessage 开启；token 与账本仍保留程序化来源。
												turnTrigger: "user",
												clientUserMessageId,
												input: [{ type: "text", text: input.text, text_elements: [] }],
											},
								)
								.then(
									(response) => ({ response }),
									() => ({ response: null }),
								);
							input.onRequestInvoked?.();
							await input.deliveryJournal?.recordRequestInvoked();
							const response = await pendingResponse;
							if (!input.isCurrent()) return { status: "unconfirmed" };
							returnedTurnId = submittedTurnSchema.parse(response.response).turn.id;
							await input.deliveryJournal?.recordReturnedTurn(returnedTurnId);
							if (!input.isCurrent()) return { status: "unconfirmed" };
							await input.onNativeTurnStarted?.(returnedTurnId);
						} catch {
							// 原生调用可能已经提交；下方只查语义接受记录。
						}
					}
					while ((needsOneAcceptanceRead || now() < (await currentDeadline())) && input.isCurrent()) {
						const observationDeadlineEpochMs = needsOneAcceptanceRead
							? now() + Math.min(input.confirmationBudgetMs ?? 2_000, 2_000)
							: undefined;
						needsOneAcceptanceRead = false;
						const evidence = (await queryAcceptance(port, observationDeadlineEpochMs)).evidence;
						if (evidence && input.isCurrent())
							return evidence.status === "tool_output_confirmed" ? evidence : { status: "confirmed", evidence };
						await waitMilliseconds(CONFIRMATION_RECHECK_MS);
					}
					return { status: "unconfirmed" };
				},
				{ socketPath: endpoint.socketPath, clientName: "kanban_native_prompt_delivery", requestTimeoutMs: 2_000 },
			);
		} catch {
			if (!requestAttempted) return { status: "unavailable" };
			// 只重建查询连接，保留 requestAttempted，避免连接失败退化成第二次 turn/start。
			await waitMilliseconds(CONFIRMATION_RECHECK_MS);
		}
	}
	return { status: "unconfirmed" };
}
