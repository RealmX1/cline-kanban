import { realpath } from "node:fs/promises";
import { sep } from "node:path";
import { z } from "zod";
import {
	parseTranscriptJsonRecord,
	readTranscriptRecord,
} from "../agent-session-history/bounded-agent-transcript-reader";
import {
	readCodexTranscriptCompleteLines,
	statCodexTranscriptReadSource,
} from "../agent-session-history/codex-transcript-read-source";
import { getManagedCodexConversationStorageHomeDirectoryPath } from "../codex-conversation-storage/codex-conversation-storage-home";
import { withStoppedCodexNativeThreadWriterLock } from "../codex-conversation-storage/codex-native-thread-writer-lock";
import { resolveNativeChatBinary } from "../codex-conversation-storage/resolve-preferred-codex-binary";
import { withRunningCodexAppServerControlSocketConnection } from "../codex-native-session-protocol/codex-app-server-control-socket-request-connection";
import { withCodexAppServerRequestConnection } from "../codex-native-session-protocol/codex-app-server-request-connection";
import {
	assertCodexNativeConversationLoadedByCurrentHost,
	type CodexAppServerRequestPort,
	readCodexConversationTurns,
} from "../codex-native-session-protocol/codex-native-conversation-history";
import type { RuntimeTaskSessionSummary } from "../core/api-contract";
import { checkBoundCodexSwitchSource, verifyCodexChatSubscription } from "./codex-native-chat-owner";

const threadInfo = z.object({
	thread: z.object({ id: z.string(), path: z.string(), cwd: z.string(), modelProvider: z.literal("openai") }),
});

const settingsSchema = z.object({
	model: z.string().min(1),
	mode: z.enum(["plan", "default"]),
	effort: z.string().nullish(),
});

// 终端摘要不存当前 collaborationMode。冷切换从原生末轮及其后已生效的设置取证。
export async function readStoppedCodexSettings(path: string, id: string, lastTurn: string) {
	const { size } = await statCodexTranscriptReadSource(path, id);
	let offset = 0;
	let settings: z.infer<typeof settingsSchema> | undefined;
	while (offset < size) {
		const chunk = await readCodexTranscriptCompleteLines(path, offset, 8 * 1024 * 1024, id);
		if (chunk.nextByteOffset <= offset) throw new Error("无法确认终端最后一轮配置。");
		offset = chunk.nextByteOffset;
		for (const line of chunk.completeLines) {
			if (!line.includes("turn_context") && !line.includes("thread_settings_applied")) continue;
			const record = parseTranscriptJsonRecord(line);
			const data = readTranscriptRecord(record?.payload);
			if (!data) continue;
			const context = record?.type === "turn_context";
			if (context && data.turn_id !== lastTurn) {
				settings = undefined;
				continue;
			}
			const applied = record?.type === "event_msg" && data.type === "thread_settings_applied";
			if (!context && (!applied || !settings)) continue;
			const p = context ? data : readTranscriptRecord(data.thread_settings);
			if (!p) continue;
			const mode = readTranscriptRecord(p.collaboration_mode);
			const overrides = readTranscriptRecord(mode?.settings);
			settings = settingsSchema.parse({
				mode: mode?.mode ?? p.collaboration_mode ?? settings?.mode,
				model: overrides?.model ?? p.model ?? settings?.model,
				effort:
					overrides && "reasoning_effort" in overrides
						? overrides.reasoning_effort
						: "reasoning_effort" in p
							? p.reasoning_effort
							: "effort" in p
								? p.effort
								: "model_reasoning_effort" in p
									? p.model_reasoning_effort
									: (settings?.effort ?? null),
			});
		}
	}
	if (!settings) throw new Error("缺少终端末轮设置，不能推断执行模式。");
	return { ...settings, effort: settings.effort ?? null };
}

