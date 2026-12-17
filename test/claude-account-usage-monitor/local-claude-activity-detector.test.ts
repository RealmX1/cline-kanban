import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	createLocalClaudeActivityDetector,
	isClaudeCodeCliCommandLine,
	type LocalClaudeProcessInspector,
	type WorkspaceTaskSessionSummaryEntry,
} from "../../src/claude-account-usage-monitor/local-claude-activity-detector";
import type { RuntimeTaskSessionSummary } from "../../src/core/api-contract";
import type { PosixProcessResourceTableRow } from "../../src/diagnostics/posix-process-table-with-resource-columns-reader";

function makeClaudeSummary(overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return {
		taskId: "task-1",
		agentId: "claude",
		state: "awaiting_review",
		turnOwner: "user",
		liveness: "live",
		userTurnKind: "review",
		workspacePath: "/tmp/work",
		pid: 1234,
		startedAt: 1_700_000_000_000,
		updatedAt: 1_700_000_000_000,
		lastOutputAt: 1_700_000_000_000,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		warningMessage: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		connectionRetry: null,
		lastEffectiveAgentConversationActivityObservation: null,
		...overrides,
	} as unknown as RuntimeTaskSessionSummary;
}

describe("isClaudeCodeCliCommandLine", () => {
	it("matches standalone claude CLI invocations and rejects Claude Desktop / unrelated tools", () => {
		expect(isClaudeCodeCliCommandLine("/Users/me/.local/bin/claude --resume abc")).toBe(true);
		expect(isClaudeCodeCliCommandLine("claude -p 'hello'")).toBe(true);
		expect(
			isClaudeCodeCliCommandLine("/usr/local/bin/node /opt/lib/node_modules/@anthropic-ai/claude-code/cli.js"),
		).toBe(true);
		expect(
			isClaudeCodeCliCommandLine(
				"/usr/local/bin/node --no-warnings /opt/lib/node_modules/@anthropic-ai/claude-code/cli.js",
			),
		).toBe(true);
		expect(isClaudeCodeCliCommandLine("/usr/bin/env FOO=1 claude --resume abc")).toBe(true);
		expect(isClaudeCodeCliCommandLine("/Applications/Claude.app/Contents/MacOS/Claude")).toBe(false);
		expect(
			isClaudeCodeCliCommandLine(
				"/Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper",
			),
		).toBe(false);
		expect(isClaudeCodeCliCommandLine("node /repo/dist/cli.js claude-usage-monitor status")).toBe(false);
	});
});

