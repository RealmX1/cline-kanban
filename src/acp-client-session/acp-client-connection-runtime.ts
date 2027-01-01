// 拥有 ACP 子进程与协议连接：每个任务一个 agent 进程（与终端 agent 同构——杀掉一个任务就是
// 杀掉它自己的进程，pid 也就能如实喂给 summary 的存活度判定）。
//
// 这层只管「连接生命周期与协议调用」，不认识 Kanban 的看板状态；SessionUpdate 到 facet /
// 聊天消息的翻译在 acp-session-update-adapter.ts。

import { type ChildProcessByStdio, spawn } from "node:child_process";
import { once } from "node:events";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";
import treeKill from "tree-kill";
import type {
	RuntimeAgentId,
	RuntimePriorAgentConversationResumption,
	RuntimeTaskAgentPermissionMode,
	RuntimeTaskChatMessage,
} from "../core/api-contract";
import { isPriorAgentConversationResumptionRequested } from "../core/prior-agent-conversation-resumption";
import { scrubQuotaControlPlaneEnvironmentVariables } from "../core/quota-blind-environment-scrubbing";
import { isBinaryAvailableOnPath } from "../terminal/command-discovery";
import { type AcpAgentLaunchDefinition, requireAcpAgentLaunchDefinition } from "./acp-agent-launch-catalog";
import type { AcpUserDecisionResolution, NativeDecision } from "./acp-pending-user-decision-broker";
import {
	ACP_AGENT_METHODS,
	ACP_PROTOCOL_VERSION,
	type AcpClientConnection,
	type AcpContentBlock,
	type AcpCreateElicitationRequest,
	type AcpCreateElicitationResponse,
	type AcpInitializeResponse,
	type AcpPromptResponse,
	type AcpRequestPermissionRequest,
	type AcpRequestPermissionResponse,
	type AcpSessionId,
	type AcpSessionInfo,
	type AcpSessionNotification,
	buildKanbanAcpClientCapabilities,
	connectKanbanAcpClient,
	createAcpNdJsonStreamOverChildProcessStdio,
	isAcpAuthenticationRequiredError,
} from "./acp-protocol-boundary";
import { AntigravityAcpError, verifyAntigravityHandshake } from "./antigravity-acp-identity";
import { prepareAntigravitySession } from "./antigravity-acp-session";

// agent 进程写到 stderr 的诊断信息保留最近这么多字符，用于把启动失败的真实原因带回给用户。
const AGENT_STDERR_DIAGNOSTIC_BUFFER_CHARACTER_LIMIT = 8_000;

// session/list 返回的 `updatedAt` 是 ISO 8601 字符串（omp 的 #toSessionInfo 写的是
// `session.modified.toISOString()`）。解析不出来的一律当成「最旧」，好让格式变化只会让排序退化，
// 而不是让整个挑选逻辑抛异常。
function readAgentSessionUpdatedAtMs(session: { updatedAt?: unknown }): number {
	if (typeof session.updatedAt !== "string") {
		return Number.NEGATIVE_INFINITY;
	}
	const parsedMs = Date.parse(session.updatedAt);
	return Number.isNaN(parsedMs) ? Number.NEGATIVE_INFINITY : parsedMs;
}

export interface AcpTaskConnectionStartInput {
	// 由运行时在原生终端退出并核验归属后签发。浏览器和普通续跑不能提供该凭据。
	transportSwitchSource?: {
		nativeSessionId: string;
		transcriptPath: string;
		lastTurnId: string;
		account: string;
		mode: "plan" | "default";
		model: string;
		effort: string | null;
	};
	taskCreatedAt?: number;
	reasoningEffort?: string;
	assertWriteAllowed?: () => void;
	systemPromptArguments?: readonly string[];
	modelId?: string;
	taskId: string;
	runtimeSessionIncarnationId?: string;
	agentId: RuntimeAgentId;
	// 必须是绝对路径：ACP 的 session/new 要求绝对 cwd，omp 会直接拒收相对路径。
	cwd: string;
	permissionMode: RuntimeTaskAgentPermissionMode;
	startInPlanMode?: boolean;
	// 续跑既有对话而不是开新会话：用 session/list({cwd}) 找到该 worktree 下最近的一条 omp 会话，
	// 再 session/load 把它接上（omp 声明 loadSession: true 并实现了这两个方法）。
	// 找不到或加载失败一律**抛错**，绝不静默回落到 session/new：静默开一个空会话会让用户以为
	// 上下文接上了，而且这条新会话会顶掉「最近一条」，令之后切回 TUI 的 --continue 也接错。
	// 连接层只看字段是否存在；成因只在 session-manager / runtime-api 层决定附带效果。
	priorAgentConversationResumption?: RuntimePriorAgentConversationResumption;
	observedAgentNativeSessionId?: string;
	taskConversationSessionContextForkSourceNativeSessionId?: string;
	revalidateTaskConversationSessionMainContextForkSource?: () => Promise<void>;
	revalidateExistingMainSessionHandoverTargetBeforeLaunch?: () => Promise<void>;
	beforeAgentProcessLaunch?: () => Promise<void>;
	// 连接完成前任务可能已停止或重开；拒绝旧连接注册和迟到事件。
	isRuntimeSessionIncarnationCurrent?: () => boolean;
	env?: Record<string, string | undefined>;
}

