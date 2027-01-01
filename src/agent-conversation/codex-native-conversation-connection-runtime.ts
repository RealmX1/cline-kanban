import { type ChildProcessByStdio, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type {
	AcpConnectionRuntimeHandlers,
	AcpTaskConnectionStartInput,
} from "../acp-client-session/acp-client-connection-runtime";
import type {
	AcpContentBlock,
	AcpPromptResponse,
	AcpSessionNotification,
} from "../acp-client-session/acp-protocol-boundary";
import {
	CodexAppServerControlSocketRequestError,
	withRunningCodexAppServerControlSocketConnection,
} from "../codex-native-session-protocol/codex-app-server-control-socket-request-connection";
import {
	type CodexAppServerRequestPort,
	readCodexConversationTurns,
} from "../codex-native-session-protocol/codex-native-conversation-history";
import { isPriorAgentConversationResumptionRequested } from "../core/prior-agent-conversation-resumption";
import { performanceWindowsEnabled } from "../diagnostics/performance-window";
import { CodexNativeInteractionError, handleNativeRequest } from "./codex-native-chat-decisions";
import { acquireCodexChatOwner, type CodexChatOwner } from "./codex-native-chat-owner";
import { createNativeChatRecovery } from "./codex-native-chat-recovery";
import {
	describeCodexFileChanges,
	projectCodexNativeNotification,
	readNativeProtocolRecord,
} from "./codex-native-conversation-event-projection";
import { readCodexQuestionHistory } from "./codex-native-question-history";
import { measureCodexTurn } from "./codex-turn-performance";
import type {
	StructuredAgentConversationConnectionRuntime,
	StructuredAgentConversationTaskConnection,
} from "./structured-agent-conversation-connection-runtime";

const idleSettingsSchema = z.object({
	thread: z.object({ id: z.string(), cwd: z.string(), status: z.object({ type: z.literal("idle") }) }),
	model: z.string(),
	reasoningEffort: z.string().nullable(),
	collaborationMode: z.object({ mode: z.string() }).nullish(),
});
const openedThreadSchema = z.object({
	thread: z.object({ id: z.string().min(1), cwd: z.string(), path: z.string().nullish() }),
	modelProvider: z.string().optional(),
	approvalPolicy: z.unknown().optional(),
	approvalsReviewer: z.string().optional(),
	sandbox: z.object({ type: z.string() }).optional(),
	reasoningEffort: z.string().nullish(),
	model: z.string(),
});
interface NativeActiveTurn {
	measurement?: ReturnType<typeof measureCodexTurn>;
	interactionError?: CodexNativeInteractionError;
	early: Map<string, Record<string, unknown>>;
	confirmed: boolean;
	id: string | null;
	cancelRequested: boolean;
	resolve(value: AcpPromptResponse): void;
	reject(error: Error): void;
}
interface NativeConnectionRecord extends StructuredAgentConversationTaskConnection {
	child: ChildProcessByStdio<Writable, Readable, Readable>;
	port: CodexAppServerRequestPort;
	cancellation: AbortController;
	finished: Promise<void>;
	release(): void;
	active: NativeActiveTurn | null;
	disposed: boolean;
}

export interface CodexNativeConversationRuntimeOptions {
	workspaceId?: string;
	binary: string;
	environment: NodeJS.ProcessEnv;
	onProtocolEvent?: (event: {
		direction: "request" | "notification" | "server_request";
		method: string;
		parameters: Record<string, unknown>;
	}) => void;
}

// 与现有 ACP 服务共用投递、facet、历史重播与人机交互；执行只经过原生 App Server。
export class CodexNativeConversationConnectionRuntime implements StructuredAgentConversationConnectionRuntime {
	private readonly records = new Map<string, NativeConnectionRecord>();
	private readonly pending = new Map<
		string,
		{
			cancellation: AbortController;
			cancelled: boolean;
			pid: number | null;
			input: AcpTaskConnectionStartInput;
			done: Promise<void>;
			finish: () => void;
		}
	>();
	owns(taskId: string) {
		return this.pending.has(taskId) || this.records.has(taskId);
	}
	getStartingTaskSessionProcessOwnership(taskId: string) {
		const slot = this.pending.get(taskId);
		return slot?.pid && !this.records.has(taskId)
			? {
					processId: slot.pid,
					runtimeSessionIncarnationId: slot.input.runtimeSessionIncarnationId ?? null,
					nativeConversationSessionId: slot.input.observedAgentNativeSessionId ?? null,
				}
			: null;
	}
	private readonly replaying = new Set<string>();
	constructor(
		private readonly handlers: AcpConnectionRuntimeHandlers,
		private readonly options: CodexNativeConversationRuntimeOptions,
	) {}
	getConnection(taskId: string) {
		return this.records.get(taskId) ?? null;
	}
	isReplayingPersistedConversationHistory(taskId: string) {
		return this.replaying.has(taskId);
	}

	async startTaskConnection(input: AcpTaskConnectionStartInput): Promise<StructuredAgentConversationTaskConnection> {
		const existing = this.records.get(input.taskId);
		if (existing) return existing;
		if (this.pending.has(input.taskId)) throw new Error("正在等待原生宿主完成启动或退出。");
		if (input.agentId !== "codex") throw new Error("原生对话仅支持 Codex。");
		let finish!: () => void;
		const done = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const slot = {
			cancellation: new AbortController(),
			cancelled: false,
			spawned: false,
			pid: null as number | null,
			input,
			done,
			finish: () => {
				this.pending.delete(input.taskId);
				finish();
			},
		};
		this.pending.set(input.taskId, slot);
		let binding: CodexChatOwner | undefined;
		try {
			if (this.options.workspaceId)
				binding = await acquireCodexChatOwner(this.options.workspaceId, input, this.options.environment);
			return await this.open(input, slot, binding);
		} catch (error) {
			if (!slot.spawned) {
				try {
					await binding?.close();
				} finally {
					slot.finish();
				}
			}
			throw error;
		}
	}
	private async open(
		input: AcpTaskConnectionStartInput,
		slot: {
			cancellation: AbortController;
			cancelled: boolean;
			pid: number | null;
			finish: () => void;
			spawned?: boolean;
		},
		binding?: CodexChatOwner,
	) {
		if (isPriorAgentConversationResumptionRequested(input) && !input.observedAgentNativeSessionId)
			throw new Error("原生恢复必须有确切会话 ID，未按目录猜测或创建空会话。");
		await input.revalidateExistingMainSessionHandoverTargetBeforeLaunch?.();
		await input.beforeAgentProcessLaunch?.();
		if (slot.cancelled || input.isRuntimeSessionIncarnationCurrent?.() === false)
			throw new Error("原生启动代际已失效。");
		// 临时目录只持有本代 Unix socket；交接证据由比较宿主另行持久保存。
		const socketDirectory = await mkdtemp(binding ? "/tmp/kanban-codex-chat-" : "/tmp/kanban-codex-comparison-");
		const socketPath = join(socketDirectory, "s");
		const child = spawn(
			binding?.binary ?? this.options.binary,
			[...(binding?.args ?? []), "app-server", "--listen", `unix://${socketPath}`],
			{
				cwd: input.cwd,
				env: binding?.environment ?? { ...this.options.environment, ...input.env },
				stdio: ["pipe", "pipe", "pipe"],
				detached: true,
			},
		) as ChildProcessByStdio<Writable, Readable, Readable>;
		slot.spawned = true;
		slot.pid = child.pid ?? null;
		child.stdout.resume();
		child.stderr.resume();
		let launchError: Error | null = null;
		child.once("error", (error) => {
			launchError = error;
		});
		let exited = false;
		const childClosed = new Promise<void>((accept) =>
			child.once("close", () => {
				exited = true;
				accept();
			}),
		);
		const cancellation = slot.cancellation;
		let release!: () => void;
		const released = new Promise<void>((accept) => {
			release = accept;
		});
		let acceptReady!: (record: NativeConnectionRecord) => void;
		let rejectReady!: (error: unknown) => void;
		const ready = new Promise<NativeConnectionRecord>((accept, reject) => {
			acceptReady = accept;
			rejectReady = reject;
		});
		let record: NativeConnectionRecord | undefined;
		// turn/start 的回包可能晚于 item/completed。只在确认回合归属后消费。
		const plans = new Map<string, Map<string, string>>();
		const partialPlans = new Map<string, string>();
		const streamed = new Set<string>();
		const fileChanges = new Map<string, string>();
		const nativeRequests = new Map<string, { key: string; settle(written: boolean): void }>();
		const decisionKey = (id: string | number, p: Record<string, unknown>) =>
			JSON.stringify([binding?.state.generation, record?.sessionId, p.turnId, String(id)]);
		let recovery: ReturnType<typeof createNativeChatRecovery> | undefined;
		const finishTurn = (current: NativeConnectionRecord, turn: Record<string, unknown>) => {
			const active = current.active;
			if (!active || typeof turn.id !== "string" || (active.id && active.id !== turn.id)) return;
			if (!active.confirmed) {
				active.early.set(turn.id, turn);
				return;
			}
			for (const [id, request] of nativeRequests) {
				request.settle(false);
				this.handlers.onNativeRequestExpired?.(input.taskId, id);
			}
			nativeRequests.clear();
			active.measurement?.finish(active.interactionError ? "failed" : turn.status);
			current.active = null;
			if (active.interactionError) return active.reject(active.interactionError);
			if (turn.status === "completed" || turn.status === "interrupted") {
				const stopReason = turn.status === "interrupted" ? ("cancelled" as const) : ("end_turn" as const);
				const items = plans.get(turn.id);
				if (
					binding?.state.mode === "plan" &&
					turn.status === "completed" &&
					items?.size === 1 &&
					!active.cancelRequested &&
					recovery
				) {
					const [item, text] = [...items][0];
					if (partialPlans.size) this.handlers.onNativePlanPreview?.(input.taskId, item, text, true);
					recovery.propose(turn.id, item, text);
					void binding.save().then(() => active.resolve({ stopReason }), active.reject);
				} else {
					for (const [item, text] of items ?? [])
						if (partialPlans.has(item) && this.handlers.onNativePlanPreview)
							this.handlers.onNativePlanPreview(input.taskId, item, text, true);
						else
							this.deliver(input, {
								sessionId: current.sessionId,
								update: {
									sessionUpdate: "agent_message_chunk",
									messageId: item,
									content: { type: "text", text },
								},
							});
					active.resolve({ stopReason });
				}
			} else active.reject(new Error("原生回合失败，未自动重发。"));
		};

		const lifecycle = (async () => {
			try {
				if (binding) {
					binding.state.childPid = child.pid ?? null;
					await binding.save();
				}
				const deadline = Date.now() + 10_000;
				while (!(await stat(socketPath).catch(() => null))) {
					if (slot.cancelled) throw new Error("原生启动已停止。");
					if (launchError) throw launchError;
					if (exited || Date.now() > deadline) throw new Error("本代原生 App Server 未就绪。");
					await delay(25);
				}
				await withRunningCodexAppServerControlSocketConnection(
					async (rawPort) => {
						const port: CodexAppServerRequestPort = {
							request: async (method, parameters) => {
								this.options.onProtocolEvent?.({ direction: "request", method, parameters });
								return await rawPort.request(method, parameters);
							},
						};
						if (slot.cancelled) throw new Error("原生启动已停止。");
						await binding?.verify(port);
						if (slot.cancelled) throw new Error("原生启动已停止。");
						const settings = {
							cwd: input.cwd,
							model: binding ? binding.state.model : input.modelId,
							...(binding
								? {
										approvalsReviewer: "user",
										modelProvider: "openai",
										...(binding.state.effort
											? { config: { model_reasoning_effort: binding.state.effort } }
											: {}),
									}
								: {}),
							approvalPolicy: input.permissionMode === "bypass_all_permission_prompts" ? "never" : "on-request",
							sandbox:
								input.permissionMode === "bypass_all_permission_prompts" ? "danger-full-access" : "read-only",
						};
						const opened = openedThreadSchema.parse(
							await port.request(
								isPriorAgentConversationResumptionRequested(input)
									? "thread/resume"
									: input.taskConversationSessionContextForkSourceNativeSessionId
										? "thread/fork"
										: "thread/start",
								{
									...settings,
									...(input.observedAgentNativeSessionId
										? { threadId: input.observedAgentNativeSessionId }
										: {}),
									...(input.taskConversationSessionContextForkSourceNativeSessionId
										? { threadId: input.taskConversationSessionContextForkSourceNativeSessionId }
										: {}),
								},
							),
						);
						if (
							input.observedAgentNativeSessionId &&
							isPriorAgentConversationResumptionRequested(input) &&
							opened.thread.id !== input.observedAgentNativeSessionId
						)
							throw new Error("恢复返回了其他原生线程。");
						if ((await realpath(opened.thread.cwd)) !== (await realpath(input.cwd)))
							throw new Error("原生会话目录不匹配。");
						if (input.taskConversationSessionContextForkSourceNativeSessionId === opened.thread.id)
							throw new Error("原生 fork 未创建独立分支。");
						await binding?.bind(opened);
						let mode: "plan" | "default" | null = binding
							? binding.state.mode
							: isPriorAgentConversationResumptionRequested(input)
								? null
								: input.startInPlanMode
									? "plan"
									: "default";
						record = {
							taskId: input.taskId,
							agentId: "codex",
							sessionId: opened.thread.id,
							transcriptPath: opened.thread.path ?? null,
							pid: child.pid ?? null,
							child,
							port,
							cancellation,
							finished: lifecycle,
							release,
							disposed: false,
							active: null,
							prompt: async (blocks, evidence) => {
								const owner = record;
								if (
									!owner ||
									owner.active ||
									owner.disposed ||
									this.records.get(input.taskId) !== owner ||
									input.isRuntimeSessionIncarnationCurrent?.() === false
								)
									throw new Error("原生会话正在执行或已关闭。");
								const nativeInput = blocks.map(toNativeUserInput);
								const clientId = randomUUID();
								const previousReceipt = binding?.state.input;
								const previousPlan = binding?.state.proposal;
								if (binding) {
									await binding.verify(port);
									evidence?.assertCurrent();
									if (binding.state.input && !binding.state.input.turn)
										throw new Error("上次消息未确认送达，请先核查原生记录。");
									recovery?.assertProposal(evidence?.approvedPlanVersion);
									recovery?.expire();
									binding.state.proposal = undefined;
									if (previousReceipt?.turn) binding.state.lastConfirmedTurnId = previousReceipt.turn;
									binding.state.input = {
										event: evidence?.eventId ?? clientId,
										clientId,
										approvedPlanVersion: evidence?.approvedPlanVersion,
									};
									try {
										await binding.save();
										binding.assertCurrent();
										evidence?.assertCurrent();
										if (owner.active || owner.disposed || this.records.get(input.taskId) !== owner)
											throw new Error("投递已过期。");
									} catch (error) {
										binding.state.proposal = previousPlan;
										binding.state.input = previousReceipt;
										await binding.save();
										throw error;
									}
								}
								// 只有确认后新发的真人指令才可开启执行。旧队列即使晚到，也继续按 Plan 处理。
								const humanQueuedAt = evidence?.humanQueuedAt;
								const confirmedAt = binding?.state.executionConfirmedAt;
								const keepPlanning =
									!evidence?.approvedPlanVersion &&
									((humanQueuedAt !== undefined &&
										confirmedAt !== undefined &&
										humanQueuedAt <= confirmedAt) ||
										(binding?.state.awaitingHumanExecution &&
											evidence?.queued &&
											(humanQueuedAt === undefined || confirmedAt === undefined)));
								const turnMode = keepPlanning ? "plan" : mode;
								return await new Promise<AcpPromptResponse>((accept, reject) => {
									const active: NativeActiveTurn = {
										confirmed: false,
										measurement: performanceWindowsEnabled() ? measureCodexTurn() : undefined,
										early: new Map(),
										id: null,
										cancelRequested: false,
										resolve: accept,
										reject,
									};
									plans.clear();
									partialPlans.clear();
									streamed.clear();
									fileChanges.clear();
									owner.active = active;
									void port
										.request("turn/start", {
											threadId: owner.sessionId,
											input: nativeInput,
											...(binding ? { clientUserMessageId: clientId } : {}),
											...(turnMode
												? {
														collaborationMode: {
															mode: turnMode,
															settings: {
																model: opened.model,
																reasoning_effort: binding?.state.effort ?? null,
																developer_instructions: null,
															},
														},
													}
												: {}),
										})
										.then(async (response) => {
											const { turn } = z
												.object({
													turn: z.object({
														id: z.string().min(1),
														items: z
															.array(
																z.object({
																	type: z.string(),
																	id: z.string(),
																	clientId: z.unknown().optional(),
																}),
															)
															.catch([]),
													}),
												})
												.parse(response);
											const turnId = turn.id;
											active.id = turnId;
											if (owner.active === active) active.measurement?.accepted(turnId);
											if (binding?.state.input?.clientId === clientId) {
												if (turnMode === "default") binding.state.awaitingHumanExecution = false;
												binding.state.input.turn = turnId;
												binding.state.lastConfirmedTurnId = turnId;
												await binding.save();
											}
											if (owner.active !== active) return;
											active.confirmed = true;
											// 早期版本的 turn/start 回包可能只有回合 ID。只把唯一且属于本次请求的原生输入传给回执。
											const inputs = turn.items.filter((item) => item.type === "userMessage");
											const item = inputs.length === 1 ? inputs[0] : null;
											if (item?.clientId === clientId && typeof item.id === "string" && item.id)
												evidence?.accepted(item.id);
											else evidence?.accepted();
											const completion = active.early.get(turnId);
											if (completion) {
												finishTurn(owner, completion);
												return;
											}
											if (active.cancelRequested) await owner.cancel();
										})
										.catch(async (error: unknown) => {
											if (
												binding &&
												error instanceof CodexAppServerControlSocketRequestError &&
												error.outcome === "native_error" &&
												binding.state.input?.clientId === clientId
											) {
												binding.state.proposal = previousPlan;
												binding.state.input = previousReceipt;
												await binding.save().catch(() => binding.invalidate());
											}
											if (owner.active === active) {
												owner.active = null;
												reject(error);
											}
										});
								});
							},
							cancel: async () => {
								if (!record?.active) return;
								record.active.cancelRequested = true;
								if (record.active.id)
									await port.request("turn/interrupt", {
										threadId: record.sessionId,
										turnId: record.active.id,
									});
							},
							setSessionMode: async (requestedMode) => {
								if (requestedMode !== "plan" && requestedMode !== "default") throw new Error("未知原生模式。");
								if (binding) {
									const readSettings = async () => {
										const settings = idleSettingsSchema.parse(
											await port.request("thread/resume", {
												threadId: opened.thread.id,
												excludeTurns: true,
											}),
										);
										binding.assertCurrent();
										if (
											settings.thread.id !== opened.thread.id ||
											settings.thread.cwd !== opened.thread.cwd ||
											settings.model !== opened.model ||
											record?.active ||
											record?.disposed
										)
											throw new Error("当前原生线程或配置已变化。");
										return settings;
									};
									const before = await readSettings();
									try {
										if (before.collaborationMode?.mode !== requestedMode) {
											await port.request("thread/settings/update", {
												threadId: opened.thread.id,
												collaborationMode: {
													mode: requestedMode,
													settings: {
														model: before.model,
														reasoning_effort: before.reasoningEffort,
														developer_instructions: null,
													},
												},
											});
											const confirmed = await readSettings();
											if (
												confirmed.collaborationMode?.mode !== requestedMode ||
												confirmed.reasoningEffort !== before.reasoningEffort
											)
												throw new Error("原生模式未确认，请重新核对。");
										}
										const previous = binding.state.mode;
										const previousTime = binding.state.executionConfirmedAt;
										const previousAwaiting = binding.state.awaitingHumanExecution;
										binding.state.executionConfirmedAt = requestedMode === "default" ? Date.now() : undefined;
										binding.state.awaitingHumanExecution = requestedMode === "default";
										binding.state.mode = requestedMode;
										try {
											await binding.save();
											binding.assertCurrent();
										} catch (error) {
											binding.state.mode = previous;
											binding.state.executionConfirmedAt = previousTime;
											binding.state.awaitingHumanExecution = previousAwaiting;
											throw error;
										}
									} catch (error) {
										// 写出以后未经确认的连接不能继续发消息。按原绑定重开前必须先等旧进程真正退出。
										binding.invalidate();
										release();
										throw error;
									}
								}
								mode = requestedMode;
								if (binding) this.handlers.onNativeMode?.(input.taskId, requestedMode);
							},
							close: () => {
								if (this.records.get(input.taskId) === record) this.disposeTaskConnection(input.taskId);
							},
						};
						if (binding) {
							const current = record;
							recovery = createNativeChatRecovery(binding, port, this.handlers, record, () => {
								binding.assertCurrent();
								if (current.disposed || current.active || this.records.get(input.taskId) !== current)
									throw new Error("原生线程非空闲或已失效。");
							});
							record.notifyReadyForInput = recovery.offer;
							record.hasPendingPlanExecution = () => binding.state.proposal?.approved === true;
							record.assertCanSubmit = recovery.beforeSubmit;
						}
						// 在连接对外可用之前读完只读记录，防止续接收尾覆盖已到达的新回合。
						const questions =
							this.options.workspaceId &&
							binding &&
							input.taskCreatedAt != null &&
							isPriorAgentConversationResumptionRequested(input)
								? await readCodexQuestionHistory(this.options.workspaceId, input.taskCreatedAt, {
										taskId: input.taskId,
										sessionTransport: "codex_app_server_subprocess",
										codexConversationStorageHomeDirectoryPath: binding.environment.CODEX_HOME,
										agentNativeConversationSessionIdentity: {
											sourceAgentId: "codex",
											nativeSessionId: record.sessionId,
											transcriptPath: record.transcriptPath ?? null,
											observedAt: Date.now(),
										},
									})
								: [];
						if (slot.cancelled || input.isRuntimeSessionIncarnationCurrent?.() === false)
							throw new Error("原生启动已停止。");
						this.records.set(input.taskId, record);
						if (
							isPriorAgentConversationResumptionRequested(input) ||
							input.taskConversationSessionContextForkSourceNativeSessionId
						) {
							this.replaying.add(input.taskId);
							try {
								const turns = await readCodexConversationTurns(port, record.sessionId);
								if (binding) {
									if (turns.some((t) => t.status === "inProgress"))
										throw new Error("原生线程仍在运行，无法接管。");
									// 用候选值核验，不提前改动绑定。否则即使恢复失败，close 也会将错误回执写回。
									const matchingTurn = (clientId: string) => {
										const matches = turns.filter((turn) =>
											turn.items.some((item) => item.type === "userMessage" && item.clientId === clientId),
										);
										if (matches.length > 1) throw new Error("原生消息归属不唯一，已阻止继续写入。");
										return matches[0]?.id;
									};
									const receipt = binding.state.input;
									const confirmed = receipt && matchingTurn(receipt.clientId);
									const abandoned = binding.state.abandoned?.map((previous) => {
										const matched = matchingTurn(previous.clientId);
										if (previous.turn && matched && matched !== previous.turn)
											throw new Error("原生回合边界已变化，已阻止继续写入。");
										return { ...previous, turn: previous.turn ?? matched };
									});
									const incoming = input.transportSwitchSource;
									if (
										incoming &&
										((receipt && !receipt.turn) ||
											(binding.state.lastConfirmedTurnId &&
												!turns.some((t) => t.id === binding.state.lastConfirmedTurnId)))
									)
										throw new Error("无法确认旧通道的最后回合。");
									const boundary =
										incoming?.lastTurnId ?? receipt?.turn ?? confirmed ?? binding.state.lastConfirmedTurnId;
									const lastTurn = turns.at(-1)?.id;
									if (
										(receipt?.turn && confirmed && receipt.turn !== confirmed) ||
										(lastTurn !== boundary &&
											!abandoned?.some((entry) => entry.turn && entry.turn === lastTurn))
									)
										throw new Error("原生回合边界已变化，已阻止继续写入。");
									binding.assertCurrent();
									if (incoming) {
										binding.state.lastConfirmedTurnId = incoming.lastTurnId;
										delete binding.state.input;
									}
									if (abandoned?.length) binding.state.abandoned = abandoned;
									if (!incoming && receipt && confirmed) {
										receipt.turn = confirmed;
										binding.state.lastConfirmedTurnId = confirmed;
									}
									if (incoming || abandoned?.length || confirmed) await binding.save();
									for (const previous of abandoned ?? [])
										this.handlers.onNativeReceiptAbandoned?.(input.taskId, previous.event, record.sessionId);
									if (receipt && confirmed)
										this.handlers.onNativeReceipt?.(input.taskId, receipt.event, record.sessionId);
								}
								const pendingPlan = await recovery?.restore(turns.at(-1));
								// 以原生回合为界，能定位到工具时紧随工具。没有回合证据的旧题独立放在历史开头。
								if (slot.cancelled || record.disposed || input.isRuntimeSessionIncarnationCurrent?.() === false)
									throw new Error("原生启动已停止。");
								const turnIds = new Set(turns.map((t) => t.id));
								const byTurn = new Map<string | undefined, typeof questions>();
								for (const q of questions) {
									const candidate = q.meta?.userDecision?.nativeTurnId;
									const id = candidate && turnIds.has(candidate) ? candidate : undefined;
									const group = byTurn.get(id);
									if (group) group.push(q);
									else byTurn.set(id, [q]);
								}
								const replay = (question: (typeof questions)[number]) =>
									this.handlers.onNativeQuestionReplay?.(input.taskId, question);
								for (const q of byTurn.get(undefined) ?? []) replay(q);
								for (const turn of turns) {
									const remaining = new Set(byTurn.get(turn.id));
									for (const item of turn.items) {
										if (item.type === "plan" && turn === turns.at(-1) && item.id === pendingPlan) continue;
										if (
											(item.type === "agentMessage" || item.type === "plan") &&
											typeof item.text === "string"
										)
											this.deliver(input, {
												sessionId: record.sessionId,
												update: {
													sessionUpdate: "agent_message_chunk",
													messageId: item.id,
													content: { type: "text", text: item.text },
												},
											});
										else
											for (const notification of projectCodexNativeNotification(
												record.sessionId,
												"item/completed",
												{ threadId: record.sessionId, item },
											))
												this.deliver(input, notification);
										for (const question of remaining)
											if (question.meta?.userDecision?.nativeItemId === item.id) {
												replay(question);
												remaining.delete(question);
											}
									}
									for (const question of remaining) replay(question);
								}
							} finally {
								this.replaying.delete(input.taskId);
							}
						}
						if (slot.cancelled || input.isRuntimeSessionIncarnationCurrent?.() === false)
							throw new Error("原生启动已被替换。");
						if (binding) this.handlers.onNativeMode?.(input.taskId, binding.state.mode);
						acceptReady(record);
						await released;
					},
					{
						socketPath,
						clientName: binding ? "kanban_native_chat" : "kanban_codex_protocol_comparison",
						mayReplyToServerRequest: binding
							? (id, parameters) => {
									try {
										binding.assertCurrent();
									} catch {
										return false;
									}
									return (
										!!record &&
										!record.disposed &&
										!!record.active &&
										!record.active.cancelRequested &&
										nativeRequests.get(String(id))?.key === decisionKey(id, parameters) &&
										binding.state.decisions?.[decisionKey(id, parameters)] === "writing"
									);
								}
							: undefined,
						onServerReplyFailed: (id, p, error) => {
							const request = nativeRequests.get(String(id));
							if (!request || request.key !== decisionKey(id, p)) return;
							request.settle(false);
							// 已撤销或上一轮的请求不能干扰新回合。仍在等答的请求一旦失去可靠写入路径，
							// 必须结束这一代宿主，避免假装已授权，或重放可能已经发出的答复。
							if (!binding || !record?.active || record.disposed || record.active.cancelRequested) return;
							if (error instanceof CodexNativeInteractionError) {
								// 协议能力不支持时尚未展示审批，也未尝试回写授权。只中断本轮。
								const active = record.active;
								active.interactionError = error;
								void record.cancel().catch(() => {
									if (record?.active !== active) return;
									active.reject(error);
									release();
								});
								return;
							}
							binding.invalidate();
							record.active.reject(
								new CodexNativeInteractionError("原生交互答复写入未确认，已关闭连接，请核验后恢复。"),
							);
							release();
						},
						onServerReplyWritten: (id, p) => {
							const key = decisionKey(id, p);
							if (binding?.state.decisions?.[key] === "writing") {
								const request = nativeRequests.get(String(id));
								if (request?.key === key) request.settle(true);
								binding.state.decisions[key] = "written";
								void binding.save().catch(() => binding.invalidate());
							}
						},
						requestTimeoutMs: 15_000,
						signal: cancellation.signal,
						onNotification: (method, parameters) => {
							this.options.onProtocolEvent?.({ direction: "notification", method, parameters });
							if (binding && record && method === "account/updated") binding.invalidate();
							if (
								method === "serverRequest/resolved" &&
								record &&
								parameters.threadId === record.sessionId &&
								!record.disposed
							) {
								const request = nativeRequests.get(String(parameters.requestId));
								request?.settle(false);
								const key = request?.key;
								nativeRequests.delete(String(parameters.requestId));
								if (key && binding?.state.decisions) {
									if (binding.state.decisions[key]) {
										binding.state.decisions[key] = "resolved";
										void binding.save().catch(() => binding.invalidate());
									}
								}
								this.handlers.onNativeRequestExpired?.(input.taskId, String(parameters.requestId));
							}
							if (
								!record ||
								record.disposed ||
								parameters.threadId !== record.sessionId ||
								input.isRuntimeSessionIncarnationCurrent?.() === false
							)
								return;
							if (binding && !record.active) return;
							record.active?.measurement?.observe(method, parameters);
							if (binding && record.active?.id && parameters.turnId && parameters.turnId !== record.active.id)
								return;
							if (
								(method === "item/agentMessage/delta" || method === "item/reasoning/summaryTextDelta") &&
								typeof parameters.itemId === "string" &&
								typeof parameters.delta === "string" &&
								parameters.delta
							)
								streamed.add(parameters.itemId);
							if (
								binding?.state.mode === "plan" &&
								method === "item/plan/delta" &&
								record.active?.id &&
								parameters.turnId === record.active.id &&
								typeof parameters.itemId === "string" &&
								typeof parameters.delta === "string"
							) {
								const text = (partialPlans.get(parameters.itemId) ?? "") + parameters.delta;
								partialPlans.set(parameters.itemId, text);
								this.handlers.onNativePlanPreview?.(input.taskId, parameters.itemId, parameters.delta, false);
								return;
							}
							if (binding && method === "item/started") {
								const item = readNativeProtocolRecord(parameters.item);
								if (item.type === "fileChange" && typeof item.id === "string") {
									const changes = describeCodexFileChanges(item.changes);
									if (changes) fileChanges.set(item.id, changes.text);
									else fileChanges.delete(item.id);
								}
							}
							if (binding && method === "item/completed") {
								const item = readNativeProtocolRecord(parameters.item);
								if (
									item.type === "plan" &&
									typeof parameters.turnId === "string" &&
									parameters.turnId &&
									typeof item.id === "string" &&
									item.id &&
									typeof item.text === "string" &&
									item.text.trim()
								) {
									const items = plans.get(parameters.turnId) ?? new Map<string, string>();
									items.set(item.id, item.text);
									plans.set(parameters.turnId, items);
									return;
								}
								if (
									typeof item.id === "string" &&
									typeof item.text === "string" &&
									(item.type === "plan" || (item.type === "agentMessage" && !streamed.has(item.id)))
								) {
									this.deliver(input, {
										sessionId: record.sessionId,
										update: {
											sessionUpdate: "agent_message_chunk",
											messageId: item.id,
											content: { type: "text", text: item.text },
										},
									});
								}
							}
							if (method === "turn/completed") {
								finishTurn(record, readNativeProtocolRecord(parameters.turn));
							} else {
								for (const notification of projectCodexNativeNotification(
									record.sessionId,
									method,
									parameters,
								)) {
									if (
										notification.update.sessionUpdate !== "user_message_chunk" &&
										!(
											method === "item/completed" &&
											notification.update.sessionUpdate === "agent_thought_chunk" &&
											streamed.has(notification.update.messageId ?? "")
										)
									)
										this.deliver(input, notification);
								}
							}
						},
						onServerRequest: async (method, parameters, requestId) => {
							this.options.onProtocolEvent?.({ direction: "server_request", method, parameters });
							if (
								!record ||
								record.disposed ||
								parameters.threadId !== record.sessionId ||
								input.isRuntimeSessionIncarnationCurrent?.() === false
							)
								throw new Error("原生请求归属失效。");
							if (binding) {
								const current = record;
								const turn = current.active;
								if (!turn || (turn.id && parameters.turnId && turn.id !== parameters.turnId))
									throw new Error("原生回合已失效。");
								const key = decisionKey(requestId, parameters);
								if (nativeRequests.has(String(requestId))) throw new Error("原生请求编号重复，未重放答复。");
								const replyWritten = new Promise<boolean>((settle) => {
									nativeRequests.set(String(requestId), { key, settle });
								});
								const fileItemId =
									method === "item/fileChange/requestApproval" && typeof parameters.itemId === "string"
										? parameters.itemId
										: undefined;
								const changes = fileItemId ? fileChanges.get(fileItemId) : undefined;
								return await handleNativeRequest({
									handlers: this.handlers,
									taskId: input.taskId,
									threadId: record.sessionId,
									method,
									parameters,
									requestId: String(requestId),
									replyWritten,
									fileChanges: changes,
									binding,
									port: record.port,
									assertCurrent: () => {
										binding.assertCurrent();
										if (
											nativeRequests.get(String(requestId))?.key !== key ||
											(fileItemId && changes !== fileChanges.get(fileItemId)) ||
											current.active !== turn ||
											current.disposed ||
											this.records.get(input.taskId) !== current ||
											turn.cancelRequested
										)
											throw new Error("原生请求已失效。");
									},
								});
							}
							if (
								method === "item/commandExecution/requestApproval" ||
								method === "item/fileChange/requestApproval"
							) {
								const response = await this.handlers.onPermissionRequest(input.taskId, {
									sessionId: record.sessionId,
									toolCall: {
										toolCallId: String(parameters.itemId),
										title: String(parameters.command ?? parameters.reason ?? "文件修改"),
									},
									options: [
										{ optionId: "accept", name: "允许本次", kind: "allow_once" },
										{ optionId: "decline", name: "拒绝", kind: "reject_once" },
									],
								});
								return {
									decision:
										response.outcome.outcome === "selected" && response.outcome.optionId === "accept"
											? "accept"
											: "decline",
								};
							}
							if (method === "item/tool/requestUserInput") {
								const answers: Record<string, { answers: string[] }> = {};
								for (const value of Array.isArray(parameters.questions) ? parameters.questions : []) {
									const question = readNativeProtocolRecord(value);
									const labels = (Array.isArray(question.options) ? question.options : []).map((option) =>
										String(readNativeProtocolRecord(option).label),
									);
									if (!labels.length || typeof question.id !== "string") continue;
									const answer = await this.handlers.onElicitationRequest(input.taskId, {
										sessionId: record.sessionId,
										mode: "form",
										message: String(question.question),
										requestedSchema: {
											type: "object",
											properties: { answer: { type: "string", enum: labels } },
											required: ["answer"],
										},
									});
									const content = answer.action === "accept" ? readNativeProtocolRecord(answer.content) : {};
									if (answer.action === "accept" && typeof content.answer === "string")
										answers[question.id] = { answers: [content.answer] };
								}
								return { answers };
							}
							throw new Error("未实现的原生交互请求，未自动批准。");
						},
						onConnectionClosed: () => {
							record?.active?.reject(new Error("原生连接断开，输入接受保持未知，未重发。"));
							release();
						},
					},
				);
			} catch (error) {
				rejectReady(error);
				record?.active?.reject(error instanceof Error ? error : new Error(String(error)));
			} finally {
				for (const request of nativeRequests.values()) request.settle(false);
				nativeRequests.clear();
				try {
					if (record && this.records.get(input.taskId) === record) this.records.delete(input.taskId);
					if (!exited && child.pid) {
						try {
							if (child.pid) process.kill(-child.pid, "SIGTERM");
						} catch {
							/* 进程组已退出。 */
						}
						const escalation = setTimeout(() => {
							try {
								if (child.pid) process.kill(-child.pid, "SIGKILL");
							} catch {
								/* 已退出。 */
							}
						}, 2_000);
						await childClosed;
						clearTimeout(escalation);
					}
					await rm(socketDirectory, { recursive: true, force: true });
				} finally {
					try {
						await binding?.close();
					} finally {
						slot.finish();
					}
				}
				if (record && input.isRuntimeSessionIncarnationCurrent?.() !== false)
					this.handlers.onConnectionClosed(input.taskId, {
						exitCode: child.exitCode,
						terminationSignal: child.signalCode,
						closeIntent: record.disposed ? "disposed_by_kanban" : "exited_on_its_own",
						stderrDiagnostics: "",
					});
			}
		})();
		void lifecycle.catch(() => {
			rejectReady(new Error("原生宿主退出未完成，已阻止接管。"));
		});
		return await ready;
	}
	private deliver(input: AcpTaskConnectionStartInput, notification: AcpSessionNotification) {
		if (input.isRuntimeSessionIncarnationCurrent?.() !== false)
			this.handlers.onSessionUpdate(input.taskId, notification);
	}
	disposeTaskConnection(taskId: string) {
		const slot = this.pending.get(taskId);
		if (slot) {
			slot.cancelled = true;
			slot.cancellation.abort();
		}
		const record = this.records.get(taskId);
		if (!record) return;
		record.disposed = true;
		this.records.delete(taskId);
		record.active?.reject(new Error("原生执行已停止，未重发在途输入。"));
		record.release();
		record.cancellation.abort();
	}
	async stopTaskConnectionAndConfirmExit(taskId: string) {
		const record = this.records.get(taskId);
		const slot = this.pending.get(taskId);
		this.disposeTaskConnection(taskId);
		await (record?.finished ?? slot?.done);
		return {
			rootPid: record?.pid ?? slot?.pid ?? null,
			rootProcessExitConfirmed: true,
			usedForcefulEscalation: record?.child.signalCode === "SIGKILL",
		};
	}
	disposeAllTaskConnections() {
		for (const taskId of this.pending.keys()) this.disposeTaskConnection(taskId);
	}
	getNativeRequestPort(taskId: string) {
		return this.records.get(taskId)?.port ?? null;
	}
}

function toNativeUserInput(block: AcpContentBlock) {
	if (block.type === "text") return { type: "text", text: block.text, text_elements: [] };
	if (block.type === "image") return { type: "image", url: `data:${block.mimeType};base64,${block.data}` };
	throw new Error(`原生对话暂不支持该输入类型：${block.type}。未丢弃内容或发送半条输入。`);
}
