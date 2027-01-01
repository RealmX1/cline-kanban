import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { PassThrough, Writable } from "node:stream";
import {
	type PermissionMode,
	type Query,
	query,
	type SDKMessage,
	type SDKUserMessage,
	type SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import type {
	AcpConnectionRuntimeHandlers,
	AcpTaskConnectionStartInput,
} from "../acp-client-session/acp-client-connection-runtime";
import type { AcpContentBlock, AcpPromptResponse } from "../acp-client-session/acp-protocol-boundary";
import { createClaudeChatProjection, createClaudeToolDecisions } from "./claude-native-chat-events";
import { acquireClaudeChatOwner, type ClaudeChatOwner } from "./claude-native-chat-owner";
import type {
	StructuredAgentConversationConnectionRuntime,
	StructuredAgentConversationTaskConnection,
} from "./structured-agent-conversation-connection-runtime";

export { getClaudeNativeChatAvailability, readBoundClaudeSessionForRecovery } from "./claude-native-chat-owner";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((ok, fail) => {
		resolve = ok;
		reject = fail;
	});
	return { resolve, reject, promise };
}

type Evidence = Parameters<StructuredAgentConversationTaskConnection["prompt"]>[1];
type ActiveTurn = ReturnType<typeof deferred<AcpPromptResponse>> & {
	evidence: Evidence;
	cancelled: boolean;
	approvedPlan?: { toolUseId: string; toolCompleted: boolean };
};

function executionMode(permission: string): PermissionMode {
	if (permission === "bypass_all_permission_prompts") return "bypassPermissions";
	return permission === "auto_approve_file_edits_only" ? "acceptEdits" : "default";
}

function permission(owner: ClaudeChatOwner, mode = owner.state.mode): PermissionMode {
	if (mode === "plan") return "plan";
	return executionMode(owner.state.permission);
}

function content(blocks: AcpContentBlock[]): SDKUserMessage["message"]["content"] {
	return blocks.map((block) => {
		if (block.type === "text") return { type: "text", text: block.text };
		if (block.type === "image") {
			const media_type = block.mimeType;
			if (
				media_type === "image/png" ||
				media_type === "image/jpeg" ||
				media_type === "image/gif" ||
				media_type === "image/webp"
			) {
				return { type: "image", source: { type: "base64", media_type, data: block.data } };
			}
		}
		throw new Error("Claude 无法发送该附件，整条输入均未送出。");
	});
}

class ClaudeConversation {
	readonly done = deferred<void>();
	readonly stopped = deferred<void>();
	private readonly cancellation = new AbortController();
	private readonly stream = new PassThrough({ objectMode: true });
	private readonly decisions;
	private active?: ActiveTurn;
	private preparing = false;
	private recoveryId?: string;
	private intentional = false;
	private closed = false;
	private exited = false;
	private sdk?: Query;
	private owner?: ClaudeChatOwner;
	private child?: ChildProcess;
	private readonly childExit = deferred<void>();
	private escalation?: ReturnType<typeof setTimeout>;
	connection?: StructuredAgentConversationTaskConnection;
	replaying = false;

	constructor(
		readonly input: AcpTaskConnectionStartInput,
		private readonly handlers: AcpConnectionRuntimeHandlers,
	) {
		this.decisions = createClaudeToolDecisions(
			input.taskId,
			handlers,
			async () => {
				await this.owner?.verify();
			},
			() => {
				this.assertCurrent();
				if (!this.active || this.active.cancelled) throw new Error("Claude 回合已失效。");
			},
			executionMode(input.permissionMode),
			(id) => {
				if (this.active && !this.active.cancelled)
					this.active.approvedPlan = { toolUseId: id, toolCompleted: false };
			},
		);
	}