// 连接是怎么没的：Kanban 主动拆的（stop / clear / 关服），还是 agent 进程自己退的。
// 这个区分是承重的：主动拆连接时的终态已经由发起方写定（interrupted，或 clear 后的全新空会话），
// 退出回调再写一次就会把它改写回「回合正常收束」，甚至把旧消息复活到刚重建的会话上。
export type AcpConnectionCloseIntent = "disposed_by_kanban" | "exited_on_its_own";

export interface AcpConnectionClosedDetail {
	// 正常退出给退出码；被信号杀死时 exitCode 为 null，信号名落在 terminationSignal 上。
	exitCode: number | null;
	terminationSignal: NodeJS.Signals | null;
	closeIntent: AcpConnectionCloseIntent;
	stderrDiagnostics: string;
}

export interface AcpConnectionRuntimeHandlers {
	onNativeQuestionReplay?: (taskId: string, message: RuntimeTaskChatMessage) => void;
	onNativeDecision?: (taskId: string, request: NativeDecision) => Promise<AcpUserDecisionResolution>;
	onNativePlanPreview?: (taskId: string, itemId: string, text: string, final: boolean) => void;
	onNativeMode?: (taskId: string, mode: "plan" | "default") => void;
	onNativeReceipt?: (taskId: string, eventId: string, sessionId: string) => void;
	onNativeReceiptAbandoned?: (taskId: string, eventId: string, sessionId: string) => void;
	onNativeRequestExpired?: (taskId: string, id: string) => void;

	// 已按 sessionId 反查到 taskId 的 session/update。
	onSessionUpdate(taskId: string, notification: AcpSessionNotification): void;
	onPermissionRequest(taskId: string, request: AcpRequestPermissionRequest): Promise<AcpRequestPermissionResponse>;
	onElicitationRequest(taskId: string, request: AcpCreateElicitationRequest): Promise<AcpCreateElicitationResponse>;
	// 子进程退出或连接断开。
	onConnectionClosed(taskId: string, detail: AcpConnectionClosedDetail): void;
}

export interface AcpTaskConnection {
	readonly taskId: string;
	readonly agentId: RuntimeAgentId;
	readonly sessionId: AcpSessionId;
	readonly pid: number | null;
	readonly transcriptPath?: string | null;
	notifyReadyForInput?(): void;
	hasPendingPlanExecution?(): boolean;
	assertCanSubmit?(approvedPlanVersion?: string, humanQueuedAt?: number, programmatic?: boolean): Promise<void>;
	readonly initializeResponse: AcpInitializeResponse;
	prompt(
		promptBlocks: AcpContentBlock[],
		evidence?: {
			approvedPlanVersion?: string;
			queued?: boolean;
			humanQueuedAt?: number;
			eventId: string;
			accepted: (nativeUserMessageId?: string) => void;
			assertCurrent: () => void;
		},
	): Promise<AcpPromptResponse>;
	cancel(): Promise<void>;
	setSessionMode(sessionModeId: string): Promise<void>;
	close(): void;
}

interface AcpTaskConnectionProcess {
	child: ChildProcessByStdio<Writable, Readable, Readable>;
	connection: AcpClientConnection;
}

export interface AcpStartingTaskSessionProcessOwnership {
	processId: number;
	runtimeSessionIncarnationId: string | null;
	nativeConversationSessionId: string | null;
}

interface AcpStartingTaskConnection extends AcpTaskConnectionProcess {
	runtimeSessionIncarnationId: string | null;
	requestedNativeConversationSessionId: string | null;
}

