import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadDecisionLedger, proposeDecision, reviseDecision } from "../../../src/user-intent-records/decision-ledger";
import {
	createRecordsStorage,
	type RecordsStorage,
	readRecordLines,
	recordsPaths,
} from "../../../src/user-intent-records/records-storage";
import {
	answerDecisionChange,
	declareTaskDecisionDependencies,
} from "../../../src/user-intent-records/task-decision-dependencies";
import {
	evaluateToolCallGate,
	evaluateToolCallGateWithinTimeLimit,
	matchGatedCommand,
	readCommandFromToolInput,
	readGateMode,
	writeGateMode,
} from "../../../src/user-intent-records/tool-call-gate";
import { sha256Hex, type UtteranceRecord } from "../../../src/user-intent-records/utterance-index";

let directory = "";
let storage: RecordsStorage;
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "user-intent-gate-"));
	storage = createRecordsStorage(directory);
});
afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

it("认得出直接执行的提交、推送、公开交回和本机部署；引号里的字样不算", () => {
	expect(matchGatedCommand('git commit -m "改导出"')).toBe("commit");
	expect(matchGatedCommand("cd repo && git -C /work/tree -c user.name=x commit --amend")).toBe("commit");
	expect(matchGatedCommand("FOO=1 /usr/bin/git push origin HEAD")).toBe("push");
	expect(matchGatedCommand("npm run check:task; git add -A\ngit commit -F message.txt")).toBe("commit");
	expect(
		matchGatedCommand(
			'"$KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH" cross-device-sync sync-task publish --validated abc',
		),
	).toBe("publish");
	expect(matchGatedCommand("kanban cross-device-sync sync-task prepare")).toBe("publish");
	expect(matchGatedCommand("kanban cross-device-sync sync-task absorb")).toBeNull();
	expect(
		matchGatedCommand('"$NODE" "$EXECUTOR" redeploy --execution-directory /tmp/x --request-file /tmp/x/request.json'),
	).toBe("deploy");
	expect(matchGatedCommand('grep -rn "git commit" docs')).toBeNull();
	expect(matchGatedCommand("echo 'git push' | cat")).toBeNull();
	expect(matchGatedCommand("git status && git log --oneline -3")).toBeNull();
	expect(matchGatedCommand("git commit-tree abc")).toBeNull();
	expect(matchGatedCommand(["git", "commit", "-m", "x"])).toBe("commit");
});