	get pid() {
		return this.child?.pid ?? null;
	}
	get forceStopped() {
		return this.child?.signalCode === "SIGKILL";
	}
	get sessionId() {
		return this.owner?.state.session ?? this.input.observedAgentNativeSessionId ?? null;
	}
	private assertCurrent() {
		if (this.closed || this.input.isRuntimeSessionIncarnationCurrent?.() === false)
			throw new Error("Claude 会话已停止或被替换。");
		this.owner?.assertCurrent();
	}
	private launch(options: SpawnOptions) {
		this.assertCurrent();
		if (this.child || options.command !== this.owner?.binary || options.cwd !== this.owner.state.cwd)
			throw new Error("Claude 启动命令不匹配。");
		const child = spawn(options.command, options.args, {
			env: options.env,
			cwd: options.cwd,
			stdio: ["pipe", "pipe", "ignore"],
			detached: true,
		});
		this.child = child;
		this.owner.state.childPid = this.pid;
		child.once("close", () => {
			this.exited = true;
			this.childExit.resolve();
			this.stop(false);
		});
		child.once("error", () => this.stop(false));
		child.stdin.on("error", () => this.stop(false));
		// SDK 的权限回调返回时协议应答尚未送入 CLI。以真实 stdin.write 回调结案。
		const stdin = new Writable({
			write: (chunk: Buffer, _encoding, callback) => {
				try {
					const reply = this.decisions.writer(chunk);
					if (reply) this.assertCurrent();
					child.stdin.write(chunk, (error) => {
						reply?.(!error);
						callback(error);
					});
				} catch {
					callback(new Error("Claude 应答写入未确认。"));
				}
			},
			final: (callback) => {
				child.stdin.end(callback);
			},
		});
		stdin.on("error", () => this.stop(false));
		return {
			stdin,
			stdout: child.stdout,
			get killed() {
				return child.killed;
			},
			get exitCode() {
				return child.exitCode;
			},
			kill: child.kill.bind(child),
			on: child.on.bind(child),
			once: child.once.bind(child),
			off: child.off.bind(child),
		};
	}

