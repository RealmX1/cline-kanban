// 每个工具 hook 都会再次确认原生身份。身份、启动代际与会话状态都没变时，一分钟内不再为它重写整份会话快照。
// 这里串起真实 hook 入口、真实 TerminalSessionManager 与真实落盘，只替换 PTY 与启动适配器：
//   1) 只有观测值变化时，盘上最多滞后一分钟；
//   2) 换身份、换代后的首次确认、会话状态变化，都在应答 hook 之前落盘；
//   3) 只凭盘上记录重启，仍拒绝更早的旧身份，包括换身份之后才捕获的。
import { mkdirSync } from "node:fs";
import { chmod, stat } from "node:fs/promises";
import type * as NodeOsModule from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 文件锁目录按系统账号定位，不随 HOME 改变；这里让它也落进隔离目录。
vi.mock("node:os", async (importOriginal) => {
	const original = await importOriginal<typeof NodeOsModule>();
	return { ...original, userInfo: () => ({ ...original.userInfo(), homedir: original.homedir() }) };
});

const prepareAgentLaunchMock = vi.hoisted(() => vi.fn());
const ptySessionSpawnMock = vi.hoisted(() => vi.fn());

vi.mock("../../src/terminal/agent-session-adapters.js", () => ({
	BRACKETED_PASTE_TRAILING_SUBMIT_CARRIAGE_RETURN: "\r",
	prepareAgentLaunch: prepareAgentLaunchMock,
	toBracketedPasteFramingWithoutTrailingSubmit: (text: string) => `SUBMIT[${text}]`,
}));

vi.mock("../../src/terminal/pty-session.js", () => ({ PtySession: { spawn: ptySessionSpawnMock } }));

import type { RuntimeHookIngestRequest, RuntimeTaskSessionSummary } from "../../src/core/api-contract";
import {
	getPersistedWorkspaceSessionsFilePathById,
	loadPersistedWorkspaceSessionsById,
	loadWorkspaceContext,
	mutateWorkspaceState,
} from "../../src/state/workspace-state";
import { TerminalSessionManager } from "../../src/terminal/session-manager";
import { createHooksApi } from "../../src/trpc/hooks-api";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { confirmTestNativeUserInputAcceptance } from "../utilities/confirm-test-native-user-input-acceptance";
import { TASK_MUTATION_INTENT_FOR_TEST_FIXTURE } from "../utilities/task-mutation-intent-for-test-fixture";

const TASK_ID = "a36a1";
const NATIVE_SESSION_A = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const NATIVE_SESSION_B = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

let fixture: ReturnType<typeof createIsolatedGitTestWorkspaceFixture>;
let repositoryPath: string;
let workspaceId: string;
let manager: TerminalSessionManager;
let api: ReturnType<typeof createHooksApi>;
let usedContextTokens = 100_000;
let repositorySequence = 0;

function createApi(sessionManager: TerminalSessionManager) {
	return createHooksApi({
		getWorkspacePathById: () => repositoryPath,
		ensureTerminalManagerForWorkspace: async () => sessionManager,
		broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
		broadcastTaskReadyForReview: vi.fn(),
		captureTaskTurnCheckpoint: vi.fn(async () => ({
			turn: 1,
			ref: `refs/kanban/checkpoints/${TASK_ID}/turn/1`,
			commit: "1111111",
			createdAt: 1,
		})),
		consumeHarnessGeneratedPromptsDeferredDuringAgentSessionRestoration: vi.fn(async () => []),
	});
}

async function launchAgentProcess(): Promise<void> {
	await manager.startTaskSession({
		taskId: TASK_ID,
		agentId: "claude",
		binary: "claude",
		args: [],
		cwd: repositoryPath,
		prompt: "验证同一身份的连续确认。",
	});
}

function advanceClock(milliseconds: number): void {
	vi.setSystemTime(Date.now() + milliseconds);
}

interface ReportedIdentity {
	nativeSessionId?: string;
	transcriptPath?: string | null;
}

