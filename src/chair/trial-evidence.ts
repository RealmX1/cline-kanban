import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { submittedPromptSha256 } from "../agent-session-history/codex-prompt-submission-acceptance-reconciliation";
import { readBacklogTaskStartReadinessOperation } from "../backlog-task-start-readiness/backlog-task-start-readiness-operation-store";
import { preservePersistedAgentWorkProgressEntriesAgainstStaleSnapshot } from "../core/agent-work-progress";
import type { RuntimeTaskSessionSummary } from "../core/api-contract";
import { isTaskCardMovedOutToPeerInstance } from "../core/peer-task-claim-contract";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";
import {
	getTaskMessageInjectionLedgerPath,
	readTaskMessageInjectionLedger,
} from "../core/task-message-injection-ledger";
import { readMonitoringProjection } from "../dispatched-work-monitoring/monitoring-store";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { getWorkspaceDirectoryPath, readRegisteredWorkspaceBoardAndSessionsReadOnly } from "../state/workspace-state";
import {
	readJsonFileIfPresent,
	withRecordsFileLock,
	writeJsonFileAtomic,
} from "../user-intent-records/records-storage";
import { type DependentTask, isSameDependentTask } from "../user-intent-records/task-decision-dependencies";
import { sha256Hex } from "../user-intent-records/utterance-index";
import type { LocalAuthority, LocalControl } from "./local";
import { candidateSchema, inspectCandidate } from "./trial-candidate";
import { readAlertHistory } from "./trial-evidence-monitoring";
import { type Observation, readWindow, updateWindows, windowSchema } from "./trial-evidence-native";

export type TrialEvidenceScope = DependentTask & {
	root: string;
	instanceId: string;
	delegationId: string;
	activatedAt: number;
	intentRoot: string;
	workspacePath: string;
	reference: string;
	startId?: string;
	initialPromptSha256?: string;
	liveSummary?: (sessionId: string) => RuntimeTaskSessionSummary | null;
	readDeliveries?: () => Promise<Deliveries>;
};
type Deliveries = readonly { deliveryId: string; status: string; revisionDigest?: string }[];

// 回报只携带运行时核实的状态。原生文字、进展正文及监控详情均不送入模型。
const descriptions = {
	initial: "执行卡已收到原要求",
	instruction: "执行卡已收到跟进消息",
	progress: "执行卡已登记进展",
	completed: "执行卡一轮工作已结束，交付结果另行核实",
	alert: "执行卡出现监控事项",
	closed: "执行卡的监控事项已关闭",
};
const eventSchema = z
	.object({
		id: z.string().uuid(),
		source: z.string().regex(/^[a-f0-9]{64}$/u),
		kind: z.enum(["received", "progress", "completed"]),
		label: z.enum(["initial", "instruction", "progress", "completed", "alert", "closed"]),
		at: z.number().int().nonnegative(),
		attemptedAt: z.number().nullable(),
		turn: z.string().min(1).nullable(),
		confirmed: z.boolean(),
		delivery: z.string().optional(),
	})
	.strict();
const evidenceSchema = z
	.object({
		v: z.literal(1),
		scope: z.string(),
		prompt: z.string().nullable(),
		windows: z.array(windowSchema),
		alertOffsets: z.record(z.string(), z.number().int().nonnegative()),
		events: z.array(eventSchema),
		gap: z.boolean(),
		candidate: candidateSchema.nullable(),
	})
	.strict();
type Evidence = z.infer<typeof evidenceSchema>;
type Event = z.infer<typeof eventSchema>;
type Deliver = (report: { requestId: string; text: string; source: string }) => Promise<string | null>;
const unknown = "交付结果未知";

