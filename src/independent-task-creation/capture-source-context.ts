import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	alignEpochMsFloorToAntigravitySecondPrecision,
	buildAntigravityConversationDatabasePath,
	deriveAntigravityHomeDirectoryFromCanonicalTranscriptPath,
	getAntigravityUserHomeDirectoryPath,
} from "../agent-session-history/antigravity-native-transcript";
import { loadSessionProvenance } from "../agent-session-history/session-provenance";
import type { RuntimeTaskSessionSummary } from "../core/api-contract";
import { isExplicitFreshTaskConversationSessionContext } from "../core/task-conversation-session-context-source";
import {
	type IndependentTaskCreationContextMessage,
	readIndependentTaskCreationTranscript,
} from "./conversation-context";

function isSameInheritedTranscriptMessage(
	parentMessage: IndependentTaskCreationContextMessage,
	sourceMessage: IndependentTaskCreationContextMessage,
): boolean {
	if (
		parentMessage.role !== sourceMessage.role ||
		parentMessage.submittedAt !== sourceMessage.submittedAt ||
		parentMessage.nativeMessageId !== sourceMessage.nativeMessageId
	) {
		return false;
	}
	if (parentMessage.role === "tool_reference") {
		return (
			parentMessage.text.replace(parentMessage.reference, "") ===
			sourceMessage.text.replace(sourceMessage.reference, "")
		);
	}
	return parentMessage.text === sourceMessage.text;
}

const SOURCE_TRANSCRIPT_SNAPSHOT_FILENAME = "source-transcript.jsonl";
const SOURCE_TRANSCRIPT_ABSENT_MARKER_FILENAME = "source-transcript-absent.json";

