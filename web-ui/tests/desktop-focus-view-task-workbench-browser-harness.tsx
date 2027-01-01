import { SideSessionCreationWorkbench } from "../src/components/side-session-creation-workbench";
import { NonModalFloatingFormWindowHostProvider } from "../src/components/non-modal-floating-form-window-host-provider";
import { replaceTaskResourceUsageSnapshots } from "../src/stores/task-resource-usage-snapshot-store";
import { Terminal } from "@xterm/xterm";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { CardDetailView } from "../src/components/card-detail-view";
import { TaskCommentsDialogProvider } from "../src/components/task-comments-dialog-provider";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { LayoutCustomizationsProvider, useLayoutCustomizations } from "../src/resize/layout-customizations";
import type { RuntimeProjectSummary, RuntimeTaskChatMessage, RuntimeTaskSessionSummary } from "../src/runtime/types";
import { setTaskWorkspaceSnapshot } from "../src/stores/workspace-metadata-store";
import type { BoardCard, CardSelection } from "../src/types";
import "../src/styles/globals.css";

const terminals: Terminal[] = [];
const openTerminal = Terminal.prototype.open;
Terminal.prototype.open = function (parent) { openTerminal.call(this, parent); terminals.push(this); };
Object.assign(window, {readWorkbenchTerminalCount: () => terminals.length, readWorkbenchTerminalColumns: () => terminals[0]?.cols});
Object.assign(window, { readWorkbenchTerminalGeometry: () => [terminals[0]?.cols, terminals[0]?.rows] });
Object.assign(window, {
	scrollWorkbenchAway: async () => {
		const terminal=terminals[0]!;
		await new Promise<void>(resolve=>terminal.write("终端输出\r\n".repeat(160),resolve));
		terminal.scrollToTop();
	},
	writeWorkbenchOptions: async () => {
		const terminal = terminals[0]!;
		const options = ["1. Continue", "2. Cancel", "3. Go back"];
		const start = terminal.rows - options.length;
		await new Promise<void>((resolve) => terminal.write(
			"\x1b[" + (start + 1) + ";1H" + options.join("\r\n"), resolve,
		));
		const buffer = terminal.buffer.active;
		return options.map((_, i) => buffer.getLine(buffer.viewportY + start + i)?.translateToString(true));
	},
});
const scenario = new URLSearchParams(location.search);
const focusedTaskProject: RuntimeProjectSummary = {
	id: "isolated-workbench",
	name: "当前任务所属的超长项目名称 LongUnbreakableProjectNameForSessionToolbar".repeat(2),
	path: "/isolated/workbench",
	availability: { status: "available" },
	taskCounts: { backlog: 0, in_progress: 1, review: 0, validation: 0, trash: 0 },
	inProgressTaskDetails: [],
	crossProjectTaskSwitcherEntries: [],
};
const actionInvocations: string[] = [];
Object.assign(window, {readTaskActionInvocations: () => actionInvocations});
const card: BoardCard = {id: "workbench-test-task", title: "任务工作台布局验证", prompt: "隔离浏览器验证", agentId: "codex", startInPlanMode: false, baseRef: "main", createdAt: Date.now(), updatedAt: 1};
const stage = scenario.get("column");
const columnId = stage === "review" || stage === "validation" || stage === "trash" ? stage : "in_progress";
if (scenario.has("auto_review")) Object.assign(card, {autoReviewEnabled: true, autoReviewMode: "commit"});
if (scenario.has("shelved")) card.taskShelvingState = {isShelved: true, lastChangedAt: 1};
const column = {id: columnId, title: columnId, cards: [card]};
Object.assign(window, {readWorkbenchTaskCard: () => card});
const selection: CardSelection = {card, column, allColumns: [column]};
const summary: RuntimeTaskSessionSummary = {taskId: card.id, agentId: "codex", state: "running", turnOwner: "agent", liveness: "live", userTurnKind: null, workspacePath: "/isolated/workbench", pid: 1, startedAt: Date.now(), updatedAt: Date.now(), lastOutputAt: Date.now(), reviewReason: null, exitCode: null, lastHookAt: null, latestHookActivity: null, latestTurnCheckpoint: null, previousTurnCheckpoint: null};
if (scenario.has("empty_terminal")) {
	Object.assign(summary, { turnOwner: null, liveness: "interrupted", userTurnKind: null, pid: null });
}
if (scenario.has("legacy_native_history")) {
	Object.assign(summary, { state: "awaiting_review", turnOwner: "user", liveness: "exited", userTurnKind: "review", pid: null });
}
if (scenario.has("acp")) { card.agentId = "omp"; summary.agentId = "omp"; summary.sessionTransport = "acp_stdio_subprocess"; }
if (scenario.has("compact")) {
    summary.agentCurrentWorkPhaseGoal = {goalText: "验证长阶段目标在单行中截断，并在详情中保留全部内容，浮层不得改变终端的实际高度。", source: "agent_explicit_declaration", updatedAt: Date.now(), owningKanbanTaskConversationSessionId: card.id, owningNativeConversationSessionId: null};
    replaceTaskResourceUsageSnapshots([{workspaceId: "isolated-workbench", attributedTaskCardId: card.id, sampledAtEpochMs: Date.now(), attributedProcessCount: 3, residentSetSizeKibibytesSumUpperBound: 300000, cpuPercentOfOneCoreOverLastSampleInterval: 12, agentHarnessRootPhysicalFootprintBytes: null, survivedSessionRootExitProcessCount: 1, survivedSessionRootExitResidentSetSizeKibibytesSum: 1024, processCountByProcessClassification: {agent_harness_root_process: 1}, residentSetSizeKibibytesSumUpperBoundByProcessClassification: {agent_harness_root_process: 300000}, mcpServerInstances: []}]);
}
const sideSummary: RuntimeTaskSessionSummary = {...summary, taskId: "workbench-side-session", taskConversationSessionMetadata: {workspaceTaskId: card.id, taskConversationSessionRole: "by_the_way", taskConversationSessionContextSource: "started_from_scratch", parentTaskConversationSessionId: null, mainSessionOriginTurnNumber: 1, mainSessionOriginUserMessagePreview: card.prompt, latestUserMessagePreview: "侧会话验证"}};
setTaskWorkspaceSnapshot({taskId: card.id, path: "/isolated/workbench", changedFiles: columnId === "review" ? 1 : 0, additions: 0, deletions: 0, commitsAheadOfBaseRef: 0, commitsBehindBaseRef: 0});
// 同一个详情视图连续接收新选卡，和真实切卡一样保留两张卡的活会话摘要。
const chatCards = [card, { ...card, id: "another-task", createdAt: card.createdAt + 1 }];
const chatSessions = Object.fromEntries(
	chatCards.map(({ id }) => [
		id,
		{
			...summary,
			taskId: id,
			sessionTransport: "codex_app_server_subprocess",
			runtimeSessionIncarnationId: id,
		} satisfies RuntimeTaskSessionSummary,
	]),
);
async function loadMessages(taskId: string): Promise<RuntimeTaskChatMessage[]> {
	return [
		{
			id: taskId,
			role: "assistant",
			content: `当前会话 ${taskId}`,
			createdAt: 1,
			projection: { workspaceTaskId: taskId, conversationSessionId: taskId, generation: taskId, sequence: 1 },
		},
	];
}
function NativeChatWorkbench() {
	const [index, setIndex] = useState(0);
	const active = chatCards[index]!;
	const chatColumn = { ...selection.column, cards: chatCards };
	return (
		<div className="flex h-dvh flex-col overflow-hidden">
			<button type="button" onClick={() => setIndex((value) => 1 - value)}>切换对话任务</button>
			<CardDetailView
				selection={{ card: active, column: chatColumn, allColumns: [chatColumn] }}
				currentProjectId={scenario.has("remote") ? "kimqcvgglqm5~isolated-workbench" : "isolated-workbench"}
				workspacePath="/isolated/workbench"
				selectedAgentId="codex"
				sessionSummary={chatSessions[active.id]!}
				taskSessions={chatSessions}
				onLoadAgentConversationChatMessages={loadMessages}
				onSendAgentConversationChatMessage={async () => ({ ok: false, message: "隔离环境禁止发送" })}
				onSessionSummary={() => {}}
				onMoveToTrash={() => {}}
				bottomTerminalOpen={false}
				bottomTerminalTaskId={null}
				bottomTerminalSummary={null}
				onBottomTerminalClose={() => {}}
			/>
		</div>
	);
}

