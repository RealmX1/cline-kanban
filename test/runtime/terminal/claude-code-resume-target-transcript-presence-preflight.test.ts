// 731ea：按 id 续跑 Claude 前核对转录是否还在。判据刻意保守——记录的路径与按工作目录编码的位置都不在才算缺失。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { encodeClaudeProjectDirectoryName } from "../../../src/agent-session-history/bounded-agent-transcript-reader";
import {
	describeClaudeCodeResumeTargetTranscriptMissingRefusal,
	inspectClaudeCodeResumeTargetTranscriptPresence,
} from "../../../src/terminal/claude-code-resume-target-transcript-presence-preflight";

const NATIVE_SESSION_ID = "b9b3ffe9-e800-4a5d-9a56-23223c7824de";

describe("inspectClaudeCodeResumeTargetTranscriptPresence", () => {
	let rootDirectoryPath: string;
	let claudeConfigDirectoryPath: string;
	let workingDirectoryPath: string;

	beforeEach(() => {
		rootDirectoryPath = realpathSync(mkdtempSync(join(tmpdir(), "kanban-claude-resume-transcript-presence-")));
		claudeConfigDirectoryPath = join(rootDirectoryPath, "claude-config");
		workingDirectoryPath = join(rootDirectoryPath, "worktree");
		mkdirSync(workingDirectoryPath, { recursive: true });
		vi.stubEnv("CLAUDE_CONFIG_DIR", claudeConfigDirectoryPath);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(rootDirectoryPath, { recursive: true, force: true });
	});

	const workingDirectoryTranscriptPath = () =>
		join(
			claudeConfigDirectoryPath,
			"projects",
			encodeClaudeProjectDirectoryName(workingDirectoryPath),
			`${NATIVE_SESSION_ID}.jsonl`,
		);

	it("记录的转录路径存在 → 在", async () => {
		const recordedTranscriptPath = join(rootDirectoryPath, "elsewhere", `${NATIVE_SESSION_ID}.jsonl`);
		mkdirSync(join(rootDirectoryPath, "elsewhere"));
		writeFileSync(recordedTranscriptPath, "{}\n");
		expect(
			await inspectClaudeCodeResumeTargetTranscriptPresence({
				nativeSessionId: NATIVE_SESSION_ID,
				recordedTranscriptPath,
				workingDirectoryPath,
			}),
		).toEqual({ present: true, transcriptPath: recordedTranscriptPath });
	});

	it("记录的路径不在（例如来自另一台机器），按工作目录编码的位置在 → 在", async () => {
		mkdirSync(join(workingDirectoryTranscriptPath(), ".."), { recursive: true });
		writeFileSync(workingDirectoryTranscriptPath(), "{}\n");
		expect(
			await inspectClaudeCodeResumeTargetTranscriptPresence({
				nativeSessionId: NATIVE_SESSION_ID,
				recordedTranscriptPath: `/Users/someone-else/.claude/projects/x/${NATIVE_SESSION_ID}.jsonl`,
				workingDirectoryPath,
			}),
		).toEqual({ present: true, transcriptPath: workingDirectoryTranscriptPath() });
	});

	it("两处都不在 → 缺失，并列出查过的位置", async () => {
		const recordedTranscriptPath = join(rootDirectoryPath, "gone", `${NATIVE_SESSION_ID}.jsonl`);
		const presence = await inspectClaudeCodeResumeTargetTranscriptPresence({
			nativeSessionId: NATIVE_SESSION_ID,
			recordedTranscriptPath,
			workingDirectoryPath,
		});
		expect(presence).toEqual({
			present: false,
			searchedTranscriptPaths: [recordedTranscriptPath, workingDirectoryTranscriptPath()],
		});
		if (!presence.present)
			expect(
				describeClaudeCodeResumeTargetTranscriptMissingRefusal({
					nativeSessionId: NATIVE_SESSION_ID,
					searchedTranscriptPaths: presence.searchedTranscriptPaths,
				}),
			).toContain(NATIVE_SESSION_ID);
	});

	it("记录的路径文件名与原生 id 不符时不采信它，只查工作目录位置", async () => {
		const presence = await inspectClaudeCodeResumeTargetTranscriptPresence({
			nativeSessionId: NATIVE_SESSION_ID,
			recordedTranscriptPath: join(rootDirectoryPath, "other-session.jsonl"),
			workingDirectoryPath,
		});
		expect(presence).toEqual({ present: false, searchedTranscriptPaths: [workingDirectoryTranscriptPath()] });
	});
});
