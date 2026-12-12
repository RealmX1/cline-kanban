import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	alignEpochMsFloorToAntigravitySecondPrecision,
	buildAntigravityConversationDatabasePath,
	deriveAntigravityHomeDirectoryFromCanonicalTranscriptPath,
	getAntigravityUserHomeDirectoryPath,
} from "../agent-session-history/antigravity-native-transcript";
import type { RuntimeTaskSessionSummary } from "../core/api-contract";
import { isExplicitFreshTaskConversationSessionContext } from "../core/task-conversation-session-context-source";
import { readIndependentTaskCreationTranscript } from "./conversation-context";

const SOURCE_TRANSCRIPT_SNAPSHOT_FILENAME = "source-transcript.jsonl";
const SOURCE_TRANSCRIPT_ABSENT_MARKER_FILENAME = "source-transcript-absent.json";

function isNodeErrnoCode(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

async function copyStableTranscript(source: string, target: string) {
	const before = await stat(source);
	await copyFile(source, target);
	const after = await stat(source);
	if (
		before.size !== after.size ||
		before.mtimeMs !== after.mtimeMs ||
		createHash("sha256")
			.update(await readFile(source))
			.digest("hex") !==
			createHash("sha256")
				.update(await readFile(target))
				.digest("hex")
	) {
		throw new Error("来源转录正在变化，请等当前回答结束后重试。");
	}
}

async function resolveExistingAntigravityConversationDatabasePath(
	sourceIdentity: NonNullable<RuntimeTaskSessionSummary["agentNativeConversationSessionIdentity"]>,
): Promise<string | null> {
	if (sourceIdentity.sourceAgentId !== "antigravity") return null;
	const homeDirectoryPath = sourceIdentity.transcriptPath
		? (deriveAntigravityHomeDirectoryFromCanonicalTranscriptPath(
				sourceIdentity.transcriptPath,
				sourceIdentity.nativeSessionId,
			) ?? getAntigravityUserHomeDirectoryPath())
		: getAntigravityUserHomeDirectoryPath();
	const dbPath = buildAntigravityConversationDatabasePath(homeDirectoryPath, sourceIdentity.nativeSessionId);
	if (!dbPath) return null;
	try {
		const metadata = await stat(dbPath);
		return metadata.isFile() ? dbPath : null;
	} catch {
		return null;
	}
}

export async function independentTaskSourceTranscriptStillMatchesSnapshot(
	source: RuntimeTaskSessionSummary,
	artifactDirectory: string,
) {
	const identity = source.agentNativeConversationSessionIdentity;
	const path = identity?.transcriptPath;
	if (!identity || !path) return false;
	const absentMarkerPath = join(artifactDirectory, SOURCE_TRANSCRIPT_ABSENT_MARKER_FILENAME);
	try {
		const rawMarker = await readFile(absentMarkerPath, "utf8");
		const marker = JSON.parse(rawMarker) as {
			sourceAgentId?: unknown;
			nativeSessionId?: unknown;
			transcriptPath?: unknown;
		};
		if (
			marker.sourceAgentId !== identity.sourceAgentId ||
			marker.nativeSessionId !== identity.nativeSessionId ||
			marker.transcriptPath !== path
		) {
			return false;
		}
		try {
			await stat(path);
			// 原本尚未落盘的转录现在出现了，说明期间有新对话产生。
			return false;
		} catch (error) {
			return isNodeErrnoCode(error, "ENOENT");
		}
	} catch (error) {
		if (!isNodeErrnoCode(error, "ENOENT")) return false;
	}
	try {
		const [live, snapshot] = await Promise.all([
			readFile(path),
			readFile(join(artifactDirectory, SOURCE_TRANSCRIPT_SNAPSHOT_FILENAME)),
		]);
		return live.equals(snapshot);
	} catch {
		return false;
	}
}

export async function captureIndependentTaskSourceContext(input: {
	source: RuntimeTaskSessionSummary;
	parent: RuntimeTaskSessionSummary | null;
	artifactDirectory: string;
}) {
	const warnings: string[] = [];
	const sourceIdentity = input.source.agentNativeConversationSessionIdentity;
	if (sourceIdentity && sourceIdentity.sourceAgentId !== input.source.agentId)
		throw new Error(
			"来源原生身份与当前 Agent 不一致，未混入旧 Agent 的历史。可等身份采集完成后重新固定，或手动填写。",
		);
	if (!sourceIdentity?.transcriptPath)
		throw new Error("来源会话没有可读的原生转录，无法自动整理。仍可手动填写任务说明。");
	await mkdir(input.artifactDirectory, { recursive: true });
	const sourceSnapshot = join(input.artifactDirectory, SOURCE_TRANSCRIPT_SNAPSHOT_FILENAME);
	const absentMarkerPath = join(input.artifactDirectory, SOURCE_TRANSCRIPT_ABSENT_MARKER_FILENAME);
	let allSourceMessages: Awaited<ReturnType<typeof readIndependentTaskCreationTranscript>> = [];
	let sourceTranscriptAbsentBeforeFirstTurn = false;
	try {
		await copyStableTranscript(sourceIdentity.transcriptPath, sourceSnapshot);
		await rm(absentMarkerPath, { force: true });
		allSourceMessages = await readIndependentTaskCreationTranscript(sourceSnapshot, sourceIdentity.sourceAgentId);
	} catch (error) {
		if (isNodeErrnoCode(error, "ENOENT") && sourceIdentity.sourceAgentId === "antigravity") {
			const databasePath = await resolveExistingAntigravityConversationDatabasePath(sourceIdentity);
			if (databasePath) {
				await rm(sourceSnapshot, { force: true });
				await writeFile(
					absentMarkerPath,
					JSON.stringify({
						sourceAgentId: sourceIdentity.sourceAgentId,
						nativeSessionId: sourceIdentity.nativeSessionId,
						transcriptPath: sourceIdentity.transcriptPath,
						databasePath,
					}),
					"utf8",
				);
				sourceTranscriptAbsentBeforeFirstTurn = true;
			} else {
				throw error;
			}
		} else {
			throw error;
		}
	}
	const metadata = input.source.taskConversationSessionMetadata;
	const createdAt = metadata?.sideSessionCreatedAt ?? input.source.startedAt;
	if (!metadata?.sideSessionCreatedAt)
		warnings.push("存量侧会话未记录不可变创建边界，起点按现有启动记录定位；请核对引用。");
	const parentIdentity = input.parent?.agentNativeConversationSessionIdentity;
	const explicitlyFresh = isExplicitFreshTaskConversationSessionContext(metadata);
	const originIdentity = explicitlyFresh
		? undefined
		: (metadata?.contextSourceNativeSessionIdentity ?? metadata?.creatorNativeConversationSessionIdentity);
	const originNativeSessionId = originIdentity?.nativeSessionId ?? metadata?.sideSessionOriginMainNativeSessionId;
	const originAgentId = originIdentity?.sourceAgentId ?? metadata?.sideSessionOriginMainAgentId;
	const originTranscriptPath = originIdentity?.transcriptPath ?? metadata?.sideSessionOriginMainTranscriptPath;
	const parentMatchesRecordedOriginIdentity =
		(!originNativeSessionId || originNativeSessionId === parentIdentity?.nativeSessionId) &&
		(!originAgentId || originAgentId === parentIdentity?.sourceAgentId);
	const parentPath = explicitlyFresh
		? undefined
		: (originTranscriptPath ?? (parentMatchesRecordedOriginIdentity ? parentIdentity?.transcriptPath : undefined));
	if (!originTranscriptPath) {
		if (!parentMatchesRecordedOriginIdentity)
			warnings.push("当前来源会话原生身份与侧会话创建时记录的来源不一致，未混入其他会话的历史。");
		else if (parentPath && !originNativeSessionId)
			warnings.push(
				"存量侧会话未记录来源会话原生身份，已按当前来源会话读取；无法确认与创建时来源一致，请核对引用。",
			);
	}
	const parentAgent =
		originAgentId ??
		input.parent?.agentNativeConversationSessionIdentity?.sourceAgentId ??
		sourceIdentity.sourceAgentId;
	let before: Awaited<ReturnType<typeof readIndependentTaskCreationTranscript>> = [];
	if (parentPath && parentPath !== sourceIdentity.transcriptPath && createdAt !== null) {
		try {
			const parentSnapshot = join(input.artifactDirectory, "origin-conversation-transcript.jsonl");
			await copyStableTranscript(parentPath, parentSnapshot);
			const parentMessages = await readIndependentTaskCreationTranscript(parentSnapshot, parentAgent);
			before = parentMessages.filter((message) => message.submittedAt !== null && message.submittedAt < createdAt);
			if (parentMessages.some((message) => message.submittedAt === null))
				warnings.push("部分来源会话消息缺少时间，未冒充已证明的起点前历史。");
		} catch (error) {
			warnings.push(
				`起点前的来源会话无法完整读取，已保留侧会话正文：${error instanceof Error ? error.message : String(error)}`,
			);
		}
	} else if (!explicitlyFresh) warnings.push("无法定位侧会话起点之前的主会话原文；请核对缺失材料。");
	const sourceAfterCutoff =
		createdAt !== null && sourceIdentity.sourceAgentId === "antigravity"
			? alignEpochMsFloorToAntigravitySecondPrecision(createdAt)
			: createdAt;
	const rawAfter =
		(metadata?.taskConversationSessionContextSource === "forked_from_main_current_turn" ||
			metadata?.taskConversationSessionContextSource === "forked_from_conversation_session") &&
		sourceAfterCutoff !== null
			? allSourceMessages.filter(
					(message) => message.submittedAt === null || message.submittedAt >= sourceAfterCutoff,
				)
			: allSourceMessages;
	// Antigravity 的 created_at 仅精确到整秒：若父会话消息与分叉发生在同一秒，
	// 向下对齐后的边界秒会把已纳入 before 的上游消息重复匹配进 after；按 1:1 抵消该边界秒的上游消息。
	let after = rawAfter;
	if (
		sourceIdentity.sourceAgentId === "antigravity" &&
		createdAt !== null &&
		sourceAfterCutoff !== null &&
		sourceAfterCutoff < createdAt &&
		before.length > 0
	) {
		const boundaryKey = (message: (typeof before)[number]) =>
			`${message.role}\0${
				message.role === "tool_reference" ? message.text.replace(message.reference, "") : message.text
			}`;
		const boundaryCounts = new Map<string, number>();
		for (const message of before) {
			if (message.submittedAt !== sourceAfterCutoff) continue;
			const key = boundaryKey(message);
			boundaryCounts.set(key, (boundaryCounts.get(key) ?? 0) + 1);
		}
		if (boundaryCounts.size > 0) {
			after = rawAfter.filter((message) => {
				if (message.submittedAt !== sourceAfterCutoff) return true;
				const key = boundaryKey(message);
				const remaining = boundaryCounts.get(key) ?? 0;
				if (remaining <= 0) return true;
				boundaryCounts.set(key, remaining - 1);
				return false;
			});
		}
	}
	if (!after.some((message) => message.role === "user")) {
		warnings.push(
			sourceTranscriptAbsentBeforeFirstTurn && before.length > 0
				? "来源侧会话尚未发送新消息，已保留分叉前的上游历史。"
				: "未找到可证明属于侧会话起点之后的用户正文。",
		);
	}
	return { before, after, warnings };
}