export function createTrialEvidence(target: TrialEvidenceScope) {
	const { delegationId, root, workspaceId, taskId, taskCreatedAt, activatedAt, startId } = target;
	// 只有明确未拉起的重试才换首启号。重签继续读原账，未使用首启号的调用沿用原路径。
	const identity = startId === undefined ? delegationId : JSON.stringify([delegationId, startId]);
	const path = join(root, `trial-evidence-${sha256Hex(identity)}.json`);
	const scope = sha256Hex(
		JSON.stringify([
			target.instanceId,
			workspaceId,
			taskId,
			taskCreatedAt,
			delegationId,
			activatedAt,
			target.reference,
			startId,
			target.workspacePath,
		]),
	);
	async function load(): Promise<Evidence> {
		const data = await readJsonFileIfPresent(path);
		const state = evidenceSchema.parse(
			data ?? { v: 1, scope, prompt: null, windows: [], alertOffsets: {}, events: [], gap: true, candidate: null },
		);
		if (state.scope !== scope) throw new Error("回报所属委托不符");
		return state;
	}
	const update = (change: (state: Evidence) => Promise<void>) =>
		withRecordsFileLock(path, async () => {
			const state = await load();
			const before = JSON.stringify(state);
			await change(state);
			if (JSON.stringify(state) !== before) await writeJsonFileAtomic(path, evidenceSchema.parse(state));
		});
	const readMonitoring: NonNullable<LocalAuthority["readMonitoring"]> = async () => {
		const items = await readMonitoringProjection();
		return (
			items?.filter(
				({ subject: s }) =>
					s.instanceId === target.instanceId &&
					s.workspaceId === workspaceId &&
					s.taskId === taskId &&
					s.taskCreatedAt === taskCreatedAt,
			) ?? null
		);
	};
	const verifyReporter: LocalAuthority["verifyReporter"] = async (task, source, kind) => {
		if (!isSameDependentTask(task, target) || task.workspaceId !== workspaceId) return null;
		return (await load()).events.find((e) => e.source === source && e.kind === kind)?.at ?? null;
	};
	const readBack: NonNullable<LocalAuthority["readBack"]> = async (id, request, source) => {
		if (id !== delegationId) return null;
		return (await load()).events.find((e) => e.source === source && e.id === request)?.turn ?? null;
	};
	let probeAfter = 0;
	async function collect(state: Evidence, deliveries?: Deliveries) {
		// 首启前先封存已签发的合并正文。重启沿用原账，缺失时不能从现在的卡面反推出曾经交付的内容。
		if (target.initialPromptSha256) {
			state.prompt ??= target.initialPromptSha256;
			if (state.prompt !== target.initialPromptSha256) throw new Error("首启内容已变化");
		}
		if (startId && !state.prompt) throw new Error("缺少原首启依据");
		const snapshot = await readRegisteredWorkspaceBoardAndSessionsReadOnly(getRuntimeHomePath(), workspaceId);
		const captured = Date.now();
		const card = snapshot.board?.columns.flatMap((c) => c.cards).find((c) => c.id === taskId);
		if (
			!card ||
			card.createdAt !== taskCreatedAt ||
			card.agentId !== "codex" ||
			isTaskCardMovedOutToPeerInstance(card)
		)
			throw new Error("试用卡归属有变");
		state.prompt ??= submittedPromptSha256(card.prompt);
		const seen = new Set(state.events.map((e) => e.source));
		let received = state.events.some((e) => e.label === "initial");
		let completed = false;
		const record = ({ kind, key, label, at, delivery }: Observation) => {
			if (label === "initial") received = true;
			if (startId && !received && (label === "completed" || label === "progress")) return;
			const source = sha256Hex(JSON.stringify([scope, label, key]));
			if (seen.has(source)) return;
			seen.add(source);
			if (kind === "completed") completed = true;
			state.events.push({
				id: randomUUID(),
				source,
				kind,
				label,
				at,
				attemptedAt: null,
				turn: null,
				confirmed: false,
				delivery,
			});
		};
		// 各来源独立保持游标。监控档案坏行不应抹掉已落盘的原生回报，反之亦然。
		const alerts = await readAlertHistory(target, state.alertOffsets, record).catch(() => false);
		updateWindows(state.windows, card, activatedAt, captured);
		let handed: string | null = null;
		let verifiedFirst = true;
		if (startId && !state.windows[0].gapBefore && !received) {
			const launch = await readBacklogTaskStartReadinessOperation(workspaceId, taskId, taskCreatedAt).catch(
				() => null,
			);
			const at = launch?.agentProcessLaunchMayHaveBegunAtEpochMs;
			if (
				!launch ||
				!at ||
				at < activatedAt ||
				launch.launchedWithoutInitialPrompt ||
				launch.acceptedRequestOriginEvidence.verifiedChairOperation !== startId ||
				launch.initialPromptSha256 !== state.prompt
			)
				verifiedFirst = false;
			else {
				handed = launch.handedInitialPromptSha256 ?? null;
				state.windows[0].from = at;
			}
		}
		const accepted = new Set(state.events.flatMap((e) => (e.delivery ? [e.delivery] : [])));
		const delivered = new Map(
			(deliveries ?? (await target.readDeliveries?.()) ?? [])
				.filter((d) => (d.status === "delivered" || d.revisionDigest) && !accepted.has(sha256Hex(d.deliveryId)))
				.map((d) => [d.deliveryId, d] as const),
		);
		const ledger = delivered.size
			? (
					await readTaskMessageInjectionLedger(
						getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(workspaceId)),
					)
				).filter((r) => {
					const item = delivered.get(r.idempotency_key);
					return item && (item.status === "delivered" || item.revisionDigest === r.prompt_sha256);
				})
			: [];
		let complete = alerts && verifiedFirst;
		for (const [i, window] of state.windows.entries()) {
			if (window.gapBefore) complete = false;
			if ((i === 0 && !verifiedFirst) || state.windows[i + 1]?.gapBefore) continue;
			const prior = snapshot.sessions[window.session];
			const live = target.liveSummary?.(window.session);
			const summary = live
				? {
						...live,
						agentWorkProgressEntries: preservePersistedAgentWorkProgressEntriesAgainstStaleSnapshot(
							prior?.agentWorkProgressEntries,
							live.agentWorkProgressEntries,
						),
					}
				: prior;
			const offset = window.native?.offset;
			const ready = await readWindow(
				window,
				card,
				summary,
				ledger,
				i === 0 && !window.gapBefore && window.session === taskId,
				state.prompt,
				handed,
				record,
			).catch(() => false);
			if (window.native?.offset !== offset) window.observedThrough = captured;
			if (!ready) complete = false;
		}
		state.events.sort((a, b) => a.at - b.at);
		state.gap = !complete || (!!startId && !received);
		const session = snapshot.sessions[resolveMainTaskConversationSessionId(card)];
		if (
			session?.workspacePath &&
			card.worktreeMode !== "inplace" &&
			complete &&
			received &&
			(completed || Date.now() >= probeAfter)
		) {
			state.candidate = await inspectCandidate(target, session.workspacePath, state.candidate);
			// 未核实的工作不需要随每次终端输出重复检查 Git。新完成的回合可提前唤醒。
			// 已核实的结果不跨观察复用，改口、脏树或收据失效时必须立即撤下。
			probeAfter = state.candidate?.ready ? 0 : Date.now() + 15_000;
		}
	}
	const observe = (deliveries?: Deliveries) =>
		update(async (state) => {
			state.gap = true;
			if (state.candidate) state.candidate.ready = false;
			try {
				await collect(state, deliveries);
			} catch {
				state.gap = true;
			}
		});
	function mark(event: Event, change: (current: Event) => void) {
		return update(async (state) => {
			const entry = state.events.find((e) => e.id === event.id && e.source === event.source);
			if (!entry) throw new Error("回报记录缺失");
			change(entry);
		});
	}
	async function send(control: LocalControl, deliver: Deliver, active: () => boolean) {
		for (const event of (await load()).events) {
			if (event.confirmed) continue;
			if (!active()) return;
			const { source, kind, id, at } = event;
			const submit = () => control.report(delegationId, { source, kind, id, at });
			let receipt = await submit();
			if (receipt.terminal_delivery_status === "accepted_pending_submit_confirmation" && !event.turn) {
				if (!event.attemptedAt)
					await mark(event, (e) => {
						e.attemptedAt = Date.now();
					});
				if (!active()) return;
				// 角色账本和主持授权均已解锁。故障续办仍用同一个请求号在原讨论核查。
				const turn = await deliver({ requestId: id, source, text: descriptions[event.label] });
				// 首次失联先让出给本人输入。之后仍无证据的那一笔单独待查，不得堵住后续回报。
				if (!turn && event.attemptedAt) continue;
				if (!turn) return;
				await mark(event, (e) => {
					if (e.turn && e.turn !== turn) throw new Error("回报接收回合有冲突");
					e.turn = turn;
				});
				if (!active()) return;
				receipt = await submit();
			}
			if (receipt.terminal_delivery_status !== "delivered_and_submit_confirmed") return;
			await mark(event, (e) => {
				e.confirmed = true;
			});
		}
	}
	let inFlight: Promise<void> | undefined;
	function pump(control: LocalControl, deliver: Deliver, active: () => boolean) {
		inFlight ??= send(control, deliver, active).finally(() => {
			inFlight = undefined;
		});
		return inFlight;
	}
	async function projection() {
		const state = await load();
		const reports = state.events
			.slice(-6)
			.map(
				(e) =>
					descriptions[e.label] +
					(e.confirmed
						? "，全局 Agent 已收到"
						: e.attemptedAt
							? "，全局 Agent 接收情况未知"
							: "，等待交给全局 Agent"),
			);
		if (state.gap) reports.push("部分回报来源待核实");
		const received = state.events.some((e) => e.label === "initial");
		if (startId && !received)
			reports.push(
				state.windows[0]?.native?.observedInput
					? "首条消息与确认的要求不符，已暂停向执行卡发消息。请核对原会话。"
					: "还没有核实执行卡收到完整要求，暂不向执行卡发消息。",
			);
		const older = new Map<string, number>();
		for (const e of state.events.slice(0, -6)) {
			if (e.confirmed) continue;
			const status = descriptions[e.label] + (e.attemptedAt ? "，全局 Agent 接收情况未知" : "，等待交给全局 Agent");
			older.set(status, (older.get(status) ?? 0) + 1);
		}
		for (const [status, count] of older) reports.push(`较早的 ${count} 条回报中，${status}`);
		return {
			reports,
			received: received || undefined,
			candidate: !state.gap && state.candidate?.ready ? "已核验，可交付" : unknown,
		};
	}
	async function acknowledged() {
		const state = await load();
		return new Set(state.events.flatMap((e) => (e.delivery ? [e.delivery] : [])));
	}
	return { observe, readMonitoring, verifyReporter, readBack, pump, projection, acknowledged };
}
