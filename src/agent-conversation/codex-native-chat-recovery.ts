import { createHash } from "node:crypto";
import type { AcpConnectionRuntimeHandlers } from "../acp-client-session/acp-client-connection-runtime";
import type { NativeDecision } from "../acp-client-session/acp-pending-user-decision-broker";
import {
	type CodexAppServerRequestPort,
	type CodexNativeConversationTurn,
	readCodexConversationTurns,
} from "../codex-native-session-protocol/codex-native-conversation-history";
import type { CodexChatOwner } from "./codex-native-chat-owner";
import type { StructuredAgentConversationTaskConnection } from "./structured-agent-conversation-connection-runtime";

// 绑定中只保存提案指纹。恢复时从原生历史重取正文，禁止用旧回合占位符重建审批。
function planVersion(thread: string, turn: string, item: string, text: string) {
	return createHash("sha256")
		.update(JSON.stringify([thread, turn, item, text]))
		.digest("hex");
}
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
	let planText: string | undefined;
	function propose(turn: string, item: string, text: string) {
		const thread = connection.sessionId;
		state.proposal = { thread, turn, item, version: planVersion(thread, turn, item, text), approved: false };
		planText = text;
	}
	async function restore(turn?: CodexNativeConversationTurn) {
		const plans = turn?.items.filter((item) => item.type === "plan");
		const item = plans?.[0];
		// 仅在旧宿主退出、全量历史已通过边界检查、最后一轮仍是同一份正式计划时恢复重试资格。
		const receipt = state.input;
		if (
			receipt?.approvedPlanVersion &&
			!receipt.turn &&
			state.mode === "default" &&
			turn?.status === "completed" &&
			turn.id === state.lastConfirmedTurnId &&
			plans?.length === 1 &&
			item &&
			typeof item.text === "string" &&
			planVersion(connection.sessionId, turn.id, item.id, item.text) === receipt.approvedPlanVersion
		) {
			const previous = { proposal: state.proposal, input: state.input, abandoned: state.abandoned };
			propose(turn.id, item.id, item.text);
			if (state.proposal) state.proposal.approved = true;
			state.input = undefined;
			state.abandoned = [...(state.abandoned ?? []), receipt];
			try {
				await binding.save();
			} catch (error) {
				Object.assign(state, previous);
				throw error;
			}
			handlers.onNativeReceiptAbandoned?.(connection.taskId, receipt.event, connection.sessionId);
		}
		const proposal = state.proposal;
		if (!proposal) return;
		if (
			turn?.id === proposal.turn &&
			turn.status === "completed" &&
			proposal.thread === connection.sessionId &&
			plans?.length === 1 &&
			item?.id === proposal.item &&
			typeof item.text === "string" &&
			state.mode === (proposal.approved ? "default" : "plan") &&
			proposal.version === planVersion(connection.sessionId, turn.id, item.id, item.text)
		) {
			planText = item.text;
			return item.id;
		}
		state.proposal = undefined;
		await binding.save();
	}
	function assertProposal(version?: string) {
		if (state.proposal || version) {
			if (!version || state.proposal?.version !== version || !state.proposal.approved)
				throw new Error("请先处理当前版本的计划，或选择继续修改。");
		}
	}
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
			throw new Error(
				receipt.approvedPlanVersion
					? "尚未确认执行。稍后再查，或停止并恢复原会话以核对完整历史。"
					: "尚无唯一的已完成回合证据。请稍后再查，或放弃等待。",
			);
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
		const proposal = unconfirmed ? undefined : state.proposal;
		if (!unconfirmed && (!proposal || !planText)) return;
		const requestId = unconfirmed ? `receipt-${receipt.clientId}` : `plan-${proposal?.version}`;
		pending = requestId;
		const decision: NativeDecision = {
			local: true,
			...(proposal ? { nativePlan: { version: proposal.version, approved: proposal.approved } } : {}),
			requestId,
			kind: "elicitation_form",
			promptMarkdown: unconfirmed
				? receipt.approvedPlanVersion
					? "已批准并切换到 Act，执行结果待核实。请按原生消息 ID 查证，不会再次发起执行。"
					: "未确认送达。查证仅按原生消息 ID 匹配。放弃只结束等待，原消息仍可能生效，手动重发可能重复执行。"
				: (planText ?? ""),
			options: unconfirmed
				? [
						{ optionId: "check", label: "重新查证", kind: "elicitation_choice" },
						...(receipt.approvedPlanVersion
							? []
							: [{ optionId: "abandon", label: "放弃等待，允许手动重发", kind: "reject_once" as const }]),
					]
				: [
						{
							optionId: "act",
							label: proposal?.approved ? "重试执行" : "批准并执行",
							kind: "elicitation_choice",
						},
						{ optionId: "plan", label: "继续修改", kind: "elicitation_choice" },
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
						if (
							!proposal ||
							state.proposal !== proposal ||
							state.thread !== proposal.thread ||
							state.lastConfirmedTurnId !== proposal.turn
						)
							throw new Error("计划版本已失效。");
						const approve = resolution.optionId === "act";
						state.proposal = approve ? { ...proposal, approved: true } : undefined;
						try {
							await connection.setSessionMode(approve ? "default" : "plan");
						} catch (error) {
							state.proposal = proposal;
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
		propose,
		restore,
		assertProposal,
		async beforeSubmit(version?: string) {
			assertProposal(version);
			if (claiming) throw new Error("正在处理用户决定，请稍后再试。");
			if (state.input && !state.input.turn) {
				offer();
				throw new Error("上次消息未确认送达，请先核查原生记录。");
			}
			await binding.verify(port);
			assertProposal(version);
			assertIdle();
			if (claiming) throw new Error("正在处理用户决定，请稍后再试。");
		},
		expire() {
			if (claiming) throw new Error("正在处理用户决定，请稍后再试。");
			expire();
		},
	};
}
