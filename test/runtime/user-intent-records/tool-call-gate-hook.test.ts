import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { RUNTIME_BOUND_KANBAN_CLI_SHELL_COMMAND_PREFIX } from "../../../src/core/runtime-bound-kanban-cli-executable";
import { getPersistedWorkspaceBoardFilePathById } from "../../../src/state/workspace-state";
import {
	createWorkspaceStateSnapshotCommit,
	WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME,
} from "../../../src/state/workspace-state-snapshot-storage";
import { loadDecisionLedger, proposeDecision, reviseDecision } from "../../../src/user-intent-records/decision-ledger";
import {
	AGENT_FACING_KANBAN_COMMAND_PREFIX,
	createRecordsStorage,
	type RecordsStorage,
	readRecordLines,
	recordsPaths,
	USER_INTENT_RECORDS_STORAGE_ROOT_ENVIRONMENT_VARIABLE,
} from "../../../src/user-intent-records/records-storage";
import {
	answerDecisionChange,
	declareTaskDecisionDependencies,
} from "../../../src/user-intent-records/task-decision-dependencies";
import {
	getPersistedBoardFilePathForGate,
	readTaskCreatedAtFromPersistedBoard,
	resolvePublicationRefusalForTask,
	resolveToolCallGateHookDenialJson,
	WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME_FOR_GATE,
} from "../../../src/user-intent-records/tool-call-gate-hook";
import { sha256Hex, type UtteranceRecord } from "../../../src/user-intent-records/utterance-index";

let directory = "";
let storage: RecordsStorage;
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "user-intent-gate-hook-"));
	storage = createRecordsStorage(join(directory, "records"));
	await mkdir(join(directory, "boards", "ws"), { recursive: true });
	await writeFile(
		join(directory, "boards", "ws", "board.json"),
		JSON.stringify({
			columns: [
				{ id: "backlog", cards: [] },
				{ id: "in_progress", cards: [{ id: "t0001", createdAt: TASK.taskCreatedAt, prompt: "x" }] },
			],
		}),
	);
});
afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

const SESSION = "11111111-1111-4111-8111-111111111111";
function utterance(suffix: string, text: string): UtteranceRecord {
	const messageId = `aaaaaaaa-aaaa-4aaa-8aaa-${suffix.padStart(12, "0")}`;
	return {
		v: 1,
		recordType: "utterance",
		utteranceId: `claude:${SESSION}#${messageId}`,
		device: "device-a",
		agent: "claude",
		nativeSessionId: SESSION,
		messageId,
		dedupKey: `claude#id#${messageId}`,
		utteredAt: "2026-11-20T10:00:00.000Z",
		kind: "typed",
		channel: "terminal",
		text,
		textSha256: sha256Hex(text),
		spans: [],
		question: null,
		kanbanTask: null,
		transcript: { path: "/fixture/transcript.jsonl", startLine: 1 },
		redactionPolicyVersion: "test",
		classifierVersion: 1,
		collectedAt: "2026-11-20T10:00:01.000Z",
	};
}
const FIRST = utterance("1", "导出一律用流式。");
const SECOND = utterance("2", "导出改成分页。");
const UTTERANCES = [FIRST, SECOND];
const TASK = { workspaceId: "ws", taskId: "t0001", taskCreatedAt: 1_700_000_000_000 };

async function dispatchThenRevise(): Promise<string> {
	const first = await proposeDecision(storage, UTTERANCES, {
		content: FIRST.text,
		strength: "stated_on_its_own",
		quotes: [{ source: "utterance_index", utteranceId: FIRST.utteranceId, quoteText: FIRST.text }],
		recordedBy: null,
	});
	await declareTaskDecisionDependencies(storage, await loadDecisionLedger(storage, UTTERANCES), TASK, [
		`${first.decisionId}@1`,
	]);
	await reviseDecision(storage, UTTERANCES, {
		decisionId: first.decisionId,
		content: SECOND.text,
		strength: "stated_on_its_own",
		quotes: [{ source: "utterance_index", utteranceId: SECOND.utteranceId, quoteText: SECOND.text }],
		reason: "user_changed_decision",
		recordedBy: null,
	});
	return first.decisionId;
}

