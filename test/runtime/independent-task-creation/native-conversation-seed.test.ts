import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodeClaudeCodeProjectDirectoryName } from "agent-conversation-exploration-thread-graph/harness-claude-code";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runtimeTaskSessionSummarySchema } from "../../../src/core/api-contract";
import { freezeIndependentTaskConversationSeed } from "../../../src/independent-task-creation/native-conversation-seed";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { nodeScriptHeader } from "../../utilities/node-script-header";

const mocked = vi.hoisted(() => ({
	request: vi.fn(),
	forkAntigravity: vi.fn(),
}));
vi.mock("../../../src/codex-native-session-protocol/codex-app-server-request-connection", () => ({
	withCodexAppServerRequestConnection: async (
		_input: unknown,
		operation: (port: { request: typeof mocked.request }) => Promise<unknown>,
	) => operation({ request: mocked.request }),
}));
vi.mock("../../../src/terminal/antigravity-native-session-fork", () => ({
	forkAntigravityNativeConversationSession: (...args: unknown[]) => mocked.forkAntigravity(...args),
}));
afterEach(() => vi.unstubAllEnvs());

describe("固定独立任务的原生历史", () => {
	it("Claude SDK 只复制真实格式的转录，不启动模型，也不修改来源", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "claude-source" });
		const configDirectory = join(fixture.isolatedHomeDirectoryPath, ".claude");
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv("CLAUDE_CONFIG_DIR", configDirectory);
		const encodedProjectDirectory = encodeClaudeCodeProjectDirectoryName(repo.repositoryPath);
		const projectDirectory = join(
			configDirectory,
			"projects",
			encodedProjectDirectory.length > 200
				? `${encodedProjectDirectory.slice(0, 200)}-fixture`
				: encodedProjectDirectory,
		);
		mkdirSync(projectDirectory, { recursive: true });
		const nativeSessionId = randomUUID();
		const userId = randomUUID();
		const transcriptPath = join(projectDirectory, `${nativeSessionId}.jsonl`);
		const text = `${[
			{
				type: "user",
				uuid: userId,
				parentUuid: null,
				sessionId: nativeSessionId,
				timestamp: "2026-01-01T00:00:00Z",
				cwd: repo.repositoryPath,
				message: { role: "user", content: "保留全部来源需求" },
			},
			{
				type: "assistant",
				uuid: randomUUID(),
				parentUuid: userId,
				sessionId: nativeSessionId,
				timestamp: "2026-01-01T00:00:01Z",
				cwd: repo.repositoryPath,
				message: { role: "assistant", content: [{ type: "text", text: "来源回答" }], stop_reason: "end_turn" },
			},
		]
			.map((record) => JSON.stringify(record))
			.join("\n")}\n`;
		writeFileSync(transcriptPath, text);
		const summary = runtimeTaskSessionSummarySchema.parse({
			taskId: "peer",
			state: "idle",
			agentId: "claude",
			workspacePath: repo.repositoryPath,
			pid: null,
			startedAt: 1,
			updatedAt: 1,
			lastOutputAt: null,
			reviewReason: null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "claude",
				nativeSessionId,
				transcriptPath,
				observedAt: 1,
			},
		});
		const result = await freezeIndependentTaskConversationSeed(summary);
		expect(result.seed?.sourceSessionId).not.toBe(nativeSessionId);
		expect(result.unavailableReason).toBeNull();
		expect(existsSync(join(projectDirectory, `${result.seed?.sourceSessionId}.jsonl`))).toBe(true);
		expect(readFileSync(transcriptPath, "utf8")).toBe(text);
		expect(readFileSync(join(projectDirectory, `${result.seed?.sourceSessionId}.jsonl`), "utf8")).toContain(
			"保留全部来源需求",
		);
	});
	it("从完整回合边界 fork 新身份，不 resume 或启动模型回合", async () => {
		mocked.request.mockImplementation(async (method: string) =>
			method === "thread/fork"
				? { thread: { id: "immutable-seed", path: "/seed.jsonl" } }
				: { data: [{ id: "finished-turn", status: "completed", items: [] }], nextCursor: null },
		);
		const summary = runtimeTaskSessionSummarySchema.parse({
			taskId: "peer",
			state: "idle",
			agentId: "codex",
			workspacePath: "/source",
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
				nativeSessionId: "original",
				transcriptPath: "/original.jsonl",
				observedAt: 1,
			},
		});
		const result = await freezeIndependentTaskConversationSeed(summary);
		expect(result.seed?.sourceSessionId).toBe("immutable-seed");
		expect(result.seed?.sourceSessionReuseMode).toBe("fork_existing_session");
		expect(mocked.request).toHaveBeenCalledWith("thread/fork", {
			threadId: "original",
			lastTurnId: "finished-turn",
			cwd: "/source",
			excludeTurns: true,
		});
		expect(mocked.request.mock.calls.some(([method]) => ["turn/start", "thread/resume"].includes(method))).toBe(
			false,
		);
		mocked.request.mockClear();
		expect(
			(await freezeIndependentTaskConversationSeed({ ...summary, agentId: "claude" })).unavailableReason,
		).toContain("不一致");
		expect(mocked.request).not.toHaveBeenCalled();
		mocked.request.mockResolvedValue({
			data: [{ id: "running", status: "inProgress", items: [] }],
			nextCursor: null,
		});
		expect((await freezeIndependentTaskConversationSeed(summary)).seed).toBeNull();
		expect(mocked.request.mock.calls.some(([method]) => method === "thread/fork")).toBe(false);
	});

	it("Antigravity 经短期 ACP session/fork 冻结不可变种子，不发起模型回合，也不改写来源数据库", async () => {
		const { forkAntigravityNativeConversationSession: actualForkAntigravity } = await vi.importActual<
			typeof import("../../../src/terminal/antigravity-native-session-fork")
		>("../../../src/terminal/antigravity-native-session-fork");
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "agy-source" });
		const home = fixture.isolatedHomeDirectoryPath;
		const sourceSessionId = randomUUID();
		const childSessionId = randomUUID();
		const convDir = join(home, ".gemini", "antigravity-cli", "conversations");
		const transcriptDir = join(
			home,
			".gemini",
			"antigravity-cli",
			"brain",
			sourceSessionId,
			".system_generated",
			"logs",
		);
		mkdirSync(convDir, { recursive: true });
		mkdirSync(transcriptDir, { recursive: true });
		const sourceDbPath = join(convDir, `${sourceSessionId}.db`);
		writeFileSync(sourceDbPath, "antigravity-source-db", "utf8");
		const transcriptPath = join(transcriptDir, "transcript_full.jsonl");
		writeFileSync(transcriptPath, "", "utf8");

		const rpcMethodsPath = join(home, "agy-seed-methods.json");
		writeFileSync(rpcMethodsPath, "[]", "utf8");
		const fakeAgyPath = join(home, "fake-agy-seed");
		writeFileSync(
			fakeAgyPath,
			`${nodeScriptHeader()}
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const methodsPath = ${JSON.stringify(rpcMethodsPath)};
const convDir = ${JSON.stringify(convDir)};
const childId = ${JSON.stringify(childSessionId)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (payload) => process.stdout.write(JSON.stringify(payload) + "\\n");
rl.on("line", (line) => {
	if (!line.trim()) return;
	const req = JSON.parse(line);
	const methods = JSON.parse(fs.readFileSync(methodsPath, "utf8"));
	methods.push({ method: req.method, params: req.params });
	fs.writeFileSync(methodsPath, JSON.stringify(methods), "utf8");
	if (req.method === "initialize") {
		send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {}, close: {} } } } });
	} else if (req.method === "session/fork") {
		fs.writeFileSync(path.join(convDir, childId + ".db"), "antigravity-seed-db", "utf8");
		send({ jsonrpc: "2.0", id: req.id, result: { sessionId: childId } });
	} else if (req.method === "session/close") {
		send({ jsonrpc: "2.0", id: req.id, result: {} });
	}
});
rl.on("close", () => process.exit(0));
`,
			"utf8",
		);
		chmodSync(fakeAgyPath, 0o755);

		const summary = runtimeTaskSessionSummarySchema.parse({
			taskId: "peer-agy",
			state: "idle",
			agentId: "antigravity",
			workspacePath: repo.repositoryPath,
			pid: null,
			startedAt: 1,
			updatedAt: 1,
			lastOutputAt: null,
			reviewReason: null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "antigravity",
				nativeSessionId: sourceSessionId,
				transcriptPath,
				observedAt: 1,
			},
		});

		const result = await freezeIndependentTaskConversationSeed(summary, {
			antigravityBinary: fakeAgyPath,
			forkAntigravitySession: actualForkAntigravity,
		});
		expect(result.unavailableReason).toBeNull();
		expect(result.seed).toEqual({
			sourceAgentId: "antigravity",
			sourceSessionId: childSessionId,
			sourceSessionReuseMode: "fork_existing_session",
			sourceSessionWorkingDirectoryPath: repo.repositoryPath,
		});
		expect(existsSync(join(convDir, `${childSessionId}.db`))).toBe(true);
		expect(readFileSync(sourceDbPath, "utf8")).toBe("antigravity-source-db");
		const methods = JSON.parse(readFileSync(rpcMethodsPath, "utf8")) as Array<{
			method: string;
			params?: Record<string, unknown>;
		}>;
		expect(methods.map((entry) => entry.method)).toEqual(["initialize", "session/fork", "session/close"]);
		expect(methods[1]?.params).toMatchObject({ sessionId: sourceSessionId, cwd: repo.repositoryPath });
	});

	it("Antigravity 经原生 ACP session/fork 冻结不可变种子，失败时透传原因", async () => {
		const sourceNativeId = "11111111-1111-4111-8111-111111111111";
		const forkedSeedId = "22222222-2222-4222-8222-222222222222";
		const fakeHome = "/tmp/isolated-agy-home";
		const transcriptPath = `${fakeHome}/.gemini/antigravity-cli/brain/${sourceNativeId}/.system_generated/logs/transcript_full.jsonl`;
		mocked.forkAntigravity.mockResolvedValueOnce({
			childNativeSessionId: forkedSeedId,
			childTranscriptPath: `${fakeHome}/.gemini/antigravity-cli/brain/${forkedSeedId}/.system_generated/logs/transcript_full.jsonl`,
		});
		const summary = runtimeTaskSessionSummarySchema.parse({
			taskId: "peer-agy",
			state: "idle",
			agentId: "antigravity",
			workspacePath: "/source-agy",
			pid: null,
			startedAt: 1,
			updatedAt: 1,
			lastOutputAt: null,
			reviewReason: null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "antigravity",
				nativeSessionId: sourceNativeId,
				transcriptPath,
				observedAt: 1,
			},
		});
		const frozen = await freezeIndependentTaskConversationSeed(summary);
		expect(frozen).toEqual({
			seed: {
				sourceAgentId: "antigravity",
				sourceSessionId: forkedSeedId,
				sourceSessionReuseMode: "fork_existing_session",
				sourceSessionWorkingDirectoryPath: "/source-agy",
			},
			unavailableReason: null,
		});
		expect(mocked.forkAntigravity).toHaveBeenCalledWith({
			sourceNativeSessionId: sourceNativeId,
			cwd: "/source-agy",
			homeDirectoryPath: fakeHome,
		});

		mocked.forkAntigravity.mockRejectedValueOnce(new Error("agy acp session/fork 失败"));
		const failed = await freezeIndependentTaskConversationSeed(summary);
		expect(failed).toEqual({
			seed: null,
			unavailableReason: "agy acp session/fork 失败",
		});
	});
});