function Harness() {
	const [changesOpen, setChangesOpen] = useState(false);
	const [isBoardScopeAllProjectsSelected, setIsBoardScopeAllProjectsSelected] = useState(true);
	const [workbenchSummary, setWorkbenchSummary] = useState(summary);
	if (scenario.has("legacy_native_history")) {
		Object.assign(window, {
			publishWorkbenchAuthoritativeNativeHistoryBinding: () => setWorkbenchSummary((current) => ({
				...current,
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "codex", nativeSessionId: "bound-native-id", transcriptPath: "/isolated/authority", observedAt: 1,
				},
			})),
		});
	}
	const {resetLayoutCustomizations} = useLayoutCustomizations();
	if (scenario.has("native_chat")) return <NativeChatWorkbench />;
	return <div className="flex h-dvh flex-col overflow-hidden bg-surface-0 text-text-primary">
		<header className="flex h-10 shrink-0 gap-3 px-3"><button type="button" onClick={() => setChangesOpen((value) => !value)}>Changes</button><button type="button" onClick={resetLayoutCustomizations}>重置布局</button></header>
		<CardDetailView boardScopeFocusedTaskProject={scenario.has("project_navigation") && isBoardScopeAllProjectsSelected ? focusedTaskProject : null} onNarrowToFocusedTaskProject={() => {actionInvocations.push(`project:${focusedTaskProject.id}`); setIsBoardScopeAllProjectsSelected(false);}} onBackToBoard={scenario.has("back_to_board") ? () => actionInvocations.push("back") : undefined} onRestoreTaskFromTrash={(taskId) => actionInvocations.push(`restore:${taskId}`)} selection={selection} currentProjectId="isolated-workbench" workspacePath="/isolated/workbench" selectedAgentId="codex" sessionSummary={workbenchSummary} taskSessions={{[card.id]: workbenchSummary, ...(scenario.has("side") ? {[sideSummary.taskId]: sideSummary} : {})}} onSessionSummary={() => {}} onMoveToTrash={() => actionInvocations.push("done")} onMoveToValidation={() => actionInvocations.push("validation")} onAgentCommitTask={() => actionInvocations.push("commit")} onAgentOpenPrTask={() => actionInvocations.push("pr")} bottomTerminalOpen={false} bottomTerminalTaskId={null} bottomTerminalSummary={null} onBottomTerminalClose={() => {}} isTaskChangesSidebarOpen={changesOpen} onCreateTaskConversationSession={async () => ({ok: false, message: "隔离环境：创建失败后保留草稿"})} explorationThreadGraph={{queryPhase: "ready", view: null, turnSourceUnavailableSessionIds: []}} />
	</div>;
}
createRoot(document.body.appendChild(document.createElement("div"))).render(<TooltipProvider><NonModalFloatingFormWindowHostProvider><LayoutCustomizationsProvider onResetBottomTerminalLayoutCustomizations={() => {}}><TaskCommentsDialogProvider currentWorkspaceId="isolated-workbench"><Harness /><SideSessionCreationWorkbench /></TaskCommentsDialogProvider></LayoutCustomizationsProvider></NonModalFloatingFormWindowHostProvider></TooltipProvider>);
