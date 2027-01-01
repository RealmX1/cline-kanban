import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { resolveRuntimeAgentSessionTransportFromSummary } from "../core/agent-catalog";
import type { RuntimeTaskSessionSummary } from "../core/api-contract";
import {
	AlreadyRegistered,
	type Capability,
	createCodexTaskForkBinding,
	HotForkRejection,
	HotForkUnconfirmedError,
	ParentNotReadyError,
	queryHotFork,
	readHotForkStatus,
	requireMeasuredParent,
	type TaskForkBinding,
	withCodexTaskHotFork,
} from "../hot-fork";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { identity, ownerKey } from "./analysis";
import { DispatchFailure, type ForkProvider, Rejected } from "./runner";

type Current = (workspaceId: string, id: string) => RuntimeTaskSessionSummary | null;
const maximumRequestsPerTurn = 4;

// 仅把上游固定错误归入公开的原因类别，不能把原生错误、外部工具名和路径原文写进管理读面。
function sourceError(error: unknown) {
	if (error instanceof HotForkRejection) return new Rejected(error.code);
	if (error instanceof ParentNotReadyError) return new Rejected("parent_not_ready");
	if (error instanceof Error) {
		if (error.name === "TimeoutError") return new Rejected("native_observation_timeout");
		switch (error.message) {
			case "实际分身工具目录与父会话不一致":
			case "实际应用注册与宿主配置不一致":
				return new Rejected("tool_profile_changed");
			case "父转录未写完或核验期间已变化":
				return new Rejected("parent_not_ready");
			case "父缓存已过期或缺少时间证据":
				return new Rejected("cache_expired");
			case "原生绑定已变化":
			case "原生末轮与捕获边界不符":
			case "捕获边界已过期":
				return new Rejected("source_changed");
			case "父转录超过热分身核验范围":
				return new Rejected("history_too_large");
			case "当前任务存在未校准的自定义指导":
			case "任务启动指导与当前宿主配置不符":
			case "当前任务指导不属于已核验的主会话配置":
				return new Rejected("guidance_not_measured");
			case "插件、MCP 或启动配置尚未校准":
			case "当前宿主存在未校准的 MCP 工具":
			case "未识别的 TUI 工具或历史来源":
				return new Rejected("tools_not_measured");
			case "未确认 ChatGPT 订阅通道":
			case "存在未校准的自定义模型路由":
				return new Rejected("route_not_measured");
		}
	}
	return error;
}