function hook(overrides: {
	command?: unknown;
	event?: string;
	agent?: string;
	taskId?: string | null;
	workspaceId?: string;
	payload?: string;
}) {
	const environment: NodeJS.ProcessEnv = {
		[USER_INTENT_RECORDS_STORAGE_ROOT_ENVIRONMENT_VARIABLE]: storage.rootDirectory,
		KANBAN_HOOK_WORKSPACE_ID: overrides.workspaceId ?? "ws",
	};
	if (overrides.taskId !== null) environment.KANBAN_TASK_ID = overrides.taskId ?? "t0001";
	return resolveToolCallGateHookDenialJson({
		stdinPayload:
			overrides.payload ??
			JSON.stringify({
				hook_event_name: overrides.event ?? "PreToolUse",
				tool_name: "Bash",
				tool_input: { command: overrides.command ?? 'git commit -m "改导出"' },
			}),
		optionHookEventName: undefined,
		agent: overrides.agent ?? "claude",
		environment,
		resolveBoardFilePath: (workspaceId) => join(directory, "boards", workspaceId, "board.json"),
	});
}

it("写给 agent 的命令前缀与看板自己的约定一致", () => {
	expect(AGENT_FACING_KANBAN_COMMAND_PREFIX).toBe(RUNTIME_BOUND_KANBAN_CLI_SHELL_COMMAND_PREFIX);
});

it("看板文件的位置、快照日志的文件名与看板自己的写法一致", () => {
	expect(getPersistedBoardFilePathForGate("some-workspace")).toBe(
		getPersistedWorkspaceBoardFilePathById("some-workspace"),
	);
	expect(WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME_FOR_GATE).toBe(WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME);
});

it("建卡时间以快照日志为准：卡刚建好、还没重放进 board.json 时也读得到；日志读不懂时不退回去读旧文件", async () => {
	const resolveBoardFilePath = (workspaceId: string) => join(directory, "boards", workspaceId, "board.json");
	const read = (taskId: string) => readTaskCreatedAtFromPersistedBoard("ws", taskId, resolveBoardFilePath);
	expect(await read("t0001")).toBe(TASK.taskCreatedAt);
	expect(await read("t0002")).toBeNull();
	// 看板提交了新状态（新建了 t0002；t0001 的卡号被一张新卡重用），还没重放到 board.json。
	const snapshotCommitFilePath = join(directory, "boards", "ws", WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME);
	const commit = createWorkspaceStateSnapshotCommit({
		workspaceId: "ws",
		boardJsonText: JSON.stringify({
			columns: [
				{
					id: "backlog",
					cards: [
						{ id: "t0002", createdAt: 1_800_000_000_000 },
						{ id: "t0001", createdAt: 1_800_000_000_001 },
					],
				},
			],
		}),
		sessionsJsonText: "{}",
		meta: { revision: 2, updatedAt: 1_800_000_000_002 },
	});
	await writeFile(snapshotCommitFilePath, JSON.stringify(commit));
	expect(await read("t0002")).toBe(1_800_000_000_000);
	expect(await read("t0001")).toBe(1_800_000_000_001);
	expect(await read("t0009")).toBeNull();
	await writeFile(snapshotCommitFilePath, JSON.stringify({ ...commit, workspaceId: "another" }));
	await expect(read("t0001")).rejects.toThrow("快照日志读不懂");
	await writeFile(snapshotCommitFilePath, "{半截");
	await expect(read("t0001")).rejects.toThrow();
});

