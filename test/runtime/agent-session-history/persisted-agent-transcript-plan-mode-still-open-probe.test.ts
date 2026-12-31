// 续跑前的 plan 探针：回答「这段 Claude 对话死掉时，是不是还停在一个没批准的 plan 里」。
// 记录形状取自本机真实转录（Claude Code 2.1.x）：每回合一条 permission-mode 元数据、人工 user 记录自带
// permissionMode、plan 期间注入 plan_mode 附件、退出后注入 plan_mode_exit、ExitPlanMode 获批不带 is_error。
// 用真实文件系统夹具驱动（不 mock fs），探针接受 homeDirectoryPath 覆盖，不改 process.env.HOME。

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import {
	ANTIGRAVITY_TRANSCRIPT_REVERSE_CHUNK_BYTES,
	deriveAntigravityPlanModeObservationFromChronologicalTranscriptLines,
	deriveClaudeConversationPlanModeStateFromTranscriptLines,
	MAX_ANTIGRAVITY_TRANSCRIPT_SCAN_BYTES_FOR_PLAN_MODE_PROBE,
	MAX_TRANSCRIPT_TAIL_BYTES_PER_PLAN_MODE_PROBE_FILE,
	probeAntigravityConversationPlanModeStateBeforeResume,
	probeClaudeConversationPlanModeStateBeforeResume,
} from "../../../src/agent-session-history/persisted-agent-transcript-plan-mode-still-open-probe";

const SESSION_A = "aaaaaaaa-1111-4111-8111-111111111111";
const SESSION_B = "bbbbbbbb-2222-4222-8222-222222222222";
const EXIT_PLAN_MODE_TOOL_USE_ID = "toolu_exit_plan_mode_1";

let temporaryRootPath: string | null = null;

afterEach(() => {
	if (temporaryRootPath) {
		rmSync(temporaryRootPath, { recursive: true, force: true });
		temporaryRootPath = null;
	}
});

interface ProbeFixture {
	homeDirectoryPath: string;
	workspacePath: string;
	projectDirectoryName: string;
}

function createProbeFixture(): ProbeFixture {
	temporaryRootPath = mkdtempSync(join(tmpdir(), "kanban-plan-mode-probe-"));
	const homeDirectoryPath = join(temporaryRootPath, "home");
	const workspacePath = join(temporaryRootPath, "workspace", "repo");
	mkdirSync(homeDirectoryPath, { recursive: true });
	mkdirSync(workspacePath, { recursive: true });
	return {
		homeDirectoryPath,
		workspacePath,
		// 独立重算 Claude 的目录名编码（realpath 后非字母数字全换短横、保留前导短横），实现编码错了这里会红。
		projectDirectoryName: realpathSync(workspacePath).replace(/[^a-zA-Z0-9]/gu, "-"),
	};
}

