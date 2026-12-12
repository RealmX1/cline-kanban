import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runtimeTaskSessionSummarySchema } from "../../../src/core/api-contract";
import {
	captureIndependentTaskSourceContext,
	independentTaskSourceTranscriptStillMatchesSnapshot,
} from "../../../src/independent-task-creation/capture-source-context";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

function createSourceContextFixture() {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	const artifactDirectory = join(fixture.fixtureRootDirectoryPath, "captured-source-context");
	mkdirSync(artifactDirectory);
	const sourceTranscriptPath = join(fixture.fixtureRootDirectoryPath, "side-session.jsonl");
	const parentTranscriptPath = join(fixture.fixtureRootDirectoryPath, "current-main-session.jsonl");
	const originTranscriptPath = join(fixture.fixtureRootDirectoryPath, "origin-main-session.jsonl");
	const writeUserMessage = (path: string, text: string, timestamp: number) =>
		writeFileSync(
			path,
			JSON.stringify({
				type: "response_item",
				timestamp,
				payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
			}),
		);
	writeUserMessage(sourceTranscriptPath, "侧会话正文", 200);
	writeUserMessage(parentTranscriptPath, "当前主会话正文", 50);
	writeUserMessage(originTranscriptPath, "固定来源主会话正文", 50);
	const parentIdentity = {
		sourceAgentId: "codex",
		nativeSessionId: "origin-native-session",
		transcriptPath: parentTranscriptPath,
		observedAt: 200,
	};
	const summary = runtimeTaskSessionSummarySchema.parse({
		taskId: "main",
		turnOwner: "user",
		liveness: "live",
		userTurnKind: "review",
		agentId: "codex",
		workspacePath: fixture.fixtureRootDirectoryPath,
		pid: null,
		startedAt: 100,
		updatedAt: 200,
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		agentNativeConversationSessionIdentity: parentIdentity,
	});
	const source = {
		...summary,
		taskId: "side",
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "codex",
			nativeSessionId: "side-native-session",
			transcriptPath: sourceTranscriptPath,
			observedAt: 200,
		},
		taskConversationSessionMetadata: {
			workspaceTaskId: "main",
			sideSessionCreatedAt: 100,
			sideSessionOriginMainNativeSessionId: "origin-native-session",
			sideSessionOriginMainAgentId: "codex",
			taskConversationSessionRole: "task_collaborator" as const,
			taskConversationSessionContextSource: "started_from_scratch" as const,
			parentTaskConversationSessionId: "main",
			mainSessionOriginTurnNumber: null,
			mainSessionOriginUserMessagePreview: null,
			latestUserMessagePreview: null,
		},
	};
	return { source, parent: summary, parentIdentity, artifactDirectory, originTranscriptPath };
}

