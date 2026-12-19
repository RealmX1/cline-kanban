// 跨实例认领来的任务在本机启动 agent 时追加的事实说明。
//
// 为什么放在启动时追加的系统提示里、而不是激活后发一条消息：说明只是「环境变了」这件事实，不需要 agent 回应；
// 发消息要占一个回合（有费用），还得等会话起来。不要求 agent 核对或汇报：工作树、index 与会话材料都已由系统回读核对。
//
// 只在两种启动时出现，其余启动（B 上新建的会话、全新会话已经跑起来之后的续接）不加，避免重复与过时的信息：
// - 续接从来源迁来的原生对话：历史里有来源机器上的绝对路径，点明它们已失效；
// - 主会话没能原生续接（fallback 成全新会话）、这一次是全新启动：给出来源会话的阶段目标、最近进展、计划正文、最后一条
//   agent 回复与没迁过来的内容，让新会话接着做。

import { isHomeAgentSessionId } from "../core/home-agent-session";
import type { PeerTaskFreshMainSessionHandover } from "../core/peer-task-claim-local-contract";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";
import { isInitialPromptHandover } from "../core/task-main-session-handover-contract";
import { readPeerTaskClaimRecord } from "../peer-kanban-instance-access/peer-task-claim/peer-task-claim-record-store";
import { loadPersistedWorkspaceStateById } from "../state/workspace-state";
import { resolveAppendSystemPromptCommandPrefix } from "./append-system-prompt";

export type PeerInstanceClaimedTaskAppendSystemPromptOccasion =
	| { kind: "resumes_conversation_imported_from_source"; sourceRecordedWorkingDirectoryPaths: readonly string[] }
	| { kind: "starts_fresh_main_session_after_claim"; handover: PeerTaskFreshMainSessionHandover | null };

export function renderPeerInstanceClaimedTaskAppendSystemPrompt(input: {
	sourceInstanceDisplayName: string;
	workingDirectoryPath: string;
	occasion: PeerInstanceClaimedTaskAppendSystemPromptOccasion;
	commandPrefix: string;
}): string {
	const lines = [
		`本任务是从 Kanban 实例「${input.sourceInstanceDisplayName}」迁到本机的；迁移时工作树（含未提交改动）已由系统核对与来源一致。当前工作目录是 ${input.workingDirectoryPath}。`,
	];
	const occasion = input.occasion;
	if (occasion.kind === "resumes_conversation_imported_from_source") {
		lines.push(
			`对话历史里来源机器上的路径（${occasion.sourceRecordedWorkingDirectoryPaths.join("、")}）已经失效，按当前工作目录理解。`,
		);
		return lines.join("\n");
	}
	lines.push(
		`来源的原生对话没能迁过来，这是新会话：在工作树现有改动的基础上继续，不要从头重做；任务概况可用 \`${input.commandPrefix} task get-current-task\` 读取。`,
	);
	const handover = occasion.handover;
	if (handover?.phaseGoalText) lines.push(`来源会话的阶段目标：${handover.phaseGoalText}`);
	if (handover?.recentProgressTexts.length)
		lines.push(`来源会话最近的进展：${handover.recentProgressTexts.join("；")}`);
	if (handover?.untransferredItemTexts.length) lines.push(`没迁过来的：${handover.untransferredItemTexts.join("；")}`);
	// 计划正文与最后一条回复取自来源会话冻结那一刻，可能已经过时：以工作树与任务概况的现状为准。
	if (handover?.planText)
		lines.push(
			`来源会话的计划正文（迁移时取自来源，可能已过时，以工作树现状为准）：\n<source-session-plan>\n${handover.planText}\n</source-session-plan>`,
		);
	if (handover?.lastAgentMessageText)
		lines.push(
			`来源会话最后一条 agent 回复（迁移时取自来源，可能已过时）：\n<source-session-last-agent-message>\n${handover.lastAgentMessageText}\n</source-session-last-agent-message>`,
		);
	return lines.join("\n");
}

// 读不到卡、卡不是认领来的、或这次启动不属于上面两种 ⇒ null；任何错误都不阻断启动。
export async function resolvePeerInstanceClaimedTaskAppendSystemPrompt(input: {
	workspaceId: string | undefined;
	workspaceTaskId: string;
	taskConversationSessionId: string;
	workingDirectoryPath: string;
	// 本次按原生身份续接既有对话。
	launchResumesRecordedNativeConversation: boolean;
	// 本次是全新开局（不续接、不分叉、不播种）。
	launchStartsFreshConversation: boolean;
}): Promise<string | null> {
	if (!input.workspaceId || isHomeAgentSessionId(input.workspaceTaskId)) return null;
	if (!input.launchResumesRecordedNativeConversation && !input.launchStartsFreshConversation) return null;
	try {
		const { board, sessions } = await loadPersistedWorkspaceStateById(input.workspaceId);
		const card = board.columns
			.flatMap((column) => column.cards)
			.find((candidate) => candidate.id === input.workspaceTaskId);
		const transfer = card?.taskPeerInstanceOwnershipTransfer;
		// 激活的认领卡，以及来源不可用时复制出来的独立卡（同样导入了会话）。
		const isExecutableClaimedCard =
			(transfer?.role === "claimed_from_peer_instance" && transfer.phase === "active") ||
			transfer?.role === "copied_from_peer_instance_without_release_evidence";
		if (!card || !transfer || !isExecutableClaimedCard) return null;
		let occasion: PeerInstanceClaimedTaskAppendSystemPromptOccasion | null = null;
		if (input.launchResumesRecordedNativeConversation) {
			const paths =
				sessions[input.taskConversationSessionId]
					?.agentNativeConversationTranscriptWorkingDirectoryPathsRecordedOnOtherKanbanInstances ?? [];
			if (paths.length)
				occasion = {
					kind: "resumes_conversation_imported_from_source",
					sourceRecordedWorkingDirectoryPaths: paths,
				};
		} else {
			const mainSessionId = resolveMainTaskConversationSessionId(card);
			// 原题接任者与认领当时的首次启动不同，不能把来源报告作为系统指导带入。
			const handover = card.taskMainSessionHandover;
			if (
				handover?.targetTaskConversationSessionId === input.taskConversationSessionId &&
				isInitialPromptHandover(handover.destination)
			)
				return null;
			// 全新会话第一次跑起来之后，主会话就有了本机的原生身份；之后再全新启动不再重复这份交接。
			if (
				transfer.mainSessionContinuation === "fresh_session" &&
				mainSessionId === input.taskConversationSessionId &&
				!sessions[mainSessionId]?.agentNativeConversationSessionIdentity
			)
				occasion = {
					kind: "starts_fresh_main_session_after_claim",
					handover:
						(await readPeerTaskClaimRecord(transfer.claimId))?.sessionImport?.freshMainSessionHandover ?? null,
				};
		}
		if (!occasion) return null;
		return renderPeerInstanceClaimedTaskAppendSystemPrompt({
			sourceInstanceDisplayName: transfer.sourcePeerInstance.displayName,
			workingDirectoryPath: input.workingDirectoryPath,
			occasion,
			commandPrefix: resolveAppendSystemPromptCommandPrefix(),
		});
	} catch {
		return null;
	}
}