function writeTranscript(fixture: ProbeFixture, sessionIdentity: string, records: unknown[]): void {
	const filePath = join(
		fixture.homeDirectoryPath,
		".claude",
		"projects",
		fixture.projectDirectoryName,
		`${sessionIdentity}.jsonl`,
	);
	mkdirSync(dirname(filePath), { recursive: true });
	writeFileSync(filePath, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
}

function permissionModeRecord(permissionMode: string): unknown {
	return { type: "permission-mode", permissionMode, sessionId: SESSION_A };
}

function humanUserRecord(permissionMode: string, text = "go on"): unknown {
	return { type: "user", permissionMode, isSidechain: false, message: { role: "user", content: text } };
}

function planModeAttachmentRecord(): unknown {
	return { type: "attachment", isSidechain: false, attachment: { type: "plan_mode", reminderType: "full" } };
}

function planModeExitAttachmentRecord(): unknown {
	return { type: "attachment", isSidechain: false, attachment: { type: "plan_mode_exit", planExists: true } };
}

function exitPlanModeToolUseRecord(): unknown {
	return {
		type: "assistant",
		isSidechain: false,
		message: {
			role: "assistant",
			content: [
				{ type: "tool_use", id: EXIT_PLAN_MODE_TOOL_USE_ID, name: "ExitPlanMode", input: { plan: "# Plan" } },
			],
		},
	};
}

function exitPlanModeToolResultRecord(approved: boolean): unknown {
	return {
		type: "user",
		isSidechain: false,
		message: {
			role: "user",
			content: [
				approved
					? {
							type: "tool_result",
							tool_use_id: EXIT_PLAN_MODE_TOOL_USE_ID,
							content: "User has approved your plan. You can now start coding.",
						}
					: {
							type: "tool_result",
							tool_use_id: EXIT_PLAN_MODE_TOOL_USE_ID,
							content: "The user doesn't want to proceed with this tool use.",
							is_error: true,
						},
			],
		},
	};
}

function toLines(records: unknown[]): string[] {
	return records.map((record) => JSON.stringify(record));
}

describe("deriveClaudeConversationPlanModeStateFromTranscriptLines", () => {
	it("plan 期间问题待答、尚未批准就死掉 → plan 仍开着（续跑必须回到 plan）", () => {
		expect(
			deriveClaudeConversationPlanModeStateFromTranscriptLines(
				toLines([permissionModeRecord("plan"), humanUserRecord("plan", "调研一下"), planModeAttachmentRecord()]),
			),
		).toBe("plan_mode_still_open");
	});

	it("ExitPlanMode 获批后立刻开工、还没到下一个人工回合就被回收 → 不在 plan（最后一条模式记录仍是 plan）", () => {
		expect(
			deriveClaudeConversationPlanModeStateFromTranscriptLines(
				toLines([
					permissionModeRecord("plan"),
					humanUserRecord("plan"),
					exitPlanModeToolUseRecord(),
					exitPlanModeToolResultRecord(true),
				]),
			),
		).toBe("plan_mode_not_open");
	});

	it("ExitPlanMode 被拒 → plan 仍开着", () => {
		expect(
			deriveClaudeConversationPlanModeStateFromTranscriptLines(
				toLines([
					permissionModeRecord("plan"),
					humanUserRecord("plan"),
					exitPlanModeToolUseRecord(),
					exitPlanModeToolResultRecord(false),
				]),
			),
		).toBe("plan_mode_still_open");
	});

	it("出现 plan_mode_exit 提醒 → 不在 plan", () => {
		expect(
			deriveClaudeConversationPlanModeStateFromTranscriptLines(
				toLines([permissionModeRecord("plan"), planModeExitAttachmentRecord()]),
			),
		).toBe("plan_mode_not_open");
	});

	it("退出后又重新进入 plan（下一回合的模式记录是 plan）→ plan 仍开着", () => {
		expect(
			deriveClaudeConversationPlanModeStateFromTranscriptLines(
				toLines([
					permissionModeRecord("plan"),
					exitPlanModeToolUseRecord(),
					exitPlanModeToolResultRecord(true),
					planModeExitAttachmentRecord(),
					permissionModeRecord("bypassPermissions"),
					humanUserRecord("plan", "/plan 再规划一下"),
				]),
			),
		).toBe("plan_mode_still_open");
	});

	it("最后的模式是 bypass / acceptEdits / default → 不在 plan", () => {
		for (const permissionMode of ["bypassPermissions", "acceptEdits", "default"]) {
			expect(
				deriveClaudeConversationPlanModeStateFromTranscriptLines(
					toLines([permissionModeRecord("plan"), permissionModeRecord(permissionMode)]),
				),
			).toBe("plan_mode_not_open");
		}
	});

	it("侧链（subagent）的记录不代表主对话", () => {
		expect(
			deriveClaudeConversationPlanModeStateFromTranscriptLines(
				toLines([
					permissionModeRecord("plan"),
					{ type: "permission-mode", permissionMode: "bypassPermissions", isSidechain: true },
				]),
			),
		).toBe("plan_mode_still_open");
	});

	it("尾窗里没有任何模式记录 → 问不出结论（null），调用方维持原规则", () => {
		expect(
			deriveClaudeConversationPlanModeStateFromTranscriptLines(toLines([exitPlanModeToolUseRecord()])),
		).toBeNull();
		expect(deriveClaudeConversationPlanModeStateFromTranscriptLines(["not json"])).toBeNull();
	});
});

describe("probeClaudeConversationPlanModeStateBeforeResume", () => {
	it("按原生 session id 读那段对话自己的转录，而不是工作目录里最近的那一段", async () => {
		const fixture = createProbeFixture();
		writeTranscript(fixture, SESSION_A, [permissionModeRecord("plan"), humanUserRecord("plan")]);
		writeTranscript(fixture, SESSION_B, [permissionModeRecord("bypassPermissions")]);

		await expect(
			probeClaudeConversationPlanModeStateBeforeResume({
				agentId: "claude",
				workspacePath: fixture.workspacePath,
				agentNativeConversationSessionId: SESSION_A,
				homeDirectoryPath: fixture.homeDirectoryPath,
			}),
		).resolves.toBe("plan_mode_still_open");
		await expect(
			probeClaudeConversationPlanModeStateBeforeResume({
				agentId: "claude",
				workspacePath: fixture.workspacePath,
				agentNativeConversationSessionId: SESSION_B,
				homeDirectoryPath: fixture.homeDirectoryPath,
			}),
		).resolves.toBe("plan_mode_not_open");
	});

	it("没有原生 id 时读 `--continue` 会接上的那一个转录", async () => {
		const fixture = createProbeFixture();
		writeTranscript(fixture, SESSION_A, [permissionModeRecord("plan"), planModeAttachmentRecord()]);

		await expect(
			probeClaudeConversationPlanModeStateBeforeResume({
				agentId: "claude",
				workspacePath: fixture.workspacePath,
				agentNativeConversationSessionId: null,
				homeDirectoryPath: fixture.homeDirectoryPath,
			}),
		).resolves.toBe("plan_mode_still_open");
	});

	it("最后一条模式记录被大块只读调研结果推离末尾、但仍在尾窗预算内 → 照样读得到", async () => {
		const fixture = createProbeFixture();
		const largeReadResultRecord = {
			type: "user",
			isSidechain: false,
			message: {
				role: "user",
				content: [{ type: "tool_result", tool_use_id: "toolu_read", content: "x".repeat(4096) }],
			},
		};
		const paddingRecordCount = Math.floor(MAX_TRANSCRIPT_TAIL_BYTES_PER_PLAN_MODE_PROBE_FILE / 2 / 4200);
		writeTranscript(fixture, SESSION_A, [
			permissionModeRecord("plan"),
			...Array.from({ length: paddingRecordCount }, () => largeReadResultRecord),
		]);

		await expect(
			probeClaudeConversationPlanModeStateBeforeResume({
				agentId: "claude",
				workspacePath: fixture.workspacePath,
				agentNativeConversationSessionId: SESSION_A,
				homeDirectoryPath: fixture.homeDirectoryPath,
			}),
		).resolves.toBe("plan_mode_still_open");
	});

	it("没有转录 / 非 claude agent / 非法 session id → null", async () => {
		const fixture = createProbeFixture();
		await expect(
			probeClaudeConversationPlanModeStateBeforeResume({
				agentId: "claude",
				workspacePath: fixture.workspacePath,
				agentNativeConversationSessionId: SESSION_A,
				homeDirectoryPath: fixture.homeDirectoryPath,
			}),
		).resolves.toBeNull();
		writeTranscript(fixture, SESSION_A, [permissionModeRecord("plan")]);
		await expect(
			probeClaudeConversationPlanModeStateBeforeResume({
				agentId: "codex",
				workspacePath: fixture.workspacePath,
				agentNativeConversationSessionId: SESSION_A,
				homeDirectoryPath: fixture.homeDirectoryPath,
			}),
		).resolves.toBeNull();
		await expect(
			probeClaudeConversationPlanModeStateBeforeResume({
				agentId: "claude",
				workspacePath: fixture.workspacePath,
				agentNativeConversationSessionId: "../../etc/passwd",
				homeDirectoryPath: fixture.homeDirectoryPath,
			}),
		).resolves.toBeNull();
	});
});

function writeAntigravityTranscript(homeDirectoryPath: string, conversationId: string, records: unknown[]): string {
	const filePath = join(
		homeDirectoryPath,
		".gemini",
		"antigravity-cli",
		"brain",
		conversationId,
		".system_generated",
		"logs",
		"transcript_full.jsonl",
	);
	mkdirSync(dirname(filePath), { recursive: true });
	writeFileSync(filePath, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
	return filePath;
}

function antigravityUserInputRecord(
	stepIndex: number,
	content: string,
	createdAt: string,
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		step_index: stepIndex,
		source: "USER_EXPLICIT",
		type: "USER_INPUT",
		status: "DONE",
		content,
		created_at: createdAt,
		...overrides,
	};
}

function antigravityGenericRecord(stepIndex: number, content: string, createdAt: string): Record<string, unknown> {
	return {
		step_index: stepIndex,
		source: "MODEL",
		type: "GENERIC",
		status: "DONE",
		content,
		created_at: createdAt,
	};
}

describe("deriveAntigravityPlanModeObservationFromChronologicalTranscriptLines", () => {
	it("识别 /plan 前缀（含叠加命令、大小写及上下文摘要包装）与普通非 plan 回复", () => {
		const t1 = "2026-12-23T10:00:01.000Z";
		const t2 = "2026-12-23T10:01:05.000Z";
		expect(
			deriveAntigravityPlanModeObservationFromChronologicalTranscriptLines(
				toLines([
					antigravityUserInputRecord(
						0,
						"<CONTEXT_SUMMARY>prior</CONTEXT_SUMMARY>\n<USER_REQUEST>\n/PLAN /grill-me 梳理边界\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>",
						t1,
					),
					antigravityGenericRecord(1, "ask_question answer payload", t2),
				]),
			),
		).toEqual({
			state: "plan_mode_still_open",
			lastDefinitiveUserInputObservedAtMs: Date.parse(t1),
		});

		expect(
			deriveAntigravityPlanModeObservationFromChronologicalTranscriptLines(
				toLines([
					antigravityUserInputRecord(0, "<USER_REQUEST>\n/plan 先做调研\n</USER_REQUEST>", t1),
					antigravityUserInputRecord(4, "<USER_REQUEST>\nstart\n</USER_REQUEST>", t2),
				]),
			),
		).toEqual({
			state: "plan_mode_not_open",
			lastDefinitiveUserInputObservedAtMs: Date.parse(t2),
		});

		// /planner 不得误判为 /plan
		expect(
			deriveAntigravityPlanModeObservationFromChronologicalTranscriptLines(
				toLines([antigravityUserInputRecord(0, "<USER_REQUEST>\n/planner run\n</USER_REQUEST>", t1)]),
			),
		).toEqual({
			state: "plan_mode_not_open",
			lastDefinitiveUserInputObservedAtMs: Date.parse(t1),
		});
	});

	it("忽略 /compact、SYSTEM_SDK 钩子、侧链与空白输入，并以文件末尾追加的 rewind 新步为准", () => {
		const t1 = "2026-12-23T10:00:01.000Z";
		const t2 = "2026-12-23T10:01:00.000Z";
		const t3 = "2026-12-23T10:02:00.000Z";
		expect(
			deriveAntigravityPlanModeObservationFromChronologicalTranscriptLines(
				toLines([
					antigravityUserInputRecord(0, "<USER_REQUEST>\n/plan 起草方案\n</USER_REQUEST>", t1),
					antigravityUserInputRecord(5, "<USER_REQUEST>\n/compact focus on auth\n</USER_REQUEST>", t2),
					antigravityUserInputRecord(6, "hook injection", t3, { source: "SYSTEM_SDK" }),
					antigravityUserInputRecord(7, "<USER_REQUEST>\nstart\n</USER_REQUEST>", t3, { isSidechain: true }),
					antigravityUserInputRecord(8, "<USER_REQUEST>\n   \n</USER_REQUEST>", t3),
				]),
			),
		).toEqual({
			state: "plan_mode_still_open",
			lastDefinitiveUserInputObservedAtMs: Date.parse(t1),
		});

		// Rewind 复用 step_index 并追加到文件末尾：以文件顺序最新行为准
		expect(
			deriveAntigravityPlanModeObservationFromChronologicalTranscriptLines(
				toLines([
					antigravityUserInputRecord(2, "<USER_REQUEST>\n误发的普通消息\n</USER_REQUEST>", t1),
					antigravityUserInputRecord(2, "<USER_REQUEST>\n/plan 回退后重新规划\n</USER_REQUEST>", t2),
				]),
			),
		).toEqual({
			state: "plan_mode_still_open",
			lastDefinitiveUserInputObservedAtMs: Date.parse(t2),
		});

		expect(
			deriveAntigravityPlanModeObservationFromChronologicalTranscriptLines(
				toLines([antigravityGenericRecord(0, "only model output", t1)]),
			),
		).toBeNull();
	});
});

describe("probeAntigravityConversationPlanModeStateBeforeResume", () => {
	it("超过 1 MiB 尾部工具输出时经逆向分块扫描仍命中最新 USER_INPUT（模拟真实 2+ MiB 长调研会话）", async () => {
		const fixture = createProbeFixture();
		const planTime = "2026-12-23T11:00:00.000Z";
		const chunkPayload = "研".repeat(12_000); // ~36 KiB UTF-8 per record
		const trailingRecords = Array.from({ length: 65 }, (_, index) =>
			antigravityGenericRecord(index + 1, chunkPayload, "2026-12-23T11:01:00.000Z"),
		); // ~2.3 MiB > 1 MiB, well under 8 MiB
		writeAntigravityTranscript(fixture.homeDirectoryPath, SESSION_A, [
			antigravityUserInputRecord(0, "<USER_REQUEST>\n/plan 深度调研大文件\n</USER_REQUEST>", planTime),
			...trailingRecords,
		]);

		expect(MAX_ANTIGRAVITY_TRANSCRIPT_SCAN_BYTES_FOR_PLAN_MODE_PROBE).toBe(8 * 1024 * 1024);
		expect(ANTIGRAVITY_TRANSCRIPT_REVERSE_CHUNK_BYTES).toBe(512 * 1024);
		await expect(
			probeAntigravityConversationPlanModeStateBeforeResume({
				conversationId: SESSION_A,
				homeDirectoryPath: fixture.homeDirectoryPath,
			}),
		).resolves.toEqual({
			state: "plan_mode_still_open",
			lastDefinitiveUserInputObservedAtMs: Date.parse(planTime),
		});
	});

	it("正确处理跨块多字节 UTF-8 行、跳过超长单行工具输出、并在超预算无命中或非规范路径时返回 null", async () => {
		const fixture = createProbeFixture();
		const planTime = "2026-12-23T12:00:00.000Z";
		// 构造跨 2 KiB 分块边界的多字节中文 USER_INPUT + 超过 8 KiB 单行上限的超大 GENERIC
		writeAntigravityTranscript(fixture.homeDirectoryPath, SESSION_A, [
			antigravityUserInputRecord(
				0,
				`<USER_REQUEST>\n/plan ${"中文计划说明".repeat(250)}\n</USER_REQUEST>`,
				planTime,
			),
			antigravityGenericRecord(1, "x".repeat(12 * 1024), "2026-12-23T12:00:05.000Z"),
		]);

		await expect(
			probeAntigravityConversationPlanModeStateBeforeResume({
				conversationId: SESSION_A,
				homeDirectoryPath: fixture.homeDirectoryPath,
				reverseChunkBytes: 2048,
				maximumSingleLineBytes: 8 * 1024,
				maximumScanBytes: 64 * 1024,
			}),
		).resolves.toEqual({
			state: "plan_mode_still_open",
			lastDefinitiveUserInputObservedAtMs: Date.parse(planTime),
		});

		// 扫描窗口不足以抵达 USER_INPUT 且窗口截断到行中 → fail-neutral 返回 null
		await expect(
			probeAntigravityConversationPlanModeStateBeforeResume({
				conversationId: SESSION_A,
				homeDirectoryPath: fixture.homeDirectoryPath,
				reverseChunkBytes: 1024,
				maximumSingleLineBytes: 8 * 1024,
				maximumScanBytes: 6 * 1024,
			}),
		).resolves.toBeNull();

		// 非规范 recordedTranscriptPath 必须直接拒绝，不静默回退到规范路径
		const bogusPath = join(fixture.homeDirectoryPath, "outside.jsonl");
		writeFileSync(
			bogusPath,
			`${JSON.stringify(antigravityUserInputRecord(0, "<USER_REQUEST>\n/plan fake\n</USER_REQUEST>", planTime))}\n`,
			"utf8",
		);
		await expect(
			probeAntigravityConversationPlanModeStateBeforeResume({
				conversationId: SESSION_A,
				recordedTranscriptPath: bogusPath,
				homeDirectoryPath: fixture.homeDirectoryPath,
			}),
		).resolves.toBeNull();
	});

	it("最新人类 USER_INPUT 超过单行预算时立即 fail-neutral 返回 null，绝不越过它去采信更早的历史 /plan", async () => {
		const fixture = createProbeFixture();
		const t1 = "2026-12-23T13:00:00.000Z";
		const t2 = "2026-12-23T13:05:00.000Z";
		// 旧回合是 /plan，最新回合是携带超大 CONTEXT_SUMMARY 的普通 start（超 8 KiB 单行上限）
		writeAntigravityTranscript(fixture.homeDirectoryPath, SESSION_A, [
			antigravityUserInputRecord(0, "<USER_REQUEST>\n/plan 旧的规划消息\n</USER_REQUEST>", t1),
			antigravityUserInputRecord(
				4,
				`<CONTEXT_SUMMARY>${"S".repeat(12 * 1024)}</CONTEXT_SUMMARY>\n<USER_REQUEST>\nstart\n</USER_REQUEST>`,
				t2,
			),
		]);
		await expect(
			probeAntigravityConversationPlanModeStateBeforeResume({
				conversationId: SESSION_A,
				homeDirectoryPath: fixture.homeDirectoryPath,
				reverseChunkBytes: 4096,
				maximumSingleLineBytes: 8 * 1024,
				maximumScanBytes: 64 * 1024,
			}),
		).resolves.toBeNull();

		// 反之，超大 SYSTEM_SDK 或 isSidechain 记录不是人类主对话输入，必须继续向前找到真正的 /plan
		writeAntigravityTranscript(fixture.homeDirectoryPath, SESSION_B, [
			antigravityUserInputRecord(0, "<USER_REQUEST>\n/plan 主对话仍在规划中\n</USER_REQUEST>", t1),
			antigravityUserInputRecord(2, "H".repeat(12 * 1024), t2, { source: "SYSTEM_SDK" }),
			antigravityUserInputRecord(3, "C".repeat(12 * 1024), t2, { isSidechain: true }),
		]);
		await expect(
			probeAntigravityConversationPlanModeStateBeforeResume({
				conversationId: SESSION_B,
				homeDirectoryPath: fixture.homeDirectoryPath,
				reverseChunkBytes: 4096,
				maximumSingleLineBytes: 8 * 1024,
				maximumScanBytes: 64 * 1024,
			}),
		).resolves.toEqual({
			state: "plan_mode_still_open",
			lastDefinitiveUserInputObservedAtMs: Date.parse(t1),
		});

		// 尾部展开超大 @file 的 /plan 消息与普通消息超单行预算时，仅流式读头部 4 KiB 仍可准确识别模式
		const sessionC = "cccccccc-3333-4333-8333-333333333333";
		writeAntigravityTranscript(fixture.homeDirectoryPath, sessionC, [
			antigravityUserInputRecord(
				1,
				`<USER_REQUEST>\n/plan 审核 @session-manager.ts\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n${"A".repeat(12 * 1024)}\n</ADDITIONAL_METADATA>`,
				t2,
			),
		]);
		await expect(
			probeAntigravityConversationPlanModeStateBeforeResume({
				conversationId: sessionC,
				homeDirectoryPath: fixture.homeDirectoryPath,
				reverseChunkBytes: 4096,
				maximumSingleLineBytes: 8 * 1024,
				maximumScanBytes: 64 * 1024,
			}),
		).resolves.toEqual({
			state: "plan_mode_still_open",
			lastDefinitiveUserInputObservedAtMs: Date.parse(t2),
		});

		const sessionD = "dddddddd-4444-4444-8444-444444444444";
		writeAntigravityTranscript(fixture.homeDirectoryPath, sessionD, [
			antigravityUserInputRecord(0, "<USER_REQUEST>\n/plan 历史规划\n</USER_REQUEST>", t1),
			antigravityUserInputRecord(
				2,
				`<USER_REQUEST>\nstart @session-manager.ts\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n${"B".repeat(12 * 1024)}\n</ADDITIONAL_METADATA>`,
				t2,
			),
		]);
		await expect(
			probeAntigravityConversationPlanModeStateBeforeResume({
				conversationId: sessionD,
				homeDirectoryPath: fixture.homeDirectoryPath,
				reverseChunkBytes: 4096,
				maximumSingleLineBytes: 8 * 1024,
				maximumScanBytes: 64 * 1024,
			}),
		).resolves.toEqual({
			state: "plan_mode_not_open",
			lastDefinitiveUserInputObservedAtMs: Date.parse(t2),
		});
	});
});
