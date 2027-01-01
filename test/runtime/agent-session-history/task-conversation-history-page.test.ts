import { createHash } from "node:crypto";
import * as fileSystemPromises from "node:fs/promises";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compress } from "zstd-stream";
import { resolveLegacyNativeHistorySource } from "../../../src/agent-session-history/legacy-native-history-source";
import {
	inspectLegacyNativeHistoryTranscript,
	requestLegacyNativeHistorySourceScan,
} from "../../../src/agent-session-history/legacy-native-history-source-scan";
import * as sources from "../../../src/agent-session-history/session-provenance";
import {
	loadTaskConversationHistoryMessageBodies,
	loadTaskConversationHistoryPage,
	readMultipleTranscriptLinesAtOffsetsViaStreamScan,
} from "../../../src/agent-session-history/task-conversation-history-page";
import {
	getCodexConversationMigrationRecordPath,
	prepareManagedCodexConversationStorageHome,
} from "../../../src/codex-conversation-storage/codex-conversation-storage-home";
import type { RuntimeBoardCard, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { findLatestCompleteTaskPlan } from "../../../src/task-file-downloads/task-main-session-plan";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

const directories: string[] = [];
vi.mock("node:fs/promises", { spy: true });
afterEach(async () => {
	vi.unstubAllEnvs();
	for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
const card: RuntimeBoardCard = {
	id: "task",
	title: "完成的任务",
	prompt: "原始需求",
	startInPlanMode: false,
	baseRef: "main",
	createdAt: 1,
	updatedAt: 1,
};
async function fixture(agentId: "claude" | "codex" | "omp", records: unknown[]) {
	const directory = await mkdtemp(join(tmpdir(), "kanban-done-task-conversation-history-"));
	directories.push(directory);
	const path = join(directory, "native.jsonl");
	await writeFile(path, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
	const summary: RuntimeTaskSessionSummary = {
		taskId: "task",
		agentId,
		state: "awaiting_review",
		turnOwner: "user",
		liveness: "exited",
		userTurnKind: "review",
		workspacePath: join(directory, "deleted-worktree"),
		pid: null,
		startedAt: 1,
		updatedAt: 2,
		lastOutputAt: 2,
		reviewReason: null,
		exitCode: 0,
		lastHookAt: null,
		latestHookActivity: null,
		agentNativeConversationSessionIdentity: {
			sourceAgentId: agentId,
			nativeSessionId: "native",
			transcriptPath: path,
			observedAt: 1,
		},
	};
	const input = {
		request: { workspaceTaskId: "task", taskConversationSessionId: "task" },
		card,
		sessions: { task: summary },
	};
	return { path, input, summary };
}
function claudeMessage(uuid: string, parentUuid: string | null, role: "user" | "assistant", content: unknown) {
	return {
		type: role,
		promptSource: role === "user" ? "typed" : undefined,
		sessionId: "native",
		uuid,
		parentUuid,
		timestamp: "2026-10-23T10:00:00Z",
		message: { role, content },
	};
}

describe("Claude 文档阅读跨压缩历史", () => {
	const requestCopy = {
		type: "api-request-blob",
		sessionId: "native",
		message: { role: "assistant", content: [{ type: "text", text: "内部请求副本" }] },
	};
	function compact(uuid: string, logicalParentUuid: string | null, tailUuid?: string) {
		return [
			{
				type: "system",
				subtype: "compact_boundary",
				sessionId: "native",
				uuid,
				parentUuid: null,
				logicalParentUuid,
				compactMetadata: tailUuid && {
					preservedSegment: { headUuid: tailUuid, tailUuid, anchorUuid: `${uuid}-summary` },
					preservedMessages: { uuids: [tailUuid] },
				},
			},
			{ type: "attachment", uuid: `${uuid}-file`, parentUuid: uuid, sessionId: "native" },
			{
				...claudeMessage(`${uuid}-summary`, `${uuid}-file`, "user", "内部压缩摘要"),
				isCompactSummary: true,
			},
		];
	}

	it("跨两次压缩和分页找回最后回复，忽略请求副本、摘要、侧链和已回退回答", async () => {
		const { input } = await fixture("claude", [
			claudeMessage("u", null, "user", "最初提问"),
			claudeMessage("a", "u", "assistant", "早期回复"),
			...compact("first", "a"),
			claudeMessage("u2", "first-summary", "user", "后续提问"),
			claudeMessage("old", "u2", "assistant", "已回退"),
			claudeMessage("last", "u2", "assistant", [{ type: "text", text: "最后回复" }]),
			requestCopy,
			...compact("second", "not-in-file", "last"),
			{ ...claudeMessage("side", null, "assistant", "侧链"), isSidechain: true },
			requestCopy,
		]);
		const request = { ...input.request, detailLevel: "skeleton" as const, primaryMessageLimit: 2 };
		const page = await loadTaskConversationHistoryPage({ ...input, request });
		expect(page.messages.map((m) => m.content)).toEqual(["后续提问", "最后回复"]);
		expect(page.nextCursor).toBeTruthy();
		const older = await loadTaskConversationHistoryPage({
			...input,
			request: { ...request, cursor: page.nextCursor },
		});
		expect(older.messages.map((m) => m.content)).toEqual(["最初提问", "早期回复"]);
		const full = await loadTaskConversationHistoryPage(input);
		expect(full.availability).toBe("available");
		expect(full.messages.map((m) => m.content)).toEqual(["最初提问", "早期回复", "后续提问", "最后回复"]);
	});

	it("仅追加压缩和请求副本时保持原回复，随后直接增量展示新问答", async () => {
		const { input, path } = await fixture("claude", [claudeMessage("a", null, "assistant", "最后回复")]);
		const request = { ...input.request, detailLevel: "skeleton" as const };
		const page = await loadTaskConversationHistoryPage({ ...input, request });
		const records = [...compact("compact", null, "a"), requestCopy];
		await appendFile(path, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
		const delta = await loadTaskConversationHistoryPage({
			...input,
			request: { ...request, afterSnapshotCursor: page.snapshotHeadCursor },
		});
		expect(delta.deltaMode).toBe("incremental_append");
		expect(delta.messages).toEqual([]);
		await appendFile(path, `${JSON.stringify(claudeMessage("new", "compact-summary", "user", "继续"))}\n`);
		const next = await loadTaskConversationHistoryPage({
			...input,
			request: { ...request, afterSnapshotCursor: delta.snapshotHeadCursor },
		});
		expect(next.deltaMode).toBe("incremental_append");
		expect(next.messages.map((m) => m.content)).toEqual(["继续"]);
	});

	it.each(["absent", null])("压缩前父节点不可核实（%s）时提示缺失，不猜测相邻分支", async (parent) => {
		const { input } = await fixture("claude", [
			{ type: "assistant", sessionId: "native", message: { role: "assistant", content: "未绑定到父链" } },
			claudeMessage("discarded", null, "assistant", "其他分支"),
			...compact("c", parent),
			claudeMessage("new", "c-summary", "assistant", "可核实回复"),
		]);
		const page = await loadTaskConversationHistoryPage(input);
		expect(page.messages.map((m) => m.content)).toEqual(["可核实回复"]);
		expect(page.availability).toBe("partially_available");
		expect(page.notice).toBeTruthy();
		expect(page.nextCursor).toBeNull();
	});

	it("只有请求元数据的旧快照遇到缺失的压缩父节点时重新核实来源", async () => {
		const { input, path } = await fixture("claude", [requestCopy]);
		const request = { ...input.request, detailLevel: "skeleton" as const };
		const first = await loadTaskConversationHistoryPage({ ...input, request });
		expect(first.snapshotHeadCursor).toBeTruthy();
		const records = [...compact("c", "missing"), claudeMessage("a", "c-summary", "assistant", "新回复")];
		await appendFile(path, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
		const next = await loadTaskConversationHistoryPage({
			...input,
			request: { ...request, afterSnapshotCursor: first.snapshotHeadCursor },
		});
		expect(next.deltaMode).toBe("reset_required");
		expect(next.availability).toBe("partially_available");
		expect(next.messages.map((m) => m.content)).toEqual(["新回复"]);
	});

	it("纯旧格式仍可读，新增独立树根后首读和增量均排除根之前的旧消息", async () => {
		const legacy = { type: "assistant", sessionId: "native", message: { role: "assistant", content: "旧消息" } };
		const { input, path } = await fixture("claude", [legacy]);
		const request = { ...input.request, detailLevel: "skeleton" as const };
		const first = await loadTaskConversationHistoryPage({ ...input, request });
		expect(first.messages.map((m) => m.content)).toEqual(["旧消息"]);
		const records = [legacy, claudeMessage("root", null, "user", "当前分支")];
		await appendFile(path, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
		const next = await loadTaskConversationHistoryPage({
			...input,
			request: { ...request, afterSnapshotCursor: first.snapshotHeadCursor },
		});
		expect(next.deltaMode).toBe("reset_required");
		expect(next.messages.map((m) => m.content)).toEqual(["当前分支"]);
		const fresh = await loadTaskConversationHistoryPage({ ...input, request });
		expect(fresh.messages).toEqual(next.messages);
	});

	it("工具拒绝提升成主消息后只在真正翻到压缩断点的一页提示缺失", async () => {
		const { input } = await fixture("claude", [
			...compact("c", null),
			...["one", "two"].flatMap((id) => [
				claudeMessage(id, id === "one" ? "c-summary" : "one-result", "assistant", [
					{ type: "tool_use", id, name: "Bash", input: { command: "pwd" } },
				]),
				claudeMessage(`${id}-result`, id, "user", [
					{
						type: "tool_result",
						tool_use_id: id,
						is_error: true,
						content: "The user doesn't want to proceed with this tool use. The tool use was rejected.",
					},
				]),
			]),
		]);
		const request = { ...input.request, detailLevel: "skeleton" as const, primaryMessageLimit: 1 };
		const first = await loadTaskConversationHistoryPage({ ...input, request });
		expect(first.nextCursor).toBeTruthy();
		expect(first.notice).toBeNull();
		const last = await loadTaskConversationHistoryPage({
			...input,
			request: { ...request, cursor: first.nextCursor },
		});
		expect(last.availability).toBe("partially_available");
		expect(last.nextCursor).toBeNull();
	});

	it("旧版 Claude 快照即使原件未变也必须重置，旧分页和正文定位均失效", async () => {
		const { input, summary, path } = await fixture("claude", [
			claudeMessage("u", null, "user", "提问"),
			claudeMessage("a", "u", "assistant", "真实回答"),
			requestCopy,
		]);
		const request = { ...input.request, detailLevel: "skeleton" as const, primaryMessageLimit: 1 };
		const page = await loadTaskConversationHistoryPage({ ...input, request });
		if (!page.snapshotHeadCursor || !page.nextCursor) throw new Error("缺少游标");
		const sourceRevision = createHash("sha256")
			.update(
				JSON.stringify([card.id, card.createdAt, summary.taskId, summary.workspacePath, "claude", "native", path]),
			)
			.digest("hex");
		const legacy = (cursor: string) =>
			Buffer.from(
				JSON.stringify({ ...JSON.parse(Buffer.from(cursor, "base64url").toString()), sourceRevision }),
			).toString("base64url");
		const snapshotHeadCursor = legacy(page.snapshotHeadCursor);
		const fresh = await loadTaskConversationHistoryPage({
			...input,
			request: { ...request, afterSnapshotCursor: snapshotHeadCursor },
		});
		expect(fresh.deltaMode).toBe("reset_required");
		expect(fresh.messages.map((m) => m.content)).toEqual(["真实回答"]);
		const older = await loadTaskConversationHistoryPage({
			...input,
			request: { ...request, cursor: legacy(page.nextCursor) },
		});
		expect(older.unavailabilityReason).toBe("snapshot_invalid");
		const bodies = await loadTaskConversationHistoryMessageBodies({
			...input,
			request: {
				...input.request,
				snapshotHeadCursor,
				locators: [{ messageId: "legacy", byteOffset: 0, subIndex: 0, segmentThreadId: null }],
			},
		});
		expect(bodies.unavailabilityReason).toBe("snapshot_invalid");
	});
});

it("保留 Claude 原生计划回执的完整正文和精确文件来源", async () => {
	const assistant = claudeMessage("a", null, "assistant", [
		{ type: "tool_use", id: "plan", name: "ExitPlanMode", input: {} },
	]);
	const result = {
		...claudeMessage("b", "a", "user", [{ type: "tool_result", tool_use_id: "plan", content: "计划已确认" }]),
		toolUseResult: { plan: "# 已落盘计划", filePath: "/home/.claude/plans/明确计划.md" },
	};
	const f = await fixture("claude", [assistant, result]);
	const history = await loadTaskConversationHistoryPage(f.input);
	expect(history.availability).toBe("available");
	const plan = findLatestCompleteTaskPlan(history.messages, "/task");
	expect(plan?.markdown).toBe("# 已落盘计划");
	expect(plan?.filePaths).toEqual(["/home/.claude/plans/明确计划.md"]);
});

describe("文档阅读的稳定转录快照", () => {
	const messageRecord = (text: string) => ({
		type: "response_item",
		payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
	});
	async function snapshotFixture() {
		const f = await fixture("codex", [
			{ type: "session_meta", payload: { id: "native", source: "cli" } },
			...Array.from({ length: 220 }, (_, index) => messageRecord(`记录 ${index}`)),
		]);
		return {
			...f,
			input: { ...f.input, request: { ...f.input.request, transcriptReadConsistency: "stable_snapshot" as const } },
		};
	}
	it("允许追加与绑定观测时间更新，旧快照分页不会混入追加正文", async () => {
		const f = await snapshotFixture();
		const first = await loadTaskConversationHistoryPage(f.input);
		await appendFile(f.path, `${JSON.stringify(messageRecord("快照之后的正文"))}\n`);
		const identity = f.summary.agentNativeConversationSessionIdentity;
		if (!identity) throw new Error("缺少测试原生身份");
		identity.observedAt++;
		const older = await loadTaskConversationHistoryPage({
			...f.input,
			request: { ...f.input.request, cursor: first.nextCursor },
		});
		expect(older.availability).toBe("available");
		expect(older.messages.at(-1)?.content).toBe("记录 119");
		const refreshed = await loadTaskConversationHistoryPage(f.input);
		expect(refreshed.messages.at(-1)?.content).toBe("快照之后的正文");
	});
	it("未换行的尾记录只在完整落盘并刷新后进入快照", async () => {
		const f = await snapshotFixture();
		const tail = JSON.stringify(messageRecord("等待完整落盘"));
		await appendFile(f.path, tail.slice(0, -4));
		const first = await loadTaskConversationHistoryPage(f.input);
		expect(first.availability).toBe("available");
		expect(first.messages.at(-1)?.content).toBe("记录 219");
		await appendFile(f.path, `${tail.slice(-4)}\n`);
		const older = await loadTaskConversationHistoryPage({
			...f.input,
			request: { ...f.input.request, cursor: first.nextCursor },
		});
		expect(older.availability).toBe("available");
		expect(older.messages.some((message) => message.content === "等待完整落盘")).toBe(false);
		expect((await loadTaskConversationHistoryPage(f.input)).messages.at(-1)?.content).toBe("等待完整落盘");
	});
	it.each(["truncate", "rewrite"] as const)("拒绝 %s 后继续读取旧快照", async (mutation) => {
		const f = await snapshotFixture();
		const first = await loadTaskConversationHistoryPage(f.input);
		const content = await readFile(f.path, "utf8");
		if (mutation === "truncate") await truncate(f.path, 100);
		else await writeFile(f.path, content.replace("记录 0", "改写 0"));
		const older = await loadTaskConversationHistoryPage({
			...f.input,
			request: { ...f.input.request, cursor: first.nextCursor },
		});
		expect(older.availability).toBe("unavailable");
		expect(older.messages).toEqual([]);
	});
	it("快照仍然核验原生身份和任务归属", async () => {
		const f = await snapshotFixture();
		const identity = f.summary.agentNativeConversationSessionIdentity;
		if (!identity) throw new Error("缺少测试原生身份");
		identity.nativeSessionId = "another-session";
		expect((await loadTaskConversationHistoryPage(f.input)).notice).toContain("身份");
	});
	it.each(["", '{"type":"session_meta","payload":{"id":"another-session"'])(
		"没有完整身份记录的快照不伪装成空会话：%s",
		async (content) => {
			const f = await snapshotFixture();
			await writeFile(f.path, content);
			const page = await loadTaskConversationHistoryPage(f.input);
			expect(page.unavailabilityReason).toBe("identity_mismatch");
			expect(page.availability).toBe("unavailable");
			expect(page.messages).toEqual([]);
		},
	);
	it.each(["missing", "missing-grandparent"] as const)("旧快照不纳入首次读取后出现的祖先：%s", async (scenario) => {
		const lateParentPrefix = `${[{ type: "session_meta", payload: { id: "native" } }, messageRecord("迟到祖先正文")]
			.map((record) => JSON.stringify(record))
			.join("\n")}\n`;
		const historyBase = {
			thread_id: "native",
			end_byte_offset: Buffer.byteLength(lateParentPrefix),
			end_ordinal_exclusive: 2,
		};
		const parentPrefix = `${[
			{ type: "session_meta", payload: { id: "native", history_mode: "paginated", history_base: historyBase } },
			messageRecord("已固定父段正文"),
		]
			.map((record) => JSON.stringify(record))
			.join("\n")}\n`;
		const f = await fixture("codex", [
			{
				type: "session_meta",
				payload: {
					id: "native",
					history_mode: "paginated",
					history_base:
						scenario === "missing"
							? historyBase
							: {
									thread_id: "parent-segment",
									end_byte_offset: Buffer.byteLength(parentPrefix),
									end_ordinal_exclusive: 2,
								},
				},
			},
			...Array.from({ length: 101 }, (_, index) => messageRecord(`当前正文 ${index}`)),
		]);
		if (scenario === "missing-grandparent")
			await writeFile(join(dirname(f.path), "rollout-native_parent-segment.jsonl"), parentPrefix);
		const request = { ...f.input.request, transcriptReadConsistency: "stable_snapshot" as const };
		const first = await loadTaskConversationHistoryPage({ ...f.input, request });
		expect(first.nextCursor).not.toBeNull();
		await writeFile(join(dirname(f.path), "rollout-native.jsonl"), lateParentPrefix);
		async function collectPages(initialPage: typeof first) {
			let page = initialPage;
			const messages = [...page.messages];
			for (let count = 0; page.nextCursor && count < 5; count++) {
				page = await loadTaskConversationHistoryPage({
					...f.input,
					request: { ...request, cursor: page.nextCursor },
				});
				messages.unshift(...page.messages);
			}
			expect(page.nextCursor).toBeNull();
			return { page, messages };
		}
		const original = await collectPages(first);
		expect(original.page.availability).toBe("partially_available");
		expect(original.messages.some((message) => message.content === "迟到祖先正文")).toBe(false);
		if (scenario === "missing-grandparent") expect(original.messages[0]?.content).toBe("已固定父段正文");
		const refreshed = await collectPages(await loadTaskConversationHistoryPage({ ...f.input, request }));
		expect(refreshed.page.availability).toBe("available");
		expect(refreshed.messages[0]?.content).toBe("迟到祖先正文");
	});
	it.each(["strict_revision", "stable_snapshot"] as const)(
		"%s：fork 自已分段父会话时分别核验父原生身份与分段身份",
		async (transcriptReadConsistency) => {
			for (const parentNativeSessionId of ["source-session", "native"]) {
				const parentPrefix = `${[
					{ type: "session_meta", payload: { id: parentNativeSessionId, cwd: "/task-working-directory" } },
					messageRecord("父分段正文"),
				]
					.map((record) => JSON.stringify(record))
					.join("\n")}\n`;
				const f = await fixture("codex", [
					{
						type: "session_meta",
						payload: {
							id: "native",
							forked_from_id: "source-session",
							history_mode: "paginated",
							history_base: {
								thread_id: "parent-segment",
								end_byte_offset: Buffer.byteLength(parentPrefix),
								end_ordinal_exclusive: 2,
							},
						},
					},
					messageRecord("子会话正文"),
				]);
				f.summary.workspacePath = "/task-working-directory";
				const parentPath = join(dirname(f.path), `rollout-${parentNativeSessionId}_parent-segment.jsonl`);
				await writeFile(parentPath, parentPrefix);
				const request = { ...f.input.request, transcriptReadConsistency };
				const first = await loadTaskConversationHistoryPage({ ...f.input, request });
				expect(first.availability).toBe("available");
				expect(first.nextCursor).not.toBeNull();
				const parent = await loadTaskConversationHistoryPage({
					...f.input,
					request: { ...request, cursor: first.nextCursor },
				});
				expect(parent.availability).toBe("available");
				expect(parent.messages.map((message) => message.content)).toEqual(["父分段正文"]);
				await writeFile(parentPath, parentPrefix.replace(parentNativeSessionId, "wrong-native"));
				expect(
					(
						await loadTaskConversationHistoryPage({
							...f.input,
							request: { ...request, cursor: first.nextCursor },
						})
					).availability,
				).toBe("unavailable");
				await writeFile(parentPath, parentPrefix.replace("/task-working-directory", "/another-task"));
				expect(
					(
						await loadTaskConversationHistoryPage({
							...f.input,
							request: { ...request, cursor: first.nextCursor },
						})
					).availability,
				).toBe("unavailable");
				await writeFile(parentPath, parentPrefix);
				const otherNativeSessionId = parentNativeSessionId === "native" ? "source-session" : "native";
				await writeFile(
					join(dirname(f.path), `rollout-${otherNativeSessionId}_parent-segment.jsonl`),
					parentPrefix.replace(parentNativeSessionId, otherNativeSessionId),
				);
				expect((await loadTaskConversationHistoryPage({ ...f.input, request })).availability).toBe(
					"partially_available",
				);
			}
		},
	);
	it.each(["append", "rewrite"] as const)("首次打开固定 Codex 父段前缀，随后 %s 遵循快照边界", async (mutation) => {
		const parentPrefix = `${[
			{ type: "session_meta", payload: { id: "native", source: "cli" } },
			messageRecord("固定父段正文"),
		]
			.map((record) => JSON.stringify(record))
			.join("\n")}\n`;
		const f = await fixture("codex", [
			{
				type: "session_meta",
				payload: {
					id: "native",
					history_mode: "paginated",
					history_base: {
						thread_id: "native",
						end_byte_offset: Buffer.byteLength(parentPrefix),
						end_ordinal_exclusive: 2,
					},
				},
			},
			messageRecord("当前分段正文"),
		]);
		const parentPath = join(dirname(f.path), "rollout-native.jsonl");
		await writeFile(parentPath, parentPrefix);
		const request = { ...f.input.request, transcriptReadConsistency: "stable_snapshot" as const };
		const first = await loadTaskConversationHistoryPage({ ...f.input, request });
		expect(first.availability).toBe("available");
		expect(first.nextCursor).not.toBeNull();
		if (mutation === "append") await appendFile(parentPath, `${JSON.stringify(messageRecord("父段追加正文"))}\n`);
		else await writeFile(parentPath, parentPrefix.replace("固定父段正文", "改写父段正文"));
		const older = await loadTaskConversationHistoryPage({
			...f.input,
			request: { ...request, cursor: first.nextCursor },
		});
		if (mutation === "append") {
			expect(older.availability).toBe("available");
			expect(older.messages.map((message) => message.content)).toEqual(["固定父段正文"]);
		} else expect(older.unavailabilityReason).toBe("snapshot_invalid");
	});
	it("稳定快照不以运行实例内存消息替代持久转录", async () => {
		const f = await snapshotFixture();
		f.summary.agentNativeConversationSessionIdentity = undefined;
		const page = await loadTaskConversationHistoryPage({
			...f.input,
			retainedMessages: [{ id: "memory", role: "assistant", content: "内存正文", createdAt: 1 }],
		});
		expect(page.unavailabilityReason).toBe("binding_pending");
		expect(page.messages).toEqual([]);
	});
	it("会话摘要尚未落盘属于等待绑定，已存在摘要的会话 ID 则必须精确一致", async () => {
		const f = await snapshotFixture();
		const pending = await loadTaskConversationHistoryPage({ ...f.input, sessions: {} });
		expect(pending.unavailabilityReason).toBe("binding_pending");
		const mismatched = await loadTaskConversationHistoryPage({
			...f.input,
			request: { ...f.input.request, taskConversationSessionId: "mislabeled-session" },
			sessions: { "mislabeled-session": f.summary },
		});
		expect(mismatched.unavailabilityReason).toBe("identity_mismatch");
		expect(mismatched.messages).toEqual([]);
	});
});

describe("Done 任务只读会话历史", () => {
	it("原生消息身份不随转录插入或页内字节位置变化", async () => {
		const records = [
			{ type: "session_meta", payload: { id: "native", source: "cli" } },
			{
				type: "response_item",
				timestamp: "2026-10-31T00:00:00Z",
				payload: {
					type: "message",
					id: "stable-assistant-message",
					role: "assistant",
					phase: "final_answer",
					content: [{ type: "output_text", text: "回报正文" }],
				},
			},
		];
		const f = await fixture("codex", records);
		const before = (await loadTaskConversationHistoryPage(f.input)).messages[0];
		await writeFile(
			f.path,
			`${[records[0], { type: "metadata", payload: { text: "新增前置记录" } }, records[1]]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		const after = (await loadTaskConversationHistoryPage(f.input)).messages[0];
		expect(before?.id).not.toBe(after?.id);
		expect(before?.meta?.nativeMessageIdentity).toBe("native-id:stable-assistant-message");
		expect(after?.meta?.nativeMessageIdentity).toBe(before?.meta?.nativeMessageIdentity);
		expect(after?.meta?.nativeMessagePhase).toBe("final_answer");
	});

	it.each(["source_archived", "rolled_back"] as const)(
		"%s：正式目录绑定改变后读取当前原生路径，不启动会话或读取旧副本",
		async (migrationStage) => {
			const nativeSessionId = "01a15120-4476-78b0-8c56-5a7321338e0b";
			const { input, path, summary } = await fixture("codex", []);
			const isolatedHomeDirectoryPath = dirname(path);
			vi.stubEnv("HOME", isolatedHomeDirectoryPath);
			const originalCodexHomeDirectoryPath = join(isolatedHomeDirectoryPath, ".codex");
			await mkdir(join(originalCodexHomeDirectoryPath, "sessions"), { recursive: true });
			const managedCodexHomeDirectoryPath =
				await prepareManagedCodexConversationStorageHome(originalCodexHomeDirectoryPath);
			const boundCodexHomeDirectoryPath =
				migrationStage === "source_archived" ? managedCodexHomeDirectoryPath : originalCodexHomeDirectoryPath;
			const staleCodexHomeDirectoryPath =
				migrationStage === "source_archived" ? originalCodexHomeDirectoryPath : managedCodexHomeDirectoryPath;
			const currentBoundTranscriptPath = join(
				boundCodexHomeDirectoryPath,
				"sessions",
				`rollout-${nativeSessionId}.jsonl`,
			);
			await mkdir(dirname(currentBoundTranscriptPath), { recursive: true });
			await writeFile(
				currentBoundTranscriptPath,
				`${[
					{ type: "session_meta", payload: { id: nativeSessionId, source: "cli" } },
					{ type: "event_msg", payload: { type: "user_message", message: "当前绑定的完整历史" } },
				]
					.map((record) => JSON.stringify(record))
					.join("\n")}\n`,
			);
			const nativeCodexStateDatabase = new DatabaseSync(join(boundCodexHomeDirectoryPath, "state_5.sqlite"));
			nativeCodexStateDatabase.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)");
			nativeCodexStateDatabase
				.prepare("INSERT INTO threads (id, rollout_path) VALUES (?, ?)")
				.run(nativeSessionId, currentBoundTranscriptPath);
			nativeCodexStateDatabase.close();
			const migrationRecordPath = getCodexConversationMigrationRecordPath(
				originalCodexHomeDirectoryPath,
				nativeSessionId,
			);
			await mkdir(dirname(migrationRecordPath), { recursive: true });
			await writeFile(
				migrationRecordPath,
				JSON.stringify({
					nativeSessionId,
					sourceHomeDirectoryPath: originalCodexHomeDirectoryPath,
					targetHomeDirectoryPath: managedCodexHomeDirectoryPath,
					stage: migrationStage,
				}),
			);
			const staleRecordedTranscriptPath = join(
				staleCodexHomeDirectoryPath,
				"sessions",
				`rollout-${nativeSessionId}.jsonl`,
			);
			summary.agentNativeConversationSessionIdentity = {
				sourceAgentId: "codex",
				nativeSessionId,
				transcriptPath: staleRecordedTranscriptPath,
				observedAt: 1,
			};
			summary.codexConversationStorageHomeDirectoryPath = staleCodexHomeDirectoryPath;
			if (migrationStage === "rolled_back") {
				const stalePrivateTranscriptPath = staleRecordedTranscriptPath;
				await mkdir(dirname(stalePrivateTranscriptPath), { recursive: true });
				await writeFile(
					stalePrivateTranscriptPath,
					`${JSON.stringify({ type: "session_meta", payload: { id: nativeSessionId, source: "cli" } })}\n${JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "过期的私有副本" } })}\n`,
				);
			}
			const page = await loadTaskConversationHistoryPage(input);
			expect(page.availability).toBe("available");
			expect(page.messages.map((message) => message.content)).toEqual(["当前绑定的完整历史"]);
			expect(summary.codexConversationStorageHomeDirectoryPath).toBe(staleCodexHomeDirectoryPath);
		},
	);
	it("工作树已删除且 agent 已退出，仍能读取用户、回答和工具原文", async () => {
		const { input } = await fixture("claude", [
			claudeMessage("u", null, "user", "原文\u2028仍在同一条消息"),
			claudeMessage("a", "u", "assistant", [
				{ type: "text", text: "完整回答" },
				{ type: "tool_use", id: "call", name: "Read", input: { file_path: "/example" } },
			]),
			claudeMessage("t", "a", "user", [{ type: "tool_result", tool_use_id: "call", content: "工具完整结果" }]),
		]);
		const page = await loadTaskConversationHistoryPage(input);
		expect(page.availability).toBe("available");
		expect(page.messages.map((message) => message.role)).toEqual(["user", "assistant", "tool", "tool"]);
		expect(page.messages.map((message) => message.content).join("\n")).toContain("原文\u2028仍在同一条消息");
		expect(page.messages.at(-1)?.content).toBe("工具完整结果");
		expect(page.nextCursor).toBeNull();
	});

	it.each(["claude", "omp"] as const)("%s 混合原生内容按角色和顺序保留推理、回答及工具正文", async (agentId) => {
		const content = [
			{ type: "thinking", thinking: "第一段推理", signature: "signature" },
			{ type: "text", text: "工具前说明" },
			{ type: "text", text: "同一段说明的补充" },
			agentId === "claude"
				? { type: "tool_use", id: "call", name: "Read", input: { file_path: "/example" } }
				: { type: "toolCall", id: "call", name: "Read", arguments: { file_path: "/example" } },
			{ type: "thinking", thinking: "第二段推理" },
			{ type: "text", text: "最终回答" },
		];
		const toolResultContent = [
			{ type: "text", text: "工具完整结果" },
			{ type: "text", text: "第二行结果" },
		];
		const records =
			agentId === "claude"
				? [
						claudeMessage("assistant", null, "assistant", content),
						claudeMessage("result", "assistant", "user", [
							{ type: "tool_result", tool_use_id: "call", content: toolResultContent },
						]),
					]
				: [
						{ type: "session", id: "native" },
						{ type: "message", id: "assistant", parentId: null, message: { role: "assistant", content } },
						{
							type: "message",
							id: "result",
							parentId: "assistant",
							message: { role: "toolResult", toolCallId: "call", toolName: "Read", content: toolResultContent },
						},
					];
		const { input } = await fixture(agentId, records);
		const page = await loadTaskConversationHistoryPage(input);
		expect(page.availability).toBe("available");
		expect(page.messages.map(({ role, content }) => ({ role, content }))).toEqual([
			{ role: "reasoning", content: "第一段推理" },
			{ role: "assistant", content: "工具前说明\n同一段说明的补充" },
			{ role: "tool", content: JSON.stringify({ file_path: "/example" }, null, 2) },
			{ role: "reasoning", content: "第二段推理" },
			{ role: "assistant", content: "最终回答" },
			{ role: "tool", content: "工具完整结果\n第二行结果" },
		]);
		expect(page.messages[2]?.meta).toMatchObject({ toolName: "Read", toolCallId: "call" });
		expect(page.messages.at(-1)?.meta?.toolCallId).toBe("call");
	});

	it.each(["claude", "omp"] as const)("%s 纯推理记录只显示一次 reasoning", async (agentId) => {
		const content = [{ type: "thinking", thinking: "只有推理，没有正式回答" }];
		const records =
			agentId === "claude"
				? [claudeMessage("reasoning", null, "assistant", content)]
				: [
						{ type: "session", id: "native" },
						{ type: "message", id: "reasoning", parentId: null, message: { role: "assistant", content } },
					];
		const { input } = await fixture(agentId, records);
		const page = await loadTaskConversationHistoryPage(input);
		expect(page.messages.map(({ role, content }) => ({ role, content }))).toEqual([
			{ role: "reasoning", content: "只有推理，没有正式回答" },
		]);
	});

	it.each(["增量连写", "单条页尾"])("Codex 已配对或完成的信封不能借给下一次同文输入（%s）", async (kind) => {
		const time = (ms: number) => new Date(1800000000000 + ms).toISOString();
		const event = (ms: number) => ({
			type: "event_msg",
			timestamp: time(ms),
			payload: { type: "user_message", message: "继续" },
		});
		const message = (ms: number, id: string) => ({
			type: "response_item",
			timestamp: time(ms),
			payload: { id, type: "message", role: "user", turn_id: id, content: [{ type: "input_text", text: "继续" }] },
		});
		const acceptance = (ms: number, turn: string) => ({
			type: "event_msg",
			timestamp: time(ms),
			payload: {
				type: "item_completed",
				thread_id: "native",
				turn_id: turn,
				item: { id: turn, type: "UserMessage", content: [{ type: "text", text: "继续" }] },
			},
		});
		const initial = kind === "单条页尾" ? [message(1, "t1"), event(1), acceptance(1, "t1")] : [];
		const { input, path } = await fixture("codex", [
			{ type: "session_meta", payload: { id: "native", source: "cli" } },
			...initial,
		]);
		const resolve = vi.fn(
			sources.indexSessionProvenance(
				{ agentId: "codex", sessionId: "task", taskId: "task", nativeSessionId: "native" },
				[],
			).resolve,
		);
		const mock = vi.spyOn(sources, "loadSessionProvenance").mockResolvedValue({ revision: "same", resolve });
		try {
			const scoped = {
				...input,
				nativeHistoryScope: { workspaceId: "test-workspace", workspacePath: dirname(path) },
			};
			const request = { ...input.request, detailLevel: "skeleton" as const, primaryMessageLimit: 1 };
			const first = await loadTaskConversationHistoryPage({ ...scoped, request });
			expect(first.snapshotHeadCursor).toBeTruthy();
			const appended =
				kind === "单条页尾" ? [message(50, "t2")] : [event(1), message(1, "t1"), event(50), acceptance(51, "t2")];
			await appendFile(path, `${appended.map((e) => JSON.stringify(e)).join("\n")}\n`);
			const delta = await loadTaskConversationHistoryPage({
				...scoped,
				request: { ...request, afterSnapshotCursor: first.snapshotHeadCursor },
			});
			expect(delta.deltaMode).toBe("incremental_append");
			expect(delta.messages.map((m) => m.content)).toEqual(kind === "单条页尾" ? ["继续"] : ["继续", "继续"]);
			if (kind === "增量连写") {
				const current = resolve.mock.calls.find(([prompt]) => prompt.codexAcceptance?.id === "t2")?.[0]
					.codexAcceptance;
				expect(current?.turn).toBe("t2");
				expect(current?.envelopeId).toBeUndefined();
			}
		} finally {
			mock.mockRestore();
		}
	});
	it.each(["只剩完成事件", "剩下另一种信封和完成事件"])("Codex 读取后补写接受证据时刷新旧行（%s）", async (kind) => {
		const timestamp = "2026-12-20T10:20:30.000Z";
		const text = "仅显示一次的输入";
		const event = { type: "event_msg", timestamp, payload: { type: "user_message", message: text } };
		const message = {
			type: "response_item",
			timestamp,
			payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
		};
		const completed = {
			type: "event_msg",
			timestamp,
			payload: {
				type: "item_completed",
				thread_id: "native",
				turn_id: "turn",
				item: { type: "UserMessage", id: "accepted", content: [{ type: "text", text }] },
			},
		};
		const first = kind === "只剩完成事件";
		const { input, path } = await fixture("codex", [
			{ type: "session_meta", payload: { id: "native", source: "cli" } },
			event,
			...(first ? [message] : []),
		]);
		const mock = vi.spyOn(sources, "loadSessionProvenance").mockResolvedValue({
			revision: "same",
			resolve: (prompt) => sources.nativeOrigin(prompt.codexAcceptance?.id === "accepted" ? "human" : "unknown"),
		});
		try {
			const scoped = {
				...input,
				nativeHistoryScope: { workspaceId: "test-workspace", workspacePath: dirname(path) },
			};
			const request = { ...input.request, detailLevel: "skeleton" as const };
			const old = await loadTaskConversationHistoryPage({ ...scoped, request });
			expect(old.messages.map((m) => m.meta?.provenance?.author)).toEqual(["unknown"]);
			await appendFile(
				path,
				`${[...(first ? [] : [message]), completed].map((row) => JSON.stringify(row)).join("\n")}\n`,
			);
			const newer = await loadTaskConversationHistoryPage({
				...scoped,
				request: { ...request, afterSnapshotCursor: old.snapshotHeadCursor },
			});
			expect(newer.deltaMode).toBe("reset_required");
			expect(newer.messages.map((m) => m.meta?.provenance?.author)).toEqual(["human"]);
		} finally {
			mock.mockRestore();
		}
	});

	it("Claude 队中附件只在可核对投递证据的历史读取中展示", async () => {
		const { input, path } = await fixture("claude", [
			claudeMessage("a", null, "assistant", "正在执行"),
			{
				type: "attachment",
				uuid: "q",
				parentUuid: "a",
				sessionId: "native",
				timestamp: "2026-10-23T10:00:01Z",
				attachment: {
					type: "queued_command",
					prompt: "短消息",
					commandMode: "prompt",
					humanTurn: true,
					origin: { kind: "human" },
					source_uuid: "cmd-1",
				},
			},
		]);
		expect((await loadTaskConversationHistoryPage(input)).messages.map((m) => m.content)).toEqual(["正在执行"]);
		const mock = vi.spyOn(sources, "loadSessionProvenance").mockResolvedValue({
			revision: "r",
			resolve: () => sources.nativeOrigin("programmatic", "delivery_history"),
		});
		try {
			const page = await loadTaskConversationHistoryPage({
				...input,
				nativeHistoryScope: { workspaceId: "test-workspace", workspacePath: dirname(path) },
			});
			expect(page.messages.find((m) => m.content === "短消息")?.meta?.provenance?.author).toBe("programmatic");
		} finally {
			mock.mockRestore();
		}
	});

	it("Codex 重复 envelope 不重复显示，但真人重复提交仍保留", async () => {
		const { input } = await fixture("codex", [
			{ type: "session_meta", payload: { id: "native", source: "cli" } },
			{ type: "event_msg", payload: { type: "user_message", message: "同一句话" } },
			{
				type: "response_item",
				payload: { type: "message", role: "user", content: [{ type: "input_text", text: "同一句话" }] },
			},
			{ type: "event_msg", payload: { type: "user_message", message: "同一句话" } },
			{
				type: "response_item",
				payload: { type: "message", role: "user", content: [{ type: "input_text", text: "同一句话" }] },
			},
			{
				type: "response_item",
				payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "最终结果" }] },
			},
		]);
		const page = await loadTaskConversationHistoryPage(input);
		expect(page.messages.map((message) => message.content)).toEqual(["同一句话", "同一句话", "最终结果"]);
	});
	it("Codex 续接分段沿 history_base 翻页，严格保留父段的字节截点", async () => {
		const parentPrefix = `${[
			{ type: "session_meta", payload: { id: "native" } },
			{ type: "event_msg", payload: { type: "agent_message", message: "父段保留的回答" } },
		]
			.map((record) => JSON.stringify(record))
			.join("\n")}\n`;
		const { input, path } = await fixture("codex", [
			{
				type: "session_meta",
				payload: {
					id: "native",
					history_mode: "paginated",
					history_base: {
						thread_id: "native",
						end_byte_offset: Buffer.byteLength(parentPrefix),
						end_ordinal_exclusive: 2,
					},
				},
			},
			{ type: "event_msg", payload: { type: "agent_message", message: "续接后的回答" } },
		]);
		await writeFile(
			join(path, "..", "rollout-native.jsonl"),
			parentPrefix +
				JSON.stringify({
					type: "event_msg",
					payload: { type: "agent_message", message: "父段截点之后的另一分支" },
				}) +
				"\n",
		);
		const current = await loadTaskConversationHistoryPage(input);
		expect(current.nextCursor).not.toBeNull();
		const parent = await loadTaskConversationHistoryPage({
			...input,
			request: { ...input.request, cursor: current.nextCursor },
		});
		expect([...parent.messages, ...current.messages].map((message) => message.content)).toEqual([
			"父段保留的回答",
			"续接后的回答",
		]);
		expect(new Set([...parent.messages, ...current.messages].map((message) => message.id)).size).toBe(2);
		expect(parent.nextCursor).toBeNull();
	});
	it("Codex 原生 fork 沿明确父身份读取固定前缀，后续源分支正文不会混入", async () => {
		const parentPrefix = `${[
			{ type: "session_meta", payload: { id: "source-native", cwd: "/task-working-directory" } },
			{ type: "event_msg", payload: { type: "user_message", message: "原主线输入" } },
			{ type: "event_msg", payload: { type: "agent_message", message: "固定父回答" } },
		]
			.map((record) => JSON.stringify(record))
			.join("\n")}\n`;
		const { input, path, summary } = await fixture("codex", [
			{
				type: "session_meta",
				payload: {
					id: "native",
					history_mode: "paginated",
					forked_from_id: "source-native",
					history_base: {
						thread_id: "source-native",
						end_byte_offset: Buffer.byteLength(parentPrefix),
						end_ordinal_exclusive: 3,
					},
				},
			},
			{ type: "event_msg", payload: { type: "agent_message", message: "新主回答" } },
		]);
		summary.workspacePath = "/task-working-directory";
		const parentPath = join(dirname(path), "rollout-source-native.jsonl");
		await writeFile(
			parentPath,
			parentPrefix +
				JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "原主后来的偏题" } }) +
				"\n",
		);
		const current = await loadTaskConversationHistoryPage(input);
		expect(current.availability).toBe("available");
		expect(current.nextCursor).not.toBeNull();
		const parent = await loadTaskConversationHistoryPage({
			...input,
			request: { ...input.request, cursor: current.nextCursor },
		});
		expect(parent.availability).toBe("available");
		expect([...parent.messages, ...current.messages].map((message) => message.content)).toEqual([
			"原主线输入",
			"固定父回答",
			"新主回答",
		]);
		await writeFile(parentPath, parentPrefix.replace("source-native", "wrong-native"));
		const rejected = await loadTaskConversationHistoryPage({
			...input,
			request: { ...input.request, cursor: current.nextCursor },
		});
		expect(rejected.availability).toBe("unavailable");
	});

	it("Codex 父段缺失时保留当前分段，并明确标记历史不完整", async () => {
		const { input } = await fixture("codex", [
			{
				type: "session_meta",
				payload: {
					id: "native",
					history_mode: "paginated",
					history_base: {
						thread_id: "missing",
						end_byte_offset: 100,
						end_ordinal_exclusive: 2,
					},
				},
			},
			{ type: "event_msg", payload: { type: "agent_message", message: "当前分段" } },
		]);
		const result = await loadTaskConversationHistoryPage(input);
		expect(result.availability).toBe("partially_available");
		expect(result.messages[0]?.content).toBe("当前分段");
		expect(result.notice).toContain("更早");
	});

	it.each(["claude", "omp"] as const)("%s 只展示最新有效分支，不混入被回退的回答", async (agentId) => {
		const records =
			agentId === "claude"
				? [
						claudeMessage("root", null, "user", "需求"),
						claudeMessage("abandoned", "root", "assistant", "被回退的回答"),
						claudeMessage("current", "root", "assistant", "当前回答"),
					]
				: [
						{ type: "session", id: "native" },
						{ type: "message", id: "root", parentId: null, message: { role: "user", content: "需求" } },
						{
							type: "message",
							id: "abandoned",
							parentId: "root",
							message: { role: "assistant", content: "被回退的回答" },
						},
						{
							type: "message",
							id: "current",
							parentId: "root",
							message: { role: "assistant", content: "当前回答" },
						},
					];
		const { input } = await fixture(agentId, records);
		const page = await loadTaskConversationHistoryPage(input);
		expect(page.messages.map((message) => message.content)).toEqual(["需求", "当前回答"]);
	});

	it("长会话从最新页向前完整翻页，分页不会丢失或重复消息", async () => {
		const { input } = await fixture(
			"claude",
			Array.from({ length: 205 }, (_, index) =>
				claudeMessage(`m${index}`, index === 0 ? null : `m${index - 1}`, "assistant", `回答 ${index}`),
			),
		);
		const latest = await loadTaskConversationHistoryPage(input);
		expect(latest.messages).toHaveLength(100);
		expect(latest.messages.at(-1)?.content).toBe("回答 204");
		const older = await loadTaskConversationHistoryPage({
			...input,
			request: { ...input.request, cursor: latest.nextCursor },
		});
		const earliest = await loadTaskConversationHistoryPage({
			...input,
			request: { ...input.request, cursor: older.nextCursor },
		});
		expect([...earliest.messages, ...older.messages, ...latest.messages].map((message) => message.content)).toEqual(
			Array.from({ length: 205 }, (_, index) => `回答 ${index}`),
		);
		expect(earliest.nextCursor).toBeNull();
	});

	it("不能通过会话 ID 读取其他任务的历史", async () => {
		const { input, summary } = await fixture("claude", [claudeMessage("u", null, "user", "不能泄漏")]);
		const page = await loadTaskConversationHistoryPage({
			...input,
			sessions: {
				task: {
					...summary,
					taskConversationSessionMetadata: {
						workspaceTaskId: "another-task",
						taskConversationSessionRole: "main",
						parentTaskConversationSessionId: null,
						taskConversationSessionContextSource: "main",
						latestUserMessagePreview: null,
						mainSessionOriginTurnNumber: null,
						mainSessionOriginUserMessagePreview: null,
					},
				},
			},
		});
		expect(page.availability).toBe("unavailable");
		expect(page.messages).toEqual([]);
	});

	it("ACP 内存回退同样分页，并拒绝变化后的旧分页标记", async () => {
		const { input, summary } = await fixture("omp", []);
		const retainedInput = {
			...input,
			sessions: { task: { ...summary, agentNativeConversationSessionIdentity: undefined } },
			retainedMessages: Array.from({ length: 105 }, (_, index) => ({
				id: `m${index}`,
				role: "assistant" as const,
				content: `回答 ${index}`,
				createdAt: index,
			})),
		};
		const latest = await loadTaskConversationHistoryPage(retainedInput);
		expect(latest.availability).toBe("partially_available");
		expect(latest.messages).toHaveLength(100);
		const older = await loadTaskConversationHistoryPage({
			...retainedInput,
			request: { ...input.request, cursor: latest.nextCursor },
		});
		expect(older.messages).toHaveLength(5);
		expect(older.messages[0]?.content).toBe("回答 0");
		expect(older.nextCursor).toBeNull();
		const changed = await loadTaskConversationHistoryPage({
			...retainedInput,
			retainedMessages: retainedInput.retainedMessages.slice(1),
			request: { ...input.request, cursor: latest.nextCursor },
		});
		expect(changed.availability).toBe("unavailable");
		const invalid = await loadTaskConversationHistoryPage({
			...retainedInput,
			request: { ...input.request, cursor: "invalid" },
		});
		expect(invalid.availability).toBe("unavailable");
	});

	it("ACP 持久文件移走时使用保留消息分页，文件恢复后仍沿用保留来源游标", async () => {
		const { input, path } = await fixture("omp", [{ type: "session", id: "native" }]);
		await rm(path);
		const retainedInput = {
			...input,
			retainedMessages: Array.from({ length: 105 }, (_, index) => ({
				id: `m${index}`,
				role: "assistant" as const,
				content: `保留回答 ${index}`,
				createdAt: index,
			})),
		};
		const latest = await loadTaskConversationHistoryPage(retainedInput);
		expect(latest.availability).toBe("partially_available");
		expect(latest.messages).toHaveLength(100);
		expect(latest.messages[0]?.content).toBe("保留回答 5");
		expect(latest.nextCursor).not.toBeNull();
		const olderInput = { ...retainedInput, request: { ...input.request, cursor: latest.nextCursor } };
		const older = await loadTaskConversationHistoryPage(olderInput);
		expect(older.messages.map((message) => message.content)).toEqual(
			Array.from({ length: 5 }, (_, index) => `保留回答 ${index}`),
		);
		expect(older.nextCursor).toBeNull();
		await writeFile(path, `${JSON.stringify({ type: "session", id: "native" })}\n`);
		expect(await loadTaskConversationHistoryPage(olderInput)).toEqual(older);
		const changed = await loadTaskConversationHistoryPage({
			...olderInput,
			retainedMessages: retainedInput.retainedMessages.slice(1),
		});
		expect(changed.availability).toBe("unavailable");
		expect(changed.messages).toEqual([]);
	});

	it("原生分页游标遇到文件缺失或变更时不切换到保留消息", async () => {
		const records = [
			{ type: "session", id: "native" },
			...Array.from({ length: 101 }, (_, index) => ({
				type: "message",
				id: `m${index}`,
				parentId: index === 0 ? null : `m${index - 1}`,
				message: { role: "assistant", content: `原生回答 ${index}` },
			})),
		];
		const { input, path } = await fixture("omp", records);
		const latest = await loadTaskConversationHistoryPage(input);
		expect(latest.nextCursor).not.toBeNull();
		const olderInput = {
			...input,
			request: { ...input.request, cursor: latest.nextCursor },
			retainedMessages: [{ id: "retained", role: "assistant" as const, content: "不能替换原生历史", createdAt: 1 }],
		};
		await rm(path);
		const missing = await loadTaskConversationHistoryPage(olderInput);
		expect(missing.availability).toBe("unavailable");
		expect(missing.messages).toEqual([]);
		await writeFile(path, `${records.map((record) => JSON.stringify(record)).join("\n")}\n\n`);
		const changed = await loadTaskConversationHistoryPage(olderInput);
		expect(changed.availability).toBe("unavailable");
		expect(changed.messages).toEqual([]);
	});

	it("ACP 原生身份不符或记录损坏时不切换到保留消息", async () => {
		const { input, path } = await fixture("omp", [{ type: "session", id: "another-session" }]);
		const retainedInput = {
			...input,
			retainedMessages: [{ id: "retained", role: "assistant" as const, content: "不能替换原生历史", createdAt: 1 }],
		};
		const mismatch = await loadTaskConversationHistoryPage(retainedInput);
		expect(mismatch.availability).toBe("unavailable");
		expect(mismatch.messages).toEqual([]);
		await writeFile(
			path,
			`${JSON.stringify({ type: "session", id: "native" })}\n${JSON.stringify({
				type: "message",
				id: "answer",
				parentId: null,
				message: { role: "assistant", content: "仍可确认的原生回答" },
			})}\n{malformed}\n`,
		);
		const damaged = await loadTaskConversationHistoryPage(retainedInput);
		expect(damaged.availability).toBe("partially_available");
		expect(damaged.messages.map((message) => message.content)).toEqual(["仍可确认的原生回答"]);
		expect(damaged.notice).toContain("损坏");
	});

	it("持久记录的原生身份不匹配时拒绝读取", async () => {
		const { input } = await fixture("codex", [
			{ type: "session_meta", payload: { id: "another-session" } },
			{ type: "event_msg", payload: { type: "agent_message", message: "不能泄漏" } },
		]);
		const page = await loadTaskConversationHistoryPage(input);
		expect(page.availability).toBe("unavailable");
		expect(page.messages).toEqual([]);
	});

	it("记录损坏和缺失均明确提示，不伪装成空会话", async () => {
		const { input, path } = await fixture("claude", [claudeMessage("u", null, "user", "需求")]);
		await appendFile(path, "{malformed}\n");
		const damaged = await loadTaskConversationHistoryPage(input);
		expect(damaged.availability).toBe("partially_available");
		expect(damaged.notice).toBeTruthy();
		await rm(path);
		const missing = await loadTaskConversationHistoryPage(input);
		expect(missing.availability).toBe("unavailable");
		expect(missing.notice).toBeTruthy();
	});

	it("分页后文件发生变化时要求刷新，不继续拼接另一份历史", async () => {
		const { input, path } = await fixture(
			"claude",
			Array.from({ length: 101 }, (_, index) =>
				claudeMessage(`m${index}`, index === 0 ? null : `m${index - 1}`, "assistant", `回答 ${index}`),
			),
		);
		const first = await loadTaskConversationHistoryPage(input);
		await appendFile(path, `${JSON.stringify(claudeMessage("new", "m100", "assistant", "新增"))}\n`);
		const stale = await loadTaskConversationHistoryPage({
			...input,
			request: { ...input.request, cursor: first.nextCursor },
		});
		expect(stale.availability).toBe("unavailable");
		expect(stale.notice).toContain("刷新");
	});
});

it.each(["不存在", "原生 ID 不符"])("Claude 持久路径失效（%s）时继续只读分页", async (invalidPath) => {
	const f = await fixture("claude", []);
	const home = dirname(f.path);
	vi.stubEnv("CLAUDE_CONFIG_DIR", home);
	const nativeSessionId = "0b1d15a6-73fd-42dd-9a07-b128a1212670";
	const workspacePath = f.summary.workspacePath ?? "";
	const projectDirectory = join(home, "projects", workspacePath.replace(/[^a-zA-Z0-9]/gu, "-"));
	await mkdir(projectDirectory, { recursive: true });
	const transcriptPath = join(projectDirectory, `${nativeSessionId}.jsonl`);
	await writeFile(
		transcriptPath,
		`${Array.from({ length: 110 }, (_, index) =>
			JSON.stringify({
				type: "assistant",
				sessionId: nativeSessionId,
				cwd: workspacePath,
				message: { role: "assistant", content: `恢复正文 ${index}` },
			}),
		).join("\n")}\n`,
	);
	const identity = {
		sourceAgentId: "claude" as const,
		nativeSessionId,
		transcriptPath: join(home, "moved.jsonl"),
		observedAt: 1,
	};
	f.input.sessions.task.agentNativeConversationSessionIdentity = identity;
	if (invalidPath === "原生 ID 不符")
		await writeFile(identity.transcriptPath, `${JSON.stringify({ type: "user", sessionId: "different-session" })}\n`);
	const input = {
		...f.input,
		nativeHistoryScope: { workspaceId: "test-workspace", workspacePath: home },
		request: { ...f.input.request, transcriptReadConsistency: "stable_snapshot" as const },
	};
	const page = await loadTaskConversationHistoryPage(input);
	expect(page.nativeHistorySource).toBe("verified_read_only");
	expect(page.messages.at(-1)?.content).toBe("恢复正文 109");
	expect(page.nextCursor).toBeTruthy();
	expect(f.input.sessions.task.agentNativeConversationSessionIdentity).toEqual(identity);
	const next = await loadTaskConversationHistoryPage({
		...input,
		request: { ...input.request, cursor: page.nextCursor },
	});
	expect(page.messages).toHaveLength(100);
	expect(next.nativeHistorySource).toBe("verified_read_only");
	expect(next.messages).toHaveLength(10);
	expect(next.messages[0]?.content).toBe("恢复正文 0");
	f.input.sessions.task.agentNativeConversationSessionIdentity = { ...identity, transcriptPath };
	const rejected = await loadTaskConversationHistoryPage({
		...input,
		request: { ...input.request, cursor: page.nextCursor },
	});
	expect(rejected.unavailabilityReason).toBe("snapshot_invalid");
});

it("Codex 按任务代次核验压缩原件，拒绝多会话、同提示竞争和继承历史，并复用目录扫描", async () => {
	const isolated = createIsolatedGitTestWorkspaceFixture();
	vi.stubEnv("HOME", isolated.isolatedHomeDirectoryPath);
	vi.stubEnv("CODEX_HOME", undefined);
	vi.stubEnv("CODEX_SQLITE_HOME", undefined);
	const repository = isolated.createNonBareRepository({ repositoryDirectoryName: "legacy-history-project" });
	await writeFile(join(repository.repositoryPath, "README.md"), "隔离 Git 仓库");
	repository.commitAllRepositoryFilesAtDate({ message: "测试工作树", authorAndCommitterIsoDate: "2026-07-01T00:00Z" });
	const isolatedWorktreeParentDirectoryPath = join(isolated.isolatedHomeDirectoryPath, ".cline/worktrees", "task");
	await mkdir(isolatedWorktreeParentDirectoryPath, { recursive: true });
	const { worktreePath: worktree } = repository.createLinkedWorktree({
		isolatedWorktreeParentDirectoryPath,
		worktreeDirectoryName: "legacy-history-project",
		branchName: "legacy-history-test",
	});
	const codexHome = join(isolated.isolatedHomeDirectoryPath, ".codex");
	const transcriptDirectory = join(codexHome, "sessions", "2026", "07", "15");
	await mkdir(transcriptDirectory, { recursive: true });
	const createdAt = Date.parse("2026-07-15T01:00:00Z");
	const updatedAt = Date.parse("2026-07-15T02:00:00Z");
	const f = await fixture("codex", []);
	const summary = { ...f.summary, workspacePath: null, updatedAt, agentNativeConversationSessionIdentity: undefined };
	const legacyCard = { ...card, createdAt };
	const scope = { workspaceId: "legacy-history-project", workspacePath: repository.repositoryPath };
	const sessions = { task: summary };
	const writeRollout = async (candidate: number, timestamp: number, prompt: string, forkedFrom?: string) => {
		const id = `9a378e6f-c46c-47ce-b150-e9c455a1f61${candidate}`;
		const path = join(transcriptDirectory, `rollout-2026-07-15T01-00-00-${id}.jsonl`);
		const turn = [
			{ type: "session_meta", payload: { id, cwd: worktree, timestamp, forked_from_id: forkedFrom } },
			{ type: "event_msg", payload: { type: "user_message", message: prompt } },
			{ type: "event_msg", payload: { type: "agent_message", message: "匹配的原生正文" } },
		];
		const contents = Buffer.from(`${turn.map((record) => JSON.stringify(record)).join("\n")}\n`);
		await writeFile(candidate === 0 ? `${path}.zst` : path, candidate === 0 ? await compress(contents) : contents);
		return { id, path };
	};
	const good = await writeRollout(0, createdAt + 1, card.prompt);
	await writeRollout(1, createdAt - 1, card.prompt);
	await writeRollout(2, createdAt + 1, "相似的原始需求");
	const database = new DatabaseSync(join(codexHome, "state_5.sqlite"));
	database.exec("CREATE TABLE threads (id TEXT, cwd TEXT, rollout_path TEXT)");
	database.prepare("INSERT INTO threads VALUES (?, ?, ?)").run(good.id, worktree, good.path);
	database.close();

	const lookup = () =>
		resolveLegacyNativeHistorySource({ scope, card: legacyCard, summary, sessions, waitForScan: true });
	const cold = await lookup();
	expect(cold.status).toBe("verified");
	expect(cold.scanCost.transcriptFilesRead).toBeGreaterThan(2);
	expect(cold.rejectedCandidates.map(({ reason }) => reason)).toEqual([
		"outside_task_incarnation_observation",
		"initial_prompt_mismatch",
	]);
	const warm = await lookup();
	expect(warm.evidence).toEqual(cold.evidence);
	expect(warm.scanCost.transcriptFilesRead).toBeLessThan(cold.scanCost.transcriptFilesRead);
	const page = await loadTaskConversationHistoryPage({
		request: f.input.request,
		card: legacyCard,
		sessions,
		nativeHistoryScope: scope,
		waitForNativeHistoryScan: true,
	});
	expect(page.nativeHistorySource).toBe("verified_read_only");
	expect(page.messages.map(({ content }) => content)).toEqual([card.prompt, "匹配的原生正文"]);
	const withSideSession = await resolveLegacyNativeHistorySource({
		scope,
		card: legacyCard,
		summary,
		sessions: {
			...sessions,
			side: {
				...summary,
				taskId: "side",
				taskConversationSessionMetadata: {
					workspaceTaskId: card.id,
					taskConversationSessionRole: "by_the_way",
					taskConversationSessionContextSource: "main",
					parentTaskConversationSessionId: card.id,
					mainSessionOriginTurnNumber: null,
					mainSessionOriginUserMessagePreview: null,
					latestUserMessagePreview: null,
				},
			},
		},
	});
	expect(withSideSession.status).toBe("ownership_unproven");

	const duplicate = await writeRollout(3, createdAt + 100, card.prompt);
	const fork = await writeRollout(4, createdAt + 100, card.prompt, good.id);
	// 显式新扫描来源模拟进程中断、重启后重新发现的目录和竞争候选。
	const nextCodexHome = join(isolated.isolatedHomeDirectoryPath, "new-configured-codex");
	vi.stubEnv("CODEX_HOME", nextCodexHome);
	await mkdir(join(nextCodexHome, "sessions"), { recursive: true });
	await writeFile(
		join(nextCodexHome, "sessions", `rollout-2026-07-15T01-00-00-${duplicate.id}.jsonl`),
		await readFile(duplicate.path),
	);
	await writeFile(
		join(nextCodexHome, "sessions", `rollout-2026-07-15T01-00-00-${fork.id}.jsonl`),
		await readFile(fork.path),
	);
	const ambiguous = await lookup();
	expect(ambiguous.status).toBe("ambiguous");
	expect(ambiguous.rejectedCandidates.some(({ reason }) => reason === "inherited_native_history")).toBe(true);
	expect(summary.agentNativeConversationSessionIdentity).toBeUndefined();
});

it("Codex 只有附件的首轮不能把后一条文字当成精确首提示词", async () => {
	const nativeSessionId = "9a378e6f-c46c-47ce-b150-e9c455a1f610";
	const header = {
		type: "session_meta",
		payload: { id: nativeSessionId, cwd: "/work", timestamp: "2026-07-15T01:00:00Z", source: "cli" },
	};
	const attachmentOnly = await fixture("codex", [
		header,
		{
			type: "event_msg",
			payload: { type: "user_message", message: "", images: ["image.png"], local_images: [] },
		},
		{ type: "event_msg", payload: { type: "agent_message", message: "看到图片" } },
		{ type: "event_msg", payload: { type: "user_message", message: card.prompt } },
	]);
	const fromEvent = await inspectLegacyNativeHistoryTranscript(attachmentOnly.path, "codex", true);
	expect(fromEvent.header?.nativeSessionId).toBe(nativeSessionId);
	expect(fromEvent.initialPrompt).toBeNull();
	expect(fromEvent.incomplete).toBe(false);
	const imageTurn = await fixture("codex", [
		header,
		{
			type: "response_item",
			payload: {
				type: "message",
				role: "user",
				content: [{ type: "input_image", image_url: "data:image/png;base64,aa" }],
			},
		},
		{ type: "event_msg", payload: { type: "user_message", message: card.prompt } },
	]);
	const fromResponse = await inspectLegacyNativeHistoryTranscript(imageTurn.path, "codex", true);
	expect(fromResponse.initialPrompt).toBeNull();
	expect(fromResponse.incomplete).toBe(false);
});

async function legacyCodexWorktree() {
	const isolated = createIsolatedGitTestWorkspaceFixture();
	vi.stubEnv("HOME", isolated.isolatedHomeDirectoryPath);
	vi.stubEnv("CODEX_HOME", undefined);
	vi.stubEnv("CODEX_SQLITE_HOME", undefined);
	const repository = isolated.createNonBareRepository({ repositoryDirectoryName: "legacy-history-project" });
	await writeFile(join(repository.repositoryPath, "README.md"), "隔离 Git 仓库");
	repository.commitAllRepositoryFilesAtDate({ message: "测试工作树", authorAndCommitterIsoDate: "2026-07-01T00:00Z" });
	const isolatedWorktreeParentDirectoryPath = join(isolated.isolatedHomeDirectoryPath, ".cline/worktrees", "task");
	await mkdir(isolatedWorktreeParentDirectoryPath, { recursive: true });
	const { worktreePath: worktree } = repository.createLinkedWorktree({
		isolatedWorktreeParentDirectoryPath,
		worktreeDirectoryName: "legacy-history-project",
		branchName: "legacy-history-test",
	});
	const codexHome = join(isolated.isolatedHomeDirectoryPath, ".codex");
	const transcriptDirectory = join(codexHome, "sessions", "2026", "07", "15");
	await mkdir(transcriptDirectory, { recursive: true });
	const createdAt = Date.parse("2026-07-15T01:00:00Z");
	const updatedAt = Date.parse("2026-07-15T02:00:00Z");
	const f = await fixture("codex", []);
	const summary = { ...f.summary, workspacePath: null, updatedAt, agentNativeConversationSessionIdentity: undefined };
	const legacyCard = { ...card, createdAt };
	const scope = { workspaceId: "legacy-history-project", workspacePath: repository.repositoryPath };
	const sessions = { task: summary };
	return {
		isolated,
		worktree,
		codexHome,
		transcriptDirectory,
		createdAt,
		updatedAt,
		f,
		summary,
		legacyCard,
		scope,
		sessions,
	};
}

it("同一目录在缓存有效期内出现竞争转录后不再视为唯一来源", async () => {
	const { worktree, transcriptDirectory, createdAt, legacyCard, scope, summary, sessions } =
		await legacyCodexWorktree();
	const writeRollout = async (suffix: string) => {
		const id = `9a378e6f-c46c-47ce-b150-e9c455a1f6${suffix}`;
		const path = join(transcriptDirectory, `rollout-2026-07-15T01-00-00-${id}.jsonl`);
		await writeFile(
			path,
			`${[
				{ type: "session_meta", payload: { id, cwd: worktree, timestamp: createdAt + 1, source: "cli" } },
				{ type: "event_msg", payload: { type: "user_message", message: card.prompt } },
				{ type: "event_msg", payload: { type: "agent_message", message: "匹配的原生正文" } },
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		return path;
	};
	await writeRollout("10");
	const lookup = () =>
		resolveLegacyNativeHistorySource({ scope, card: legacyCard, summary, sessions, waitForScan: true });
	expect((await lookup()).status).toBe("verified");
	await writeRollout("11");
	expect((await lookup()).status).toBe("ambiguous");
});

it("缓存有效期内原地改写已有转录后不再沿用旧的唯一来源", async () => {
	const { worktree, transcriptDirectory, createdAt, legacyCard, scope, summary, sessions } =
		await legacyCodexWorktree();
	const writeRollout = async (suffix: string, cwd: string, prompt: string) => {
		const id = `9a378e6f-c46c-47ce-b150-e9c455a1f6${suffix}`;
		const path = join(transcriptDirectory, `rollout-2026-07-15T01-00-00-${id}.jsonl`);
		await writeFile(
			path,
			`${[
				{ type: "session_meta", payload: { id, cwd, timestamp: createdAt + 1, source: "cli" } },
				{ type: "event_msg", payload: { type: "user_message", message: prompt } },
				{ type: "event_msg", payload: { type: "agent_message", message: "匹配的原生正文" } },
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		return path;
	};
	await writeRollout("20", worktree, card.prompt);
	const other = await writeRollout("21", "/unrelated-worktree", "另一段会话");
	const lookup = () =>
		resolveLegacyNativeHistorySource({ scope, card: legacyCard, summary, sessions, waitForScan: true });
	expect((await lookup()).status).toBe("verified");
	expect(await writeRollout("21", worktree, card.prompt)).toBe(other);
	const rewritten = await lookup();
	expect(rewritten.status).toBe("ambiguous");
	expect(rewritten.scanCost.cachedHeaders).toBeGreaterThan(0);
});

it("目录重扫期间的旧游标保持可重试，扫描结束后仍能读取更早记录", async () => {
	const { worktree, transcriptDirectory, createdAt, f, legacyCard, scope, sessions } = await legacyCodexWorktree();
	const id = "9a378e6f-c46c-47ce-b150-e9c455a1f610";
	const records = [
		{ type: "session_meta", payload: { id, cwd: worktree, timestamp: createdAt + 1, source: "cli" } },
		{ type: "event_msg", payload: { type: "user_message", message: card.prompt } },
		...Array.from({ length: 119 }, (_, index) => ({
			type: "event_msg",
			payload: { type: "agent_message", message: `回答 ${index}` },
		})),
	];
	await writeFile(
		join(transcriptDirectory, `rollout-2026-07-15T01-00-00-${id}.jsonl`),
		`${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
	);
	const input = {
		request: { ...f.input.request, transcriptReadConsistency: "stable_snapshot" as const },
		card: legacyCard,
		sessions,
		nativeHistoryScope: scope,
		waitForNativeHistoryScan: true,
	};
	const first = await loadTaskConversationHistoryPage(input);
	expect(first.nextCursor).toBeTruthy();
	const later = Date.now() + 31_000;
	const dateNow = vi.spyOn(Date, "now").mockReturnValue(later);
	try {
		const duringRescan = await loadTaskConversationHistoryPage({
			...input,
			request: { ...input.request, cursor: first.nextCursor },
			waitForNativeHistoryScan: false,
		});
		expect(duringRescan.nativeHistoryLookup?.status).toBe("scanning");
		expect(duringRescan.unavailabilityReason).not.toBe("snapshot_invalid");
	} finally {
		dateNow.mockRestore();
	}
	const older = await loadTaskConversationHistoryPage({
		...input,
		request: { ...input.request, cursor: first.nextCursor },
	});
	expect(older.unavailabilityReason).not.toBe("snapshot_invalid");
	expect(older.messages.length).toBeGreaterThan(0);
});

it("已记录的 Codex ID 读取索引指向的当前分段，而不是退回旧根", async () => {
	const isolated = createIsolatedGitTestWorkspaceFixture();
	vi.stubEnv("HOME", isolated.isolatedHomeDirectoryPath);
	const codexHome = join(isolated.isolatedHomeDirectoryPath, ".codex");
	vi.stubEnv("CODEX_HOME", codexHome);
	vi.stubEnv("CODEX_SQLITE_HOME", undefined);
	const transcriptDirectory = join(codexHome, "sessions", "2026", "07", "15");
	await mkdir(transcriptDirectory, { recursive: true });
	const id = "9a378e6f-c46c-47ce-b150-e9c455a1f610";
	const createdAt = Date.parse("2026-07-15T01:00:00Z");
	const f = await fixture("codex", []);
	const workspacePath = f.summary.workspacePath ?? "/task";
	const rootPath = join(transcriptDirectory, `rollout-2026-07-15T01-00-00-${id}.jsonl`);
	const segmentPath = join(transcriptDirectory, `rollout-2026-07-15T01-00-00-${id}_segment-1.jsonl`);
	const rootBody = `${[
		{ type: "session_meta", payload: { id, cwd: workspacePath, timestamp: "2026-07-15T01:00:00Z", source: "cli" } },
		{ type: "event_msg", payload: { type: "agent_message", message: "旧根回答" } },
	]
		.map((record) => JSON.stringify(record))
		.join("\n")}\n`;
	await writeFile(rootPath, rootBody);
	await writeFile(
		segmentPath,
		`${[
			{
				type: "session_meta",
				payload: {
					id,
					cwd: workspacePath,
					timestamp: "2026-07-15T01:05:00Z",
					source: "cli",
					history_mode: "paginated",
					history_base: { thread_id: id, end_byte_offset: Buffer.byteLength(rootBody), end_ordinal_exclusive: 2 },
				},
			},
			{ type: "event_msg", payload: { type: "agent_message", message: "续接后的回答" } },
		]
			.map((record) => JSON.stringify(record))
			.join("\n")}\n`,
	);
	const database = new DatabaseSync(join(codexHome, "state_5.sqlite"));
	database.exec("CREATE TABLE threads (id TEXT, cwd TEXT, rollout_path TEXT)");
	database.prepare("INSERT INTO threads VALUES (?, ?, ?)").run(id, workspacePath, segmentPath);
	database.close();
	const summary = {
		...f.summary,
		workspacePath,
		updatedAt: createdAt + 60_000,
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "codex" as const,
			nativeSessionId: id,
			transcriptPath: join(transcriptDirectory, "missing.jsonl"),
			observedAt: createdAt,
		},
	};
	const legacyCard = { ...card, createdAt };
	const sessions = { task: summary };
	const scope = { workspaceId: "legacy-segment", workspacePath: isolated.isolatedHomeDirectoryPath };
	const resolution = await resolveLegacyNativeHistorySource({
		scope,
		card: legacyCard,
		summary,
		sessions,
		waitForScan: true,
	});
	expect(resolution.status).toBe("verified");
	expect(resolution.evidence?.identity.transcriptPath).toBe(await realpath(segmentPath));
	const page = await loadTaskConversationHistoryPage({
		request: f.input.request,
		card: legacyCard,
		sessions,
		nativeHistoryScope: scope,
		waitForNativeHistoryScan: true,
	});
	expect(page.messages.map((message) => message.content)).toContain("续接后的回答");
	expect(page.nextCursor).toBeTruthy();
});

it("目录变化后并发读取共享同一轮重新扫描", async () => {
	const f = await fixture("claude", []);
	const directory = dirname(f.path);
	const initial = await requestLegacyNativeHistorySourceScan(directory, "claude");
	await initial?.completion;
	await writeFile(join(directory, "new-native.jsonl"), "\n");
	const rescans = await Promise.all(
		Array.from({ length: 3 }, () => requestLegacyNativeHistorySourceScan(directory, "claude")),
	);
	await Promise.all(rescans.map((rescan) => rescan?.completion));
	expect(rescans[0]).not.toBe(initial);
	expect(rescans.every((rescan) => rescan === rescans[0])).toBe(true);
});

it.each(["转录元信息", "目录成员"])("缓存核验已读取%s时新增转录，后发请求可见该转录", async (blockedCheck) => {
	const f = await fixture("claude", []);
	const directory = dirname(f.path);
	const initial = await requestLegacyNativeHistorySourceScan(directory, "claude");
	await initial?.completion;
	let markStatRead = () => {};
	const statWasRead = new Promise<void>((resolve) => {
		markStatRead = resolve;
	});
	let releaseStatResult = () => {};
	const statResultReleased = new Promise<void>((resolve) => {
		releaseStatResult = resolve;
	});
	const { stat: actualStat } = await vi.importActual<typeof fileSystemPromises>("node:fs/promises");
	const blockedPath = blockedCheck === "目录成员" ? directory : f.path;
	let blocked = false;
	const statMock = vi.spyOn(fileSystemPromises, "stat").mockImplementation(async (...args) => {
		const metadata = await actualStat(...args);
		if (args[0] === blockedPath && !blocked) {
			blocked = true;
			markStatRead();
			await statResultReleased;
		}
		return metadata;
	});
	try {
		const first = requestLegacyNativeHistorySourceScan(directory, "claude");
		await statWasRead;
		const newTranscript = join(directory, "competing-native.jsonl");
		await writeFile(newTranscript, "");
		const later = requestLegacyNativeHistorySourceScan(directory, "claude");
		releaseStatResult();
		const [firstScan, laterScan] = await Promise.all([first, later]);
		await laterScan?.completion;
		expect(firstScan).toBe(laterScan);
		expect(laterScan?.files.has(newTranscript)).toBe(true);
	} finally {
		releaseStatResult();
		statMock.mockReset();
	}
});

it("缺失的 Claude 项目目录经轮询收敛，目录出现后重新扫描", async () => {
	const f = await fixture("claude", []);
	const directory = join(dirname(f.path), "missing-project");
	const first = await requestLegacyNativeHistorySourceScan(directory, "claude");
	await first?.completion;
	const next = await requestLegacyNativeHistorySourceScan(directory, "claude");
	await next?.completion;
	expect(next).toBe(first);
	expect(next?.status).toBe("complete");
	expect(next?.uncheckedPaths.size).toBe(0);
	await mkdir(directory);
	const transcript = join(directory, "native.jsonl");
	await writeFile(transcript, "");
	const rescan = await requestLegacyNativeHistorySourceScan(directory, "claude");
	await rescan?.completion;
	expect(rescan).not.toBe(first);
	expect(rescan?.files.has(transcript)).toBe(true);
});

describe("骨架模式、主对话无上限分页、增量推进与 O(1) 正文按需读取", () => {
	it("skeleton 模式剥离 >256B 次要正文并保留 ≤256B 短内容及全部主消息，且支持按主对话条数无记录上限分页", async () => {
		const largeOutput = `${"工具大输出行\n".repeat(40)}TAIL_MARKER`;
		const records: unknown[] = [{ type: "session_meta", payload: { id: "native", source: "cli" } }];
		// 25 primary turns, each with 6 tool records (total 150+ records > old 100 cap)
		for (let turn = 0; turn < 25; turn += 1) {
			records.push({
				type: "response_item",
				payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `主回答 ${turn}` }] },
			});
			for (let step = 0; step < 3; step += 1) {
				const callId = `call-${turn}-${step}`;
				records.push({
					type: "response_item",
					payload: {
						type: "function_call",
						name: "exec_command",
						call_id: callId,
						arguments: JSON.stringify({ cmd: `echo turn-${turn}-step-${step}` }),
					},
				});
				records.push({
					type: "response_item",
					payload: {
						type: "function_call_output",
						call_id: callId,
						output: step === 0 ? largeOutput : "ok",
					},
				});
			}
		}
		const f = await fixture("codex", records);
		const page1 = await loadTaskConversationHistoryPage({
			...f.input,
			request: {
				...f.input.request,
				transcriptReadConsistency: "stable_snapshot",
				detailLevel: "skeleton",
				primaryMessageLimit: 20,
			},
		});

		expect(page1.availability).toBe("available");
		expect(page1.detailLevel).toBe("skeleton");
		expect(page1.deltaMode).toBe("full_page");
		expect(page1.snapshotHeadCursor).toBeTruthy();
		// 20 primary messages + 20 * 6 tool records = 140 records (> 100 old cap!)
		const primaryMessagesPage1 = page1.messages.filter((m) => m.role === "assistant");
		expect(primaryMessagesPage1).toHaveLength(20);
		expect(page1.messages.length).toBeGreaterThan(100);
		expect(primaryMessagesPage1[0]?.content).toBe("主回答 5");
		expect(primaryMessagesPage1.at(-1)?.content).toBe("主回答 24");

		const deferredTools = page1.messages.filter((m) => m.meta?.deferredBody);
		expect(deferredTools.length).toBe(20);
		for (const msg of deferredTools) {
			expect(msg.content).toBe("");
			expect(msg.meta?.deferredBody?.byteLength).toBe(Buffer.byteLength(largeOutput, "utf8"));
			expect(msg.meta?.contentSummary).toContain("工具大输出行");
		}
		// Short "ok" outputs (<= 256B) remain inline without deferredBody
		const inlineShortResults = page1.messages.filter(
			(m) => m.role === "tool" && m.meta?.toolRole === "result" && !m.meta?.deferredBody,
		);
		expect(inlineShortResults.length).toBeGreaterThanOrEqual(40);
		expect(inlineShortResults[0]?.content).toBe("ok");

		// Older page loads remaining 5 primary messages cleanly
		expect(page1.nextCursor).toBeTruthy();
		const page2 = await loadTaskConversationHistoryPage({
			...f.input,
			request: {
				...f.input.request,
				cursor: page1.nextCursor,
				transcriptReadConsistency: "stable_snapshot",
				detailLevel: "skeleton",
				primaryMessageLimit: 20,
			},
		});
		expect(page2.nextCursor).toBeNull();
		const primaryMessagesPage2 = page2.messages.filter((m) => m.role === "assistant");
		expect(primaryMessagesPage2.map((m) => m.content)).toEqual([
			"主回答 0",
			"主回答 1",
			"主回答 2",
			"主回答 3",
			"主回答 4",
		]);

		// O(1) batch seek reads deferred bodies out-of-order and returns them in requested order
		const locatorA = deferredTools[10]?.meta?.deferredBody?.locator;
		const locatorB = deferredTools[2]?.meta?.deferredBody?.locator;
		const headCursor1 = page1.snapshotHeadCursor;
		if (!locatorA || !locatorB || !headCursor1) {
			throw new Error("缺少预期的 deferredBody 定位器或 snapshotHeadCursor");
		}
		const locators = [locatorA, locatorB];
		const bodiesRes = await loadTaskConversationHistoryMessageBodies({
			card: f.input.card,
			sessions: f.input.sessions,
			request: {
				workspaceTaskId: "task",
				taskConversationSessionId: "task",
				snapshotHeadCursor: headCursor1,
				locators,
			},
		});
		expect(bodiesRes.availability).toBe("available");
		expect(bodiesRes.bodies).toHaveLength(2);
		expect(bodiesRes.bodies[0]?.messageId).toBe(locators[0]?.messageId);
		expect(bodiesRes.bodies[0]?.content).toBe(largeOutput);
		expect(bodiesRes.bodies[1]?.messageId).toBe(locators[1]?.messageId);
		expect(bodiesRes.bodies[1]?.content).toBe(largeOutput);
	});

	it("支持 afterSnapshotCursor 增量推进：无变化返回 unchanged，追加返回 incremental_append（含 Codex 去重），改写同往返返回 reset_required", async () => {
		const f = await fixture("codex", [
			{ type: "session_meta", payload: { id: "native", source: "cli" } },
			{
				type: "response_item",
				payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "第一轮" }] },
			},
		]);
		const first = await loadTaskConversationHistoryPage({
			...f.input,
			request: { ...f.input.request, transcriptReadConsistency: "stable_snapshot", detailLevel: "skeleton" },
		});
		expect(first.snapshotHeadCursor).toBeTruthy();

		// Unchanged probe
		const unchanged = await loadTaskConversationHistoryPage({
			...f.input,
			request: {
				...f.input.request,
				transcriptReadConsistency: "stable_snapshot",
				detailLevel: "skeleton",
				afterSnapshotCursor: first.snapshotHeadCursor,
			},
		});
		expect(unchanged.deltaMode).toBe("unchanged");
		expect(unchanged.messages).toEqual([]);

		// Append duplicate event_msg + response_item pair and a new tool call
		await appendFile(
			f.path,
			`${[
				{ type: "event_msg", payload: { type: "agent_message", message: "第一轮" } },
				{
					type: "response_item",
					payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "第二轮" }] },
				},
			]
				.map((r) => JSON.stringify(r))
				.join("\n")}\n`,
		);
		const appended = await loadTaskConversationHistoryPage({
			...f.input,
			request: {
				...f.input.request,
				transcriptReadConsistency: "stable_snapshot",
				detailLevel: "skeleton",
				afterSnapshotCursor: first.snapshotHeadCursor,
			},
		});
		expect(appended.deltaMode).toBe("incremental_append");
		expect(appended.messages.map((m) => m.content)).toEqual(["第二轮"]);
		expect(appended.snapshotHeadCursor).not.toBe(first.snapshotHeadCursor);

		// Rewrite prefix -> single-RTT reset_required fallback
		const currentText = await readFile(f.path, "utf8");
		await writeFile(f.path, currentText.replaceAll("第一轮", "改写轮"));
		const reset = await loadTaskConversationHistoryPage({
			...f.input,
			request: {
				...f.input.request,
				transcriptReadConsistency: "stable_snapshot",
				detailLevel: "skeleton",
				afterSnapshotCursor: appended.snapshotHeadCursor,
			},
		});
		expect(reset.deltaMode).toBe("reset_required");
		expect(reset.messages.map((m) => m.content)).toEqual(["改写轮", "第二轮"]);

		// Old snapshotHeadCursor is rejected by O(1) body loader after rewrite
		const oldHeadCursor = appended.snapshotHeadCursor;
		if (!oldHeadCursor) {
			throw new Error("缺少增量推进的 snapshotHeadCursor");
		}
		const invalidBodies = await loadTaskConversationHistoryMessageBodies({
			card: f.input.card,
			sessions: f.input.sessions,
			request: {
				workspaceTaskId: "task",
				taskConversationSessionId: "task",
				snapshotHeadCursor: oldHeadCursor,
				locators: [{ messageId: "x", segmentThreadId: null, byteOffset: 0, subIndex: 0 }],
			},
		});
		expect(invalidBodies.availability).toBe("unavailable");
		expect(invalidBodies.unavailabilityReason).toBe("snapshot_invalid");
	});

	it("Claude 增量推进检测分支切换（Rewind）并自动在同一次往返中 reset_required", async () => {
		const f = await fixture("claude", [
			claudeMessage("u1", null, "user", "问题 1"),
			claudeMessage("a1", "u1", "assistant", [{ type: "text", text: "回答 1" }]),
		]);
		const first = await loadTaskConversationHistoryPage({
			...f.input,
			request: { ...f.input.request, transcriptReadConsistency: "stable_snapshot", detailLevel: "skeleton" },
		});
		expect(first.messages.map((m) => m.content)).toEqual(["问题 1", "回答 1"]);

		// Normal linear continuation
		await appendFile(
			f.path,
			`${JSON.stringify(claudeMessage("u2", "a1", "user", "问题 2"))}\n${JSON.stringify(claudeMessage("a2", "u2", "assistant", [{ type: "text", text: "回答 2" }]))}\n`,
		);
		const linear = await loadTaskConversationHistoryPage({
			...f.input,
			request: {
				...f.input.request,
				transcriptReadConsistency: "stable_snapshot",
				detailLevel: "skeleton",
				afterSnapshotCursor: first.snapshotHeadCursor,
			},
		});
		expect(linear.deltaMode).toBe("incremental_append");
		expect(linear.messages.map((m) => m.content)).toEqual(["问题 2", "回答 2"]);

		// Rewind/branch switch pointing back to u1 instead of a2
		await appendFile(
			f.path,
			`${JSON.stringify(claudeMessage("a1-alt", "u1", "assistant", [{ type: "text", text: "分支回答" }]))}\n`,
		);
		const branched = await loadTaskConversationHistoryPage({
			...f.input,
			request: {
				...f.input.request,
				transcriptReadConsistency: "stable_snapshot",
				detailLevel: "skeleton",
				afterSnapshotCursor: linear.snapshotHeadCursor,
			},
		});
		expect(branched.deltaMode).toBe("reset_required");
		expect(branched.messages.map((m) => m.content)).toEqual(["问题 1", "分支回答"]);
	});

	it("O(1) 批量取正文对单个坏定位返回项级错误而不阻断同批有效条目", async () => {
		const bigBody = "A".repeat(400);
		const f = await fixture("claude", [
			claudeMessage("u1", null, "user", "run"),
			claudeMessage("a1", "u1", "assistant", [
				{ type: "thinking", thinking: bigBody },
				{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "src/a.ts", extra: bigBody } },
			]),
		]);
		const page = await loadTaskConversationHistoryPage({
			...f.input,
			request: { ...f.input.request, transcriptReadConsistency: "stable_snapshot", detailLevel: "skeleton" },
		});
		const deferred = page.messages.filter((m) => m.meta?.deferredBody);
		expect(deferred).toHaveLength(2);
		const loc0 = deferred[0]?.meta?.deferredBody?.locator;
		const loc1 = deferred[1]?.meta?.deferredBody?.locator;
		const pageHeadCursor = page.snapshotHeadCursor;
		if (!loc0 || !loc1 || !pageHeadCursor) {
			throw new Error("缺少预期的定位器或 snapshotHeadCursor");
		}
		// Same byteOffset (two subIndices on line 2) + one invalid locator
		const result = await loadTaskConversationHistoryMessageBodies({
			card: f.input.card,
			sessions: f.input.sessions,
			request: {
				workspaceTaskId: "task",
				taskConversationSessionId: "task",
				snapshotHeadCursor: pageHeadCursor,
				locators: [loc0, { messageId: "bad-id", segmentThreadId: null, byteOffset: 999999, subIndex: 0 }, loc1],
			},
		});
		expect(result.availability).toBe("partially_available");
		expect(result.bodies[0]?.content).toBe(bigBody);
		expect(result.bodies[1]?.error).toBeTruthy();
		expect(result.bodies[2]?.content).toContain("src/a.ts");
	});

	it("detailLevel=skeleton 未强制 stable_snapshot 时：无原生文件可回落 retainedMessages，有原生文件仍生成 snapshotHeadCursor", async () => {
		const retainedSummary: RuntimeTaskSessionSummary = {
			taskId: "task",
			agentId: "omp",
			workspacePath: "/tmp/acp-ws",
			state: "idle",
			pid: null,
			startedAt: null,
			updatedAt: 1,
			lastOutputAt: null,
			reviewReason: null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
		};
		const retainedPage = await loadTaskConversationHistoryPage({
			request: {
				workspaceTaskId: "task",
				taskConversationSessionId: "task",
				detailLevel: "skeleton",
				primaryMessageLimit: 20,
			},
			card,
			sessions: { task: retainedSummary },
			retainedMessages: [{ id: "acp-1", role: "assistant", content: "ACP 内存保留消息", createdAt: 1 }],
		});
		expect(retainedPage.availability).toBe("partially_available");
		expect(retainedPage.messages.map((m) => m.content)).toEqual(["ACP 内存保留消息"]);
		expect(retainedPage.taskIncarnationCreatedAtEpochMs).toBe(card.createdAt);

		const f = await fixture("claude", [claudeMessage("u1", null, "user", "原生骨架")]);
		const nativeSkeleton = await loadTaskConversationHistoryPage({
			...f.input,
			request: { ...f.input.request, detailLevel: "skeleton", primaryMessageLimit: 20 },
		});
		expect(nativeSkeleton.availability).toBe("available");
		expect(nativeSkeleton.snapshotHeadCursor).toBeTruthy();
		expect(nativeSkeleton.taskIncarnationCreatedAtEpochMs).toBe(card.createdAt);
	});

	it.each([1, 5])("Codex 倒扫双写同时保留较早信封的 ID 与回合，单页上限 %d", async (limit) => {
		const timestamp = "2026-12-20T10:20:30.000Z";
		const text = "本轮输入";
		const { input, path } = await fixture("codex", [
			{ type: "session_meta", payload: { id: "native", source: "cli" } },
			{
				type: "response_item",
				timestamp,
				payload: {
					type: "message",
					id: "msg_body",
					role: "user",
					turn_id: "other-turn",
					content: [{ type: "input_text", text }],
				},
			},
			{ type: "event_msg", timestamp, payload: { type: "user_message", message: text } },
			{
				type: "event_msg",
				timestamp,
				payload: {
					type: "item_completed",
					thread_id: "native",
					turn_id: "t",
					item: { type: "UserMessage", id: "accepted", content: [{ type: "text", text }] },
				},
			},
		]);
		const resolve = vi.fn(
			sources.indexSessionProvenance(
				{ agentId: "codex", nativeSessionId: "native", taskId: "task", sessionId: "task" },
				[],
			).resolve,
		);
		const mock = vi.spyOn(sources, "loadSessionProvenance").mockResolvedValue({ revision: "same", resolve });
		try {
			const page = await loadTaskConversationHistoryPage({
				...input,
				nativeHistoryScope: { workspaceId: "test-workspace", workspacePath: dirname(path) },
				request: { ...input.request, primaryMessageLimit: limit },
			});
			expect(page.messages).toHaveLength(1);
			expect(resolve).toHaveBeenCalledWith(
				expect.objectContaining({
					codexAcceptance: expect.objectContaining({
						id: "accepted",
						envelopeId: "msg_body",
						envelopeTurn: "other-turn",
					}),
				}),
			);
			expect(page.messages[0]?.meta?.provenance?.evidence).toBe("ambiguous");
		} finally {
			mock.mockRestore();
		}
	});
	it("Codex 单页体积截断时，翻回上一页仍能读取紧邻正文的接受证据", async () => {
		const timestamp = "2026-12-20T10:20:30.000Z";
		const text = "收到并确认";
		const { input, path } = await fixture("codex", [
			{ type: "session_meta", payload: { id: "native", source: "cli" } },
			{
				type: "response_item",
				timestamp,
				payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
			},
			{
				type: "event_msg",
				timestamp,
				payload: {
					type: "item_completed",
					thread_id: "native",
					turn_id: "t",
					item: { type: "UserMessage", id: "accepted", content: [{ type: "text", text }] },
				},
			},
			{
				type: "response_item",
				timestamp,
				payload: {
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: "ok. ".repeat(1024 * 1024) }],
				},
			},
		]);
		const mock = vi.spyOn(sources, "loadSessionProvenance").mockResolvedValue({
			revision: "same",
			resolve: (prompt) => sources.nativeOrigin(prompt.codexAcceptance?.id === "accepted" ? "human" : "unknown"),
		});
		try {
			const scoped = {
				...input,
				nativeHistoryScope: { workspaceId: "test-workspace", workspacePath: dirname(path) },
				request: { ...input.request, primaryMessageLimit: 4, detailLevel: "full" as const },
			};
			const current = await loadTaskConversationHistoryPage(scoped);
			expect(current.messages.map((m) => m.role)).toEqual(["assistant"]);
			expect(current.nextCursor).toBeTruthy();
			const older = await loadTaskConversationHistoryPage({
				...scoped,
				request: { ...scoped.request, cursor: current.nextCursor },
			});
			expect(older.messages.map((m) => [m.content, m.meta?.provenance?.author])).toEqual([[text, "human"]]);
		} finally {
			mock.mockRestore();
		}
	});
	it("Codex 尾记录已在首读配对抵消时清空 tailEnvelope，后续同文新回合不被误吞", async () => {
		const f = await fixture("codex", [
			{ type: "session_meta", payload: { id: "native", source: "cli" } },
			{
				type: "response_item",
				timestamp: 100,
				payload: { type: "message", role: "user", content: [{ type: "input_text", text: "继续" }] },
			},
			{ type: "event_msg", timestamp: 101, payload: { type: "user_message", message: "继续" } },
		]);
		const first = await loadTaskConversationHistoryPage({
			...f.input,
			request: { ...f.input.request, transcriptReadConsistency: "stable_snapshot", detailLevel: "skeleton" },
		});
		expect(first.messages.map((m) => m.content)).toEqual(["继续"]);
		// 用户下一轮再次输入完全相同的文本「继续」
		await appendFile(
			f.path,
			`${[
				{
					type: "response_item",
					timestamp: 200,
					payload: { type: "message", role: "user", content: [{ type: "input_text", text: "继续" }] },
				},
				{ type: "event_msg", timestamp: 201, payload: { type: "user_message", message: "继续" } },
			]
				.map((r) => JSON.stringify(r))
				.join("\n")}\n`,
		);
		const delta = await loadTaskConversationHistoryPage({
			...f.input,
			request: {
				...f.input.request,
				transcriptReadConsistency: "stable_snapshot",
				detailLevel: "skeleton",
				afterSnapshotCursor: first.snapshotHeadCursor,
			},
		});
		expect(delta.deltaMode).toBe("incremental_append");
		expect(delta.messages.map((m) => m.content)).toEqual(["继续"]);
	});

	it("readMultipleTranscriptLinesAtOffsetsViaStreamScan 单次流扫描跨块提取多行并拒绝非换行边界偏移", async () => {
		const line0 = '{"n":0}';
		const line1 = '{"n":1,"text":"hello"}';
		const line2 = '{"n":2,"text":"world"}';
		const content = Buffer.from(`${line0}\n${line1}\n${line2}\n`, "utf8");
		const offset1 = Buffer.byteLength(`${line0}\n`, "utf8");
		const offset2 = offset1 + Buffer.byteLength(`${line1}\n`, "utf8");
		let scanCalls = 0;
		const fakeStreamingHandle = {
			streamingRangeReads: true,
			read: vi.fn(),
			stat: vi.fn(),
			close: vi.fn(),
			scanPrefix: async (endByteOffset: number, inspectChunk: (chunk: Uint8Array) => void) => {
				scanCalls += 1;
				// 故意按 5 字节极小分片输送，覆盖换行符恰好落在分片尾部的边界情况
				for (let pos = 0; pos < endByteOffset; pos += 5) {
					inspectChunk(content.subarray(pos, Math.min(endByteOffset, pos + 5)));
				}
			},
		};
		const results = await readMultipleTranscriptLinesAtOffsetsViaStreamScan(
			fakeStreamingHandle,
			[0, offset1, offset1 + 2, offset2],
			content.length,
		);
		expect(scanCalls).toBe(1);
		expect(fakeStreamingHandle.read).not.toHaveBeenCalled();
		expect(results.get(0)?.text).toBe(line0);
		expect(results.get(offset1)?.text).toBe(line1);
		expect(results.get(offset1 + 2)?.error).toContain("换行边界");
		expect(results.get(offset2)?.text).toBe(line2);

		// 仅提取首行时，读完目标行应立即返回 false 终止后续分片解压扫描
		let scannedBytes = 0;
		const hugeHandle = {
			streamingRangeReads: true,
			read: vi.fn(),
			stat: vi.fn(),
			close: vi.fn(),
			scanPrefix: async (endByteOffset: number, inspectChunk: (chunk: Uint8Array) => unknown) => {
				const tailPadding = Buffer.alloc(4096, 65);
				const fullChunks = [Buffer.from(`${line0}\n`, "utf8"), tailPadding, tailPadding, tailPadding];
				for (const chunk of fullChunks) {
					scannedBytes += chunk.length;
					if (inspectChunk(chunk) === false || scannedBytes >= endByteOffset) {
						break;
					}
				}
			},
		};
		const earlyStopResults = await readMultipleTranscriptLinesAtOffsetsViaStreamScan(hugeHandle, [0], 100_000);
		expect(earlyStopResults.get(0)?.text).toBe(line0);
		expect(scannedBytes).toBe(Buffer.byteLength(`${line0}\n`, "utf8"));
	});
});

