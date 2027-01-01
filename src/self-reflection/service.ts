import { lstat } from "node:fs/promises";
import { CodexTranscriptRecordTooLargeError } from "../agent-session-history/codex-transcript-read-source";
import { resolveRuntimeAgentSessionTransportFromSummary } from "../core/agent-catalog";
import {
	resolveLastAgentConversationPromptCacheReferenceObservation,
	resolveLastAgentConversationUserHandoffObservation,
} from "../core/agent-conversation-activity-observation";
import {
	computeIdleContextCompactionTiming,
	type IdleContextCompactionCardGuardContext,
	sessionMaintenanceCardBlock,
} from "../core/agent-idle-context-compaction-policy";
import type {
	ReflectionConfig,
	ReflectionSource,
	ReflectionTrigger,
	RuntimeHookIngestRequest,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";
import { isParkedAwaitingDispatchedBackgroundWork, resolveSessionFacets } from "../core/session-activity";
import { identity } from "./analysis";
import { ReflectionApprovals } from "./approvals";
import { type Boundary, readBoundary } from "./boundary";
import { confirmHandback, type HandbackCandidate, listHandbacks } from "./handback";
import { type ForkProvider, ReflectionRunner } from "./runner";
import { type Policy, ReflectionStore } from "./store";

interface Candidate {
	cardId: string | null;
	createdAt: number | null;
	cardContext: IdleContextCompactionCardGuardContext;
	reclamationEligibleAtEpochMs: number | null;
}
interface Host {
	list(workspaceId: string): RuntimeTaskSessionSummary[];
	current(workspaceId: string, sessionId: string): RuntimeTaskSessionSummary | null;
	inspect(workspaceId: string, summary: RuntimeTaskSessionSummary): Promise<Candidate>;
	deadlines?: (workspaceId: string) => Promise<Map<string, number>>;
	provider?: ForkProvider;
	store?: (workspaceId: string) => ReflectionStore;
}
interface BeforeCompression {
	at: number;
	turn?: string;
	invalid?: string;
}

function isMain(summary: RuntimeTaskSessionSummary, pre: boolean) {
	const facets = resolveSessionFacets(summary);
	const agent = summary.agentId;
	return !!(
		agent &&
		["codex", "claude", "antigravity"].includes(agent) &&
		summary.runtimeSessionIncarnationId &&
		summary.agentNativeConversationSessionIdentity?.sourceAgentId === agent &&
		(summary.taskConversationSessionMetadata?.taskConversationSessionRole ?? "main") === "main" &&
		facets.liveness === "live" &&
		((facets.turnOwner === "user" && facets.userTurnKind === "review") || (pre && facets.turnOwner === "agent")) &&
		!summary.codexNativeTurnVerificationPending &&
		!summary.terminalDeliveryContention &&
		!summary.connectionRetry &&
		!isParkedAwaitingDispatchedBackgroundWork(summary) &&
		(!summary.restorationContinuationGuardState || summary.restorationContinuationGuardState === "inactive")
	);
}

function timing(summary: RuntimeTaskSessionSummary, deadline: number | null) {
	return computeIdleContextCompactionTiming({
		summary,
		reclamationEligibleAtEpochMs: deadline,
		effectiveSettings: { leadTimeBeforeExpiryMs: 6 * 60_000, idleMinutesOverride: null },
		nowEpochMs: Date.now(),
	});
}

interface SweepCheck {
	signature: string;
	next: number;
	oversized: boolean;
}

export class ReflectionService {
	readonly approvals = new ReflectionApprovals();
	private readonly runner: ReflectionRunner;
	private readonly storeFor: (id: string) => ReflectionStore;
	private readonly checked = new Map<string, SweepCheck>();
	private scanning = false;
	private stopped = false;
	constructor(private readonly host: Host) {
		this.storeFor = host.store ?? ((id) => new ReflectionStore(id));
		this.runner = new ReflectionRunner(host.provider, this.storeFor);
	}
	status(workspaceId: string) {
		return this.storeFor(workspaceId).status();
	}
	configure(workspaceId: string, revision: number, config: ReflectionConfig) {
		const store = this.storeFor(workspaceId);
		store.configure(revision, config);
		this.runner.cancel(workspaceId);
		return store.status();
	}
	resumeProfile(workspaceId: string, profile: string, at: number) {
		return this.storeFor(workspaceId).resumeProfile(profile, at);
	}
	cancelWorkspace(workspaceId: string) {
		this.runner.cancel(workspaceId);
	}
	read(workspaceId: string, input: { after?: string; limit?: number }) {
		return this.storeFor(workspaceId).read(input);
	}
	stop() {
		this.stopped = true;
		this.runner.stop();
		this.checked.clear();
	}
	async drain() {
		await this.runner.drain();
	}

	// 复用已有后台唤醒。关闭项目不读取任何会话、转录或作业信息。
	async sweep(workspaces: readonly { workspaceId: string }[]) {
		if (this.stopped || this.scanning) return;
		this.scanning = true;
		const live = new Set<string>();
		try {
			for (const { workspaceId } of workspaces) {
				if (this.stopped) break;
				try {
					const store = this.storeFor(workspaceId),
						policy = store.policy();
					if (policy.config.mode === "off") continue;
					const summaries = this.host.list(workspaceId).filter((summary) => isMain(summary, false));
					if (!summaries.length) continue;
					// 批量期限只是去重提示。读失败时单卡仍须由 inspect 重新核实。
					const deadlines = await this.host.deadlines?.(workspaceId).catch(() => null);
					for (const summary of summaries) {
						if (this.stopped) break;
						const handoff = resolveLastAgentConversationUserHandoffObservation(summary);
						if (
							!handoff ||
							handoff.turnSequence !== summary.agentResponseGenerationTurnSequence ||
							handoff.observedAtMs < (summary.startedAt ?? 0) ||
							handoff.observedAtMs > Date.now()
						)
							continue;
						const key = identity(workspaceId, summary.taskId);
						live.add(key);
						const expires =
							deadlines?.get(summary.taskId) ?? summary.agentSessionRuntimeReclamationEligibleAt ?? null;
						const time = timing(summary, expires);
						// 交棒先到时，转录可能仍以旧的完整回合结束。只在最初一分钟检查文件进度。
						const path = summary.agentNativeConversationSessionIdentity?.transcriptPath;
						const transport = resolveRuntimeAgentSessionTransportFromSummary(summary);
						const stamp =
							summary.agentId === "codex" &&
							transport === "pty_terminal" &&
							path &&
							Date.now() - handoff.observedAtMs < 60000
								? await lstat(path)
										.then((info) => [info.ino, info.size, info.mtimeMs])
										.catch(() => null)
								: null;
						const signature = identity(
							stamp,
							policy.revision,
							transport,
							summary.runtimeSessionIncarnationId,
							summary.agentNativeConversationSessionIdentity?.nativeSessionId,
							handoff,
							time.status === "scheduled" ? time.isDue : time.reason,
							expires,
							resolveLastAgentConversationPromptCacheReferenceObservation(summary),
						);
						const prior = this.checked.get(key);
						if (deadlines !== null && prior?.signature === signature && Date.now() < prior.next) continue;
						try {
							const check = {
								signature,
								next: Number.POSITIVE_INFINITY,
								oversized: prior?.signature === signature && prior.oversized,
							};
							if (await this.consider(workspaceId, summary, policy, store, undefined, check))
								this.checked.set(key, check);
						} catch {
							/* 有效证据可能仍在落盘。下一次唤醒重新核实。 */
						}
					}
				} catch {
					/* 本项目私库不可读时不启动，继续处理其他项目。 */
				}
			}
		} finally {
			for (const key of this.checked.keys()) if (!live.has(key)) this.checked.delete(key);
			this.scanning = false;
		}
	}

	async beforeHook(
		workspaceId: string,
		summary: RuntimeTaskSessionSummary,
		body: RuntimeHookIngestRequest,
		replayed: boolean,
	) {
		const native = body.agentNativeConversationSessionIdentity,
			at = body.hookEventCapturedAtEpochMs;
		const invalid = replayed
			? "replayed"
			: !native ||
					native.nativeSessionId !== summary.agentNativeConversationSessionIdentity?.nativeSessionId ||
					native.transcriptPath !== summary.agentNativeConversationSessionIdentity?.transcriptPath ||
					native.sourceAgentId !== summary.agentId ||
					!body.hookRuntimeSessionIncarnationId ||
					body.hookRuntimeSessionIncarnationId !== summary.runtimeSessionIncarnationId ||
					!body.mainAgentConversationContextCompactionNativeTurnId ||
					body.hookEventFiredInsideSubagentContext ||
					!at ||
					at > Date.now()
				? "missing_binding"
				: undefined;
		await this.beforeCompact(workspaceId, summary, {
			at: at ?? 0,
			turn: body.mainAgentConversationContextCompactionNativeTurnId,
			invalid,
		});
	}

	async beforeCompact(
		workspaceId: string,
		summary: RuntimeTaskSessionSummary,
		pre: BeforeCompression = { at: Date.now() },
	) {
		if (this.stopped) return;
		let timer: NodeJS.Timeout | undefined;
		try {
			const store = this.storeFor(workspaceId),
				policy = store.policy();
			if (policy.config.mode === "off") return;
			const deadline = pre.at + 500;
			const missed = (reason: string) =>
				store.gap(summary.taskId, policy.revision, pre.turn ?? String(pre.at), "pre_compact", reason);
			if (pre.invalid || deadline <= Date.now() || !isMain(summary, true)) {
				missed(pre.invalid ?? (deadline <= Date.now() ? "snapshot_expired" : "ineligible"));
				return;
			}
			// 超时以后即使原生端迟到也只有回收权，没有推理权。
			const captured = await Promise.race([
				this.consider(workspaceId, summary, policy, store, pre),
				new Promise<false>((resolve) => {
					timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
				}),
			]);
			if (!captured) missed(deadline <= Date.now() ? "snapshot_expired" : "boundary_unavailable");
		} catch {
			/* 绝不返回阻止压缩的指令，也不把失败转换为新输入。 */
		} finally {
			clearTimeout(timer);
		}
	}

	private async consider(
		workspaceId: string,
		summary: RuntimeTaskSessionSummary,
		policy: Policy,
		store: ReflectionStore,
		pre?: BeforeCompression,
		check?: SweepCheck,
	) {
		const id = summary.agentNativeConversationSessionIdentity;
		const transport = resolveRuntimeAgentSessionTransportFromSummary(summary);
		if (!id || !summary.runtimeSessionIncarnationId || !summary.workspacePath || this.stopped) return false;
		const context = await this.host.inspect(workspaceId, summary);
		const { cardId, createdAt } = context;
		if (!cardId || !createdAt || sessionMaintenanceCardBlock(context.cardContext)) return false;
		const deadline = pre ? pre.at + 500 : undefined;
		const timingNow = timing(summary, context.reclamationEligibleAtEpochMs);
		if (check && timingNow.status === "scheduled" && !timingNow.isDue) check.next = timingNow.targetAtEpochMs;
		const cold = !pre && timingNow.status === "scheduled" && timingNow.isDue;
		if (!pre && context.reclamationEligibleAtEpochMs !== null && Date.now() >= context.reclamationEligibleAtEpochMs)
			return true;
		const handoff = resolveLastAgentConversationUserHandoffObservation(summary);
		const since = Math.max(createdAt, policy.changedAt);
		let backup = false;
		const verifiedBackups: HandbackCandidate[] = [];
		const candidates =
			pre || !handoff
				? []
				: await listHandbacks({
						taskId: cardId,
						nativeSessionId: id.nativeSessionId,
						workspacePath: summary.workspacePath,
						since,
						until: handoff.observedAtMs,
						onBackup: (verified) => {
							backup = true;
							if (verified) verifiedBackups.push(verified);
						},
					});
		const records = [...candidates, ...verifiedBackups];
		if (!pre && !cold && summary.agentId !== "codex" && !records.length) return true;
		const gap = (reason: string, confirmed?: string, handoffKey?: string) => {
			for (const { result } of records) {
				if (result.operationId === confirmed) continue;
				const key = identity(workspaceId, cardId, createdAt, result.baseRef, result.taskTip);
				store.gap(cardId, policy.revision, key, "handback", reason, {
					handback: key,
					handoff: records.length === 1 ? handoffKey : undefined,
				});
			}
		};
		const unavailable = (reason: string) => {
			if (pre) {
				if (deadline !== undefined && deadline <= Date.now()) return false;
				store.gap(cardId, policy.revision, pre.turn ?? String(pre.at), "pre_compact", reason);
				return true;
			}
			const key = identity(createdAt, id.nativeSessionId, handoff);
			gap(reason, undefined, key);
			if (cold)
				store.gap(cardId, policy.revision, key, "before_cold", reason, {
					handoff: records.length <= 1 ? key : undefined,
				});
			// 交回原件可能迟到，短窗内继续核验原件。同一转录已确认超限时不重复解码。
			if (check && handoff && Date.now() - handoff.observedAtMs < 45_000) check.next = 0;
			return true;
		};
		// 原生对话另有连接归属，不能沿用终端转录或残留的 TUI 端点。只对实际触发记录缺口。
		if (transport === "codex_app_server_subprocess") return unavailable("native_chat_unavailable");
		if (check?.oversized) return unavailable("history_record_too_large");
		let boundary: Boundary | null;
		try {
			boundary = await readBoundary(summary, pre?.turn, candidates, { deadline, cold, backup });
		} catch (error) {
			if (error instanceof CodexTranscriptRecordTooLargeError) {
				if (check) check.oversized = true;
				return unavailable("history_record_too_large");
			}
			throw error;
		}
		if (!boundary) {
			if (pre) return false;
			// 刚刚交还时原生落盘可能尚未完成；超过时间窗不再反复扫描相同历史。
			gap("handback_boundary_missing");
			if (handoff && Date.now() - handoff.observedAtMs < 45_000) return false;
			if (cold)
				store.gap(
					cardId,
					policy.revision,
					identity(id.nativeSessionId, handoff),
					"before_cold",
					"boundary_unavailable",
				);
			return true;
		}
		const { receipt, ...visible } = boundary;
		const handback =
			!pre && receipt
				? await confirmHandback({
						taskId: cardId,
						nativeSessionId: id.nativeSessionId,
						workspacePath: summary.workspacePath,
						since,
						owner: {
							workspaceId,
							taskCreatedAt: createdAt,
							sessionId: summary.taskId,
							incarnation: summary.runtimeSessionIncarnationId,
						},
						receipt,
					})
				: null;
		gap("handback_not_visible", handback?.operationId);
		const triggers: ReflectionTrigger[] = [];
		if (pre) triggers.push("pre_compact");
		if (handback) triggers.push("handback");
		if (cold) triggers.push("before_cold");
		if (!triggers.length) {
			// 业务收据和转录的提交顺序并不固定，给同一闭合回合一次有界的补证机会。
			return receipt ? Date.now() - receipt.at >= 60000 : !handoff || Date.now() - handoff.observedAtMs >= 45_000;
		}
		const source: ReflectionSource = {
			...visible,
			truncated: visible.truncated || !!(handback && receipt?.result.truncated),
			workspaceId,
			taskId: cardId,
			taskCreatedAt: createdAt,
			sessionId: summary.taskId,
			incarnation: summary.runtimeSessionIncarnationId,
			nativeSessionId: id.nativeSessionId,
			agent: id.sourceAgentId as ReflectionSource["agent"],
			turnSequence: summary.agentResponseGenerationTurnSequence ?? 0,
			observedAt: Date.now(),
			handback,
		};
		// 快照已由分身拥有后，父线程可继续工作。冻结前仍核验同一进程、归属、取消和任务生命周期。
		const revalidate = async (owned = false) => {
			const sameOwner = (current: RuntimeTaskSessionSummary | null): current is RuntimeTaskSessionSummary => {
				if (
					!current ||
					this.stopped ||
					resolveRuntimeAgentSessionTransportFromSummary(current) !== transport ||
					current.pid !== summary.pid ||
					current.runtimeSessionIncarnationId !== source.incarnation ||
					current.agentNativeConversationSessionIdentity?.nativeSessionId !== source.nativeSessionId ||
					current.agentNativeConversationSessionIdentity?.sourceAgentId !== source.agent ||
					current.agentNativeConversationSessionIdentity?.transcriptPath !== id.transcriptPath ||
					current.codexNativeSessionControlEndpoint?.socketPath !==
						summary.codexNativeSessionControlEndpoint?.socketPath ||
					current.workspacePath !== summary.workspacePath ||
					(current.taskConversationSessionMetadata?.taskConversationSessionRole ?? "main") !== "main"
				)
					return false;
				if (owned) return resolveSessionFacets(current).liveness === "live";
				return (
					isMain(current, !!pre) &&
					(pre !== undefined || current.agentResponseGenerationTurnSequence === source.turnSequence)
				);
			};
			const current = this.host.current(workspaceId, summary.taskId);
			if (!sameOwner(current)) return false;
			const latest = await this.host.inspect(workspaceId, current);
			const block = sessionMaintenanceCardBlock(latest.cardContext);
			return (
				sameOwner(this.host.current(workspaceId, summary.taskId)) &&
				latest.cardId === cardId &&
				latest.createdAt === createdAt &&
				(!block ||
					(owned && (block === "queued_prompt_delivery_pending" || block === "background_agent_execution_active")))
			);
		};
		if ((deadline !== undefined && deadline <= Date.now()) || !(await revalidate())) return false;
		const observation = { source, triggers, revision: policy.revision };
		if (timingNow.status === "skip" || source.turnId.startsWith("observation:")) {
			store.observe(observation, timingNow.status === "skip" ? timingNow.reason : "no_native_boundary");
			return true;
		}
		const withinRetryWindow = () => !pre && handoff && Date.now() - handoff.observedAtMs < 60_000;
		const disposition = await this.runner.request(
			{
				...observation,
				summary,
				deadline,
				revalidate,
				reconsider: () => {
					if (withinRetryWindow()) this.checked.delete(identity(workspaceId, summary.taskId));
				},
				handleChildRequest: async (method, params, signal) => {
					const decision = await this.approvals.ask(source, method, params, signal);
					if (signal.aborted || !(await revalidate(true))) throw new Error("分身已停止或工作区归属已变化");
					return decision;
				},
				inFlight: resolveSessionFacets(summary).turnOwner === "agent",
			},
			store,
		);
		return disposition !== "retry" || !withinRetryWindow();
	}
}
