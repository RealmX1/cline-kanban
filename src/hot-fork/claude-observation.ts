import { stat } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { resolveLastAgentConversationPromptCacheReferenceObservation } from "../core/agent-conversation-activity-observation";
import type { RuntimeTaskSessionSummary } from "../core/api-contract";
import { resolveSessionFacets } from "../core/session-activity";
import { hotForkObservationWindowMs } from "./capability";
import { readClaudeBoundary } from "./claude-history";
import type { captureClaudeTaskLaunch } from "./claude-launch";
import { readClaudeTranscript } from "./claude-transcript";
import { HotForkRejection, ParentNotReadyError } from "./rejection";

interface ClaudeTaskHost {
	getClaudeTaskLaunch(id: string): {
		summary: RuntimeTaskSessionSummary;
		spawnedAt?: number;
		launch: ReturnType<typeof captureClaudeTaskLaunch>;
	} | null;
}

function owner(host: ClaudeTaskHost, id: string) {
	const live = host.getClaudeTaskLaunch(id);
	if (!live) throw new HotForkRejection("source_changed", "没有本次受管 Claude 进程的启动记录");
	const { summary, launch } = live;
	const identity = summary.agentNativeConversationSessionIdentity;
	const spawnedAt = live.spawnedAt ?? summary.startedAt;
	const replay = summary.agentSessionForkReplayLaunchArguments;
	const facets = resolveSessionFacets(summary);
	if (
		summary.taskId !== id ||
		summary.agentId !== "claude" ||
		!summary.pid ||
		!summary.runtimeSessionIncarnationId ||
		!summary.startedAt ||
		!spawnedAt ||
		!Number.isSafeInteger(spawnedAt) ||
		spawnedAt > summary.startedAt ||
		!summary.workspacePath ||
		!isAbsolute(summary.workspacePath) ||
		facets.liveness !== "live" ||
		identity?.sourceAgentId !== "claude" ||
		!identity.nativeSessionId ||
		!identity.transcriptPath ||
		!isAbsolute(identity.transcriptPath) ||
		basename(identity.transcriptPath) !== `${identity.nativeSessionId}.jsonl` ||
		!Number.isFinite(identity.observedAt) ||
		identity.observedAt < spawnedAt ||
		identity.observedAt > Date.now()
	)
		throw new HotForkRejection("source_changed");
	if (facets.turnOwner === "agent") throw new ParentNotReadyError();
	if (facets.turnOwner !== "user" || facets.userTurnKind !== "review")
		throw new HotForkRejection("source_changed", "父会话仍在等待用户决定");
	if (
		replay?.sourceAgentId !== "claude" ||
		replay.capturedAt !== summary.startedAt ||
		replay.hasUnreplayableSystemPromptOption
	)
		throw new HotForkRejection("guidance_not_measured");
	const anchor = resolveLastAgentConversationPromptCacheReferenceObservation(summary);
	const now = Date.now();
	if (
		!anchor ||
		!Number.isSafeInteger(anchor.observedAtMs) ||
		anchor.evidenceKind ===
			"manual_compact_command_completed_main_conversation_prompt_cache_replaced_without_follow_up_request" ||
		anchor.observedAtMs < spawnedAt ||
		anchor.observedAtMs > now ||
		anchor.observedAtMs + hotForkObservationWindowMs <= now
	)
		throw new HotForkRejection("cache_expired");
	return {
		summary,
		launch,
		source: {
			id: identity.nativeSessionId,
			path: identity.transcriptPath,
			pid: summary.pid,
			startedAt: spawnedAt,
			claimedDirectories:
				summary.agentNativeConversationTranscriptWorkingDirectoryPathsRecordedOnOtherKanbanInstances,
			host: summary.runtimeSessionIncarnationId,
			cwd: summary.workspacePath,
			anchor,
			replay,
		},
	};
}

async function revision(path: string) {
	const file = await stat(path, { bigint: true }).catch(() => {
		throw new HotForkRejection("source_changed");
	});
	if (!file.isFile()) throw new HotForkRejection("source_changed");
	return [file.dev, file.ino, file.size, file.mtimeNs];
}

/** 只读，绝不调用模型或写入分身。当前启动选项、转录报告的模式和真实工具/订阅资格分别处理。 */
export async function observeClaudeTaskParent(
	host: ClaudeTaskHost,
	conversationSessionId: string,
	signal?: AbortSignal,
) {
	signal?.throwIfAborted();
	const { summary, launch, source } = owner(host, conversationSessionId);
	const binary = await launch.executable;
	if (!binary) throw new HotForkRejection("source_changed", "无法定位本次 Claude 启动程序");
	const {
		messages,
		generation,
		lastReportedMode,
		version,
		lastAt,
		revision: before,
	} = await readClaudeTranscript(summary, source.id, source.path, signal).catch((error: unknown) => {
		signal?.throwIfAborted();
		if (error instanceof HotForkRejection || error instanceof ParentNotReadyError) throw error;
		throw new HotForkRejection("source_changed", "Claude 主干归属或转录读取失败");
	});
	const { boundary } = readClaudeBoundary(source.id, messages);
	if (!/^\d+\.\d+\.\d+$/u.test(version)) throw new HotForkRejection("host_version_mismatch");
	if (
		!Number.isSafeInteger(lastAt) ||
		lastAt < source.startedAt ||
		lastAt > Date.now() ||
		lastAt + hotForkObservationWindowMs <= Date.now()
	)
		throw new HotForkRejection("cache_expired");
	if (!equal(binary, await launch.recheck()) || !equal(before, await revision(source.path)))
		throw new HotForkRejection("source_changed");
	signal?.throwIfAborted();
	const latest = owner(host, conversationSessionId);
	if (latest.launch !== launch || !equal(latest.source, source)) throw new HotForkRejection("source_changed");
	return {
		admission: "evidence_only" as const,
		reason: "尚未核验 Claude 实际订阅路由、有效权限、完整工具声明与父子首请求热读",
		boundary,
		generation,
		hostInstance: source.host,
		version,
		executable: binary.realpath,
		cacheExpiresAt: Math.min(lastAt, source.anchor.observedAtMs) + hotForkObservationWindowMs,
		requestedMode: launch.requestedMode,
		lastReportedMode,
		toolOptionsDigest: launch.toolOptionsDigest,
		modelArgument: source.replay.modelArgumentLiteral,
	};
}