// hooks CLI 用自己的当前时刻作为身份的 observedAt。
async function ingestHook(
	event: RuntimeHookIngestRequest["event"],
	hookEventName: string,
	overrides: ReportedIdentity & { observedAt?: number; submittedPromptText?: string; expectedOk?: boolean } = {},
	hooksApi = api,
): Promise<void> {
	const {
		nativeSessionId = NATIVE_SESSION_A,
		transcriptPath = null,
		observedAt = Date.now(),
		submittedPromptText,
		expectedOk = true,
	} = overrides;
	expect(
		await hooksApi.ingest({
			workspaceId,
			taskId: TASK_ID,
			event,
			metadata: { source: "claude", hookEventName, toolName: "Bash" },
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "claude",
				nativeSessionId,
				transcriptPath,
				observedAt,
			},
			...(submittedPromptText === undefined ? {} : { submittedPromptText }),
		}),
	).toMatchObject({ ok: expectedOk });
}

// Claude 每次工具调用触发两次：执行前是 activity，执行后是 to_in_progress。
// 看板随后从转录读到新的模型回复，更新主会话的上下文用量。
async function ingestToolHook(index: number, overrides: ReportedIdentity = {}): Promise<void> {
	if (index % 2 === 0) await ingestHook("activity", "PreToolUse", overrides);
	else await ingestHook("to_in_progress", "PostToolUse", overrides);
	usedContextTokens += 500;
	manager.recordContextUsage(
		TASK_ID,
		readSessionInMemory().runtimeSessionIncarnationId ?? null,
		overrides.nativeSessionId ?? NATIVE_SESSION_A,
		{
			usedTokens: usedContextTokens,
			windowTokens: null,
			observedAtMs: Date.now(),
			source: "last_input",
			recovery: "lossy",
		},
	);
	expect(readSessionInMemory().contextUsage?.usedTokens).toBe(usedContextTokens);
}

// 只确认身份、不引起任何状态转换的 hook：应答之后，盘上与内存应当一致（观测值除外）。
async function confirmIdentityOnly(): Promise<void> {
	await ingestHook("agent_conversation_session_identity_observed", "SessionStart");
}

// 模拟别的写入（浏览器保存、启动收尾等）把内存里的会话整份写盘。
async function persistSessionInMemoryByAnotherWriter(): Promise<void> {
	await mutateWorkspaceState(repositoryPath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
		board: state.board,
		sessions: { ...state.sessions, [TASK_ID]: readSessionInMemory() },
		value: null,
	}));
}

async function relaunchAgentProcess(): Promise<void> {
	manager.stopTaskSession(TASK_ID);
	await launchAgentProcess();
}

// 子代理的启停 hook 不携带主会话身份，本身不落盘。
async function ingestSubagentLifecycleHook(hookEventName: "SubagentStart" | "SubagentStop"): Promise<void> {
	expect(
		await api.ingest({
			workspaceId,
			taskId: TASK_ID,
			event: "activity",
			metadata: { source: "claude", hookEventName },
		}),
	).toMatchObject({ ok: true });
}

async function readPersistedSession(): Promise<RuntimeTaskSessionSummary> {
	return (await loadPersistedWorkspaceSessionsById(workspaceId))[TASK_ID];
}

function readSessionInMemory(): RuntimeTaskSessionSummary {
	const summary = manager.getSummary(TASK_ID);
	if (!summary) throw new Error("会话应当仍在内存中。");
	return summary;
}

// 快照文件每次都是整份原子替换，inode 或修改时刻变化即为一次替换。
async function readSessionsFileVersion(): Promise<string> {
	const stats = await stat(getPersistedWorkspaceSessionsFilePathById(workspaceId), { bigint: true });
	return `${stats.ino}:${stats.mtimeNs}`;
}

async function countSessionsFileReplacements(
	hookCount: number,
	ingest: (index: number) => Promise<void>,
): Promise<number> {
	let replacements = 0;
	let version = await readSessionsFileVersion();
	for (let index = 0; index < hookCount; index++) {
		await ingest(index);
		const current = await readSessionsFileVersion();
		if (current !== version) replacements++;
		version = current;
	}
	return replacements;
}

