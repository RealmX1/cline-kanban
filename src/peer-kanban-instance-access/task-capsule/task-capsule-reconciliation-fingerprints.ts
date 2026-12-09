import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import {
	resolveLastAgentConversationUserHandoffObservation,
	resolveLastEffectiveAgentConversationActivityObservation,
} from "../../core/agent-conversation-activity-observation";
import type { RuntimeTaskSessionSummary } from "../../core/api-contract";
import type { HarnessPortabilityAdapterRegistry } from "../harness-portability/harness-portability-registry";
import { listSourceConversationTranscriptFilePathsViaAdapter } from "../peer-task-native-conversation/peer-task-native-conversation-transfer";

// 离线胶囊重连合龙用的确定性内容指纹键与空值哨兵：
// - 由 `exportTaskCapsuleV1` 在导出时写入 `reconciliationBaseline.sideStoreContentFingerprints`，
// - 由 `reconcileOfflineCapsuleTakeover` 在源机重连时按同一口径实时复算比对，
//   覆盖 5 大 Side Store、Canonical/Claude Plans、受管暂存区与任务全部会话/转录状态。

export const TASK_CAPSULE_SESSIONS_STATE_FINGERPRINT_LABEL = "task_sessions_state" as const;

export const EMPTY_SIDE_STORE_CONTENT_FINGERPRINT_SHA256 = createHash("sha256")
	.update("kanban-task-capsule-empty-side-store-v1")
	.digest("hex");

async function hashFileSha256BestEffort(filePath: string): Promise<{ byteLength: number; sha256: string } | null> {
	const info = await stat(filePath).catch(() => null);
	if (!info || !info.isFile()) return null;
	const hash = createHash("sha256");
	try {
		for await (const chunk of createReadStream(filePath)) {
			hash.update(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		}
		return { byteLength: info.size, sha256: hash.digest("hex") };
	} catch {
		return null;
	}
}

/**
 * 计算任务会话集合（摘要元数据 + 可信活动/交棒时间戳 + 阶段进展 + 原生转录文件内容）的确定性指纹。
 * 源机在断连后即便未改 Git 工作树和卡片字段，只要发生新的对话回合、侧会话或转录追加，该指纹即会变化并触发分叉拦截。
 */
export async function computeTaskCapsuleSessionsStateFingerprint(input: {
	sessionSummaries: readonly RuntimeTaskSessionSummary[];
	worktreePath: string | null;
	harnessPortabilityRegistry: HarnessPortabilityAdapterRegistry;
}): Promise<string> {
	const sorted = [...input.sessionSummaries].sort((left, right) => left.taskId.localeCompare(right.taskId));
	const hash = createHash("sha256");
	hash.update("kanban-task-capsule-sessions-state-v1\n");
	for (const summary of sorted) {
		const identity = summary.agentNativeConversationSessionIdentity;
		const trustedActivity = resolveLastEffectiveAgentConversationActivityObservation(summary);
		const trustedHandoff = resolveLastAgentConversationUserHandoffObservation(summary);
		const transcriptDigests: Array<{ path: string; byteLength: number; sha256: string }> = [];
		if (identity) {
			const paths = await listSourceConversationTranscriptFilePathsViaAdapter({
				agentId: summary.agentId,
				nativeSessionId: identity.nativeSessionId,
				transcriptPath: identity.transcriptPath,
				worktreePath: input.worktreePath,
				registry: input.harnessPortabilityRegistry,
			}).catch(() => (identity.transcriptPath ? [identity.transcriptPath] : []));
			for (const filePath of [...new Set(paths)].sort()) {
				const digest = await hashFileSha256BestEffort(filePath);
				if (digest) {
					transcriptDigests.push({ path: filePath, ...digest });
				}
			}
		}
		const record = {
			taskId: summary.taskId,
			agentId: summary.agentId,
			updatedAt: summary.updatedAt,
			nativeSessionId: identity?.nativeSessionId ?? null,
			nativeObservedAt: identity?.observedAt ?? null,
			trustedActivity,
			trustedHandoff,
			workProgress: (summary.agentWorkProgressEntries ?? []).map((entry) => ({
				id: entry.progressEntryId,
				outcome: entry.outcome,
				text: entry.progressText,
				updatedAt: entry.updatedAt,
			})),
			latestTurnCheckpoint: summary.latestTurnCheckpoint
				? { turn: summary.latestTurnCheckpoint.turn, commit: summary.latestTurnCheckpoint.commit }
				: null,
			transcriptDigests,
		};
		hash.update(`${JSON.stringify(record)}\n`);
	}
	return hash.digest("hex");
}