describe("独立任务上下文的固定来源身份", () => {
	it.each(["nativeSessionId", "sourceAgentId"] as const)(
		"未记录固定转录路径时，当前主会话的 %s 不匹配就不混入其正文",
		async (field) => {
			const fixture = createSourceContextFixture();
			const parent = {
				...fixture.parent,
				agentNativeConversationSessionIdentity: {
					...fixture.parentIdentity,
					[field]: field === "nativeSessionId" ? "replacement-native-session" : "claude",
				},
			};
			const context = await captureIndependentTaskSourceContext({ ...fixture, parent });
			expect(context.before).toEqual([]);
			expect(context.after.map((message) => message.text)).toEqual(["侧会话正文"]);
			expect(context.warnings.join("\n")).toContain("来源");
			expect(context.warnings.join("\n")).toContain("不一致");
		},
	);

	it("当前主会话仍是固定原生身份时，可以补齐转录路径", async () => {
		const context = await captureIndependentTaskSourceContext(createSourceContextFixture());
		expect(context.before.map((message) => message.text)).toEqual(["当前主会话正文"]);
		expect(context.warnings).toEqual([]);
	});

	it("已有固定来源转录路径时，不受当前主会话更换身份影响", async () => {
		const fixture = createSourceContextFixture();
		const context = await captureIndependentTaskSourceContext({
			...fixture,
			source: {
				...fixture.source,
				taskConversationSessionMetadata: {
					...fixture.source.taskConversationSessionMetadata,
					sideSessionOriginMainTranscriptPath: fixture.originTranscriptPath,
				},
			},
			parent: {
				...fixture.parent,
				agentNativeConversationSessionIdentity: {
					...fixture.parentIdentity,
					nativeSessionId: "replacement-native-session",
				},
			},
		});
		expect(context.before.map((message) => message.text)).toEqual(["固定来源主会话正文"]);
		expect(context.warnings).toEqual([]);
	});

	it("从 peer 再分出的会话按通用来源身份读取，不混入当前主会话", async () => {
		const fixture = createSourceContextFixture();
		const source = {
			...fixture.source,
			taskConversationSessionMetadata: {
				...fixture.source.taskConversationSessionMetadata,
				contextSourceTaskConversationSessionId: "origin-peer",
				contextSourceNativeSessionIdentity: {
					sourceAgentId: "codex",
					nativeSessionId: "origin-peer-native",
					transcriptPath: fixture.originTranscriptPath,
				},
			},
		};
		const context = await captureIndependentTaskSourceContext({ ...fixture, source });
		expect(context.before.map((message) => message.text)).toEqual(["固定来源主会话正文"]);
		expect(context.warnings).toEqual([]);
	});

	it("fresh 侧会话不把创建者历史整理成起点前上下文", async () => {
		const fixture = createSourceContextFixture();
		const context = await captureIndependentTaskSourceContext({
			...fixture,
			source: {
				...fixture.source,
				taskConversationSessionMetadata: {
					...fixture.source.taskConversationSessionMetadata,
					contextSourceSelectionAtCreation: "fresh",
					creatorTaskConversationSessionId: "main",
					creatorNativeConversationSessionIdentity: {
						sourceAgentId: "codex",
						nativeSessionId: fixture.parentIdentity.nativeSessionId,
						transcriptPath: fixture.parentIdentity.transcriptPath,
					},
					sideSessionOriginMainNativeSessionId: undefined,
					sideSessionOriginMainAgentId: undefined,
				},
			},
		});
		expect(context.before).toEqual([]);
		expect(context.after.map((message) => message.text)).toEqual(["侧会话正文"]);
		expect(context.warnings.join("\n")).not.toContain("主会话");
	});

	it("缺少固定原生身份的存量记录可以回退，但必须明示来源未被确认", async () => {
		const fixture = createSourceContextFixture();
		const context = await captureIndependentTaskSourceContext({
			...fixture,
			source: {
				...fixture.source,
				taskConversationSessionMetadata: {
					...fixture.source.taskConversationSessionMetadata,
					sideSessionOriginMainNativeSessionId: undefined,
				},
			},
		});
		expect(context.before.map((message) => message.text)).toEqual(["当前主会话正文"]);
		expect(context.warnings.join("\n")).toContain("原生身份");
	});

	it("Antigravity 整秒精度 created_at 在与侧会话创建时间同秒时不会把首条侧会话消息误丢出 after", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const artifactDirectory = join(fixture.fixtureRootDirectoryPath, "captured-agy-context");
		mkdirSync(artifactDirectory);
		const parentTranscriptPath = join(fixture.fixtureRootDirectoryPath, "agy-main-transcript.jsonl");
		const sideTranscriptPath = join(fixture.fixtureRootDirectoryPath, "agy-side-transcript.jsonl");
		const createdAtMs = Date.parse("2026-01-01T00:00:01.450Z");
		const mainRecord = {
			step_index: 1,
			source: "USER_EXPLICIT",
			type: "USER_INPUT",
			created_at: "2026-01-01T00:00:00.000Z",
			content: "<USER_REQUEST>\n主会话前置需求\n</USER_REQUEST>",
		};
		const sideRecord = {
			step_index: 2,
			source: "USER_EXPLICIT",
			type: "USER_INPUT",
			created_at: "2026-01-01T00:00:01.000Z",
			content: "<USER_REQUEST>\n同秒内发出的侧会话首条消息\n</USER_REQUEST>",
		};
		writeFileSync(parentTranscriptPath, `${JSON.stringify(mainRecord)}\n`, "utf8");
		writeFileSync(sideTranscriptPath, `${JSON.stringify(mainRecord)}\n${JSON.stringify(sideRecord)}\n`, "utf8");

		const baseSummary = {
			turnOwner: "user" as const,
			liveness: "live" as const,
			userTurnKind: "review" as const,
			agentId: "antigravity" as const,
			workspacePath: fixture.fixtureRootDirectoryPath,
			pid: null,
			startedAt: createdAtMs,
			updatedAt: createdAtMs + 500,
			lastOutputAt: null,
			reviewReason: null,
			exitCode: null,
		};
		const parent = runtimeTaskSessionSummarySchema.parse({
			...baseSummary,
			taskId: "main",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "antigravity",
				nativeSessionId: "11111111-2222-4333-8444-555555555555",
				transcriptPath: parentTranscriptPath,
				observedAt: createdAtMs,
			},
		});
		const source = runtimeTaskSessionSummarySchema.parse({
			...baseSummary,
			taskId: "peer-agy",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "antigravity",
				nativeSessionId: "22222222-3333-4444-8555-666666666666",
				transcriptPath: sideTranscriptPath,
				observedAt: createdAtMs,
			},
			taskConversationSessionMetadata: {
				workspaceTaskId: "main",
				taskConversationSessionRole: "task_collaborator",
				taskConversationSessionContextSource: "forked_from_main_current_turn",
				parentTaskConversationSessionId: "main",
				mainSessionOriginTurnNumber: 1,
				mainSessionOriginUserMessagePreview: "主会话前置需求",
				latestUserMessagePreview: "同秒内发出的侧会话首条消息",
				sideSessionCreatedAt: createdAtMs,
				sideSessionOriginMainNativeSessionId: "11111111-2222-4333-8444-555555555555",
				sideSessionOriginMainAgentId: "antigravity",
				sideSessionOriginMainTranscriptPath: parentTranscriptPath,
			},
		});
		const context = await captureIndependentTaskSourceContext({ source, parent, artifactDirectory });
		expect(context.before.map((message) => message.text)).toEqual(["主会话前置需求"]);
		expect(context.after.map((message) => message.text)).toEqual(["同秒内发出的侧会话首条消息"]);
		expect(context.warnings).toEqual([]);
	});

	it("Antigravity 同秒边界同时排除分叉前继承消息重复进入 after 与分叉后同秒父消息泄漏进 before", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const artifactDirectory = join(fixture.fixtureRootDirectoryPath, "captured-agy-same-second");
		mkdirSync(artifactDirectory);
		const parentTranscriptPath = join(fixture.fixtureRootDirectoryPath, "agy-parent-same-sec.jsonl");
		const sideTranscriptPath = join(fixture.fixtureRootDirectoryPath, "agy-side-same-sec.jsonl");
		const createdAtMs = Date.parse("2026-01-01T00:00:01.450Z");
		const earlierMain = {
			step_index: 1,
			source: "USER_EXPLICIT",
			type: "USER_INPUT",
			created_at: "2026-01-01T00:00:00.000Z",
			content: "<USER_REQUEST>\n早一秒的主会话消息\n</USER_REQUEST>",
		};
		const sameSecondInheritedMain = {
			step_index: 2,
			source: "USER_EXPLICIT",
			type: "USER_INPUT",
			created_at: "2026-01-01T00:00:01.000Z",
			content: "<USER_REQUEST>\n同秒分叉前的主会话继承消息\n</USER_REQUEST>",
		};
		const sameSecondPostForkMain = {
			step_index: 3,
			source: "USER_EXPLICIT",
			type: "USER_INPUT",
			created_at: "2026-01-01T00:00:01.000Z",
			content: "<USER_REQUEST>\n同秒分叉后的主会话新消息\n</USER_REQUEST>",
		};
		const sameSecondSideFirst = {
			step_index: 3,
			source: "USER_EXPLICIT",
			type: "USER_INPUT",
			created_at: "2026-01-01T00:00:01.000Z",
			content: "<USER_REQUEST>\n同秒侧会话自身新消息\n</USER_REQUEST>",
		};
		writeFileSync(
			parentTranscriptPath,
			`${[earlierMain, sameSecondInheritedMain, sameSecondPostForkMain].map((r) => JSON.stringify(r)).join("\n")}\n`,
			"utf8",
		);
		writeFileSync(
			sideTranscriptPath,
			`${[earlierMain, sameSecondInheritedMain, sameSecondSideFirst].map((r) => JSON.stringify(r)).join("\n")}\n`,
			"utf8",
		);

		const baseSummary = {
			turnOwner: "user" as const,
			liveness: "live" as const,
			userTurnKind: "review" as const,
			agentId: "antigravity" as const,
			workspacePath: fixture.fixtureRootDirectoryPath,
			pid: null,
			startedAt: createdAtMs,
			updatedAt: createdAtMs + 500,
			lastOutputAt: null,
			reviewReason: null,
			exitCode: null,
		};
		const parent = runtimeTaskSessionSummarySchema.parse({
			...baseSummary,
			taskId: "main",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "antigravity",
				nativeSessionId: "11111111-2222-4333-8444-555555555555",
				transcriptPath: parentTranscriptPath,
				observedAt: createdAtMs,
			},
		});
		const source = runtimeTaskSessionSummarySchema.parse({
			...baseSummary,
			taskId: "peer-agy",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "antigravity",
				nativeSessionId: "22222222-3333-4444-8555-666666666666",
				transcriptPath: sideTranscriptPath,
				observedAt: createdAtMs,
			},
			taskConversationSessionMetadata: {
				workspaceTaskId: "main",
				taskConversationSessionRole: "task_collaborator",
				taskConversationSessionContextSource: "forked_from_main_current_turn",
				parentTaskConversationSessionId: "main",
				mainSessionOriginTurnNumber: 1,
				mainSessionOriginUserMessagePreview: "早一秒的主会话消息",
				latestUserMessagePreview: "同秒侧会话自身新消息",
				sideSessionCreatedAt: createdAtMs,
				sideSessionOriginMainNativeSessionId: "11111111-2222-4333-8444-555555555555",
				sideSessionOriginMainAgentId: "antigravity",
				sideSessionOriginMainTranscriptPath: parentTranscriptPath,
			},
		});
		const context = await captureIndependentTaskSourceContext({ source, parent, artifactDirectory });
		expect(context.before.map((message) => message.text)).toEqual([
			"早一秒的主会话消息",
			"同秒分叉前的主会话继承消息",
		]);
		expect(context.after.map((message) => message.text)).toEqual(["同秒侧会话自身新消息"]);
		expect(context.warnings).toEqual([]);

		// 侧会话尚无自身新消息时，不应把同秒继承的父消息算进 after，且应保留缺失告警
		const emptySideTranscriptPath = join(fixture.fixtureRootDirectoryPath, "agy-side-empty-after.jsonl");
		writeFileSync(
			emptySideTranscriptPath,
			`${[earlierMain, sameSecondInheritedMain].map((r) => JSON.stringify(r)).join("\n")}\n`,
			"utf8",
		);
		const emptyAfterContext = await captureIndependentTaskSourceContext({
			source: {
				...source,
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "antigravity",
					nativeSessionId: "22222222-3333-4444-8555-666666666666",
					transcriptPath: emptySideTranscriptPath,
					observedAt: createdAtMs,
				},
			},
			parent,
			artifactDirectory,
		});
		expect(emptyAfterContext.before.map((message) => message.text)).toEqual([
			"早一秒的主会话消息",
			"同秒分叉前的主会话继承消息",
		]);
		expect(emptyAfterContext.after).toEqual([]);
		expect(emptyAfterContext.warnings.join("\n")).toContain("未找到可证明属于侧会话起点之后的用户正文");
	});

	it("非 Antigravity 分叉侧会话在精确同毫秒边界 submittedAt === createdAt 的继承消息归入 before 而不双丢", async () => {
		const fixture = createSourceContextFixture();
		const exactBoundaryMs = 150;
		const writeCodexUser = (path: string, items: Array<{ text: string; timestamp: number }>) =>
			writeFileSync(
				path,
				`${items
					.map((item) =>
						JSON.stringify({
							type: "response_item",
							timestamp: item.timestamp,
							payload: { type: "message", role: "user", content: [{ type: "input_text", text: item.text }] },
						}),
					)
					.join("\n")}\n`,
				"utf8",
			);
		writeCodexUser(fixture.parentIdentity.transcriptPath, [
			{ text: "更早主消息", timestamp: 50 },
			{ text: "同毫秒继承主消息", timestamp: exactBoundaryMs },
		]);
		writeCodexUser(fixture.source.agentNativeConversationSessionIdentity.transcriptPath, [
			{ text: "更早主消息", timestamp: 50 },
			{ text: "同毫秒继承主消息", timestamp: exactBoundaryMs },
			{ text: "侧会话新消息", timestamp: 200 },
		]);
		const context = await captureIndependentTaskSourceContext({
			...fixture,
			source: {
				...fixture.source,
				taskConversationSessionMetadata: {
					...fixture.source.taskConversationSessionMetadata,
					taskConversationSessionContextSource: "forked_from_main_current_turn" as const,
					sideSessionCreatedAt: exactBoundaryMs,
				},
			},
		});
		expect(context.before.map((message) => message.text)).toEqual(["更早主消息", "同毫秒继承主消息"]);
		expect(context.after.map((message) => message.text)).toEqual(["侧会话新消息"]);
		expect(context.warnings).toEqual([]);
	});

	it("0 轮复刻的 Antigravity 侧会话无 transcript_full.jsonl 但有 .db 时，捕获父会话前段且快照校验正确", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const artifactDirectory = join(fixture.fixtureRootDirectoryPath, "captured-agy-context");
		mkdirSync(artifactDirectory, { recursive: true });
		const agyRoot = join(fixture.isolatedHomeDirectoryPath, ".gemini", "antigravity-cli");
		const parentNativeId = "11111111-1111-4111-8111-111111111111";
		const sideNativeId = "22222222-2222-4222-8222-222222222222";
		const parentTranscriptPath = join(
			agyRoot,
			"brain",
			parentNativeId,
			".system_generated",
			"logs",
			"transcript_full.jsonl",
		);
		const sideTranscriptPath = join(
			agyRoot,
			"brain",
			sideNativeId,
			".system_generated",
			"logs",
			"transcript_full.jsonl",
		);
		const sideDbPath = join(agyRoot, "conversations", `${sideNativeId}.db`);
		mkdirSync(join(agyRoot, "brain", parentNativeId, ".system_generated", "logs"), { recursive: true });
		mkdirSync(join(agyRoot, "conversations"), { recursive: true });
		writeFileSync(sideDbPath, "sqlite-placeholder");
		writeFileSync(
			parentTranscriptPath,
			`${[
				{
					step_index: 0,
					source: "USER_EXPLICIT",
					type: "USER_INPUT",
					status: "DONE",
					created_at: "2026-01-01T00:00:05.000Z",
					content: "<USER_REQUEST>\n主会话任务需求\n</USER_REQUEST>",
				},
				{
					step_index: 1,
					source: "MODEL",
					type: "PLANNER_RESPONSE",
					status: "DONE",
					created_at: "2026-01-01T00:00:06.000Z",
					content: "主会话分析结论",
				},
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		const sideCreatedAt = Date.parse("2026-01-01T00:00:10.500Z");
		const parentSummary = runtimeTaskSessionSummarySchema.parse({
			taskId: "main-agy",
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "review",
			agentId: "antigravity",
			workspacePath: fixture.fixtureRootDirectoryPath,
			pid: null,
			startedAt: Date.parse("2026-01-01T00:00:01.000Z"),
			updatedAt: sideCreatedAt,
			lastOutputAt: null,
			reviewReason: null,
			exitCode: null,
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "antigravity",
				nativeSessionId: parentNativeId,
				transcriptPath: parentTranscriptPath,
				observedAt: sideCreatedAt,
			},
		});
		const sideSummary = {
			...parentSummary,
			taskId: "peer-agy",
			startedAt: sideCreatedAt,
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "antigravity" as const,
				nativeSessionId: sideNativeId,
				transcriptPath: sideTranscriptPath,
				observedAt: sideCreatedAt,
			},
			taskConversationSessionMetadata: {
				workspaceTaskId: "main-agy",
				sideSessionCreatedAt: sideCreatedAt,
				sideSessionOriginMainNativeSessionId: parentNativeId,
				sideSessionOriginMainAgentId: "antigravity" as const,
				sideSessionOriginMainTranscriptPath: parentTranscriptPath,
				taskConversationSessionRole: "task_collaborator" as const,
				taskConversationSessionContextSource: "forked_from_main_current_turn" as const,
				parentTaskConversationSessionId: "main-agy",
				mainSessionOriginTurnNumber: null,
				mainSessionOriginUserMessagePreview: null,
				latestUserMessagePreview: null,
			},
		};

		const context = await captureIndependentTaskSourceContext({
			source: sideSummary,
			parent: parentSummary,
			artifactDirectory,
		});
		expect(context.before.map((message) => [message.role, message.text])).toEqual([
			["user", "主会话任务需求"],
			["assistant", "主会话分析结论"],
		]);
		expect(context.after).toEqual([]);
		expect(context.warnings).toEqual(["来源侧会话尚未发送新消息，已保留分叉前的上游历史。"]);
		expect(await independentTaskSourceTranscriptStillMatchesSnapshot(sideSummary, artifactDirectory)).toBe(true);

		// 期间若产生了新对话转录，快照一致校验必须立刻返回 false。
		mkdirSync(join(agyRoot, "brain", sideNativeId, ".system_generated", "logs"), { recursive: true });
		writeFileSync(sideTranscriptPath, '{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT"}\n');
		expect(await independentTaskSourceTranscriptStillMatchesSnapshot(sideSummary, artifactDirectory)).toBe(false);
	});

	it("Antigravity 分叉同一秒的上游消息只归属 before 不重复进入 after，同秒新增侧会话输入仍保留在 after", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const artifactDirectory = join(fixture.fixtureRootDirectoryPath, "captured-agy-boundary-second");
		mkdirSync(artifactDirectory, { recursive: true });
		const agyRoot = join(fixture.isolatedHomeDirectoryPath, ".gemini", "antigravity-cli");
		const parentNativeId = "33333333-3333-4333-8333-333333333333";
		const sideNativeId = "44444444-4444-4444-8444-444444444444";
		const parentTranscriptPath = join(
			agyRoot,
			"brain",
			parentNativeId,
			".system_generated",
			"logs",
			"transcript_full.jsonl",
		);
		const sideTranscriptPath = join(
			agyRoot,
			"brain",
			sideNativeId,
			".system_generated",
			"logs",
			"transcript_full.jsonl",
		);
		mkdirSync(join(agyRoot, "brain", parentNativeId, ".system_generated", "logs"), { recursive: true });
		mkdirSync(join(agyRoot, "brain", sideNativeId, ".system_generated", "logs"), { recursive: true });
		const sameSecondParentRecord = {
			step_index: 0,
			source: "USER_EXPLICIT",
			type: "USER_INPUT",
			status: "DONE",
			created_at: "2026-01-01T00:00:10.000Z",
			content: "<USER_REQUEST>\n同秒上游指令\n</USER_REQUEST>",
		};
		const sameSecondSideRecord = {
			step_index: 1,
			source: "USER_EXPLICIT",
			type: "USER_INPUT",
			status: "DONE",
			created_at: "2026-01-01T00:00:10.000Z",
			content: "<USER_REQUEST>\n同秒侧会话新输入\n</USER_REQUEST>",
		};
		writeFileSync(parentTranscriptPath, `${JSON.stringify(sameSecondParentRecord)}\n`);
		writeFileSync(
			sideTranscriptPath,
			`${[sameSecondParentRecord, sameSecondSideRecord].map((record) => JSON.stringify(record)).join("\n")}\n`,
		);
		const sideCreatedAt = Date.parse("2026-01-01T00:00:10.500Z");
		const parentSummary = runtimeTaskSessionSummarySchema.parse({
			taskId: "main-agy-boundary",
			turnOwner: "user",
			liveness: "live",
			userTurnKind: "review",
			agentId: "antigravity",
			workspacePath: fixture.fixtureRootDirectoryPath,
			pid: null,
			startedAt: Date.parse("2026-01-01T00:00:01.000Z"),
			updatedAt: sideCreatedAt,
			lastOutputAt: null,
			reviewReason: null,
			exitCode: null,
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "antigravity",
				nativeSessionId: parentNativeId,
				transcriptPath: parentTranscriptPath,
				observedAt: sideCreatedAt,
			},
		});
		const sideSummary = {
			...parentSummary,
			taskId: "peer-agy-boundary",
			startedAt: sideCreatedAt,
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "antigravity" as const,
				nativeSessionId: sideNativeId,
				transcriptPath: sideTranscriptPath,
				observedAt: sideCreatedAt,
			},
			taskConversationSessionMetadata: {
				workspaceTaskId: "main-agy-boundary",
				sideSessionCreatedAt: sideCreatedAt,
				sideSessionOriginMainNativeSessionId: parentNativeId,
				sideSessionOriginMainAgentId: "antigravity" as const,
				sideSessionOriginMainTranscriptPath: parentTranscriptPath,
				taskConversationSessionRole: "task_collaborator" as const,
				taskConversationSessionContextSource: "forked_from_main_current_turn" as const,
				parentTaskConversationSessionId: "main-agy-boundary",
				mainSessionOriginTurnNumber: null,
				mainSessionOriginUserMessagePreview: null,
				latestUserMessagePreview: null,
			},
		};

		const context = await captureIndependentTaskSourceContext({
			source: sideSummary,
			parent: parentSummary,
			artifactDirectory,
		});
		expect(context.before.map((message) => message.text)).toEqual(["同秒上游指令"]);
		expect(context.after.map((message) => message.text)).toEqual(["同秒侧会话新输入"]);
	});
});