it("未压缩大 Codex 转录首开避免 5× 全文件哈希与 64KB 细碎读取，且仍能检测快照篡改与截断", async () => {
	const padding = "x".repeat(25_000);
	const records = [
		{
			type: "session_meta",
			timestamp: "2026-10-23T10:00:00Z",
			payload: { id: "native", timestamp: "2026-10-23T10:00:00Z" },
		},
		...Array.from({ length: 120 }, (_, index) => ({
			type: "response_item",
			timestamp: "2026-10-23T10:01:00Z",
			payload: {
				type: "message",
				role: index % 2 === 0 ? "user" : "assistant",
				content: [{ type: index % 2 === 0 ? "input_text" : "output_text", text: `turn-${index}-${padding}` }],
			},
		})),
	];
	const f = await fixture("codex", records);
	const { open: actualOpen } = await vi.importActual<typeof fileSystemPromises>("node:fs/promises");
	let openCount = 0;
	let readCallCount = 0;
	let totalBytesRead = 0;
	const openSpy = vi.spyOn(fileSystemPromises, "open").mockImplementation(async (...args) => {
		const handle = await actualOpen(...args);
		if (args[0] === f.path) {
			openCount += 1;
			const originalRead = handle.read.bind(handle);
			handle.read = (async (...readArgs: Parameters<typeof handle.read>) => {
				readCallCount += 1;
				const result = await originalRead(...readArgs);
				totalBytesRead += result.bytesRead;
				return result;
			}) as typeof handle.read;
		}
		return handle;
	});
	let firstPage: Awaited<ReturnType<typeof loadTaskConversationHistoryPage>>;
	try {
		firstPage = await loadTaskConversationHistoryPage({
			...f.input,
			request: { ...f.input.request, transcriptReadConsistency: "stable_snapshot" },
		});
	} finally {
		openSpy.mockRestore();
	}
	expect(firstPage.availability).toBe("available");
	expect(firstPage.nextCursor).toBeTruthy();
	// 3.0 MB 文件：主 handle + 读后 stat + 读后终验最多 3 次 open，2 遍 1 MiB 哈希 + 1 页读取总字节 < 10 MiB（远低于旧版 5×3MB+页读 > 17 MiB 与 240+ 次 64KB 读）。
	expect(openCount).toBeLessThanOrEqual(3);
	expect(readCallCount).toBeLessThan(70);
	expect(totalBytesRead).toBeLessThan(10 * 1024 * 1024);

	// 篡改已捕获前缀后再按 cursor 翻页：仍必须准确报 snapshot_invalid。
	const originalBytes = await readFile(f.path);
	const tamperedBytes = Buffer.from(originalBytes);
	const firstTurnOffset = tamperedBytes.indexOf("turn-0-");
	expect(firstTurnOffset).toBeGreaterThan(0);
	tamperedBytes[firstTurnOffset] = "T".charCodeAt(0);
	await writeFile(f.path, tamperedBytes);
	const tamperedNextPage = await loadTaskConversationHistoryPage({
		...f.input,
		request: {
			...f.input.request,
			cursor: firstPage.nextCursor,
			transcriptReadConsistency: "stable_snapshot",
		},
	});
	expect(tamperedNextPage.availability).toBe("unavailable");
	expect(tamperedNextPage.unavailabilityReason).toBe("snapshot_invalid");
});

