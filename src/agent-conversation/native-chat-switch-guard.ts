import { randomUUID } from "node:crypto";
import { resolveLastAgentConversationUserHandoffObservation } from "../core/agent-conversation-activity-observation";
import type { RuntimeAgentSessionTransport, RuntimeTaskSessionSummary } from "../core/api-contract";
import {
	hasActiveBackgroundWorkEvidence,
	resolveSessionFacets,
	resolveTaskSessionExecutionDisposition,
} from "../core/session-activity";
import type { readCodexSwitchSource } from "./codex-native-chat-switch";

type Source = Awaited<ReturnType<typeof readCodexSwitchSource>>;
type Reservation = {
	id: string;
	target: RuntimeAgentSessionTransport;
	phase: "waiting" | "switching" | "failed";
	source?: Source;
	cancel: () => void;
};
// 在队列读取交棒边沿之前占位。持久标记独立保存在卡片，运行时重启不会重建写入资格。
const active = new Map<string, Reservation>();
const dispatching = new Map<string, Set<object>>();
const key = (workspaceId: string, taskId: string) => JSON.stringify([workspaceId, taskId]);
export function currentNativeChatSwitch(workspaceId: string, taskId: string) {
	return active.get(key(workspaceId, taskId));
}
export function reserveNativeChatSwitch(workspaceId: string, taskId: string, target: RuntimeAgentSessionTransport) {
	const k = key(workspaceId, taskId);
	if (active.has(k) || dispatching.has(k)) throw new Error("已有切换或消息正在投递，请稍后重试。");
	const reservation: Reservation = {
		id: randomUUID(),
		target,
		phase: "waiting",
		cancel: () => {
			if (active.get(k) === reservation) active.delete(k);
		},
	};
	active.set(k, reservation);
	return reservation;
}

export async function dispatchUnlessSwitching(
	workspaceId: string,
	taskId: string,
	dispatch: () => Promise<void>,
	dispatcher: object = active,
) {
	const k = key(workspaceId, taskId);
	// 不同托管者之间由持久化的认领代次裁决，旧投递的迟到回执不能阻止新托管者取回队列。
	const owners = dispatching.get(k) ?? new Set<object>();
	if (active.has(k) || owners.has(dispatcher)) return;
	owners.add(dispatcher);
	dispatching.set(k, owners);
	try {
		await dispatch();
	} finally {
		owners.delete(dispatcher);
		if (!owners.size) dispatching.delete(k);
	}
}

// 手动重启、回收唤醒和切换共用这道本机临界区。调用方仍需校验持久预约。
export async function runWhileTransportStable<T>(workspaceId: string, taskId: string, action: () => Promise<T>) {
	let result: { value: T } | undefined;
	await dispatchUnlessSwitching(
		workspaceId,
		taskId,
		async () => {
			result = { value: await action() };
		},
		action,
	);
	if (!result) throw new Error("会话通道正在切换，请完成切换后重试。");
	return result.value;
}

export function switchReadiness(initial: RuntimeTaskSessionSummary, current: RuntimeTaskSessionSummary, live: boolean) {
	const identity = initial.agentNativeConversationSessionIdentity;
	if (
		!identity?.nativeSessionId ||
		identity.sourceAgentId !== initial.agentId ||
		current.agentId !== initial.agentId ||
		current.taskId !== initial.taskId ||
		current.agentNativeConversationSessionIdentity?.nativeSessionId !== identity.nativeSessionId ||
		current.sessionTransport !== initial.sessionTransport ||
		current.workspacePath !== initial.workspacePath ||
		current.runtimeSessionIncarnationId !== initial.runtimeSessionIncarnationId
	)
		throw new Error("执行者或会话身份已变化，未接管。");
	const receipt = current.agentConversationPromptSubmissionAcceptance;
	if (receipt?.status === "unconfirmed" || (!live && receipt?.status === "pending"))
		throw new Error("有消息未确认送达，请先核实。");
	const disposition = resolveTaskSessionExecutionDisposition(current);
	if (
		current.awaitingDispatchedBackgroundWork ||
		disposition === "waiting_background_work" ||
		disposition === "waiting_recovery"
	)
		throw new Error("会话正在等待后台结果或恢复，请完成后切换。");
	if (!live) {
		if (
			hasActiveBackgroundWorkEvidence(current.activeBackgroundWork) ||
			disposition === "awaiting_decision" ||
			resolveSessionFacets(current).liveness === "live"
		)
			throw new Error("无法确认旧会话已停止。");
		return "ready";
	}
	if (!current.runtimeSessionIncarnationId) throw new Error("无法确认当前执行者。");
	if (
		disposition === "running" ||
		disposition === "awaiting_decision" ||
		receipt?.status === "pending" ||
		current.codexNativeTurnVerificationPending ||
		hasActiveBackgroundWorkEvidence(current.activeBackgroundWork)
	)
		return "waiting";
	if (disposition !== "ready_for_review" && disposition !== "idle") throw new Error("会话尚未安全交棒。");
	if (resolveSessionFacets(initial).turnOwner === "agent") {
		const before = resolveLastAgentConversationUserHandoffObservation(initial);
		const next = resolveLastAgentConversationUserHandoffObservation(current);
		if (
			!next ||
			next.turnSequence < (initial.agentResponseGenerationTurnSequence ?? 0) ||
			(before && next.turnSequence <= before.turnSequence && next.observedAtMs <= before.observedAtMs)
		)
			return "waiting";
	}
	return "ready";
}