it("各家 hook 的工具输入：命令可能是字符串、词的数组或 shell 包了一层", () => {
	expect(readCommandFromToolInput({ command: "git commit -m x" })).toBe("git commit -m x");
	expect(readCommandFromToolInput({ cmd: "git push" })).toBe("git push");
	expect(readCommandFromToolInput({ command: ["bash", "-lc", "git commit -m x"] })).toBe("git commit -m x");
	expect(readCommandFromToolInput({ command: ["git", "push"] })).toEqual(["git", "push"]);
	expect(readCommandFromToolInput({ file_path: "/x" })).toBeNull();
	expect(readCommandFromToolInput(null)).toBeNull();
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

function gateInput(overrides: Partial<Parameters<typeof evaluateToolCallGate>[0]> = {}) {
	return {
		rootDirectory: directory,
		taskId: TASK.taskId,
		commandKind: "commit" as const,
		resolveTaskCreatedAt: async () => TASK.taskCreatedAt,
		now: () => new Date("2026-11-21T00:00:00.000Z"),
		...overrides,
	};
}

async function verdictRecords() {
	return (await readRecordLines(recordsPaths.gateVerdicts(directory))).records.filter(
		(record) => record.recordType === "gate_verdict",
	);
}

it("没登记过依据的卡、不是要拦的命令：不读记录、不留记录，直接放行", async () => {
	await dispatchThenRevise();
	let boardReads = 0;
	const countingResolve = async () => {
		boardReads += 1;
		return TASK.taskCreatedAt;
	};
	expect(
		(await evaluateToolCallGate(gateInput({ taskId: "t9999", resolveTaskCreatedAt: countingResolve }))).outcome,
	).toBe("allowed");
	expect(
		(await evaluateToolCallGate(gateInput({ commandKind: null, resolveTaskCreatedAt: countingResolve }))).outcome,
	).toBe("allowed");
	expect(
		(await evaluateToolCallGate(gateInput({ taskId: null, resolveTaskCreatedAt: countingResolve }))).outcome,
	).toBe("allowed");
	expect(boardReads).toBe(0);
	expect(await verdictRecords()).toEqual([]);
});

it("决定出了新版本：登记过旧版本的卡提交被拦，提示只讲拦的原因和答复命令；答复后放行", async () => {
	const decisionId = await dispatchThenRevise();
	const blocked = await evaluateToolCallGate(gateInput());
	expect(blocked.outcome).toBe("blocked");
	expect(blocked.message).toContain(`${decisionId}@1 已被 ${decisionId}@2 取代：导出改成分页。`);
	expect(blocked.message).toContain(
		`"$KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH" user-intent answer --decision ${decisionId} --answering ${decisionId}@2`,
	);
	expect(blocked.message).not.toMatch(/--no-verify|绕过|改用|也可以/u);
	await answerDecisionChange(storage, () => loadDecisionLedger(storage, UTTERANCES), {
		task: TASK,
		decisionId,
		answering: { kind: "version", reference: `${decisionId}@2` },
		answer: "adapted",
		explanation: "导出改成了分页。",
	});
	expect((await evaluateToolCallGate(gateInput())).outcome).toBe("allowed");
	expect(
		(await verdictRecords()).map((record) => [record.outcome, record.commandKind, record.pendingReferences]),
	).toEqual([
		["blocked", "commit", [`${decisionId}@1`]],
		["allowed", "commit", []],
	]);
});

it("三档开关：默认拦；只记录时放行但记下本该拦；关掉时不留记录", async () => {
	await dispatchThenRevise();
	expect(await readGateMode(directory)).toBe("block");
	await writeGateMode(
		directory,
		"record_only",
		{ taskId: null, reason: "排查误拦" },
		new Date("2026-11-21T00:00:00.000Z"),
	);
	const recorded = await evaluateToolCallGate(gateInput());
	expect(recorded).toMatchObject({ outcome: "would_block", message: null });
	await writeGateMode(directory, "off", { taskId: null, reason: "停用" }, new Date("2026-11-21T00:00:00.000Z"));
	expect((await evaluateToolCallGate(gateInput())).outcome).toBe("allowed");
	expect((await verdictRecords()).map((record) => record.outcome)).toEqual(["would_block"]);
	await writeFile(recordsPaths.gateMode(directory), "{not json", "utf8");
	expect((await evaluateToolCallGate(gateInput())).outcome).toBe("error_allowed");
});

it("卡号重用的新卡不继承旧卡的拦截；确认不了是不是同一张卡时放行并记下错误", async () => {
	await dispatchThenRevise();
	expect((await evaluateToolCallGate(gateInput({ resolveTaskCreatedAt: async () => 42 }))).outcome).toBe("allowed");
	const unknown = await evaluateToolCallGate(gateInput({ resolveTaskCreatedAt: async () => null }));
	expect(unknown.outcome).toBe("error_allowed");
	const failed = await evaluateToolCallGate(
		gateInput({
			resolveTaskCreatedAt: async () => {
				throw new Error("看板读不到");
			},
		}),
	);
	expect(failed).toMatchObject({ outcome: "error_allowed", error: "看板读不到" });
	expect((await verdictRecords()).map((record) => record.outcome)).toEqual([
		"allowed",
		"error_allowed",
		"error_allowed",
	]);
});

it("带时限的判断：时限内查完照常裁决；没查完按出错放行并留下记录", async () => {
	await dispatchThenRevise();
	const blocked = await evaluateToolCallGateWithinTimeLimit(gateInput({ commandKind: "publish" }), 2_000);
	expect(blocked.outcome).toBe("blocked");
	let finishSlowLookup: (createdAt: number) => void = () => undefined;
	const slow = await evaluateToolCallGateWithinTimeLimit(
		gateInput({
			commandKind: "publish",
			resolveTaskCreatedAt: () =>
				new Promise((resolve) => {
					finishSlowLookup = resolve;
				}),
		}),
		30,
	);
	expect(slow).toMatchObject({ outcome: "error_allowed", commandKind: "publish", error: "30 毫秒内没查完" });
	// 让那次没查完的判断收尾，等它把自己的裁决也写完，再清理目录。
	finishSlowLookup(TASK.taskCreatedAt);
	await vi.waitFor(async () => {
		expect((await verdictRecords()).map((record) => [record.outcome, record.error])).toEqual([
			["blocked", null],
			["error_allowed", "30 毫秒内没查完"],
			["blocked", null],
		]);
	});
});