	async open(workspaceId: string) {
		const { input, handlers } = this;
		const { taskId } = input;
		const owner = await acquireClaudeChatOwner(workspaceId, input);
		this.owner = owner;
		this.assertCurrent();
		await input.revalidateExistingMainSessionHandoverTargetBeforeLaunch?.();
		await input.beforeAgentProcessLaunch?.();
		this.assertCurrent();
		const { state } = owner;
		const project = createClaudeChatProjection(state.session, (notification) => {
			this.assertCurrent();
			handlers.onSessionUpdate(taskId, notification);
		});
		const sdk = query({
			prompt: this.stream,
			options: {
				cwd: state.cwd,
				env: owner.env,
				pathToClaudeCodeExecutable: owner.binary,
				abortController: this.cancellation,
				spawnClaudeCodeProcess: (options) => this.launch(options),
				...(input.observedAgentNativeSessionId ? { resume: state.session } : { sessionId: state.session }),
				model: state.model,
				permissionMode: permission(owner),
				allowDangerouslySkipPermissions: state.permission === "bypass_all_permission_prompts",
				canUseTool: this.decisions.canUseTool,
				// 加载项目指令与现有权限规则。GUI 不再注入终端的 hook 配置。
				settingSources: ["user", "project", "local"],
				systemPrompt: { type: "preset", preset: "claude_code" },
				includePartialMessages: true,
				agentProgressSummaries: false,
				promptSuggestions: false,
				extraArgs: { "replay-user-messages": null },
			},
		});
		this.sdk = sdk;
		await owner.save();
		const timer = setTimeout(() => this.stop(false), 30_000);
		try {
			const init = await Promise.race([sdk.initializationResult().catch(() => null), this.stopped.promise]);
			if (!init || !this.pid) throw new Error("Claude SDK 连接未建立，未发送输入。");
			owner.assertSdkAccount(init.account);
			await owner.verify();
			this.assertCurrent();
		} finally {
			clearTimeout(timer);
		}
		const connection: StructuredAgentConversationTaskConnection = {
			taskId,
			agentId: "claude",
			sessionId: state.session,
			pid: this.pid,
			transcriptPath: owner.transcriptPath,
			notifyReadyForInput: () => this.offerRecovery(owner),
			assertCanSubmit: async () => {
				this.assertIdle();
				await owner.verify();
				this.assertIdle();
			},
			prompt: (blocks, evidence) => this.send(owner, blocks, evidence),
			cancel: async () => {
				if (!this.active) return;
				this.active.cancelled = true;
				this.decisions.abort();
				try {
					await sdk.interrupt();
				} catch {
					this.stop(false);
					throw new Error("Claude 中断未确认，已停止原连接。");
				}
			},
			setSessionMode: async (mode) => {
				if (mode !== "plan" && mode !== "default") throw new Error("未知 Claude 模式。");
				this.assertIdle();
				this.preparing = true;
				try {
					await owner.verify();
					this.assertCurrent();
					await sdk.setPermissionMode(permission(owner, mode));
					this.assertCurrent();
					state.mode = mode;
					await owner.save();
					handlers.onNativeMode?.(taskId, mode);
				} catch {
					this.stop(false);
					throw new Error("Claude 模式变更未确认，已停止原连接。");
				} finally {
					this.preparing = false;
				}
			},
			close: () => this.stop(true),
		};
		this.connection = connection;
		this.replaying = true;
		try {
			for (const message of owner.history) project(message, true);
			owner.history.length = 0;
		} finally {
			this.replaying = false;
		}
		if (state.input?.confirmed) handlers.onNativeReceipt?.(taskId, state.input.event, state.session);
		handlers.onNativeMode?.(taskId, state.mode);
		this.assertCurrent();
		void this.consume(sdk, owner, project).then(
			() => this.stop(false),
			() => this.stop(false, "Claude 账号、权限、会话或协议异常，已停止，未重发输入。"),
		);
		return connection;
	}
	private assertIdle() {
		this.assertCurrent();
		if (this.active || this.preparing || this.decisions.hasPending() || this.recoveryId)
			throw new Error("Claude 正在处理上一条输入。");
		if (this.owner?.state.input && !this.owner.state.input.confirmed && !this.owner.state.input.abandoned)
			throw new Error("Claude 送达状态不明，请先核对原生转录。");
	}
	private offerRecovery(owner: ClaudeChatOwner) {
		const receipt = owner.state.input;
		if (
			!receipt ||
			receipt.confirmed ||
			receipt.abandoned ||
			!this.handlers.onNativeDecision ||
			this.recoveryId ||
			this.closed
		)
			return;
		const { taskId } = this.input;
		const requestId = `receipt-${receipt.uuid}`;
		this.recoveryId = requestId;
		void this.handlers
			.onNativeDecision(taskId, {
				local: true,
				requestId,
				kind: "elicitation_form",
				promptMarkdown:
					"Claude 输入未确认。查证只按消息 ID 核对，不会重发。放弃只结束等待，手动重发仍可能重复执行。",
				options: [
					{ optionId: "check", label: "重新查证", kind: "elicitation_choice" },
					{ optionId: "abandon", label: "放弃等待", kind: "reject_once" },
				],
				claim: async (resolution) => {
					await owner.verify();
					this.assertCurrent();
					if (
						this.active ||
						this.recoveryId !== requestId ||
						!["abandon", "check"].includes(resolution.optionId ?? "")
					)
						throw new Error("Claude 回执操作不可用。");
					const abandon = resolution.optionId === "abandon";
					await owner.resolveReceipt(receipt.uuid, abandon);
					this.assertCurrent();
					this.recoveryId = undefined;
					if (abandon) this.handlers.onNativeReceiptAbandoned?.(taskId, receipt.event, owner.state.session);
					else this.handlers.onNativeReceipt?.(taskId, receipt.event, owner.state.session);
				},
			})
			.catch(() => this.stop(false))
			.finally(() => {
				if (this.recoveryId === requestId) this.recoveryId = undefined;
			});
	}
	private async send(owner: ClaudeChatOwner, blocks: AcpContentBlock[], evidence: Evidence) {
		this.assertIdle();
		const uuid = randomUUID();
		const message: SDKUserMessage = {
			type: "user",
			session_id: owner.state.session,
			parent_tool_use_id: null,
			uuid,
			message: { role: "user", content: content(blocks) },
		};
		this.preparing = true;
		try {
			await owner.verify();
			this.assertCurrent();
			evidence?.assertCurrent();
			const previous = owner.state.input;
			const pending = { event: evidence?.eventId ?? randomUUID(), uuid, confirmed: false };
			owner.state.input = pending;
			try {
				await owner.save();
				this.assertCurrent();
				evidence?.assertCurrent();
			} catch (error) {
				if (owner.state.input === pending) {
					owner.state.input = previous;
					try {
						this.assertCurrent();
						await owner.save();
					} catch {
						// 旧代不得覆盖新代。若恢复写失败，保留原始错误，由关闭路径清理当前代。
					}
				}
				throw error;
			}
			this.active = { ...deferred<AcpPromptResponse>(), evidence, cancelled: false };
			this.stream.write(message);
			return this.active.promise;
		} finally {
			this.preparing = false;
		}
	}

