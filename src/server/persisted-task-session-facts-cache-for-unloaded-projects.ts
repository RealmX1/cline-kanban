import { resolveVerifiedAntigravityNativeTranscriptPath } from "../agent-session-history/antigravity-native-transcript";
import {
	readExactNativeTranscriptActivity,
	shouldResetAntigravityRewindBaseline,
} from "../agent-session-history/native-agent-conversation-activity-reader";
import { selectLatestAntigravityNativePromptCacheReference } from "../core/agent-conversation-activity-observation";
import type {
	RuntimeAgentNativeConversationSessionIdentity,
	RuntimeBoardCard,
	RuntimeLastAgentConversationPromptCacheReferenceObservation,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";
import {
	extractTaskSessionFactsForCrossProjectTaskViews,
	resolveCurrentMainConversationTaskSessionFactsWithVerifiedCardOwnership,
	type TaskSessionFactsForCrossProjectTaskViews,
} from "../core/in-progress-task-detail-projection";
import { resolveSessionFacets } from "../core/session-activity";
import { unclaimedAgentTurnInterruption } from "../core/task-interruption";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";
import { isTaskCardShelved } from "../core/task-shelving-state";
import { reportSuppressedFailure } from "../diagnostics/suppressed-failure-reporter";
import {
	createParsedPersistedJsonFileReadCache,
	type ParsedPersistedJsonFileReadCache,
} from "../state/parsed-persisted-json-file-read-cache";
import {
	getPersistedWorkspaceSessionsFilePathById,
	getWorkspaceStateSnapshotReadFingerprintById,
	loadPersistedWorkspaceSessionsById,
} from "../state/workspace-state";
import { reconstructTaskSessionSummaryFromPersistedRecordWithoutLiveAgentProcess } from "../terminal/session-manager";

// 本次 runtime 启动后还没被打开过的项目（没有 TerminalSessionManager）的会话事实，读自 sessions.json。
//
// 为什么要缓存：projects_updated 在任何 agent 输出期间每 150ms 广播一次、每次覆盖全部项目；而 sessions.json
// 本机合计约 31 MB、单个最大 2.8 MB。缓存同时核对 commitId、提交日志和投影文件身份。
// 缓存只保留跨项目视图所用的事实和 Antigravity 的原生转录定位字段。
//
// 状态口径与 TerminalSessionManager.hydrateFromRecord 一致。没有 terminal manager 的项目在本 runtime 里
// 不可能有活的 PTY 进程。调用方会叠加会话服务的活会话，因此盘上的 agent 回合不进入 Running。

export interface PersistedTaskSessionFactsCacheForUnloadedProjects {
	loadTaskSessionFactsByTaskId: (
		workspaceId: string,
		options?: { requireCompleteRead?: boolean; cacheWarmCards?: readonly RuntimeBoardCard[] },
	) => Promise<ReadonlyMap<string, TaskSessionFactsForCrossProjectTaskViews>>;
	forgetWorkspace: (workspaceId: string) => void;
}

interface AntigravityTranscriptSource {
	agentId: "antigravity";
	agentNativeConversationSessionIdentity: RuntimeAgentNativeConversationSessionIdentity;
	startedAt: RuntimeTaskSessionSummary["startedAt"];
}

interface PersistedTaskSessionFacts {
	factsByTaskId: ReadonlyMap<string, TaskSessionFactsForCrossProjectTaskViews>;
	antigravitySessionsByTaskId: ReadonlyMap<string, AntigravityTranscriptSource>;
}

type AntigravityCacheReference =
	| {
			reference?: RuntimeLastAgentConversationPromptCacheReferenceObservation;
			containsRewind: boolean;
			rewindAtMs?: number;
			endsInCheckpoint?: boolean;
			advancedAfterUsageAtMs?: number;
	  }
	| undefined;

interface AntigravityTranscriptRead {
	identityKey: string;
	parsed: ParsedPersistedJsonFileReadCache<AntigravityCacheReference>;
	nextCheckAtMs: number;
	result: Promise<AntigravityCacheReference>;
}

const ANTIGRAVITY_TRANSCRIPT_CHECK_INTERVAL_MS = 15_000;

const EMPTY_TASK_SESSION_FACTS: PersistedTaskSessionFacts = {
	factsByTaskId: new Map(),
	antigravitySessionsByTaskId: new Map(),
};

function demoteUnclaimableAgentTurnForProjectWithoutLiveRuntime(
	sessionFacts: TaskSessionFactsForCrossProjectTaskViews,
	persisted: RuntimeTaskSessionSummary,
): TaskSessionFactsForCrossProjectTaskViews {
	if (resolveSessionFacets(persisted).turnOwner !== "agent") {
		return sessionFacts;
	}
	return {
		...sessionFacts,
		turnOwner: "user",
		liveness: "interrupted",
		userTurnKind: "interrupted",
		interruption: unclaimedAgentTurnInterruption(persisted),
		activeBackgroundWork: null,
		// 当前没有运行时负责续跑，旧进程的倒计时不能遮住失联原因。
		automaticAgentFailureContinuation: null,
	};
}

export function createPersistedTaskSessionFactsCacheForUnloadedProjects(
	now: () => number = Date.now,
): PersistedTaskSessionFactsCacheForUnloadedProjects {
	// 完整性读取与宽松 UI 的回退隔离；两者都观察快照提交指纹。
	const completeTaskSessionFactsReadCache = createParsedPersistedJsonFileReadCache<PersistedTaskSessionFacts>();
	const cachedByWorkspaceId = new Map<string, { sessionsFileStamp: string; facts: PersistedTaskSessionFacts }>();
	const pendingLoadsByWorkspaceIdAndStamp = new Map<string, Promise<PersistedTaskSessionFacts>>();
	const antigravityTranscriptReadsByWorkspace = new Map<string, Map<string, AntigravityTranscriptRead>>();

	const readCurrentTaskSessionFactsByTaskId = async (
		workspaceId: string,
		requireCompleteRead = false,
	): Promise<PersistedTaskSessionFacts> => {
		const sessions = await loadPersistedWorkspaceSessionsById(workspaceId, { requireCompleteRead });
		const factsByTaskId = new Map<string, TaskSessionFactsForCrossProjectTaskViews>();
		const antigravitySessionsByTaskId = new Map<string, AntigravityTranscriptSource>();
		for (const summary of Object.values(sessions)) {
			const reconstructed = reconstructTaskSessionSummaryFromPersistedRecordWithoutLiveAgentProcess(summary, {
				logsReconciliation: false,
			});
			if (
				reconstructed.agentId === "antigravity" &&
				reconstructed.agentNativeConversationSessionIdentity?.sourceAgentId === "antigravity"
			)
				antigravitySessionsByTaskId.set(summary.taskId, {
					agentId: reconstructed.agentId,
					agentNativeConversationSessionIdentity: reconstructed.agentNativeConversationSessionIdentity,
					startedAt: reconstructed.startedAt,
				});
			factsByTaskId.set(
				summary.taskId,
				demoteUnclaimableAgentTurnForProjectWithoutLiveRuntime(
					extractTaskSessionFactsForCrossProjectTaskViews(reconstructed),
					summary,
				),
			);
		}
		return { factsByTaskId, antigravitySessionsByTaskId };
	};

	const loadPersistedTaskSessionFacts = async (
		workspaceId: string,
		options: { requireCompleteRead?: boolean } = {},
	): Promise<PersistedTaskSessionFacts> => {
		if (options.requireCompleteRead) {
			return await completeTaskSessionFactsReadCache.read(
				getPersistedWorkspaceSessionsFilePathById(workspaceId),
				() => readCurrentTaskSessionFactsByTaskId(workspaceId, true),
				() => getWorkspaceStateSnapshotReadFingerprintById(workspaceId),
			);
		}
		let sessionsFileStamp: string;
		try {
			sessionsFileStamp = await getWorkspaceStateSnapshotReadFingerprintById(workspaceId);
		} catch {
			return EMPTY_TASK_SESSION_FACTS;
		}
		const cached = cachedByWorkspaceId.get(workspaceId);
		if (cached?.sessionsFileStamp === sessionsFileStamp) {
			return cached.facts;
		}
		const pendingKey = `${workspaceId}\u0000${sessionsFileStamp}`;
		const pending = pendingLoadsByWorkspaceIdAndStamp.get(pendingKey);
		if (pending) return await pending;
		const loading = (async () => {
			const facts = await readCurrentTaskSessionFactsByTaskId(workspaceId);
			if (sessionsFileStamp === (await getWorkspaceStateSnapshotReadFingerprintById(workspaceId)))
				cachedByWorkspaceId.set(workspaceId, { sessionsFileStamp, facts });
			return facts;
		})().finally(() => {
			pendingLoadsByWorkspaceIdAndStamp.delete(pendingKey);
		});
		pendingLoadsByWorkspaceIdAndStamp.set(pendingKey, loading);
		try {
			return await loading;
		} catch {
			return cached?.facts ?? EMPTY_TASK_SESSION_FACTS;
		}
	};

	return {
		async loadTaskSessionFactsByTaskId(workspaceId, options) {
			const reads =
				antigravityTranscriptReadsByWorkspace.get(workspaceId) ?? new Map<string, AntigravityTranscriptRead>();
			if (options?.cacheWarmCards?.length) antigravityTranscriptReadsByWorkspace.set(workspaceId, reads);
			else antigravityTranscriptReadsByWorkspace.delete(workspaceId);
			const { factsByTaskId, antigravitySessionsByTaskId } = await loadPersistedTaskSessionFacts(
				workspaceId,
				options,
			);
			if (!options?.cacheWarmCards?.length || antigravityTranscriptReadsByWorkspace.get(workspaceId) !== reads)
				return factsByTaskId;
			const candidates = options.cacheWarmCards.flatMap((card) => {
				if (isTaskCardShelved(card)) return [];
				const taskId = resolveMainTaskConversationSessionId(card);
				const summary = antigravitySessionsByTaskId.get(taskId);
				const facts = resolveCurrentMainConversationTaskSessionFactsWithVerifiedCardOwnership(card, factsByTaskId);
				return summary && facts ? [{ taskId, summary, facts }] : [];
			});
			const candidateIds = new Set(candidates.map(({ taskId }) => taskId));
			for (const taskId of reads.keys()) if (!candidateIds.has(taskId)) reads.delete(taskId);
			let enriched: Map<string, TaskSessionFactsForCrossProjectTaskViews> | undefined;
			// 仅合格卡片的主会话参与转录补证。包含缺失文件的结果也在复查间隔内复用。
			for (const { taskId, summary, facts } of candidates) {
				const identity = summary.agentNativeConversationSessionIdentity;
				const identityKey = JSON.stringify([identity.nativeSessionId, identity.transcriptPath]);
				const cached = reads.get(taskId);
				const checkedAtMs = now();
				let read = cached;
				if (cached?.identityKey !== identityKey || checkedAtMs >= cached.nextCheckAtMs) {
					const parsed =
						cached?.identityKey === identityKey
							? cached.parsed
							: createParsedPersistedJsonFileReadCache<AntigravityCacheReference>();
					const result = (async () => {
						const path = await resolveVerifiedAntigravityNativeTranscriptPath({
							conversationId: identity.nativeSessionId,
							recordedTranscriptPath: identity.transcriptPath,
						});
						if (!path) return undefined;
						return parsed.read(path, async () => {
							const baseline = await readExactNativeTranscriptActivity({
								summary: {
									...summary,
									agentNativeConversationSessionIdentity: { ...identity, transcriptPath: path },
								},
								cursor: null,
								observedAtMs: checkedAtMs,
							});
							return baseline
								? {
										reference: baseline.antigravityPromptCacheReferenceObservation,
										containsRewind: baseline.antigravityBaselineContainsRewind === true,
										rewindAtMs: baseline.antigravityBaselineRewindAtMs,
										endsInCheckpoint: baseline.antigravityEndsInCheckpoint,
									}
								: undefined;
						});
					})()
						.catch((error: unknown) => {
							reportSuppressedFailure("unloaded-project.antigravity-cache-reference", error);
							return undefined;
						})
						.then(async (latest) => {
							const previous = cached?.identityKey === identityKey ? await cached.result : undefined;
							if (!latest || (latest.reference && latest.reference.observedAtMs > checkedAtMs + 60000))
								return previous;
							if (latest.containsRewind) return latest;
							if (!latest.reference) {
								if (!latest.endsInCheckpoint) return previous;
								return previous ? { ...previous, endsInCheckpoint: true } : latest;
							}
							return {
								reference:
									selectLatestAntigravityNativePromptCacheReference(
										previous?.reference ?? null,
										latest.reference,
									) ?? undefined,
								containsRewind: previous?.containsRewind ?? false,
								rewindAtMs: previous?.rewindAtMs,
								// 原生时间仅精确到秒，同一秒内用步骤推进识别后续回复。
								advancedAfterUsageAtMs:
									previous?.reference?.antigravityNativeResponse &&
									latest.reference.antigravityNativeResponse &&
									latest.reference.antigravityNativeResponse.stepIndex >
										previous.reference.antigravityNativeResponse.stepIndex
										? facts.contextUsage?.observedAtMs
										: previous?.advancedAfterUsageAtMs,
								endsInCheckpoint: latest.endsInCheckpoint,
							};
						});
					const pendingRead = { identityKey, parsed, nextCheckAtMs: Number.POSITIVE_INFINITY, result };
					void result.then(() => {
						pendingRead.nextCheckAtMs = now() + ANTIGRAVITY_TRANSCRIPT_CHECK_INTERVAL_MS;
					});
					reads.set(taskId, pendingRead);
					read = pendingRead;
				}
				const baseline = await read?.result;
				const reference = baseline?.reference;
				const persisted = facts.lastAgentConversationPromptCacheReferenceObservation;
				if (!baseline || (reference && reference.observedAtMs > checkedAtMs + 60_000)) continue;
				const reset =
					baseline.containsRewind &&
					shouldResetAntigravityRewindBaseline(persisted, reference, !!facts.contextUsage, baseline.rewindAtMs);
				const selected = reset
					? (reference ?? null)
					: reference
						? selectLatestAntigravityNativePromptCacheReference(persisted ?? null, reference)
						: persisted;
				// 补到更新的模型回复时，不能把旧步骤的用量挂到新模型下。
				const advanced =
					selected !== persisted &&
					!!selected &&
					!!facts.contextUsage &&
					(!!persisted?.antigravityNativeResponse ||
						baseline.advancedAfterUsageAtMs === facts.contextUsage.observedAtMs ||
						selected.observedAtMs > facts.contextUsage.observedAtMs);
				if (!reset && !baseline.endsInCheckpoint && selected === persisted) continue;
				enriched ??= new Map(factsByTaskId);
				enriched.set(taskId, {
					...facts,
					lastAgentConversationPromptCacheReferenceObservation: selected,
					contextUsage: reset || advanced || baseline.endsInCheckpoint ? undefined : facts.contextUsage,
				});
			}
			return enriched ?? factsByTaskId;
		},
		forgetWorkspace: (workspaceId) => {
			cachedByWorkspaceId.delete(workspaceId);
			completeTaskSessionFactsReadCache.forget(getPersistedWorkspaceSessionsFilePathById(workspaceId));
			antigravityTranscriptReadsByWorkspace.delete(workspaceId);
		},
	};
}