function isNodeErrnoCode(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

async function copyStableTranscript(source: string, target: string) {
	let resolvedSource = source;
	let before: Awaited<ReturnType<typeof stat>>;
	try {
		before = await stat(resolvedSource);
	} catch (error) {
		if (isNodeErrnoCode(error, "ENOENT") && !resolvedSource.endsWith(".zst")) {
			resolvedSource = `${resolvedSource}.zst`;
			before = await stat(resolvedSource);
		} else {
			throw error;
		}
	}
	await copyFile(resolvedSource, target);
	const after = await stat(resolvedSource);
	if (
		before.size !== after.size ||
		before.mtimeMs !== after.mtimeMs ||
		createHash("sha256")
			.update(await readFile(resolvedSource))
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

async function resolveExistingTranscriptFilePath(path: string): Promise<string> {
	try {
		await stat(path);
		return path;
	} catch (error) {
		if (isNodeErrnoCode(error, "ENOENT") && !path.endsWith(".zst")) {
			const zstPath = `${path}.zst`;
			await stat(zstPath);
			return zstPath;
		}
		throw error;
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
			await resolveExistingTranscriptFilePath(path);
			// 原本尚未落盘的转录现在出现了，说明期间有新对话产生。
			return false;
		} catch (error) {
			return isNodeErrnoCode(error, "ENOENT");
		}
	} catch (error) {
		if (!isNodeErrnoCode(error, "ENOENT")) return false;
	}
	try {
		const resolvedLivePath = await resolveExistingTranscriptFilePath(path);
		const [live, snapshot] = await Promise.all([
			readFile(resolvedLivePath),
			readFile(join(artifactDirectory, SOURCE_TRANSCRIPT_SNAPSHOT_FILENAME)),
		]);
		return live.equals(snapshot);
	} catch {
		return false;
	}
}

export async function captureIndependentTaskSourceContext(input: {
	scope?: { workspaceId: string; taskId: string; taskCreatedAt: number };
	source: RuntimeTaskSessionSummary;
	parent: RuntimeTaskSessionSummary | null;
	artifactDirectory: string;
}) {
	const warnings: string[] = [];
	const sourceIdentity = input.source.agentNativeConversationSessionIdentity;
	const originsFor = (summary: RuntimeTaskSessionSummary | null) =>
		input.scope && summary
			? loadSessionProvenance({
					...input.scope,
					sessionId: summary.taskId,
					agentId: summary.agentId ?? "",
					nativeSessionId: summary.agentNativeConversationSessionIdentity?.nativeSessionId,
				})
			: undefined;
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
		allSourceMessages = await readIndependentTaskCreationTranscript(
			sourceSnapshot,
			sourceIdentity.sourceAgentId,
			await originsFor(input.source),
		);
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
	const isForkedSideSession =
		metadata?.taskConversationSessionContextSource === "forked_from_main_current_turn" ||
		metadata?.taskConversationSessionContextSource === "forked_from_conversation_session";
	const afterLowerBound =
		createdAt !== null && sourceIdentity.sourceAgentId === "antigravity"
			? alignEpochMsFloorToAntigravitySecondPrecision(createdAt)
			: createdAt;
	const parentBeforeStrictUpperBound =
		createdAt !== null && parentAgent === "antigravity"
			? alignEpochMsFloorToAntigravitySecondPrecision(createdAt)
			: createdAt;
	let parentMessages: IndependentTaskCreationContextMessage[] | null = null;
	let inheritedCommonPrefixLength = 0;
	let before: IndependentTaskCreationContextMessage[] = [];
	if (parentPath && parentPath !== sourceIdentity.transcriptPath && createdAt !== null) {
		try {
			const parentSnapshot = join(input.artifactDirectory, "origin-conversation-transcript.jsonl");
			await copyStableTranscript(parentPath, parentSnapshot);
			parentMessages = await readIndependentTaskCreationTranscript(
				parentSnapshot,
				parentAgent,
				await originsFor(input.parent),
			);
			if (isForkedSideSession && afterLowerBound !== null) {
				while (
					inheritedCommonPrefixLength < parentMessages.length &&
					inheritedCommonPrefixLength < allSourceMessages.length
				) {
					const parentMessage = parentMessages[inheritedCommonPrefixLength];
					const sourceMessage = allSourceMessages[inheritedCommonPrefixLength];
					if (
						!parentMessage ||
						!sourceMessage ||
						(sourceMessage.submittedAt !== null && sourceMessage.submittedAt > afterLowerBound) ||
						!isSameInheritedTranscriptMessage(parentMessage, sourceMessage)
					) {
						break;
					}
					inheritedCommonPrefixLength += 1;
				}
			}
			before = parentMessages.filter((message, index) => {
				if (message.submittedAt === null || parentBeforeStrictUpperBound === null) return false;
				if (message.submittedAt < parentBeforeStrictUpperBound) return true;
				// 边界时刻（含 Antigravity 整秒同秒与非 Antigravity 精确同毫秒）仅将已与分叉子转录核对为
				// 共同继承前缀的记录计入 before，既不把分叉后同秒父消息泄漏进 before，也不把边界继承消息双丢。
				return message.submittedAt === parentBeforeStrictUpperBound && index < inheritedCommonPrefixLength;
			});
			if (
				!isForkedSideSession &&
				parentAgent === "antigravity" &&
				parentBeforeStrictUpperBound !== null &&
				parentMessages.some((message) => message.submittedAt === parentBeforeStrictUpperBound)
			) {
				warnings.push(
					"Antigravity 转录时间仅精确到整秒，来源会话在侧会话创建同秒内的记录未计入起点前历史，请核对。",
				);
			}
			if (parentMessages.some((message) => message.submittedAt === null))
				warnings.push("部分来源会话消息缺少时间，未冒充已证明的起点前历史。");
		} catch (error) {
			warnings.push(
				`起点前的来源会话无法完整读取，已保留侧会话正文：${error instanceof Error ? error.message : String(error)}`,
			);
		}
	} else if (!explicitlyFresh) warnings.push("无法定位侧会话起点之前的主会话原文；请核对缺失材料。");
	const after =
		isForkedSideSession && afterLowerBound !== null
			? allSourceMessages.filter(
					(message, index) =>
						index >= inheritedCommonPrefixLength &&
						(message.submittedAt === null || message.submittedAt >= afterLowerBound),
				)
			: allSourceMessages;
	const parentPrefixDivergedBeforeBoundary =
		parentMessages !== null &&
		afterLowerBound !== null &&
		inheritedCommonPrefixLength < parentMessages.length &&
		parentMessages[inheritedCommonPrefixLength]?.submittedAt !== null &&
		(parentMessages[inheritedCommonPrefixLength]?.submittedAt ?? afterLowerBound) < afterLowerBound;
	if (
		isForkedSideSession &&
		sourceIdentity.sourceAgentId === "antigravity" &&
		afterLowerBound !== null &&
		(parentMessages === null || parentPrefixDivergedBeforeBoundary) &&
		after.some((message) => message.submittedAt === afterLowerBound)
	) {
		warnings.push("Antigravity 转录时间仅精确到整秒，且无法对照来源会话前缀，同秒边界消息归属请核对。");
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