beforeEach(async () => {
	// 只接管 Date：文件锁与会话管理器仍用真实计时器。
	vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
	fixture = createIsolatedGitTestWorkspaceFixture();
	vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
	vi.stubEnv("USERPROFILE", fixture.isolatedHomeDirectoryPath);
	// 工作区 ID 取自目录名；每例用不同的目录，进程内的确认记录才不会带到下一例。
	repositoryPath = join(
		fixture.ownedIntegrationProjectsDirectoryPath,
		`identity-write-interval-${++repositorySequence}`,
	);
	mkdirSync(repositoryPath, { recursive: true });
	fixture.createNonBareRepositoryAtOwnedPath({ repositoryPath, initialBranchName: "main" });
	workspaceId = (await loadWorkspaceContext(repositoryPath)).workspaceId;
	await mutateWorkspaceState(repositoryPath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
		board: {
			...state.board,
			columns: state.board.columns.map((column) =>
				column.id === "in_progress"
					? {
							...column,
							cards: [
								{
									id: TASK_ID,
									title: "身份确认",
									prompt: "身份确认",
									startInPlanMode: false,
									baseRef: "main",
									createdAt: Date.now(),
									updatedAt: Date.now(),
								},
							],
						}
					: column,
			),
		},
		value: null,
	}));
	prepareAgentLaunchMock.mockReset();
	prepareAgentLaunchMock.mockImplementation(async (input: { args: string[]; binary?: string }) => ({
		binary: input.binary,
		args: [...input.args],
		env: {},
	}));
	ptySessionSpawnMock.mockReset();
	ptySessionSpawnMock.mockImplementation((request: { onExit?: (event: { exitCode: number | null }) => void }) => {
		let exited = false;
		return {
			pid: 4321,
			write: vi.fn(),
			resize: vi.fn(),
			pause: vi.fn(),
			resume: vi.fn(),
			stop: vi.fn(() => {
				if (exited) return;
				exited = true;
				request.onExit?.({ exitCode: 0 });
			}),
			hasExited: () => exited,
			wasInterrupted: vi.fn(() => false),
		};
	});
	manager = new TerminalSessionManager();
	api = createApi(manager);
	await launchAgentProcess();
	advanceClock(1_000);
});

afterEach(() => {
	manager?.markInterruptedAndStopAll();
	manager?.dispose();
	vi.unstubAllEnvs();
	vi.useRealTimers();
	fixture.cleanup();
});

