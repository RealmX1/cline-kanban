import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
	observeCodexTaskCreationSource,
	readCodexTaskCreationSourceRequest,
	readCodexTaskCreationSourceRequestFromLines,
} from "../../../src/agent-session-history/observe-codex-task-creation-source-request";
import { runtimeTaskSessionSummarySchema } from "../../../src/core/api-contract";
import type { CodexTaskCreationSource } from "../../../src/core/task-creation-record-contract";

const source: CodexTaskCreationSource = {
	nativeSessionId: "source-thread",
	transcriptPath: "/isolated-source.jsonl",
	toolCallId: "exec-caller",
	byteOffset: 1000,
	observedAtMs: 4200,
};

function event(at: number, turnId: string, item: Record<string, unknown>, threadId = source.nativeSessionId) {
	return JSON.stringify({
		type: "event_msg",
		timestamp: new Date(at).toISOString(),
		payload: { type: "item_completed", thread_id: threadId, turn_id: turnId, item },
	});
}

function user(at: number, turnId: string, id: string, text: string, trailingText = "") {
	return event(at, turnId, {
		type: "UserMessage",
		id,
		content: [
			{ type: "text", text },
			{ type: "input_text", text: trailingText },
		],
	});
}

describe("按实际调用任务创建命令的原生工具核对来源", () => {
	const oldTurn = "source-turn";
	const laterTurn = "later-turn";
	const command = {
		id: "exec-caller",
		type: "CommandExecution",
		duration: { secs: 1, nanos: 500_000_000 },
	};
	const sourceInput = user(1_000, oldTurn, "source-input", "  Use just the skill.", "\n");

	it("使用相同回合中在工具调用开始前的原文，不捕获同回合后来的指令", () => {
		const lines = [
			user(500, oldTurn, "older-input", "previous message"),
			sourceInput,
			user(3_300, oldTurn, "steer", "later steering input"),
			event(4_500, oldTurn, command),
			user(4_800, laterTurn, "next-input", "unrelated next turn"),
		];
		expect(readCodexTaskCreationSourceRequestFromLines(source, lines)).toEqual({
			kind: "codex_native_turn_input",
			sourceReference: "codex:source-thread:source-turn:source-input",
			text: "  Use just the skill.\n",
		});
	});

	it("排除携带旧工具标识的后台命令", () => {
		expect(
			readCodexTaskCreationSourceRequestFromLines(source, [
				sourceInput,
				event(4_000, oldTurn, command),
				user(4_100, laterTurn, "next-input", "new request"),
			]),
		).toBeUndefined();
	});

	it("保留原文并排除 harness 注入块及亚毫秒舍入误差", () => {
		const lines = [
			event(4_200, oldTurn, {
				id: "request",
				type: "UserMessage",
				content: [
					{ type: "input_text", text: "<environment_context>\n环境\n</environment_context>" },
					{ type: "input_text", text: "  $cline-kanban-local-deploy\n" },
					{ type: "input_text", text: "<task-notification>通知" },
				],
			}),
			event(4_200, oldTurn, { ...command, duration: { secs: 0, nanos: 500_000 } }),
		];
		expect(readCodexTaskCreationSourceRequestFromLines(source, lines)?.text).toBe("  $cline-kanban-local-deploy\n");
	});

	it("按同一原生分片回读压缩归档，并拒绝系统转录", async () => {
		const directory = await mkdtemp(join(tmpdir(), "kanban-codex-task-creation-"));
		const transcriptPath = join(directory, "source.jsonl");
		const summary = runtimeTaskSessionSummarySchema.parse({
			taskId: "task",
			agentId: "codex",
			workspacePath: directory,
			state: "awaiting_review",
			pid: null,
			startedAt: 1,
			updatedAt: 1,
			lastOutputAt: null,
			reviewReason: null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "codex",
				nativeSessionId: source.nativeSessionId,
				transcriptPath,
				observedAt: 1,
			},
		});
		try {
			const header = (threadSource: string) =>
				JSON.stringify({
					type: "session_meta",
					payload: { id: source.nativeSessionId, thread_source: threadSource },
				});
			await writeFile(transcriptPath, `${header("internal")}\n`);
			await expect(observeCodexTaskCreationSource(summary, command.id)).resolves.toBeUndefined();

			const now = Date.now();
			const original = `${header("user")}\n${user(now - 1_000, oldTurn, "original", "原始输入")}\n`;
			await writeFile(transcriptPath, original);
			const observed = await observeCodexTaskCreationSource(summary, command.id);
			if (!observed) throw new Error("缺少原生分片观测");
			await expect(readCodexTaskCreationSourceRequest(observed)).resolves.toBeUndefined();
			const completed = `${original}${event(observed.observedAtMs + 500, oldTurn, command)}\n`;
			await writeFile(`${transcriptPath}.zst`, zstdCompressSync(completed));
			await rm(transcriptPath);
			await expect(readCodexTaskCreationSourceRequest(observed)).resolves.toMatchObject({ text: "原始输入" });
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("命令尚未写入或属于其他原生会话时保持未知", () => {
		expect(readCodexTaskCreationSourceRequestFromLines(source, [sourceInput])).toBeUndefined();
		expect(
			readCodexTaskCreationSourceRequestFromLines(source, [
				sourceInput,
				event(4_500, oldTurn, command, "other-thread"),
			]),
		).toBeUndefined();
	});
});
