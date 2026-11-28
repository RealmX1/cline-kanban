// 原生转录里记录的工作目录算不算这个会话的。
//
// 平常只认本会话的执行目录（`summary.workspacePath`）。跨实例认领迁来的会话不改写转录：转录头与迁移前的回合记的是
// 来源实例上的目录，摘要的 `agentNativeConversationTranscriptWorkingDirectoryPathsRecordedOnOtherKanbanInstances`
// 列出这些目录，同样算作本会话的；续接之后的新回合记的是本机目录。

import { resolve } from "node:path";
import type { RuntimeTaskSessionSummary } from "../core/api-contract";

type SummaryWorkingDirectories = Pick<
	RuntimeTaskSessionSummary,
	"workspacePath" | "agentNativeConversationTranscriptWorkingDirectoryPathsRecordedOnOtherKanbanInstances"
>;

// 逐字比较（与各读取器原有口径一致）。
export function isTranscriptRecordedWorkingDirectoryOfSession(
	summary: SummaryWorkingDirectories,
	recordedWorkingDirectory: unknown,
): boolean {
	if (typeof recordedWorkingDirectory !== "string") return false;
	return (
		recordedWorkingDirectory === summary.workspacePath ||
		(summary.agentNativeConversationTranscriptWorkingDirectoryPathsRecordedOnOtherKanbanInstances ?? []).includes(
			recordedWorkingDirectory,
		)
	);
}

// 按 resolve 之后比较（分页历史的口径）。
export function isTranscriptRecordedWorkingDirectoryOfSessionAfterResolve(
	summary: SummaryWorkingDirectories,
	recordedWorkingDirectory: string,
): boolean {
	const recorded = resolve(recordedWorkingDirectory);
	return [
		summary.workspacePath,
		...(summary.agentNativeConversationTranscriptWorkingDirectoryPathsRecordedOnOtherKanbanInstances ?? []),
	].some((candidate) => typeof candidate === "string" && resolve(candidate) === recorded);
}