	// ExitPlanMode 的授权只覆盖当前会话。旧 CLI 可能先回报较严的默认档，或只发工具结果。
	// 仅在本轮明确批准且确知已退出 Plan 后补齐配置，未授权的权限漂移仍然停止。
	private async completePlanExit(owner: ClaudeChatOwner, sdk: Query, turn: ActiveTurn) {
		await owner.verify();
		this.assertCurrent();
		if (turn.cancelled || this.active !== turn) return;
		await sdk.setPermissionMode(permission(owner, "default"));
		this.assertCurrent();
		owner.state.mode = "default";
		turn.approvedPlan = undefined;
		await owner.save();
		this.assertCurrent();
		this.handlers.onNativeMode?.(this.input.taskId, "default");
	}

	private async consume(sdk: Query, owner: ClaudeChatOwner, project: (message: SDKMessage) => void) {
		const { state } = owner;
		for await (const message of sdk) {
			if (this.closed) return;
			this.assertCurrent();
			if (message.session_id && message.session_id !== state.session) throw new Error();
			if (
				message.type === "rate_limit_event" &&
				(message.rate_limit_info.isUsingOverage || message.rate_limit_info.status === "rejected")
			)
				return this.stop(false, "Claude 已触发限额或额外计费，已停止，请在官方程序中核对。");
			if (message.type === "auth_status" && (message.error || message.isAuthenticating))
				return this.stop(false, "Claude 登录有变化，已停止，请在官方程序中核对。");
			if (message.type === "system" && message.subtype === "init") {
				owner.assertNoApiKey(message.apiKeySource);
				if (
					message.claude_code_version !== owner.version ||
					(await realpath(message.cwd)) !== state.cwd ||
					message.permissionMode !== permission(owner)
				)
					throw new Error();
				continue;
			}
			const turn = this.active;
			if (message.type === "system" && message.subtype === "status" && message.permissionMode) {
				const expected = permission(owner, "default");
				if (message.permissionMode !== "plan" && message.permissionMode !== expected) {
					if (
						turn?.approvedPlan &&
						!turn.cancelled &&
						(message.permissionMode === "default" ||
							(message.permissionMode === "acceptEdits" && expected === "bypassPermissions"))
					) {
						await this.completePlanExit(owner, sdk, turn);
						continue;
					}
					throw new Error();
				}
				if (turn) turn.approvedPlan = undefined;
				state.mode = message.permissionMode === "plan" ? "plan" : "default";
				await owner.save();
				this.assertCurrent();
				this.handlers.onNativeMode?.(this.input.taskId, state.mode);
				continue;
			}
			if (!turn || message.session_id !== state.session) continue;
			if (
				!turn.cancelled &&
				turn.approvedPlan &&
				message.type === "user" &&
				Array.isArray(message.message.content)
			) {
				const approval = turn.approvedPlan;
				const result = message.message.content.find(
					(block) => block.type === "tool_result" && block.tool_use_id === approval.toolUseId,
				);
				if (result?.type === "tool_result") {
					if (result.is_error) turn.approvedPlan = undefined;
					// 审批答复已附带 session setMode。工具完成和权限状态的顺序不确定，
					// 保留本轮授权直到 status 确认，不能提前把已排队的状态当成越权漂移。
					else approval.toolCompleted = true;
				}
			}
			if (
				!turn.cancelled &&
				message.type === "user" &&
				message.uuid &&
				message.uuid === state.input?.uuid &&
				!state.input.confirmed
			) {
				state.input.confirmed = true;
				await owner.save();
				this.assertCurrent();
				if (turn.cancelled) {
					state.input.confirmed = false;
					await owner.save();
				} else turn.evidence?.accepted(message.uuid);
			}
			if (message.type === "result") {
				// 仅有成功工具回执、没有状态帧的旧 CLI 在本轮结束时补一次。
				if (turn.approvedPlan?.toolCompleted && !turn.cancelled) await this.completePlanExit(owner, sdk, turn);
				this.decisions.abort();
				this.active = undefined;
				if (turn.cancelled) {
					turn.resolve({ stopReason: "cancelled" });
					this.offerRecovery(owner);
				} else if (!state.input?.confirmed) turn.reject(new Error("未收到 Claude 原生输入回执，已阻止重复投递。"));
				else if (message.is_error || message.subtype !== "success")
					turn.reject(new Error("Claude 回合失败，请核对登录和权限。"));
				else turn.resolve({ stopReason: "end_turn" });
			} else if (!turn.cancelled) project(message);
		}
	}