// 读取持久边界不会 resume、附着或创建回合。写锁释放后由目标宿主重新检查相同边界。
export async function readCodexSwitchSource(
	workspaceId: string,
	createdAt: number,
	summary: RuntimeTaskSessionSummary,
	liveTerminal = false,
) {
	const identity = summary.agentNativeConversationSessionIdentity;
	if (
		!summary.workspacePath ||
		identity?.sourceAgentId !== "codex" ||
		!z.string().uuid().safeParse(identity.nativeSessionId).success
	)
		throw new Error("缺少可信的 Codex 线程或目录。");
	const cwd = await realpath(summary.workspacePath);
	const home = getManagedCodexConversationStorageHomeDirectoryPath();
	const managed = await realpath(home);
	const id = identity.nativeSessionId;
	const binary = await resolveNativeChatBinary(process.env, cwd);
	const verify = async (port: CodexAppServerRequestPort) => {
		const account = await verifyCodexChatSubscription(port, cwd, process.env);
		const { thread } = threadInfo.parse(await port.request("thread/read", { threadId: id, includeTurns: false }));
		const path = await realpath(thread.path);
		if (
			thread.id !== id ||
			(await realpath(thread.cwd)) !== cwd ||
			!path.startsWith(`${managed}${sep}sessions${sep}`) ||
			(identity.transcriptPath && (await realpath(identity.transcriptPath)) !== path)
		)
			throw new Error("目录或历史文件不属于当前任务的托管线程。");
		const turns = await readCodexConversationTurns(port, id);
		const lastTurnId = turns.at(-1)?.id;
		if (!lastTurnId || turns.some((t) => t.status === "inProgress")) throw new Error("未确认原线程的结束回合。");
		const gui = summary.sessionTransport === "codex_app_server_subprocess";
		const confirmed = await checkBoundCodexSwitchSource(
			workspaceId,
			summary.taskId,
			createdAt,
			{ nativeSessionId: id, account, cwd },
			gui,
		);
		if (
			(gui && confirmed?.lastTurnId !== lastTurnId) ||
			(confirmed?.lastTurnId && !turns.some((t) => t.id === confirmed.lastTurnId))
		)
			throw new Error("原生会话的已确认回合不一致。");
		let settings: { model: string; mode: "plan" | "default"; effort: string | null };
		if (liveTerminal) {
			// 只查询已由该受管进程加载的空闲线程。旁路连接不处理原生审批。
			const current = z
				.object({
					thread: z.object({ id: z.literal(id), status: z.object({ type: z.literal("idle") }) }),
					model: z.string(),
					reasoningEffort: z.string().nullable(),
					collaborationMode: z.object({ mode: z.enum(["default", "plan"]) }),
				})
				.parse(await port.request("thread/resume", { threadId: id, excludeTurns: true }));
			settings = { mode: current.collaborationMode.mode, model: current.model, effort: current.reasoningEffort };
		} else if (gui && confirmed?.model) {
			settings = { mode: confirmed.mode, model: confirmed.model, effort: confirmed.effort };
		} else settings = await readStoppedCodexSettings(path, id, lastTurnId);
		return { nativeSessionId: id, transcriptPath: path, lastTurnId, account, ...settings };
	};
	if (liveTerminal) {
		const endpoint = summary.codexNativeSessionControlEndpoint;
		if (
			!endpoint ||
			endpoint.workspaceId !== workspaceId ||
			endpoint.conversationSessionId !== summary.taskId ||
			endpoint.runtimeSessionIncarnationId !== summary.runtimeSessionIncarnationId
		)
			throw new Error("终端不属于当前托管实例。");
		return withRunningCodexAppServerControlSocketConnection(
			async (port) => {
				await assertCodexNativeConversationLoadedByCurrentHost(port, id);
				return verify(port);
			},
			{ socketPath: endpoint.socketPath, requestTimeoutMs: 10000, acceptServerRequest: () => false },
		);
	}
	return withStoppedCodexNativeThreadWriterLock(home, id, async (guard) => {
		const result = await withCodexAppServerRequestConnection(
			{
				binary,
				workingDirectory: cwd,
				codexConversationStorageHomeDirectoryPath: home,
				experimentalApi: true,
				signal: AbortSignal.timeout(20000),
			},
			verify,
		);
		guard.assertWriterLocksStillValid();
		return result;
	});
}