it("依据的决定变了：这张卡提交前被拒绝，拒绝的话里有两种答复的后果和答复命令；答复后放行", async () => {
	const decisionId = await dispatchThenRevise();
	const denied = await hook({});
	expect(denied).not.toBeNull();
	const output = JSON.parse(denied ?? "{}") as {
		hookSpecificOutput: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string };
	};
	expect(output.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
	expect(output.hookSpecificOutput.permissionDecisionReason).toContain(`${decisionId}@1 已被 ${decisionId}@2 取代`);
	expect(output.hookSpecificOutput.permissionDecisionReason).toContain("已有代码不用改就答 not_affected");
	expect(output.hookSpecificOutput.permissionDecisionReason).toContain("要改代码才答 adapted，先答复，再提交修正");
	expect(output.hookSpecificOutput.permissionDecisionReason).toContain("没有新提交就不能推送、交回和部署");
	// Codex 把命令包在 shell 里、字段形状不同，同样拦得住；推送、远端交回、本机部署也拦。
	expect(await hook({ agent: "codex", command: ["bash", "-lc", "git push origin HEAD"] })).not.toBeNull();
	expect(await hook({ command: "kanban cross-device-sync sync-task publish --validated abc" })).not.toBeNull();
	expect(await hook({ command: 'node "$EXECUTOR" redeploy --execution-directory /tmp/x' })).not.toBeNull();

	await answerDecisionChange(storage, () => loadDecisionLedger(storage, UTTERANCES), {
		task: TASK,
		decisionId,
		answering: { kind: "version", reference: `${decisionId}@2` },
		answer: "adapted",
		explanation: "导出改成了分页。",
	});
	expect(await hook({})).toBeNull();
});

it("不相干的调用在读任何记录之前就放行，也不留裁决记录", async () => {
	await dispatchThenRevise();
	expect(await hook({ command: "git status && npm run check:task" })).toBeNull();
	expect(await hook({ command: "git log --oneline -3 && git diff --stat" })).toBeNull();
	expect(await hook({ event: "PostToolUse" })).toBeNull();
	expect(await hook({ agent: "kimi" })).toBeNull();
	expect(await hook({ agent: undefined as unknown as string, taskId: null })).toBeNull();
	expect(await hook({ taskId: "t0002" })).toBeNull();
	expect(await hook({ payload: "不是 JSON" })).toBeNull();
	expect(
		await hook({ payload: JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { file_path: "/x" } }) }),
	).toBeNull();
	expect((await readRecordLines(recordsPaths.gateVerdicts(storage.rootDirectory))).records).toEqual([]);
});

it("读不到这张卡的建卡时间时不放行：拒绝的话只让它把情况报上去，裁决记录里留下原因", async () => {
	await dispatchThenRevise();
	const denied = await hook({ workspaceId: "missing" });
	const reason = (
		JSON.parse(denied ?? "{}") as {
			hookSpecificOutput?: { permissionDecision: string; permissionDecisionReason: string };
		}
	).hookSpecificOutput;
	expect(reason?.permissionDecision).toBe("deny");
	expect(reason?.permissionDecisionReason).toContain("查不出它们有没有变");
	expect(reason?.permissionDecisionReason).toContain("请告诉编排方或用户");
	expect(reason?.permissionDecisionReason).not.toContain("user-intent answer");
	expect(await hook({ workspaceId: "other~ws" })).not.toBeNull();
	const verdicts = (await readRecordLines(recordsPaths.gateVerdicts(storage.rootDirectory))).records;
	expect(verdicts.map((record) => [record.outcome, record.blockReason])).toEqual([
		["blocked", "depended_decision_state_unknown"],
		["blocked", "depended_decision_state_unknown"],
	]);
	expect(String(verdicts[0]?.error)).toContain("ENOENT");
	expect(await readTaskCreatedAtFromPersistedBoard("../ws", "t0001")).toBeNull();
});

it("引号里只是提到提交字样的命令也按要拦的算：依据已变、还没答复的卡照样先被提示去答复", async () => {
	await dispatchThenRevise();
	expect(await hook({ command: 'grep -rn "git commit" docs' })).not.toBeNull();
	expect(await hook({ command: "# Let's commit\ngit commit -m x" })).not.toBeNull();
	expect(await hook({ agent: "codex", command: ["git", "-c", "user.name=X", "commit", "-m", "msg"] })).not.toBeNull();
	// 没登记过依据的卡不受影响。
	expect(await hook({ taskId: "t0002", command: 'grep -rn "git commit" docs' })).toBeNull();
});