it("未压缩 Codex 转录终验哈希期间发生同 inode 等长原位改写时仍触发回退复核并拒绝快照", async () => {
	const { assertNativeTranscriptFilePrefixSnapshot, captureNativeTranscriptFilePrefixSnapshot } = await import(
		"../../../src/agent-session-history/native-transcript-file-prefix-snapshot"
	);
	const { openCodexTranscriptReadSource } = await import(
		"../../../src/agent-session-history/codex-transcript-read-source"
	);
	const chunkPayload = "a".repeat(1_200_000);
	const f = await fixture("codex", [
		{
			type: "session_meta",
			timestamp: "2026-10-23T10:00:00Z",
			payload: { id: "native", timestamp: "2026-10-23T10:00:00Z" },
		},
		{
			type: "response_item",
			timestamp: "2026-10-23T10:01:00Z",
			payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: chunkPayload }] },
		},
	]);
	const source = await openCodexTranscriptReadSource(f.path, "native", "history_pagination");
	try {
		const snapshot = await captureNativeTranscriptFilePrefixSnapshot(source, undefined, true);
		const originalRead = source.read.bind(source);
		let readIndex = 0;
		// 在第一次 1 MiB 块读完后，原地覆盖第 0 字节附近（保持完全同 inode、同字节长度）。
		source.read = (async (...args: Parameters<typeof source.read>) => {
			const res = await originalRead(...args);
			readIndex += 1;
			if (readIndex === 1) {
				const rw = await fileSystemPromises.open(f.path, "r+");
				try {
					await rw.write(Buffer.from("Z"), 0, 1, 100);
				} finally {
					await rw.close();
				}
			}
			return res;
		}) as typeof source.read;
		await expect(assertNativeTranscriptFilePrefixSnapshot(source, f.path, snapshot, true)).rejects.toThrow(
			"会话快照的来源已被替换、截断或改写",
		);
	} finally {
		await source.close();
	}
});