interface AcpTaskConnectionRecord extends AcpTaskConnection, AcpTaskConnectionProcess {
	// dispose 与子进程 exit 事件之间隔着一次事件循环，必须先记下意图，退出回调才认得出
	// 「这是我自己拆的」而不是「agent 崩了」。
	disposedByKanban: boolean;
}

export class AcpClientConnectionRuntime {
	private readonly connectionsByTaskId = new Map<string, AcpTaskConnectionRecord>();
	private readonly startingConnectionsByTaskId = new Map<string, AcpStartingTaskConnection>();
	// 原生 sessionId 可以被多个连接加载；事件与清理必须以来源连接为所有权边界。
	private readonly sessionIdByConnection = new Map<AcpClientConnection, string>();
	// 正在跑 session/load 的 task。协议层分不出「历史重播」与「agent 此刻在产出」——两者都是
	// agent_message_chunk / tool_call，唯一的区分事实就是「我们正处在 session/load 之中」。
	// session/load 的 await 期间同步到达的每一条 update 都落在这个窗口里（omp 在返回响应前
	// 就把历史推完），于是 add/delete 这对括号足以覆盖整段重播。
	private readonly replayingHistoryTaskIds = new Set<string>();

	constructor(
		private readonly handlers: AcpConnectionRuntimeHandlers,
		private readonly resolveLaunchDefinition: (
			agentId: RuntimeAgentId,
		) => AcpAgentLaunchDefinition = requireAcpAgentLaunchDefinition,
		private readonly workspaceId?: string,
	) {}

	getConnection(taskId: string): AcpTaskConnection | null {
		return this.connectionsByTaskId.get(taskId) ?? null;
	}

	getStartingTaskSessionProcessOwnership(taskId: string): AcpStartingTaskSessionProcessOwnership | null {
		const startingConnection = this.startingConnectionsByTaskId.get(taskId);
		if (!startingConnection) return null;
		const { child, connection, runtimeSessionIncarnationId, requestedNativeConversationSessionId } =
			startingConnection;
		if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return null;
		return {
			processId: child.pid,
			runtimeSessionIncarnationId,
			nativeConversationSessionId:
				this.sessionIdByConnection.get(connection) ?? requestedNativeConversationSessionId,
		};
	}

	// 该 task 此刻是否正在重播 session/load 的历史。会话服务据此挂重播守卫
	// （见 AcpSessionUpdateContext.isReplayingPersistedConversationHistory）。
	isReplayingPersistedConversationHistory(taskId: string): boolean {
		return this.replayingHistoryTaskIds.has(taskId);
	}