it("没登记过依据的卡走不到读看板文件那一步", async () => {
	await dispatchThenRevise();
	let boardReads = 0;
	const environment: NodeJS.ProcessEnv = {
		[USER_INTENT_RECORDS_STORAGE_ROOT_ENVIRONMENT_VARIABLE]: storage.rootDirectory,
		KANBAN_HOOK_WORKSPACE_ID: "ws",
		KANBAN_TASK_ID: "t0002",
	};
	const denial = await resolveToolCallGateHookDenialJson({
		stdinPayload: JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { command: "git commit -m x" } }),
		optionHookEventName: undefined,
		agent: "claude",
		environment,
		resolveBoardFilePath: (workspaceId) => {
			boardReads += 1;
			return join(directory, "boards", workspaceId, "board.json");
		},
	});
	expect(denial).toBeNull();
	expect(boardReads).toBe(0);
});

it("远端交回命令自己做的检查：依据变了的卡被拒，答复后放行；别的卡放行；读不到看板时不放行", async () => {
	const decisionId = await dispatchThenRevise();
	const check = (taskId: string, workspaceId = "ws") =>
		resolvePublicationRefusalForTask({
			workspaceId,
			taskId,
			environment: { [USER_INTENT_RECORDS_STORAGE_ROOT_ENVIRONMENT_VARIABLE]: storage.rootDirectory },
			resolveBoardFilePath: (id) => join(directory, "boards", id, "board.json"),
		});
	const refusal = await check("t0001");
	expect(refusal).toContain(`${decisionId}@1 已被 ${decisionId}@2 取代`);
	expect(refusal).toContain("user-intent answer --decision");
	expect(await check("t0002")).toBeNull();
	expect(await check("t0001", "missing")).toContain("查不出它们有没有变");
	await answerDecisionChange(storage, () => loadDecisionLedger(storage, UTTERANCES), {
		task: TASK,
		decisionId,
		answering: { kind: "version", reference: `${decisionId}@2` },
		answer: "not_affected",
		explanation: "这张卡没用到导出。",
	});
	expect(await check("t0001")).toBeNull();
	const verdicts = (await readRecordLines(recordsPaths.gateVerdicts(storage.rootDirectory))).records;
	expect(verdicts.map((record) => [record.commandKind, record.outcome])).toEqual([
		["publish", "blocked"],
		["publish", "blocked"],
		["publish", "allowed"],
	]);
});

it("无持久转录的 Codex 子线程拒绝受阻操作，普通命令不向父会话上报", async () => {
	const decisionId = await dispatchThenRevise();
	const workspace = join(directory, ".cline", "kanban", "workspaces", "ws");
	await mkdir(workspace, { recursive: true });
	await writeFile(
		join(workspace, "board.json"),
		JSON.stringify({ columns: [{ id: "in_progress", cards: [{ id: TASK.taskId, createdAt: TASK.taskCreatedAt }] }] }),
	);
	const hookCli = fileURLToPath(new URL("../../../src/kanban-agent-hook-cli.ts", import.meta.url));
	const run = (command: string) => {
		const p = spawnSync(
			process.execPath,
			["--import", "tsx", hookCli, "hooks", "codex-hook", "--event", "activity", "--source", "codex"],
			{
				encoding: "utf8",
				timeout: 15000,
				env: {
					NODE_OPTIONS: process.env.NODE_OPTIONS,
					HOME: directory,
					KANBAN_TASK_ID: TASK.taskId,
					KANBAN_HOOK_WORKSPACE_ID: TASK.workspaceId,
					KANBAN_HOOK_TASK_ID: TASK.taskId,
					KANBAN_RUNTIME_HOST: "127.0.0.1",
					KANBAN_RUNTIME_PORT: "1",
					KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT: join(directory, "isolated-ledger"),
					[USER_INTENT_RECORDS_STORAGE_ROOT_ENVIRONMENT_VARIABLE]: storage.rootDirectory,
				},
				input: JSON.stringify({
					session_id: "aaaaaaaa-1111-4111-8111-111111111111",
					transcript_path: null,
					hook_event_name: "PreToolUse",
					tool_name: "Bash",
					tool_input: { command },
				}),
			},
		);
		expect(p.status, p.stderr).toBe(0);
		return JSON.parse(p.stdout);
	};
	expect(run("git push origin HEAD")).toMatchObject({
		hookSpecificOutput: {
			hookEventName: "PreToolUse",
			permissionDecision: "deny",
			permissionDecisionReason: expect.stringContaining(decisionId),
		},
	});
	expect(run("pwd")).toEqual({});
}, 35000);

