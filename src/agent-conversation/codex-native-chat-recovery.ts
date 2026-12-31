import type { AcpConnectionRuntimeHandlers } from "../acp-client-session/acp-client-connection-runtime";
import type { NativeDecision } from "../acp-client-session/acp-pending-user-decision-broker";
import {
	type CodexAppServerRequestPort,
	readCodexConversationTurns,
} from "../codex-native-session-protocol/codex-native-conversation-history";
import type { CodexChatOwner } from "./codex-native-chat-owner";
import type { StructuredAgentConversationTaskConnection } from "./structured-agent-conversation-connection-runtime";

// 本地操作不占原生回合。切换模式只授权下一条主动发送的消息，先前排队的补充输入依旧在 Plan 下处理。
export function createNativeChatRecovery(
	binding: CodexChatOwner,
	port: CodexAppServerRequestPort,
	handlers: AcpConnectionRuntimeHandlers,
	connection: StructuredAgentConversationTaskConnection,
	assertIdle: () => void,
) {
	const state = binding.state;
	let pending: string | null = null;
	let claiming = false;
	function expire() {
		if (pending) handlers.onNativeRequestExpired?.(connection.taskId, pending);
		pending = null;
	}
	async function checkReceipt() {
		const receipt = state.input;
		if (!receipt || receipt.turn) return;
		const turns = await readCodexConversationTurns(port, connection.sessionId);
		assertIdle();
		const matches = turns.filter((turn) =>
			turn.items.some((item) => item.type === "userMessage" && item.clientId === receipt.clientId),
		);
		if (
			!matches[0] ||
			matches.length !== 1 ||
			matches[0].status === "inProgress" ||
			matches[0].id !== turns.at(-1)?.id
		)
			throw new Error("尚无唯一的已完成回合证据。请稍后再查，或放弃等待。");
		const previous = state.lastConfirmedTurnId;
		state.input = { ...receipt, turn: matches[0].id };
		state.lastConfirmedTurnId = matches[0].id;
		try {
			await binding.save();
		} catch (error) {
			state.lastConfirmedTurnId = previous;
			state.input = receipt;
			throw error;
		}
		handlers.onNativeReceipt?.(connection.taskId, receipt.event, connection.sessionId);
	}
	function offer() {
		if (pending || !handlers.onNativeDecision) return;
		const receipt = state.input;
		const unconfirmed = receipt && !receipt.turn;
		if (!unconfirmed && !state.proposedPlan) return;
		const requestId = unconfirmed ? `receipt-${receipt.clientId}` : `plan-${state.proposedPlan}`;
		pending = requestId;
		const decision: NativeDecision = {
			local: true,
			requestId,
			kind: "elicitation_form",
			promptMarkdown: unconfirmed
				? "未确认送达。查证仅按原生消息 ID 匹配。放弃只结束等待，原消息仍可能生效，手动重发可能重复执行。"
				: "当前处于规划模式。确认切换后请发送新指令开始执行，也可以直接输入修改意见继续规划。",
			options: unconfirmed
				? [
						{ optionId: "check", label: "重新查证", kind: "elicitation_choice" },
						{ optionId: "abandon", label: "放弃等待，允许手动重发", kind: "reject_once" },
					]
				: [
						{ optionId: "act", label: "确认切换到执行", kind: "elicitation_choice" },
						{ optionId: "plan", label: "继续规划", kind: "elicitation_choice" },
					],
			claim: async (resolution) => {
				claiming = true;
				try {
					await binding.verify(port);
					assertIdle();
					if (pending !== requestId) throw new Error("该项已失效。");
					if (unconfirmed) {
						if (resolution.optionId === "check") await checkReceipt();
						else if (resolution.optionId === "abandon" && state.input === receipt) {
							const abandoned = state.abandoned;
							state.abandoned = [...(abandoned ?? []), receipt];
							state.input = undefined;
							try {
								await binding.save();
							} catch (error) {
								state.abandoned = abandoned;
								state.input = receipt;
								throw error;
							}
							handlers.onNativeReceiptAbandoned?.(connection.taskId, receipt.event, connection.sessionId);
						}
					} else {
						const priorPlan = state.proposedPlan;
						const priorAwaiting = state.awaitingHumanExecution;
						const priorConfirmation = state.executionConfirmedAt;
						state.proposedPlan = undefined;
						state.awaitingHumanExecution = resolution.outcome === "selected" && resolution.optionId === "act";
						state.executionConfirmedAt = state.awaitingHumanExecution ? Date.now() : undefined;
						try {
							await connection.setSessionMode(state.awaitingHumanExecution ? "default" : "plan");
						} catch (error) {
							state.proposedPlan = priorPlan;
							state.awaitingHumanExecution = priorAwaiting;
							state.executionConfirmedAt = priorConfirmation;
							throw error;
						}
					}
				} finally {
					claiming = false;
				}
			},
		};
		void handlers.onNativeDecision(connection.taskId, decision).then(() => {
			if (pending === requestId) pending = null;
		});
	}
	return {
		offer,
		async beforeSubmit() {
			if (claiming) throw new Error("正在处理用户决定，请稍后再试。");
			if (state.input && !state.input.turn) {
				offer();
				throw new Error("上次消息未确认送达，请先核查原生记录。");
			}
			await binding.verify(port);
			assertIdle();
			if (claiming) throw new Error("正在处理用户决定，请稍后再试。");
		},
		expire() {
			if (claiming) throw new Error("正在处理用户决定，请稍后再试。");
			expire();
		},
	};
}