	async startTaskConnection(input: AcpTaskConnectionStartInput): Promise<AcpTaskConnection> {
		const existing = this.connectionsByTaskId.get(input.taskId);
		if (existing) {
			return existing;
		}

		const launchDefinition = this.resolveLaunchDefinition(input.agentId);
		const spawnCommand = launchDefinition.buildSpawnCommand({ permissionMode: input.permissionMode });
		const environment = scrubQuotaControlPlaneEnvironmentVariables({
			...process.env,
			...input.env,
			...spawnCommand.env,
		});
		const antigravity =
			input.agentId === "antigravity"
				? await prepareAntigravitySession(input, this.workspaceId, environment, this.handlers)
				: null;
		if (antigravity) spawnCommand.binary = antigravity.binary;
		if (!isBinaryAvailableOnPath(spawnCommand.binary)) {
			throw new Error(
				`"${spawnCommand.binary}" was not found on PATH, so the ${input.agentId} ACP session cannot start. ` +
					`Install it and restart Kanban so the new PATH entry is inherited.`,
			);
		}

		await input.revalidateExistingMainSessionHandoverTargetBeforeLaunch?.();
		await input.beforeAgentProcessLaunch?.();
		if (input.isRuntimeSessionIncarnationCurrent?.() === false)
			throw new Error("启动已被停止或替换，未创建 ACP 子进程。");
		const establishedDuringLaunchChecks = this.connectionsByTaskId.get(input.taskId);
		if (establishedDuringLaunchChecks) return establishedDuringLaunchChecks;
		this.disposeStartingTaskConnection(input.taskId);
		let child: ChildProcessByStdio<Writable, Readable, Readable>;
		try {
			if (antigravity) {
				spawnCommand.args.push(...(await antigravity.prepareSpawn()));
				if (
					input.isRuntimeSessionIncarnationCurrent?.() === false ||
					this.connectionsByTaskId.has(input.taskId) ||
					this.startingConnectionsByTaskId.has(input.taskId)
				)
					throw new AntigravityAcpError("Antigravity 启动已停止或被替换。");
				input.assertWriteAllowed?.();
			}
			child = spawn(spawnCommand.binary, [...spawnCommand.args, ...(input.systemPromptArguments ?? [])], {
				cwd: input.cwd,
				// Quota-Blind 防线 L2：严禁向 ACP Working Agent 子进程透传配额控制面环境变量。
				env: environment,
				stdio: ["pipe", "pipe", "pipe"],
				// 独立进程组（POSIX）：agent 自己还会派生子进程（工具执行、语言服务器…），只对直接 child
				// 发信号会把这些后代留成孤儿。有了独立 pgid 就能像 PTY 侧一样 `process.kill(-pid, …)` 覆盖整棵树。
				// 之所以安全：stdio 是 pipe 而非 inherit，故脱离进程组不改变本进程的终端信号语义；Kanban 退出时
				// 由 disposeAllTaskConnections 显式拆连接，不依赖信号沿进程组传播。Windows 上 detached 语义不同
				// （新建控制台），且该平台的树杀由 tree-kill 负责，故不开。
				detached: process.platform !== "win32",
			}) as ChildProcessByStdio<Writable, Readable, Readable>;
			if (antigravity) child.once("close", () => void antigravity.disposeSettings().catch(() => undefined));
		} catch (error) {
			await antigravity?.disposeSettings();
			throw error;
		}

		// stdout 是 JSON-RPC 通道，诊断信息只可能出现在 stderr；留一段环形缓冲，
		// 好在握手失败时把 agent 自己的报错原文带回给用户，而不是只报一句 "connection closed"。
		let stderrDiagnostics = "";
		child.stderr.setEncoding("utf8");
		const appendDiagnostic = (chunk: string) => {
			if (antigravity) return;
			stderrDiagnostics = (stderrDiagnostics + chunk).slice(-AGENT_STDERR_DIAGNOSTIC_BUFFER_CHARACTER_LIMIT);
		};
		child.stderr.on("data", appendDiagnostic);
		// spawn 成功后发送信号也可能失败。保留诊断，连接的实际退出仍由 exit 处理。
		child.on("error", (error) => {
			if (child.pid !== undefined) appendDiagnostic(`\n${error.message}\n`);
		});

		const connection = connectKanbanAcpClient(createAcpNdJsonStreamOverChildProcessStdio(child), {
			handleSessionUpdate: (notification) => {
				if (input.isRuntimeSessionIncarnationCurrent?.() === false) return;
				if (this.sessionIdByConnection.get(connection) !== notification.sessionId) {
					// session/new 的响应还没回来就先到的通知（omp 对此有 50ms 的 bootstrap 竞态保护），
					// 或者会话已经关闭。丢弃比崩掉整条连接好。
					return;
				}
				if (
					antigravity &&
					!this.replayingHistoryTaskIds.has(input.taskId) &&
					!antigravity.acceptUpdate(notification)
				)
					return;
				this.handlers.onSessionUpdate(input.taskId, notification);
			},
			handlePermissionRequest: async (request) => {
				if (input.isRuntimeSessionIncarnationCurrent?.() === false) return { outcome: { outcome: "cancelled" } };
				if (this.sessionIdByConnection.get(connection) !== request.sessionId) {
					return { outcome: { outcome: "cancelled" } };
				}
				if (antigravity) return await antigravity.permission(request);
				return await this.handlers.onPermissionRequest(input.taskId, request);
			},
			handleElicitationRequest: async (request) => {
				if (antigravity || input.isRuntimeSessionIncarnationCurrent?.() === false) return { action: "cancel" };
				// elicitation 可在会话创建前到达，始终归属于发起这条连接的任务。
				return await this.handlers.onElicitationRequest(input.taskId, request);
			},
		});
		const startingConnection = {
			child,
			connection,
			runtimeSessionIncarnationId: input.runtimeSessionIncarnationId ?? null,
			requestedNativeConversationSessionId: isPriorAgentConversationResumptionRequested(input)
				? (input.observedAgentNativeSessionId ?? null)
				: null,
		};
		this.startingConnectionsByTaskId.set(input.taskId, startingConnection);
		if (antigravity) child.once("exit", antigravity.close);
		const startupTimeout = antigravity
			? setTimeout(() => {
					if (this.startingConnectionsByTaskId.get(input.taskId) === startingConnection)
						this.disposeStartingTaskConnection(input.taskId);
				}, 45000)
			: null;
		try {
			// PATH 预检后仍可能启动失败。once 同时监听 error，让失败走下面的清理和报错路径。
			await once(child, "spawn");
			await antigravity?.acquire(child.pid, () => {
				if (child.exitCode === null && child.signalCode === null) {
					stderrDiagnostics = "Antigravity 运行模式、模型或思考强度与已核验设置不符，已停止本次进程。";
					terminateAcpChildProcessTree(child, { force: true });
				}
			});
			const initializeResponse = await connection.agent.request(ACP_AGENT_METHODS.initialize, {
				protocolVersion: ACP_PROTOCOL_VERSION,
				clientCapabilities: buildKanbanAcpClientCapabilities(),
			});
			if (antigravity) verifyAntigravityHandshake(initializeResponse, antigravity.version);
			const newSessionResponse = await this.openAgentSession(connection, {
				cwd: input.cwd,
				initializeResponse,
				observedAgentNativeSessionId: input.observedAgentNativeSessionId,
				taskConversationSessionContextForkSourceNativeSessionId:
					input.taskConversationSessionContextForkSourceNativeSessionId,
				revalidateTaskConversationSessionMainContextForkSource:
					input.revalidateTaskConversationSessionMainContextForkSource,
				revalidateExistingMainSessionHandoverTargetBeforeLaunch:
					input.revalidateExistingMainSessionHandoverTargetBeforeLaunch,
				agentId: input.agentId,
				resumesPriorAgentConversation: isPriorAgentConversationResumptionRequested(input),
				taskId: input.taskId,
			});

			const record: AcpTaskConnectionRecord = {
				taskId: input.taskId,
				agentId: input.agentId,
				sessionId: newSessionResponse.sessionId,
				pid: typeof child.pid === "number" ? child.pid : null,
				initializeResponse,
				child,
				connection,
				prompt: async (promptBlocks) =>
					await connection.agent.request(ACP_AGENT_METHODS.session_prompt, {
						sessionId: newSessionResponse.sessionId,
						prompt: promptBlocks,
					}),
				cancel: async () => {
					await connection.agent.notify(ACP_AGENT_METHODS.session_cancel, {
						sessionId: newSessionResponse.sessionId,
					});
				},
				setSessionMode: async (sessionModeId) => {
					await connection.agent.request(ACP_AGENT_METHODS.session_set_mode, {
						sessionId: newSessionResponse.sessionId,
						modeId: sessionModeId,
					});
				},
				close: () => {
					if (this.connectionsByTaskId.get(input.taskId) === record) {
						this.disposeTaskConnection(input.taskId);
					} else {
						this.sessionIdByConnection.delete(connection);
						connection.close();
						terminateAcpChildProcessTree(child, { force: false });
					}
				},
				disposedByKanban: false,
			};

			if (antigravity) {
				Object.assign(record, await antigravity.bind(connection, newSessionResponse));
			} else if (input.modelId) {
				// fork/load 会重建来源模型；在首条 prompt 前显式应用本次模型，并由原生服务持久化。
				await connection.agent.request(ACP_AGENT_METHODS.session_set_config_option, {
					sessionId: newSessionResponse.sessionId,
					configId: "model",
					value: input.modelId,
				});
			}

			if (!antigravity && input.startInPlanMode && launchDefinition.planModeSessionModeId) {
				// plan 起步与权限档正交：这里只切开局的 session mode，权限档已经由启动旗标独立表达。
				// 切换失败一律让启动失败，绝不静默降级：用户勾了「先只读规划」却按默认 act 模式收到首个
				// prompt 的话，agent 立刻就能改文件——那是权限语义被悄悄放宽，不是可以退化的装饰。
				// 放在登记连接与注册退出回调之前，是为了让失败直接落进下面的 catch：连接被拆干净、
				// 账本里不会留下半启动的记录，调用方也就不可能拿到连接去投递 prompt。
				try {
					await record.setSessionMode(launchDefinition.planModeSessionModeId);
				} catch (planModeError) {
					const planModeFailureReason =
						planModeError instanceof Error ? planModeError.message : String(planModeError);
					throw new Error(
						`the agent refused to start in plan mode (session mode "${launchDefinition.planModeSessionModeId}"): ${planModeFailureReason}`,
					);
				}
			}

			if (
				this.startingConnectionsByTaskId.get(input.taskId) !== startingConnection ||
				input.isRuntimeSessionIncarnationCurrent?.() === false
			) {
				throw new Error("ACP connection startup belongs to a stopped or superseded runtime session.");
			}
			this.startingConnectionsByTaskId.delete(input.taskId);
			this.connectionsByTaskId.set(input.taskId, record);
			this.sessionIdByConnection.set(connection, newSessionResponse.sessionId);

			child.on("exit", (exitCode, terminationSignal) => {
				this.forgetTaskConnection(record);
				if (input.isRuntimeSessionIncarnationCurrent?.() === false) return;
				this.handlers.onConnectionClosed(input.taskId, {
					exitCode,
					terminationSignal,
					closeIntent: record.disposedByKanban ? "disposed_by_kanban" : "exited_on_its_own",
					stderrDiagnostics,
				});
			});

			return record;
		} catch (error) {
			this.sessionIdByConnection.delete(connection);
			if (this.startingConnectionsByTaskId.get(input.taskId) === startingConnection) {
				this.disposeStartingTaskConnection(input.taskId);
			}
			if (antigravity) {
				if (error instanceof AntigravityAcpError) throw error;
				throw new AntigravityAcpError(
					isAcpAuthenticationRequiredError(error)
						? "Antigravity 未登录，请在终端使用 Google 个人订阅登录。"
						: "Antigravity 对话启动或恢复失败，请检查本机订阅登录与会话归属。",
				);
			}
			throw enrichAcpStartupError(error, spawnCommand.binary, stderrDiagnostics);
		} finally {
			if (startupTimeout) clearTimeout(startupTimeout);
		}
	}