it.skipIf(!process.env.KANBAN_CODEX_NATIVE_SESSION_TEST_BINARY || process.platform === "win32")(
	"真实受管 Codex 分身 shell 无父身份时，PreToolUse 仍能拒绝变更所涉命令",
	async () => {
		const decisionId = await dispatchThenRevise();
		const probe = fileURLToPath(new URL("../../../scripts/measure-managed-codex-hot-fork.mjs", import.meta.url));
		const result = spawnSync(process.execPath, ["--import", "tsx", probe, "--task"], {
			timeout: 90000,
			encoding: "utf8",
			env: {
				NODE_OPTIONS: process.env.NODE_OPTIONS,
				HOME: directory,
				PATH: process.env.PATH,
				KANBAN_CODEX_NATIVE_SESSION_TEST_BINARY: process.env.KANBAN_CODEX_NATIVE_SESSION_TEST_BINARY,
				HOT_FORK_ISOLATED_TEST_RECORDS: storage.rootDirectory,
				HOT_FORK_TEST_DECISION_ID: decisionId,
				KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT: join(directory, "ledger"),
			},
		});
		expect(result.status, result.stderr.slice(-1600)).toBe(0);
		expect(result.stdout).toContain('"gateDenied":true,"noChildIngest":true');
	},
	100000,
);

it("原地工作卡仍须答复，答复后推送与交回免查修正提交且留下裁决，缺失工作树不能冒充原地工作", async () => {
	const decisionId = await dispatchThenRevise();
	const path = join(directory, "boards", "ws", "board.json");
	const board = (worktreeMode?: string) =>
		JSON.stringify({
			columns: [{ id: "in_progress", cards: [{ id: TASK.taskId, createdAt: TASK.taskCreatedAt, worktreeMode }] }],
		});
	const publish = () =>
		resolvePublicationRefusalForTask({
			workspaceId: TASK.workspaceId,
			taskId: TASK.taskId,
			environment: { [USER_INTENT_RECORDS_STORAGE_ROOT_ENVIRONMENT_VARIABLE]: storage.rootDirectory },
			resolveBoardFilePath: () => path,
		});
	const push = () => hook({ command: "git push origin HEAD" });
	await writeFile(path, board("inplace"));
	expect(await push()).toContain("还没有答复");
	expect(await publish()).toContain("还没有答复");
	await answerDecisionChange(storage, () => loadDecisionLedger(storage, UTTERANCES), {
		task: TASK,
		decisionId,
		answering: { kind: "version", reference: `${decisionId}@2` },
		answer: "adapted",
		explanation: "需要修正代码。",
	});
	expect(await push()).toBeNull();
	expect(await publish()).toBeNull();
	const verdicts = (await readRecordLines(recordsPaths.gateVerdicts(storage.rootDirectory))).records;
	expect(verdicts.map((v) => [v.commandKind, v.outcome])).toEqual([
		["push", "blocked"],
		["publish", "blocked"],
		["push", "allowed"],
		["publish", "allowed"],
	]);
	await writeFile(path, board());
	expect(await push()).toContain("缺少答复后的本卡新提交");
	expect(await publish()).toContain("缺少答复后的本卡新提交");
});