describe.sequential("同一身份短时间内的再次确认", () => {
	it("一分钟内连续 50 次工具 hook，sessions.json 只替换 1–2 次", async () => {
		const replacements = await countSessionsFileReplacements(50, async (index) => {
			advanceClock(1_000);
			await ingestToolHook(index);
		});
		expect(replacements).toBeGreaterThanOrEqual(1);
		expect(replacements).toBeLessThanOrEqual(2);
		// 不写盘只影响快照；内存水位照常推进，进程存活期间仍按最新时刻拒绝迟到身份。
		expect(readSessionInMemory().agentNativeConversationSessionIdentity?.observedAt).toBe(Date.now());
	});

	it("持续工作十分钟，盘上水位始终滞后不到一分钟", async () => {
		const replacements = await countSessionsFileReplacements(60, async (index) => {
			advanceClock(10_000);
			await ingestToolHook(index);
			const persistedAt = (await readPersistedSession()).agentNativeConversationSessionIdentity?.observedAt ?? 0;
			expect(Date.now() - persistedAt).toBeLessThan(60_000);
		});
		expect(replacements).toBeGreaterThanOrEqual(10);
		expect(replacements).toBeLessThanOrEqual(12);
	});

	it("同一次启动内换了原生身份，应答 hook 前就已落盘", async () => {
		await ingestToolHook(0);
		await ingestToolHook(1);
		advanceClock(1_000);
		await ingestToolHook(0, { nativeSessionId: NATIVE_SESSION_B });
		expect((await readPersistedSession()).agentNativeConversationSessionIdentity).toMatchObject({
			nativeSessionId: NATIVE_SESSION_B,
			observedAt: Date.now(),
		});
	});

	it.each([
		{ clock: "时钟正常", clockShiftBeforeRelaunch: 5_000 },
		{ clock: "时钟回拨", clockShiftBeforeRelaunch: -2_000 },
	])(
		"重新拉起后的首个 hook 立即落盘，即使新代际已连同上一代刚确认的身份写过盘（$clock）",
		async ({ clockShiftBeforeRelaunch }) => {
			await ingestToolHook(0);
			await ingestToolHook(1);
			const confirmedByPreviousProcessAt = Date.now();
			const previousIncarnationId = readSessionInMemory().runtimeSessionIncarnationId;

			advanceClock(clockShiftBeforeRelaunch);
			await relaunchAgentProcess();
			// 带启动元数据的会话在返回启动响应前先写一次盘：代际是新的，身份仍是上一代的确认。
			await persistSessionInMemoryByAnotherWriter();
			const persistedAtLaunch = await readPersistedSession();
			expect(persistedAtLaunch.runtimeSessionIncarnationId).not.toBe(previousIncarnationId);
			expect(persistedAtLaunch.agentNativeConversationSessionIdentity?.observedAt).toBe(
				confirmedByPreviousProcessAt,
			);

			advanceClock(3_000);
			await confirmIdentityOnly();
			const persisted = await readPersistedSession();
			expect(persisted.runtimeSessionIncarnationId).toBe(persistedAtLaunch.runtimeSessionIncarnationId);
			expect(persisted.agentNativeConversationSessionIdentity?.observedAt).toBe(Date.now());
			expect(persisted.agentNativeConversationSessionIdentity?.observedAt).toBeGreaterThan(persisted.startedAt ?? 0);
		},
	);

	it("交回用户、输入待确认、输入被接受并开始新回合，都由下一次确认立即落盘", async () => {
		const observationsAllowedToLag = {
			updatedAt: null,
			lastOutputAt: null,
			lastHookAt: null,
			latestHookActivity: null,
			activeBackgroundWork: null,
			lastEffectiveAgentConversationActivityObservation: null,
			lastAgentConversationPromptCacheReferenceObservation: null,
			contextUsage: null,
		};
		const confirmAndExpectPersistedStateToMatchMemory = async () => {
			advanceClock(1_000);
			await confirmIdentityOnly();
			expect({ ...(await readPersistedSession()), ...observationsAllowedToLag }).toEqual({
				...readSessionInMemory(),
				...observationsAllowedToLag,
				agentNativeConversationSessionIdentity: expect.objectContaining({ nativeSessionId: NATIVE_SESSION_A }),
			});
		};
		await ingestToolHook(0);
		await ingestToolHook(1);
		await confirmAndExpectPersistedStateToMatchMemory();
		const turnSequence = (await readPersistedSession()).agentResponseGenerationTurnSequence ?? 0;
		expect(await readPersistedSession()).toMatchObject({ turnOwner: "agent", liveness: "live" });
		const versionBeforeStateChanges = await readSessionsFileVersion();
		await confirmAndExpectPersistedStateToMatchMemory();
		expect(await readSessionsFileVersion()).toBe(versionBeforeStateChanges);

		await ingestHook("to_review", "Stop");
		await confirmAndExpectPersistedStateToMatchMemory();
		expect(await readPersistedSession()).toMatchObject({ turnOwner: "user", userTurnKind: "review" });

		await ingestHook("to_in_progress", "UserPromptSubmit", { submittedPromptText: "继续" });
		await confirmAndExpectPersistedStateToMatchMemory();
		expect((await readPersistedSession()).agentConversationPromptSubmissionAcceptance).toMatchObject({
			status: expect.not.stringMatching(/^accepted$/),
		});

		confirmTestNativeUserInputAcceptance({ manager, taskId: TASK_ID, promptText: "继续" });
		await confirmAndExpectPersistedStateToMatchMemory();
		expect(await readPersistedSession()).toMatchObject({
			turnOwner: "agent",
			agentResponseGenerationTurnSequence: turnSequence + 1,
			agentConversationPromptSubmissionAcceptance: { status: "accepted" },
		});
	});

	it("子代理启停后，下一次确认立即把子代理数落盘", async () => {
		const readPersistedSubagentCount = async () =>
			(await readPersistedSession()).activeBackgroundWork?.runningSubagentCount ?? 0;
		await ingestToolHook(0);
		await ingestToolHook(1);
		for (const [hookEventName, expectedCount] of [
			["SubagentStart", 1],
			["SubagentStop", 0],
		] as const) {
			await ingestSubagentLifecycleHook(hookEventName);
			advanceClock(1_000);
			await confirmIdentityOnly();
			expect(await readPersistedSubagentCount()).toBe(expectedCount);
		}
	});

	it("别的写入把盘上会话改旧后，下一次确认重新写回", async () => {
		await ingestToolHook(0);
		await ingestToolHook(1);
		advanceClock(1_000);
		await confirmIdentityOnly();
		const current = await readPersistedSession();
		await mutateWorkspaceState(repositoryPath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
			board: state.board,
			sessions: { ...state.sessions, [TASK_ID]: { ...current, agentResponseGenerationTurnSequence: 0 } },
			value: null,
		}));
		expect((await readPersistedSession()).agentResponseGenerationTurnSequence).toBe(0);

		advanceClock(1_000);
		await confirmIdentityOnly();
		const inMemory = readSessionInMemory().agentResponseGenerationTurnSequence;
		expect(inMemory).toBeGreaterThan(0);
		expect((await readPersistedSession()).agentResponseGenerationTurnSequence).toBe(inMemory);
	});

	it.each<{
		situation: string;
		currentIdentity?: ReportedIdentity;
		beforeConfirmations?: () => Promise<void>;
		confirmationsBeforeStaleCapture?: number;
	}>([
		{ situation: "旧身份在换身份之前捕获", confirmationsBeforeStaleCapture: 0 },
		{ situation: "旧身份在换身份之后捕获" },
		{ situation: "换的是同一会话的转录路径", currentIdentity: { transcriptPath: "/transcripts/moved.jsonl" } },
		{
			situation: "换身份后又重新拉起",
			beforeConfirmations: async () => {
				await ingestToolHook(0, { nativeSessionId: NATIVE_SESSION_B });
				await relaunchAgentProcess();
			},
		},
		{
			situation: "别的写入先把新身份带进盘里",
			beforeConfirmations: async () => {
				manager.applyAgentNativeConversationSessionIdentity(TASK_ID, {
					sourceAgentId: "claude",
					nativeSessionId: NATIVE_SESSION_B,
					transcriptPath: null,
					observedAt: Date.now(),
				});
				await persistSessionInMemoryByAnotherWriter();
			},
		},
		{
			situation: "换身份时写盘失败，过了一分钟才写成",
			beforeConfirmations: async () => {
				const workspaceDirectory = dirname(getPersistedWorkspaceSessionsFilePathById(workspaceId));
				await chmod(workspaceDirectory, 0o500);
				try {
					await ingestHook("activity", "PreToolUse", { nativeSessionId: NATIVE_SESSION_B, expectedOk: false });
				} finally {
					await chmod(workspaceDirectory, 0o700);
				}
				advanceClock(70_000);
			},
		},
	])(
		"强杀后只凭盘上记录重启，迟到的旧身份仍被拒绝：$situation",
		async ({
			currentIdentity = { nativeSessionId: NATIVE_SESSION_B },
			beforeConfirmations,
			confirmationsBeforeStaleCapture = 3,
		}) => {
			await ingestToolHook(0);
			let staleIdentityCapturedAt = Date.now();
			advanceClock(1_000);
			await beforeConfirmations?.();
			for (let index = 0; index < 6; index++) {
				advanceClock(1_000);
				await ingestToolHook(index, currentIdentity);
				if (index + 1 === confirmationsBeforeStaleCapture) staleIdentityCapturedAt = Date.now() + 500;
			}

			const restarted = new TerminalSessionManager();
			try {
				restarted.hydrateFromRecord(await loadPersistedWorkspaceSessionsById(workspaceId));
				await ingestHook(
					"agent_conversation_session_identity_observed",
					"SessionStart",
					{ nativeSessionId: NATIVE_SESSION_A, observedAt: staleIdentityCapturedAt },
					createApi(restarted),
				);
				expect(restarted.getSummary(TASK_ID)?.agentNativeConversationSessionIdentity).toMatchObject(
					currentIdentity,
				);
				expect((await readPersistedSession()).agentNativeConversationSessionIdentity).toMatchObject(
					currentIdentity,
				);
			} finally {
				restarted.dispose();
			}
		},
	);

	it("换身份满一分钟后，再次确认恢复为不再逐次写盘", async () => {
		await ingestToolHook(0);
		const confirmByIdentityB = async (index: number) => {
			advanceClock(2_000);
			await ingestToolHook(index, { nativeSessionId: NATIVE_SESSION_B });
		};
		expect(await countSessionsFileReplacements(30, confirmByIdentityB)).toBe(30);
		await confirmByIdentityB(30);
		expect(await countSessionsFileReplacements(25, confirmByIdentityB)).toBeLessThanOrEqual(2);
	});
});