	private async openAgentSession(
		connection: AcpClientConnection,
		input: {
			cwd: string;
			initializeResponse: AcpInitializeResponse;
			agentId: RuntimeAgentId;
			taskId: string;
			resumesPriorAgentConversation: boolean;
			observedAgentNativeSessionId?: string;
			taskConversationSessionContextForkSourceNativeSessionId?: string;
			revalidateTaskConversationSessionMainContextForkSource?: () => Promise<void>;
			revalidateExistingMainSessionHandoverTargetBeforeLaunch?: () => Promise<void>;
		},
	) {
		const openSession = async () => {
			if (input.resumesPriorAgentConversation) {
				await input.revalidateExistingMainSessionHandoverTargetBeforeLaunch?.();
				if (input.agentId === "antigravity" && !input.observedAgentNativeSessionId)
					throw new AntigravityAcpError("缺少原生会话 ID，未使用最近一次 Antigravity 会话。");
				return input.observedAgentNativeSessionId
					? await this.loadAgentSessionById(connection, input, input.observedAgentNativeSessionId)
					: await this.loadMostRecentAgentSessionForWorkingDirectory(connection, input);
			}
			const sourceSessionId = input.taskConversationSessionContextForkSourceNativeSessionId;
			if (sourceSessionId) {
				if (!input.initializeResponse.agentCapabilities?.sessionCapabilities?.fork) {
					throw new Error("当前 ACP Agent 未声明 session/fork 能力，无法复刻主会话。");
				}
				await input.revalidateTaskConversationSessionMainContextForkSource?.();
				const forked = await connection.agent.request(ACP_AGENT_METHODS.session_fork, {
					sessionId: sourceSessionId,
					cwd: input.cwd,
					mcpServers: [],
				});
				if (
					!forked.sessionId?.trim() ||
					forked.sessionId.startsWith("-") ||
					Array.from(forked.sessionId).some(
						(character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
					) ||
					forked.sessionId === sourceSessionId
				) {
					throw new Error("ACP fork 未返回独立的新会话 ID，未向源会话发送消息。");
				}
				// fork 响应不重播历史；只加载新 ID，让面板展示继承的消息，并复用现有重播守卫。
				await this.loadAgentSessionById(connection, input, forked.sessionId);
				return forked;
			}
			return await connection.agent.request(ACP_AGENT_METHODS.session_new, { cwd: input.cwd, mcpServers: [] });
		};
		try {
			return await openSession();
		} catch (error) {
			if (input.agentId === "antigravity" || !isAcpAuthenticationRequiredError(error)) throw error;
			const authMethodId = input.initializeResponse.authMethods?.[0]?.id;
			if (!authMethodId) throw error;
			await connection.agent.request(ACP_AGENT_METHODS.authenticate, { methodId: authMethodId });
			return await openSession();
		}
	}

	// 接上该 worktree 下最近的一条 agent 会话。
	//
	// cwd 请求参数只是给 agent 的过滤提示，仍须逐条核对返回目录并遍历分页。
	// TUI 的 terminal breadcrumb 可能优先于最近会话；这里明确按实际目录内的更新时间选择。
	//
	// session/load 会把整段历史当成普通 SessionUpdate 重播回来（omp 的 #replaySessionHistory）。
	// 重播期间必须挂上重播守卫，否则会把卡片刷成 running、把「agent 上次响应」刷成刚刚——
	// 守卫在 handleSessionUpdate 一侧按 taskId 判定，见 replayingHistoryTaskIds。
	private async loadMostRecentAgentSessionForWorkingDirectory(
		connection: AcpClientConnection,
		input: { cwd: string; taskId: string },
	) {
		const taskDirectory = await realpath(input.cwd);
		let mostRecentSession: AcpSessionInfo | null = null;
		let cursor: string | undefined;
		const visitedCursors = new Set<string>();
		do {
			const listResponse = await connection.agent.request(ACP_AGENT_METHODS.session_list, {
				cwd: input.cwd,
				...(cursor === undefined ? {} : { cursor }),
			});
			for (const candidate of Array.isArray(listResponse?.sessions) ? listResponse.sessions : []) {
				if (typeof candidate?.cwd !== "string" || !isAbsolute(candidate.cwd)) continue;
				const candidateDirectory = await realpath(candidate.cwd).catch(() => null);
				if (candidateDirectory !== taskDirectory || !candidate.sessionId) continue;
				if (
					!mostRecentSession ||
					readAgentSessionUpdatedAtMs(candidate) >= readAgentSessionUpdatedAtMs(mostRecentSession)
				) {
					mostRecentSession = candidate;
				}
			}
			cursor = listResponse?.nextCursor ?? undefined;
			if (cursor !== undefined) {
				if (visitedCursors.has(cursor)) throw new Error("The agent repeated a session/list pagination cursor.");
				visitedCursors.add(cursor);
			}
		} while (cursor !== undefined);
		if (!mostRecentSession) {
			throw new Error(
				"The agent reported no previous conversation in this task worktree, so there is nothing to continue. " +
					"Start a fresh session instead.",
			);
		}
		return await this.loadAgentSessionById(connection, input, mostRecentSession.sessionId);
	}

	private async loadAgentSessionById(
		connection: AcpClientConnection,
		input: { cwd: string; taskId: string },
		sessionId: string,
	) {
		// 重播 update 在 session/load 返回前到达，所以提前登记该连接的会话身份。
		// 以连接为键，失败回滚不会删掉另一条加载相同原生 sessionId 的连接。
		this.sessionIdByConnection.set(connection, sessionId);
		this.replayingHistoryTaskIds.add(input.taskId);
		try {
			const loaded = await connection.agent.request(ACP_AGENT_METHODS.session_load, {
				sessionId,
				cwd: input.cwd,
				mcpServers: [],
			});
			if (loaded && "sessionId" in loaded && loaded.sessionId !== sessionId)
				throw new Error("ACP 恢复返回了不同的会话身份。");
			return { ...loaded, sessionId };
		} catch (error) {
			this.sessionIdByConnection.delete(connection);
			throw error;
		} finally {
			this.replayingHistoryTaskIds.delete(input.taskId);
		}
	}

	// 只在账本仍指向同一条连接时才摘除：任务被 stop 之后立刻重启的话，旧子进程迟到的 exit 事件
	// 不能把已经登记好的新连接从账本里抹掉。
	private forgetTaskConnection(record: AcpTaskConnectionRecord): void {
		this.sessionIdByConnection.delete(record.connection);
		if (this.connectionsByTaskId.get(record.taskId) !== record) {
			return;
		}
		this.connectionsByTaskId.delete(record.taskId);
	}

	private disposeStartingTaskConnection(taskId: string): void {
		const startingConnection = this.startingConnectionsByTaskId.get(taskId);
		if (!startingConnection) return;
		this.startingConnectionsByTaskId.delete(taskId);
		this.sessionIdByConnection.delete(startingConnection.connection);
		startingConnection.connection.close();
		terminateAcpChildProcessTree(startingConnection.child, { force: false });
	}

	disposeTaskConnection(taskId: string): void {
		this.disposeStartingTaskConnection(taskId);
		const record = this.connectionsByTaskId.get(taskId);
		if (!record) {
			return;
		}
		// 先落意图再拆连接：exit 事件是下一轮事件循环才到的，标记晚了就会被当成「agent 自己没的」。
		record.disposedByKanban = true;
		this.forgetTaskConnection(record);
		record.connection.close();
		terminateAcpChildProcessTree(record.child, { force: false });
	}

	// 回收专用的「拆连接并确认真的退出了」路径。与 disposeTaskConnection 的差别只在于**等待与升级**：
	//   SIGTERM（整个进程组）→ 轮询到 gracefulTimeoutMs → SIGKILL（整个进程组）→ 再轮询一小段。
	// 返回根进程是否已确认退出，供回收审计结果如实填写（而不是发完信号就宣称成功）。
	async stopTaskConnectionAndConfirmExit(
		taskId: string,
		options: { gracefulTimeoutMs?: number; forcefulTimeoutMs?: number } = {},
	): Promise<{ rootPid: number | null; rootProcessExitConfirmed: boolean; usedForcefulEscalation: boolean }> {
		const child = (this.connectionsByTaskId.get(taskId) ?? this.startingConnectionsByTaskId.get(taskId))?.child;
		if (!child) {
			return { rootPid: null, rootProcessExitConfirmed: true, usedForcefulEscalation: false };
		}
		const gracefulTimeoutMs = options.gracefulTimeoutMs ?? 2_000;
		const forcefulTimeoutMs = options.forcefulTimeoutMs ?? 500;
		const rootPid = typeof child.pid === "number" ? child.pid : null;

		this.disposeTaskConnection(taskId);

		const hasExited = () => child.exitCode !== null || child.signalCode !== null;
		await waitUntil(hasExited, gracefulTimeoutMs);
		if (hasExited()) {
			return { rootPid, rootProcessExitConfirmed: true, usedForcefulEscalation: false };
		}
		terminateAcpChildProcessTree(child, { force: true });
		await waitUntil(hasExited, forcefulTimeoutMs);
		return { rootPid, rootProcessExitConfirmed: hasExited(), usedForcefulEscalation: true };
	}

	disposeAllTaskConnections(): void {
		for (const taskId of new Set([...this.connectionsByTaskId.keys(), ...this.startingConnectionsByTaskId.keys()])) {
			this.disposeTaskConnection(taskId);
		}
	}
}

// 向 ACP agent 子进程发信号。POSIX 下优先打整个进程组（spawn 时 detached 拿到了独立 pgid），
// 这样 agent 派生出来的工具进程 / 语言服务器不会变成孤儿；进程组调用失败时回落到只打根进程。
// Windows 没有进程组概念，交给 tree-kill 展开整棵树。
function terminateAcpChildProcessTree(
	child: ChildProcessByStdio<Writable, Readable, Readable>,
	options: { force: boolean },
): void {
	const signal: NodeJS.Signals = options.force ? "SIGKILL" : "SIGTERM";
	const pid = typeof child.pid === "number" ? child.pid : 0;
	if (process.platform === "win32") {
		try {
			child.kill(signal);
		} catch {
			// Best effort only.
		}
		if (pid > 0) {
			try {
				treeKill(pid, signal, () => {
					// Best effort only.
				});
			} catch {
				// Best effort only.
			}
		}
		return;
	}
	try {
		child.kill(signal);
	} catch {
		// Best effort only.
	}
	if (pid > 0) {
		try {
			process.kill(-pid, signal);
		} catch {
			// 进程组可能已经整体退出（ESRCH），或从未成功 detach（EPERM）——两种都无需处理。
		}
	}
}

async function waitUntil(predicate: () => boolean, timeoutMs: number, pollIntervalMs = 25): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) {
			return;
		}
		await new Promise<void>((resolve) => setTimeout(resolve, pollIntervalMs));
	}
}

function enrichAcpStartupError(error: unknown, binary: string, stderrDiagnostics: string): Error {
	const baseMessage = error instanceof Error ? error.message : String(error);
	const trimmedDiagnostics = stderrDiagnostics.trim();
	if (isAcpAuthenticationRequiredError(error)) {
		return new Error(
			`${binary} requires authentication before it can start an ACP session. ` +
				`Run \`${binary}\` in a terminal once to sign in, then start the task again.` +
				(trimmedDiagnostics ? `\n\n${trimmedDiagnostics}` : ""),
		);
	}
	return new Error(
		`Failed to start the ${binary} ACP session: ${baseMessage}` +
			(trimmedDiagnostics ? `\n\n${binary} stderr:\n${trimmedDiagnostics}` : ""),
	);
}