describe("createLocalClaudeActivityDetector", () => {
	const tempDirectories: string[] = [];

	afterEach(async () => {
		for (const dir of tempDirectories.splice(0)) {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("does NOT suppress alerts for idle Kanban claude sessions, but DOES attribute active agent turns and advancing observations", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "claude-activity-kanban-"));
		tempDirectories.push(tempDir);
		const nowMs = 1_700_000_600_000;
		let currentSummaries: WorkspaceTaskSessionSummaryEntry[] = [
			{
				workspaceId: "ws-1",
				summary: makeClaudeSummary({ turnOwner: "user", liveness: "live", userTurnKind: "review" }),
			},
		];
		const detector = createLocalClaudeActivityDetector({
			listKanbanSessionSummaries: () => currentSummaries,
			claudeProjectsDirectoryPath: tempDir,
			processInspector: {
				readProcessTable: async () => [],
				readCommandLinesForProcessIds: async () => new Map(),
			},
			now: () => nowMs,
		});

		const idleEvidence = await detector.collectLocalClaudeActivityEvidence({
			windowStartEpochMs: nowMs - 300_000,
			windowEndEpochMs: nowMs,
			graceWindowMs: 300_000,
			probePid: null,
		});
		expect(idleEvidence.hasLocalClaudeActivity).toBe(false);
		expect(idleEvidence.kanbanActiveClaudeSessions).toHaveLength(0);

		currentSummaries = [
			{
				workspaceId: "ws-1",
				summary: makeClaudeSummary({
					state: "running",
					turnOwner: "agent",
					liveness: "live",
					userTurnKind: null,
				}),
			},
		];
		const activeEvidence = await detector.collectLocalClaudeActivityEvidence({
			windowStartEpochMs: nowMs - 300_000,
			windowEndEpochMs: nowMs,
			graceWindowMs: 300_000,
			probePid: null,
		});
		expect(activeEvidence.hasLocalClaudeActivity).toBe(true);
		expect(activeEvidence.kanbanActiveClaudeSessions).toHaveLength(1);
		expect(activeEvidence.kanbanActiveClaudeSessions[0]?.reason).toBe("active_agent_turn");
	});

	it("首次观察的实时会话不倒签到旧缓存，窗口内的既有活动仍保留", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "claude-activity-cutoff-"));
		tempDirectories.push(tempDir);
		const readingTime = Date.parse("2026-12-13T16:01:00Z");
		const earlier = Date.parse("2026-12-13T15:58:00Z");
		const nowMs = Date.parse("2026-12-13T16:05:00Z");
		const live = makeClaudeSummary({ turnOwner: "agent", userTurnKind: null, startedAt: nowMs - 120_000 });
		const entries: WorkspaceTaskSessionSummaryEntry[] = [{ workspaceId: "ws-1", summary: live }];
		const detector = createLocalClaudeActivityDetector({
			listKanbanSessionSummaries: () => entries,
			claudeProjectsDirectoryPath: tempDir,
			processInspector: {
				readProcessTable: async () => [],
				readCommandLinesForProcessIds: async () => new Map(),
			},
			now: () => nowMs,
		});
		const window = {
			windowStartEpochMs: readingTime - 120_000,
			windowEndEpochMs: readingTime,
			graceWindowMs: 300_000,
			probePid: null,
		};
		const first = await detector.collectLocalClaudeActivityEvidence(window);
		expect(first.hasLocalClaudeActivity).toBe(false);
		expect(detector.getLastLocalClaudeActivityAtEpochMs(readingTime)).toBeNull();
		expect(detector.getLastLocalClaudeActivityAtEpochMs()).toBe(nowMs);

		entries.push({
			workspaceId: "ws-1",
			summary: makeClaudeSummary({
				taskId: "already-running",
				turnOwner: "agent",
				userTurnKind: null,
				lastEffectiveAgentConversationActivityObservation: {
					observedAtMs: earlier,
					evidenceKind: "agent_lifecycle_hook_event",
					activityKind: "agent_output",
				},
			}),
		});
		const historical = await detector.collectLocalClaudeActivityEvidence(window);
		expect(historical.kanbanActiveClaudeSessions).toMatchObject([
			{ taskId: "already-running", observedAtEpochMs: earlier, reason: "activity_observation_advanced" },
		]);
		expect(detector.getLastLocalClaudeActivityAtEpochMs(readingTime)).toBe(earlier);
		const current = await detector.collectLocalClaudeActivityEvidence({ ...window, windowEndEpochMs: nowMs });
		expect(current.kanbanActiveClaudeSessions).toHaveLength(2);
		expect(detector.getLastLocalClaudeActivityAtEpochMs(nowMs)).toBe(nowMs);
	});

	it.each([
		{ lag: 250, start: -1_000, expected: true },
		{ lag: 5_000, start: -1_000, expected: true },
		{ lag: 5_001, start: -1_000, expected: false },
		{ lag: 2_000, start: 1, expected: false },
	])(
		"首见实时会话与高 CPU 进程采用相同归因边界，延迟 $lag ms，启动偏移 $start ms",
		async ({ lag, start, expected }) => {
			const dir = await mkdtemp(join(tmpdir(), "claude-live-edge-"));
			tempDirectories.push(dir);
			const end = Date.parse("2026-12-13T16:01:00Z");
			const startedAt = end + start;
			const nowMs = end + lag;
			const summary = makeClaudeSummary({ turnOwner: "agent", userTurnKind: null, startedAt });
			const row: PosixProcessResourceTableRow = {
				processId: 901,
				parentProcessId: 1,
				processGroupId: 901,
				residentSetSizeKibibytes: 100_000,
				cumulativeCpuTimeSeconds: 2.5,
				processStartTimeText: new Date(startedAt).toISOString(),
				processStartedAtEpochMs: startedAt,
				processStateCode: "S",
			};
			const detector = createLocalClaudeActivityDetector({
				listKanbanSessionSummaries: () => [{ workspaceId: "ws", summary }],
				claudeProjectsDirectoryPath: dir,
				processInspector: {
					readProcessTable: async () => [row],
					readCommandLinesForProcessIds: async () => new Map([[901, "/usr/local/bin/claude"]]),
				},
				now: () => nowMs,
			});
			const evidence = await detector.collectLocalClaudeActivityEvidence({
				windowStartEpochMs: end - 120_000,
				windowEndEpochMs: end,
				graceWindowMs: 300_000,
				probePid: null,
			});
			expect(evidence.kanbanActiveClaudeSessions.map((item) => item.observedAtEpochMs)).toEqual(
				expected ? [end] : [],
			);
			expect(evidence.nonProbeActiveClaudeProcessCount).toBe(expected ? 1 : 0);
			expect(detector.getLastLocalClaudeActivityAtEpochMs(end)).toBe(expected ? end : null);
			expect(detector.getLastLocalClaudeActivityAtEpochMs()).toBe(nowMs);
		},
	);

	it.each([
		{ command: "claude", lag: 1_200, expectedOffset: 0 },
		{ command: "claude", lag: 10_000, expectedOffset: null },
		{ command: "claude -p hello", lag: 10_000, expectedOffset: -4_000 },
	])(
		"新周期首次刷新遇到 CPU 增量，$command 延迟 $lag ms 时保留准确的窗口时间",
		async ({ command, lag, expectedOffset }) => {
			const dir = await mkdtemp(join(tmpdir(), "claude-live-cpu-"));
			tempDirectories.push(dir);
			const end = Date.parse("2026-12-13T16:01:00Z");
			let nowMs = end - 1_000;
			let cpu = 0;
			const detectorOptions = {
				listKanbanSessionSummaries: () => [],
				claudeProjectsDirectoryPath: dir,
				processInspector: {
					readProcessTable: async () => [
						{
							processId: 901,
							parentProcessId: 1,
							processGroupId: 901,
							residentSetSizeKibibytes: 100_000,
							cumulativeCpuTimeSeconds: cpu,
							processStartTimeText: "Sun Dec 13 16:00:56 2026",
							processStartedAtEpochMs: end - 4_000,
							processStateCode: "S",
						},
					],
					readCommandLinesForProcessIds: async () => new Map([[901, `/usr/local/bin/${command}`]]),
				},
				now: () => nowMs,
			};
			const detector = createLocalClaudeActivityDetector(detectorOptions);
			const read = (windowEndEpochMs: number) =>
				detector.collectLocalClaudeActivityEvidence({
					windowStartEpochMs: end - 120_000,
					windowEndEpochMs,
					graceWindowMs: 300_000,
					probePid: null,
				});
			// 先用早于进程启动的旧读数建立 CPU 观察基线。
			expect((await read(end - 5_000)).hasLocalClaudeActivity).toBe(false);
			nowMs = end + lag;
			cpu = 2.5;
			const evidence = await read(end);
			expect(evidence.hasLocalClaudeActivity).toBe(expectedOffset !== null);
			expect(detector.getLastLocalClaudeActivityAtEpochMs(end)).toBe(
				expectedOffset === null ? null : end + expectedOffset,
			);
			expect(detector.getLastLocalClaudeActivityAtEpochMs()).toBe(nowMs);
			const peer = createLocalClaudeActivityDetector({ ...detectorOptions, baselineDetector: detector });
			await peer.collectLocalClaudeActivityEvidence({
				windowStartEpochMs: end - 120_000,
				windowEndEpochMs: end,
				graceWindowMs: 0,
				probePid: null,
			});
			expect(peer.getLastLocalClaudeActivityAtEpochMs(end)).toBe(
				expectedOffset === null ? null : end + expectedOffset,
			);
			// 下一轮应按原始 CPU 时间归因，不能把上一轮截断值写回真实活动记录。
			expect((await read(nowMs)).nonProbeActiveClaudeProcessCount).toBe(1);
			expect(detector.getLastLocalClaudeActivityAtEpochMs(nowMs)).toBe(nowMs);
		},
	);

	it("incrementally detects assistant token usage in project and subagent JSONL transcripts while ignoring metadata lines", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "claude-activity-jsonl-"));
		tempDirectories.push(tempDir);
		const projectDir = join(tempDir, "-Users-demo-project");
		const subagentDir = join(projectDir, "session-1", "subagents");
		await mkdir(subagentDir, { recursive: true });

		const nowMs = 1_700_001_000_000;
		const mainTranscript = join(projectDir, "session-1.jsonl");
		const subagentTranscript = join(subagentDir, "agent-sub1.jsonl");

		// Write only non-assistant metadata first: must NOT count as local inference activity.
		await writeFile(
			mainTranscript,
			`${JSON.stringify({ type: "system", timestamp: new Date(nowMs - 5_000).toISOString(), subtype: "init" })}\n`,
			"utf8",
		);
		await utimes(mainTranscript, new Date(nowMs - 5_000), new Date(nowMs - 5_000));

		const detector = createLocalClaudeActivityDetector({
			listKanbanSessionSummaries: () => [],
			claudeProjectsDirectoryPath: tempDir,
			processInspector: {
				readProcessTable: async () => [],
				readCommandLinesForProcessIds: async () => new Map(),
			},
			now: () => nowMs,
		});

		const metadataOnlyEvidence = await detector.collectLocalClaudeActivityEvidence({
			windowStartEpochMs: nowMs - 60_000,
			windowEndEpochMs: nowMs,
			graceWindowMs: 60_000,
			probePid: null,
		});
		expect(metadataOnlyEvidence.hasLocalClaudeActivity).toBe(false);

		// Now write an assistant usage record in a subagent JSONL file.
		const assistantTimestamp = new Date(nowMs + 10_000).toISOString();
		await writeFile(
			subagentTranscript,
			`${JSON.stringify({
				type: "assistant",
				timestamp: assistantTimestamp,
				message: { usage: { input_tokens: 120, output_tokens: 45, cache_read_input_tokens: 500 } },
			})}\n`,
			"utf8",
		);
		await utimes(subagentTranscript, new Date(nowMs + 10_000), new Date(nowMs + 10_000));

		const peer = createLocalClaudeActivityDetector({
			baselineDetector: detector,
			listKanbanSessionSummaries: () => [],
			claudeProjectsDirectoryPath: tempDir,
			processInspector: { readProcessTable: async () => [], readCommandLinesForProcessIds: async () => new Map() },
			now: () => nowMs + 20_000,
		});
		const narrow = {
			windowStartEpochMs: nowMs + 15_000,
			windowEndEpochMs: nowMs + 20_000,
			graceWindowMs: 0,
			probePid: null,
		};
		expect((await peer.collectLocalClaudeActivityEvidence(narrow)).hasLocalClaudeActivity).toBe(false);
		expect(
			(await peer.collectLocalClaudeActivityEvidence({ ...narrow, windowStartEpochMs: nowMs }))
				.hasLocalClaudeActivity,
		).toBe(true);
		const activeEvidence = await detector.collectLocalClaudeActivityEvidence({
			windowStartEpochMs: nowMs,
			windowEndEpochMs: nowMs + 20_000,
			graceWindowMs: 60_000,
			probePid: null,
		});
		expect(activeEvidence.hasLocalClaudeActivity).toBe(true);
		expect(activeEvidence.localTranscriptUsageFiles).toHaveLength(1);
		expect(activeEvidence.localTranscriptUsageFiles[0]?.tokenDelta).toBe(665);
		expect(activeEvidence.localTranscriptUsageFiles[0]?.filePath).toBe(subagentTranscript);
	});

	it("excludes probe PID tree and distinguishes active CPU claude processes from idle claude shells", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "claude-activity-procs-"));
		tempDirectories.push(tempDir);
		const nowMs = 1_700_002_000_000;

		const probeRootRow: PosixProcessResourceTableRow = {
			processId: 500,
			parentProcessId: 1,
			processGroupId: 500,
			residentSetSizeKibibytes: 150_000,
			cumulativeCpuTimeSeconds: 10.0,
			processStartTimeText: "Sun Dec 13 10:00:00 2026",
			processStartedAtEpochMs: nowMs - 600_000,
			processStateCode: "S",
		};
		const probeChildRow: PosixProcessResourceTableRow = {
			processId: 501,
			parentProcessId: 500,
			processGroupId: 500,
			residentSetSizeKibibytes: 20_000,
			cumulativeCpuTimeSeconds: 5.0,
			processStartTimeText: "Sun Dec 13 10:00:01 2026",
			processStartedAtEpochMs: nowMs - 599_000,
			processStateCode: "S",
		};
		const externalClaudeRow: PosixProcessResourceTableRow = {
			processId: 700,
			parentProcessId: 1,
			processGroupId: 700,
			residentSetSizeKibibytes: 180_000,
			cumulativeCpuTimeSeconds: 12.0,
			processStartTimeText: "Sun Dec 13 09:00:00 2026",
			processStartedAtEpochMs: nowMs - 3_600_000,
			processStateCode: "S",
		};
		let rows: PosixProcessResourceTableRow[] = [probeRootRow, probeChildRow, externalClaudeRow];

		const commandLines = new Map<number, string>([
			[500, "/Users/me/.local/bin/claude --safe-mode --no-chrome"],
			[501, "/Users/me/.local/bin/claude --child"],
			[700, "/Users/me/.local/bin/claude"],
		]);

		const inspector: LocalClaudeProcessInspector = {
			readProcessTable: async () => rows,
			readCommandLinesForProcessIds: async (pids) => {
				const out = new Map<number, string>();
				for (const pid of pids) {
					const cmd = commandLines.get(pid);
					if (cmd) out.set(pid, cmd);
				}
				return out;
			},
		};

		const detector = createLocalClaudeActivityDetector({
			listKanbanSessionSummaries: () => [],
			claudeProjectsDirectoryPath: tempDir,
			processInspector: inspector,
			now: () => nowMs,
		});

		// Tick 1: baseline snapshot (pid 500 & 501 excluded as probe tree; pid 700 is idle).
		const tick1 = await detector.collectLocalClaudeActivityEvidence({
			windowStartEpochMs: nowMs - 300_000,
			windowEndEpochMs: nowMs,
			graceWindowMs: 300_000,
			probePid: 500,
		});
		expect(tick1.hasLocalClaudeActivity).toBe(false);
		expect(tick1.nonProbeActiveClaudeProcessCount).toBe(0);
		expect(tick1.nonProbeIdleClaudeProcessCount).toBe(1);

		// Tick 2: probe burns CPU (+5s), pid 700 stays idle (+0.05s) -> still NO local activity!
		rows = [
			{ ...probeRootRow, cumulativeCpuTimeSeconds: 15.0 },
			{ ...probeChildRow, cumulativeCpuTimeSeconds: 9.0 },
			{ ...externalClaudeRow, cumulativeCpuTimeSeconds: 12.05 },
		];
		const tick2 = await detector.collectLocalClaudeActivityEvidence({
			windowStartEpochMs: nowMs,
			windowEndEpochMs: nowMs + 300_000,
			graceWindowMs: 300_000,
			probePid: 500,
		});
		expect(tick2.hasLocalClaudeActivity).toBe(false);
		expect(tick2.nonProbeActiveClaudeProcessCount).toBe(0);
		expect(tick2.nonProbeIdleClaudeProcessCount).toBe(1);

		// Tick 3: pid 700 burns +2.4s CPU -> detected as active local Claude execution!
		rows = [
			{ ...probeRootRow, cumulativeCpuTimeSeconds: 16.0 },
			{ ...probeChildRow, cumulativeCpuTimeSeconds: 9.0 },
			{ ...externalClaudeRow, cumulativeCpuTimeSeconds: 14.45 },
		];
		const tick3 = await detector.collectLocalClaudeActivityEvidence({
			windowStartEpochMs: nowMs + 300_000,
			windowEndEpochMs: nowMs + 600_000,
			graceWindowMs: 300_000,
			probePid: 500,
		});
		expect(tick3.hasLocalClaudeActivity).toBe(true);
		expect(tick3.nonProbeActiveClaudeProcessCount).toBe(1);
		expect(tick3.nonProbeIdleClaudeProcessCount).toBe(0);
	});

	it("retains JSONL local activity across >2h sleep gaps and handles >512KiB multi-byte UTF-8 transcripts without offset drift", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "claude-activity-sleep-utf8-"));
		tempDirectories.push(tempDir);
		const projectDir = join(tempDir, "-Users-demo-utf8");
		await mkdir(projectDir, { recursive: true });

		const wakeTimeMs = 1_797_200_000_000;
		const sixHoursAgoMs = wakeTimeMs - 6 * 60 * 60 * 1_000;
		const transcriptPath = join(projectDir, "sleep-session.jsonl");

		// Build >600 KiB of Chinese lines so initial tail read slices mid-file across multi-byte UTF-8.
		const chineseFillerLine = `${JSON.stringify({ type: "user", text: "这是一段包含多字节中文字符的测试日志内容🚀".repeat(20) })}\n`;
		const filler = chineseFillerLine.repeat(700);
		const oldAssistantLine = `${JSON.stringify({
			type: "assistant",
			timestamp: new Date(sixHoursAgoMs).toISOString(),
			message: { usage: { input_tokens: 300, output_tokens: 100 } },
		})}\n`;
		await writeFile(transcriptPath, `${filler}${oldAssistantLine}`, "utf8");
		await utimes(transcriptPath, new Date(sixHoursAgoMs), new Date(sixHoursAgoMs));

		const detector = createLocalClaudeActivityDetector({
			listKanbanSessionSummaries: () => [],
			claudeProjectsDirectoryPath: tempDir,
			processInspector: {
				readProcessTable: async () => [],
				readCommandLinesForProcessIds: async () => new Map(),
			},
			now: () => wakeTimeMs,
		});

		const afterSleep = await detector.collectLocalClaudeActivityEvidence({
			windowStartEpochMs: sixHoursAgoMs - 60_000,
			windowEndEpochMs: wakeTimeMs,
			graceWindowMs: 300_000,
			probePid: null,
		});
		expect(afterSleep.hasLocalClaudeActivity).toBe(true);
		expect(afterSleep.localTranscriptUsageFiles).toHaveLength(1);
		expect(afterSleep.localTranscriptUsageFiles[0]?.tokenDelta).toBe(400);

		// Append another assistant line right after the tail read and verify byteOffset did not drift into {"!
		const nextLine = `${JSON.stringify({
			type: "assistant",
			timestamp: new Date(wakeTimeMs + 5_000).toISOString(),
			message: { usage: { input_tokens: 50, output_tokens: 25 } },
		})}\n`;
		await writeFile(transcriptPath, `${filler}${oldAssistantLine}${nextLine}`, "utf8");
		await utimes(transcriptPath, new Date(wakeTimeMs + 5_000), new Date(wakeTimeMs + 5_000));

		const nextTick = await detector.collectLocalClaudeActivityEvidence({
			windowStartEpochMs: wakeTimeMs,
			windowEndEpochMs: wakeTimeMs + 10_000,
			graceWindowMs: 60_000,
			probePid: null,
		});
		expect(nextTick.hasLocalClaudeActivity).toBe(true);
		expect(nextTick.localTranscriptUsageFiles[0]?.tokenDelta).toBe(75);
	});

	it("does not exclude independent --safe-mode --no-chrome claude processes and does not misclassify -p inside --append-system-prompt", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "claude-activity-env-exclude-"));
		tempDirectories.push(tempDir);
		const nowMs = 1_797_200_000_000;

		const userSafeModeRow: PosixProcessResourceTableRow = {
			processId: 901,
			parentProcessId: 1,
			processGroupId: 901,
			residentSetSizeKibibytes: 150_000,
			cumulativeCpuTimeSeconds: 2.0,
			processStartTimeText: "Sun Dec 13 10:00:00 2026",
			processStartedAtEpochMs: nowMs - 10_000,
			processStateCode: "S",
		};
		const idlePromptWithDashPRow: PosixProcessResourceTableRow = {
			processId: 902,
			parentProcessId: 1,
			processGroupId: 902,
			residentSetSizeKibibytes: 150_000,
			cumulativeCpuTimeSeconds: 0.2,
			processStartTimeText: "Sun Dec 13 10:00:05 2026",
			processStartedAtEpochMs: nowMs - 5_000,
			processStateCode: "S",
		};
		let rows: PosixProcessResourceTableRow[] = [userSafeModeRow, idlePromptWithDashPRow];

		const detector = createLocalClaudeActivityDetector({
			listKanbanSessionSummaries: () => [],
			claudeProjectsDirectoryPath: tempDir,
			processInspector: {
				readProcessTable: async () => rows,
				readCommandLinesForProcessIds: async () =>
					new Map([
						[901, "/Users/me/.local/bin/claude --safe-mode --no-chrome"],
						[902, '/Users/me/.local/bin/claude --append-system-prompt "example: mkdir -p foo && claude -p hi"'],
					]),
				readKanbanEnvironmentVariablesForProcessIds: async () => new Map(),
			},
			now: () => nowMs,
		});

		const first = await detector.collectLocalClaudeActivityEvidence({
			windowStartEpochMs: nowMs - 60_000,
			windowEndEpochMs: nowMs,
			graceWindowMs: 60_000,
			probePid: null,
		});
		// 901 started in window with 2.0s CPU (>= 1.5s newly-observed threshold) and has NO probe env -> counted active;
		// 902 has -p only inside --append-system-prompt -> must remain idle!
		expect(first.nonProbeActiveClaudeProcessCount).toBe(1);
		expect(first.nonProbeIdleClaudeProcessCount).toBe(1);

		rows = [
			{ ...userSafeModeRow, cumulativeCpuTimeSeconds: 6.0 },
			{ ...idlePromptWithDashPRow, cumulativeCpuTimeSeconds: 0.21 },
		];
		const second = await detector.collectLocalClaudeActivityEvidence({
			windowStartEpochMs: nowMs,
			windowEndEpochMs: nowMs + 60_000,
			graceWindowMs: 60_000,
			probePid: null,
		});
		expect(second.hasLocalClaudeActivity).toBe(true);
		expect(second.nonProbeActiveClaudeProcessCount).toBe(1);
		expect(second.nonProbeIdleClaudeProcessCount).toBe(1);
	});

	it("retries unresolved argv on subsequent ticks and does not credit post-reading process CPU to an earlier cached window", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "claude-activity-fr1-fr10-"));
		tempDirectories.push(tempDir);

		let nowMs = 1_797_200_000_000;
		const procRow: PosixProcessResourceTableRow = {
			processId: 950,
			parentProcessId: 1,
			processGroupId: 950,
			residentSetSizeKibibytes: 150_000,
			cumulativeCpuTimeSeconds: 1.0,
			processStartTimeText: "Sun Dec 13 10:00:00 2026",
			processStartedAtEpochMs: nowMs - 600_000,
			processStateCode: "S",
		};
		let rows: PosixProcessResourceTableRow[] = [procRow];
		let commandLineAvailable = false;

		const detector = createLocalClaudeActivityDetector({
			listKanbanSessionSummaries: () => [],
			claudeProjectsDirectoryPath: tempDir,
			processInspector: {
				readProcessTable: async () => rows,
				readCommandLinesForProcessIds: async () =>
					commandLineAvailable ? new Map([[950, "/Users/me/.local/bin/claude"]]) : new Map(),
				readKanbanEnvironmentVariablesForProcessIds: async () => new Map(),
			},
			now: () => nowMs,
		});

		// Tick 1: argv transiently missing -> unresolved, will be retried.
		await detector.collectLocalClaudeActivityEvidence({
			windowStartEpochMs: nowMs - 300_000,
			windowEndEpochMs: nowMs,
			graceWindowMs: 300_000,
			probePid: null,
		});

		// Tick 2 at 12:05 evaluating an OLD cached reading from 12:01: process burned +10s CPU at 12:05 ->
		// argv resolves now, but CPU occurred at 12:05 (after 12:01 windowEnd) so MUST NOT mask the 12:01 reading!
		nowMs += 300_000;
		commandLineAvailable = true;
		rows = [{ ...procRow, cumulativeCpuTimeSeconds: 11.0 }];
		const pastWindowEvidence = await detector.collectLocalClaudeActivityEvidence({
			windowStartEpochMs: nowMs - 300_000,
			windowEndEpochMs: nowMs - 240_000,
			graceWindowMs: 60_000,
			probePid: null,
		});
		expect(pastWindowEvidence.hasLocalClaudeActivity).toBe(false);
		expect(pastWindowEvidence.nonProbeActiveClaudeProcessCount).toBe(0);

		// Tick 3 at 12:06 evaluating current window [12:01, 12:06]: the 12:05 CPU activity IS credited here!
		nowMs += 60_000;
		const currentWindowEvidence = await detector.collectLocalClaudeActivityEvidence({
			windowStartEpochMs: nowMs - 300_000,
			windowEndEpochMs: nowMs,
			graceWindowMs: 60_000,
			probePid: null,
		});
		expect(currentWindowEvidence.hasLocalClaudeActivity).toBe(true);
		expect(currentWindowEvidence.nonProbeActiveClaudeProcessCount).toBe(1);
	});
});