/** 可信的原生观测与工具分派由热分身库提供。本层只提供宿主资格和反思所需边界。 */
export function codexReflectionProvider(current: Current): ForkProvider {
	return {
		async withSource(request, signal, run) {
			const { source: s, summary } = request;
			const transport = resolveRuntimeAgentSessionTransportFromSummary(summary);
			if (transport === "codex_app_server_subprocess") throw new Rejected("native_chat_unavailable");
			const endpoint = summary.codexNativeSessionControlEndpoint;
			if (
				s.agent !== "codex" ||
				transport !== "pty_terminal" ||
				!endpoint ||
				endpoint.workspaceId !== s.workspaceId ||
				endpoint.conversationSessionId !== s.sessionId ||
				endpoint.runtimeSessionIncarnationId !== s.incarnation
			)
				return;

			const caps: Capability[] = ["history", "tools", "cache"];
			// 此受管绑定只支持已完成轮。压缩前/在途需要各自的捕获证据，先拒绝，避免进入慢速原生观测。
			if (request.inFlight || request.deadline !== undefined) throw new Rejected("boundary_not_measured");
			const root = join(getRuntimeHomePath(), "self-reflection", "native", ownerKey(s));
			let captured = false;
			const source = createCodexTaskForkBinding({
				workspaceId: s.workspaceId,
				conversationSessionId: s.sessionId,
				directory: root,
				signal,
				readSummary: async () => {
					if (signal.aborted || !(await request.revalidate(captured))) return null;
					const latest = current(s.workspaceId, s.sessionId);
					if (!latest || resolveRuntimeAgentSessionTransportFromSummary(latest) !== transport) return null;
					return latest.codexNativeSessionControlEndpoint?.socketPath === endpoint.socketPath ? latest : null;
				},
				handleChildRequest:
					request.handleChildRequest ??
					(async () => {
						throw new Error("缺少分身独立审批入口");
					}),
			});
			const initial = await source.read().catch((error: unknown) => {
				throw sourceError(error);
			});
			if (!initial) throw new Rejected("missing_binding");
			const observed = initial.observation;
			const { config, generation, contextWindow, cacheExpiresAt } = observed;
			if (
				!contextWindow ||
				contextWindow < observed.lastRequest.inputTokens + observed.lastRequest.outputTokens + 8192
			)
				throw new Rejected("window_too_small");
			if (
				observed.turnId !== s.turnId ||
				observed.hostInstance !== s.incarnation ||
				observed.session.thread.id !== s.nativeSessionId
			)
				return;
			const capability = queryHotFork(config);
			if (capability.admission !== "check_parent" || !capability.evidence)
				throw new Rejected("unverified_configuration");
			if (caps.some((k) => capability.findings[k] !== "verified")) throw new Rejected("boundary_not_measured");
			if (cacheExpiresAt <= Date.now()) throw new Rejected("cache_expired");
			try {
				requireMeasuredParent(observed, caps);
			} catch (error) {
				const specific = sourceError(error);
				if (specific instanceof Rejected) throw specific;
				return;
			}
			// 创建代次只影响来源与配对资格。同一配置的暂停须跨新建、续接及旧版记录生效。
			const { createdThisLaunch: _origin, ...profile } = config;
			await run({
				profile: identity(profile),
				version: config.version,
				model: config.model,
				evidence: capability.evidence,
				generation,
				expiresAt: cacheExpiresAt,
				limit: { requests: maximumRequestsPerTurn, coldTokens: maximumRequestsPerTurn * contextWindow },
				// 同源历史不能证明两路首读均热。生产反思暂时只用单分身。
				pair: false,
				canContinue: capability.findings.continue === "verified",
				async capture(key, pairedKey, consume) {
					if (pairedKey) throw Error("尚未证明同源配对");
					signal.throwIfAborted();
					await mkdir(root, { recursive: true, mode: 0o700 });
					const directory = await mkdtemp(join(root, "capture-"));
					const bound: TaskForkBinding = {
						...source,
						directory,
						async read(...args) {
							const now = await source.read(...args);
							const p = now?.observation;
							if (
								!now ||
								!p ||
								p.hostInstance !== s.incarnation ||
								p.session.thread.id !== s.nativeSessionId ||
								p.turnId !== s.turnId ||
								p.generation !== generation ||
								p.contextWindow !== contextWindow ||
								identity(p.config) !== identity(config)
							)
								return null;
							return now;
						},
					};
					try {
						const outcome = await withCodexTaskHotFork(bound, key, caps, async (child) => {
							captured = true;
							await consume({
								snapshot: child.snapshot,
								close: child.close,
								async send(operation, text, timeout) {
									try {
										return await child.send(operation, text, timeout);
									} catch (error) {
										if (error instanceof AlreadyRegistered) throw new DispatchFailure("unknown", null);
										if (error instanceof HotForkUnconfirmedError)
											throw new DispatchFailure("unconfirmed", error.turnId ?? null);
										const receipt = await readHotForkStatus(bound, key, operation).catch(() => null);
										if (receipt?.status === "unregistered") {
											const specific = sourceError(error);
											throw new DispatchFailure(
												"unregistered",
												null,
												specific instanceof Rejected ? specific.reason : undefined,
											);
										}
										if (receipt?.status === "unconfirmed")
											throw new DispatchFailure("unconfirmed", receipt.turnId);
										throw new DispatchFailure("unknown", receipt?.turnId ?? null);
									}
								},
							});
						}).then(
							() => ({ ok: true as const }),
							(error: unknown) => ({ ok: false as const, error }),
						);
						if (captured) {
							const closed = await readHotForkStatus(bound, key, "first").catch(() => null);
							if (
								!outcome.ok &&
								outcome.error instanceof DispatchFailure &&
								outcome.error.delivery === "unconfirmed"
							)
								throw outcome.error;
							if (closed?.status === "unconfirmed") throw new DispatchFailure("unconfirmed", closed.turnId);
							// 宿主在返回前已关闭并等待专属连接退出。断连时旧连接的 unsubscribe 可以没有回执，
							// 只有后台终端仍需独立清理证明，不能用旧连接退订失败覆盖实际中断结果。
							// 已捕获但首发从未登记的临时线程没有运行过工具，保留原拒因。缺少快照或回执仍须暂停核实。
							const unused = closed?.status === "unregistered" && closed.capture === "registered";
							if (!unused && closed?.cleanup?.terminals !== "confirmed")
								throw new Rejected("cleanup_unconfirmed", true);
						}
						if (!outcome.ok) throw sourceError(outcome.error);
					} finally {
						// 持久幂等键、回执和首报由反思私库保存。只清理本次新建的原生中间文件。
						await rm(directory, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
					}
				},
			});
		},
	};
}
