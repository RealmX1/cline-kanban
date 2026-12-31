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
import { handleNativeRequest } from "./codex-native-chat-decisions";
import { acquireCodexChatOwner, type CodexChatOwner } from "./codex-native-chat-owner";
import { createNativeChatRecovery } from "./codex-native-chat-recovery";
import { projectCodexNativeNotification, readNativeProtocolRecord } from "./codex-native-conversation-event-projection";
import type {
	StructuredAgentConversationConnectionRuntime,
	StructuredAgentConversationTaskConnection,
} from "./structured-agent-conversation-connection-runtime";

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
		let proposedPlan: string | null = null;
		const streamed = new Set<string>();
		const nativeRequests = new Map<string, string>();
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
			for (const id of nativeRequests.keys()) this.handlers.onNativeRequestExpired?.(input.taskId, id);
			nativeRequests.clear();
			current.active = null;
			if (turn.status === "completed" || turn.status === "interrupted") {
				const stopReason = turn.status === "interrupted" ? ("cancelled" as const) : ("end_turn" as const);
				if (binding && proposedPlan && turn.status === "completed") {
					binding.state.proposedPlan = proposedPlan;
					void binding.save().then(() => active.resolve({ stopReason }), active.reject);
				} else active.resolve({ stopReason });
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
								const turnMode = binding?.state.awaitingHumanExecution && evidence?.queued ? "plan" : mode;
								if (binding) {
									await binding.verify(port);
									evidence?.assertCurrent();
									if (binding.state.input && !binding.state.input.turn)
										throw new Error("上次消息未确认送达，请先核查原生记录。");
									recovery?.expire();
									binding.state.proposedPlan = undefined;
									binding.state.input = { event: evidence?.eventId ?? clientId, clientId };
									try {
										await binding.save();
										binding.assertCurrent();
										evidence?.assertCurrent();
										if (owner.active || owner.disposed || this.records.get(input.taskId) !== owner)
											throw new Error("投递已过期。");
									} catch (error) {
										binding.state.input = previousReceipt;
										await binding.save();
										throw error;
									}
								}
								return await new Promise<AcpPromptResponse>((accept, reject) => {
									const active: NativeActiveTurn = {
										confirmed: false,
										early: new Map(),
										id: null,
										cancelRequested: false,
										resolve: accept,
										reject,
									};
									proposedPlan = null;
									streamed.clear();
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
											const turnId = z.object({ turn: z.object({ id: z.string().min(1) }) }).parse(response)
												.turn.id;
											active.id = turnId;
											if (binding?.state.input?.clientId === clientId) {
												if (!evidence?.queued) binding.state.awaitingHumanExecution = false;
												binding.state.input.turn = turnId;
												await binding.save();
											}
											if (owner.active !== active) return;
											active.confirmed = true;
											evidence?.accepted();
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
								mode = requestedMode;
								if (binding) {
									binding.state.mode = requestedMode;
									await binding.save();
									this.handlers.onNativeMode?.(input.taskId, requestedMode);
								}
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
							record.assertCanSubmit = recovery.beforeSubmit;
						}
						this.records.set(input.taskId, record);
						if (binding) this.handlers.onNativeMode?.(input.taskId, binding.state.mode);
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
									for (const previous of binding.state.abandoned ?? []) {
										const matches = turns.filter((turn) =>
											turn.items.some(
												(item) => item.type === "userMessage" && item.clientId === previous.clientId,
											),
										);
										if (matches.length === 1 && matches[0]) previous.turn = matches[0].id;
									}
									if (binding.state.abandoned?.length) await binding.save();
									const receipt = binding.state.input;
									if (receipt) {
										const matches = turns.filter((t) =>
											t.items.some(
												(item) => item.type === "userMessage" && item.clientId === receipt.clientId,
											),
										);
										if (!receipt.turn && matches.length === 1) {
											receipt.turn = matches[0]?.id;
											await binding.save();
										}
										if (
											receipt.turn &&
											turns.at(-1)?.id !== receipt.turn &&
											!binding.state.abandoned?.some(
												(entry) => entry.turn && entry.turn === turns.at(-1)?.id,
											)
										)
											throw new Error("原生回合边界已变化，已阻止继续写入。");
										if (receipt.turn && matches.length === 1 && matches[0]?.id === receipt.turn)
											this.handlers.onNativeReceipt?.(input.taskId, receipt.event, record.sessionId);
									}
								}
								for (const turn of turns)
									for (const item of turn.items) {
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
									}
							} finally {
								this.replaying.delete(input.taskId);
							}
						}
						if (slot.cancelled || input.isRuntimeSessionIncarnationCurrent?.() === false)
							throw new Error("原生启动已被替换。");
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
										nativeRequests.has(String(id)) &&
										binding.state.decisions?.[decisionKey(id, parameters)] === "writing"
									);
								}
							: undefined,
						onServerReplyWritten: (id, p) => {
							const key = decisionKey(id, p);
							if (binding?.state.decisions?.[key] === "writing") {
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
								const key = nativeRequests.get(String(parameters.requestId));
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
							if (binding && record.active?.id && parameters.turnId && parameters.turnId !== record.active.id)
								return;
							if (binding && method === "item/agentMessage/delta" && typeof parameters.itemId === "string")
								streamed.add(parameters.itemId);
							if (binding && method === "item/completed") {
								const item = readNativeProtocolRecord(parameters.item);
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
									if (item.type === "plan" && binding.state.mode === "plan") proposedPlan = item.id;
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
											notification.update.sessionUpdate === "agent_thought_chunk"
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
								nativeRequests.set(String(requestId), decisionKey(requestId, parameters));
								return await handleNativeRequest({
									handlers: this.handlers,
									taskId: input.taskId,
									threadId: record.sessionId,
									method,
									parameters,
									requestId: String(requestId),
									binding,
									port: record.port,
									assertCurrent: () => {
										binding.assertCurrent();
										if (
											!nativeRequests.has(String(requestId)) ||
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
