import { z } from "zod";
import { type RuntimeExploratoryFindingEntry, runtimeExploratoryFindingEntrySchema } from "../../core/api-contract";
import { readExploratoryFindingEntries } from "../../state/exploratory-findings-store";
import type { PeerTaskSideStoreTransfer } from "./peer-task-side-store-transfer";

// Exploratory findings：条目本身没有卡 ID，归属看 provenance 链接指向哪些会话。只迁链接到这张卡会话的条目，
// 链接只保留指向这张卡会话的那几条（其余会话不在本机）。写入走 exploratory-api 的第七个写点（AGENTS.md 铁律）。
// turnCheckpointCommit 只在本机这个会话的 turn checkpoint 里有这个提交时沿用（来源的 checkpoint 随认领迁过来并发布了），
// 否则置空（与 ingest 时不可解析的降级一致）。

const findingsSnapshotSchema = z.object({ findings: z.array(runtimeExploratoryFindingEntrySchema) });

export type PeerInstanceClaimExploratoryFindingsImporter = (
	workspaceId: string,
	input: { claimId: string; sourcePersistentKanbanInstanceId: string; findings: RuntimeExploratoryFindingEntry[] },
) => Promise<{ importedFindingCount: number }>;

export function rewriteExploratoryFindingsForPeerInstanceClaimTarget(
	findings: readonly RuntimeExploratoryFindingEntry[],
	mapSessionId: (sourceSessionId: string) => string | null,
	isTargetSessionNativelyContinued: (targetSessionId: string) => boolean,
	isTurnCheckpointCommitRetainedForTargetSession: (targetSessionId: string, commit: string) => boolean = () => false,
): RuntimeExploratoryFindingEntry[] {
	const rewritten: RuntimeExploratoryFindingEntry[] = [];
	for (const finding of findings) {
		const provenanceLinks = finding.provenanceLinks.flatMap((link) => {
			const conversationSessionTaskId = mapSessionId(link.conversationSessionTaskId);
			if (!conversationSessionTaskId) return [];
			// 本机会话是全新对话（来源的原生对话没迁过来）时，轮次锚降成会话级：同号轮次在本机是不相干的内容。
			if (link.linkKind === "turn_anchor" && !isTargetSessionNativelyContinued(conversationSessionTaskId))
				return [
					{
						linkKind: "session_level" as const,
						conversationSessionTaskId,
						turnNumber: null,
						turnCheckpointCommit: null,
					},
				];
			const turnCheckpointCommit =
				link.turnCheckpointCommit !== null &&
				isTurnCheckpointCommitRetainedForTargetSession(conversationSessionTaskId, link.turnCheckpointCommit)
					? link.turnCheckpointCommit
					: null;
			return [{ ...link, conversationSessionTaskId, turnCheckpointCommit }];
		});
		if (!provenanceLinks.length) continue;
		const { importedFromPeerInstanceClaim: _previousImport, ...rest } = finding;
		rewritten.push({
			...rest,
			provenanceLinks,
			originConversationSessionTaskId: finding.originConversationSessionTaskId
				? mapSessionId(finding.originConversationSessionTaskId)
				: null,
		});
	}
	// 取代关系只在这批里闭合：指向没迁过来的条目时，被取代的那条改为已归档（已不是当前结论，又没有取代者可指；
	// 留成「被取代但不知被谁取代」的状态，状态机里既不能归档也不能恢复）。
	const ids = new Set(rewritten.map((finding) => finding.findingId));
	return rewritten.map((finding) =>
		finding.supersededByFindingId && !ids.has(finding.supersededByFindingId)
			? {
					...finding,
					supersededByFindingId: null,
					findingStatus: finding.findingStatus === "superseded" ? "archived" : finding.findingStatus,
				}
			: finding,
	);
}

export function createPeerTaskExploratoryFindingsTransfer(
	importFindings: PeerInstanceClaimExploratoryFindingsImporter | null,
): PeerTaskSideStoreTransfer {
	return {
		storeName: "exploratory_findings",
		storeDisplayName: "Exploratory findings",
		exportSnapshot: async (context) => {
			const sessionIds = new Set(context.sourceTaskConversationSessionIds);
			const findings = (await readExploratoryFindingEntries(context.sourceWorkspaceId)).filter((finding) =>
				finding.provenanceLinks.some((link) => sessionIds.has(link.conversationSessionTaskId)),
			);
			return findings.length ? { storeMetadata: { findings }, files: [] } : null;
		},
		importSnapshot: async (context, snapshot) => {
			if (!importFindings) throw new Error("本机 runtime 没有接入 findings 的导入入口。");
			const { findings } = findingsSnapshotSchema.parse(snapshot.storeMetadata);
			const rewritten = rewriteExploratoryFindingsForPeerInstanceClaimTarget(
				findings,
				context.mapTaskConversationSessionId,
				context.isTargetTaskConversationSessionNativelyContinued,
				context.isTurnCheckpointCommitRetainedForTargetSession,
			);
			if (rewritten.length)
				await importFindings(context.targetWorkspaceId, {
					claimId: context.claimId,
					sourcePersistentKanbanInstanceId: context.sourcePersistentKanbanInstanceId,
					findings: rewritten,
				});
			return { notices: [] };
		},
	};
}
