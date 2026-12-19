import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { RUNTIME_BOUND_KANBAN_CLI_SHELL_COMMAND_PREFIX } from "../../../src/core/runtime-bound-kanban-cli-executable";
import { getPersistedWorkspaceBoardFilePathById } from "../../../src/state/workspace-state";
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

it("看板文件的位置与看板自己的写法一致", () => {
	expect(getPersistedBoardFilePathForGate("some-workspace")).toBe(
		getPersistedWorkspaceBoardFilePathById("some-workspace"),
	);
});

it("依据的决定变了：这张卡提交前被拒绝，拒绝的话里有那一个问题和答复命令；答复后放行", async () => {
	const decisionId = await dispatchThenRevise();
	const denied = await hook({});
	expect(denied).not.toBeNull();
	const output = JSON.parse(denied ?? "{}") as {
		hookSpecificOutput: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string };
	};
	expect(output.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
	expect(output.hookSpecificOutput.permissionDecisionReason).toContain(`${decisionId}@1 已被 ${decisionId}@2 取代`);
	expect(output.hookSpecificOutput.permissionDecisionReason).toContain("新的决定影响不影响你");
	// Codex 把命令包在 shell 里、字段形状不同，同样拦得住；推送、公开交回、本机部署也拦。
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
	expect(await hook({ command: 'grep -rn "git commit" docs' })).toBeNull();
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

it("读不到这张卡的建卡时间时放行，并在裁决记录里留下出错原因", async () => {
	await dispatchThenRevise();
	expect(await hook({ workspaceId: "missing" })).toBeNull();
	expect(await hook({ workspaceId: "other~ws" })).toBeNull();
	const verdicts = (await readRecordLines(recordsPaths.gateVerdicts(storage.rootDirectory))).records;
	expect(verdicts.map((record) => record.outcome)).toEqual(["error_allowed", "error_allowed"]);
	expect(String(verdicts[0]?.error)).toContain("ENOENT");
	expect(await readTaskCreatedAtFromPersistedBoard("../ws", "t0001")).toBeNull();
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

it("公开交回命令自己做的检查：依据变了的卡被拒，答复后放行；别的卡、读不到看板时都放行", async () => {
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
	expect(await check("t0001", "missing")).toBeNull();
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
		["publish", "error_allowed"],
		["publish", "allowed"],
	]);
});