	private signal(signal: NodeJS.Signals) {
		if (!this.pid || this.exited) return;
		try {
			process.kill(-this.pid, signal);
		} catch {
			this.child?.kill(signal);
		}
	}
	stop(intentional: boolean, reason = "Claude 会话已停止，未重发在途输入。") {
		if (this.closed) return;
		this.closed = true;
		this.intentional = intentional;
		if (this.recoveryId) this.handlers.onNativeRequestExpired?.(this.input.taskId, this.recoveryId);
		this.stopped.resolve();
		this.active?.reject(new Error(reason));
		this.decisions.abort();
		this.stream.end();
		this.signal("SIGTERM");
		if (this.child && !this.exited) this.escalation = setTimeout(() => this.signal("SIGKILL"), 2000);
		this.cancellation.abort();
		this.sdk?.close();
	}
	async release() {
		if (this.child) await this.childExit.promise;
		clearTimeout(this.escalation);
		await this.owner?.close();
		if (this.connection && this.input.isRuntimeSessionIncarnationCurrent?.() !== false)
			this.handlers.onConnectionClosed(this.input.taskId, {
				exitCode: this.child?.exitCode ?? null,
				terminationSignal: this.child?.signalCode ?? null,
				closeIntent: this.intentional ? "disposed_by_kanban" : "exited_on_its_own",
				stderrDiagnostics: "",
			});
	}
}

class ClaudeNativeConversationRuntime implements StructuredAgentConversationConnectionRuntime {
	private readonly slots = new Map<string, ClaudeConversation>();
	constructor(
		private readonly handlers: AcpConnectionRuntimeHandlers,
		private readonly workspaceId: string,
	) {}
	owns(id: string) {
		return this.slots.has(id);
	}
	getConnection(id: string) {
		return this.slots.get(id)?.connection ?? null;
	}
	getStartingTaskSessionProcessOwnership(id: string) {
		const slot = this.slots.get(id);
		return slot?.pid && !slot.connection
			? {
					processId: slot.pid,
					runtimeSessionIncarnationId: slot.input.runtimeSessionIncarnationId ?? null,
					nativeConversationSessionId: slot.sessionId,
				}
			: null;
	}
	isReplayingPersistedConversationHistory(id: string) {
		return this.slots.get(id)?.replaying === true;
	}
	async startTaskConnection(input: AcpTaskConnectionStartInput) {
		if (input.agentId !== "claude" || this.owns(input.taskId)) throw new Error("Claude 会话已存在或请求无效。");
		const slot = new ClaudeConversation(input, this.handlers);
		this.slots.set(input.taskId, slot);
		const release = async () => {
			try {
				await slot.release();
			} finally {
				this.slots.delete(input.taskId);
				slot.done.resolve();
			}
		};
		try {
			const connection = await slot.open(this.workspaceId);
			void slot.stopped.promise.then(release).catch(() => undefined);
			return connection;
		} catch (error) {
			slot.stop(true);
			await release();
			throw error;
		}
	}
	disposeTaskConnection(id: string) {
		this.slots.get(id)?.stop(true);
	}
	disposeAllTaskConnections() {
		for (const slot of this.slots.values()) slot.stop(true);
	}
	async stopTaskConnectionAndConfirmExit(id: string) {
		const slot = this.slots.get(id);
		slot?.stop(true);
		await slot?.done.promise;
		return {
			rootPid: slot?.pid ?? null,
			rootProcessExitConfirmed: true,
			usedForcefulEscalation: slot?.forceStopped ?? false,
		};
	}
}

export function createClaudeNativeConversationRuntime(handlers: AcpConnectionRuntimeHandlers, workspaceId: string) {
	return new ClaudeNativeConversationRuntime(handlers, workspaceId);
}
