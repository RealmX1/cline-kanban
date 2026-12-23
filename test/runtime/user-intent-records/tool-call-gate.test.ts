import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	loadDecisionLedger,
	proposeDecision,
	reviseDecision,
	withdrawDecision,
} from "../../../src/user-intent-records/decision-ledger";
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

it("认得出直接执行的提交、推送、远端交回和本机部署", () => {
	expect(matchGatedCommand('git commit -m "改导出"')).toBe("commit");
	expect(matchGatedCommand("cd repo && git -C /work/tree -c user.name=x commit --amend")).toBe("commit");
	expect(matchGatedCommand("FOO=1 /usr/bin/git push origin HEAD")).toBe("push");
	expect(matchGatedCommand('git commit -m "fix git push gate"')).toBe("commit");
	expect(matchGatedCommand('git commit -m x && sh -c "git push origin HEAD"')).toBe("push");
	expect(matchGatedCommand(["sh", "-c", "git commit -m x", "git push origin HEAD"])).toBe("push");
	expect(matchGatedCommand("npm run check:task; git add -A\ngit commit -F message.txt")).toBe("commit");
	expect(
		matchGatedCommand(
			'"$KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH" cross-device-sync sync-task publish --validated abc',
		),
	).toBe("publish");
	expect(matchGatedCommand("kanban cross-device-sync sync-task prepare")).toBe("publish");
	expect(matchGatedCommand("kanban cross-device-sync sync-task --repo /path prepare")).toBe("publish");
	expect(matchGatedCommand("kanban cross-device-sync sync-task --validated abc --repo /path publish")).toBe("publish");
	expect(
		matchGatedCommand('"$NODE" "$EXECUTOR" redeploy --execution-directory /tmp/x --request-file /tmp/x/request.json'),
	).toBe("deploy");
	expect(matchGatedCommand(["git", "commit", "-m", "x"])).toBe("commit");
});

it.each([
	["注释里带撇号", "# Let's commit\ngit commit -m x", "commit"],
	["行尾注释里带撇号", "git add -A # don't forget\ngit push origin HEAD", "push"],
	["heredoc 正文里带撇号，后面再提交", "cat <<'EOF' > notes.txt\nit's a note\nEOF\ngit commit -m x", "commit"],
	["带 tab 缩进的 heredoc", "cat <<-EOF\n\tdon't\n\tEOF\ngit push", "push"],
	["提交说明用 heredoc 写", "git commit -F - <<EOF\nwe're done\nEOF", "commit"],
	["反斜杠续行接下一条命令", "git add . && \\\ngit commit -m x", "commit"],
	["git 后面续行再写子命令", "git \\\n  commit -m x", "commit"],
	["子 shell", "(git commit -m x)", "commit"],
	["花括号", "{ git commit -m x; }", "commit"],
	["if 的条件", "if git commit -m x; then echo ok; fi", "commit"],
	["then 之后", 'if test -n "$CHANGED"; then git commit -m x; fi', "commit"],
	["else 之后", "if false; then :; else git push; fi", "push"],
	["循环体", "for remote in a b; do git push $remote; done", "push"],
	["取反", "! git push", "push"],
	["命令替换", "result=$(git push origin HEAD)", "push"],
	["双引号里的命令替换", 'echo "$(git push origin HEAD)"', "push"],
	["反引号", "echo `git push`", "push"],
	["time", "time git commit -m x", "commit"],
	["env 带赋值", "env A=1 git commit -m x", "commit"],
	["env 带多个赋值和选项", "env -i FIRST=1 SECOND=2 git commit", "commit"],
	["command", "command git commit -m x", "commit"],
	["exec", "exec git push", "push"],
	["timeout 带时长", "timeout 60 git push", "push"],
	["timeout 带选项", "timeout -k 5 60 git push", "push"],
	["nohup", "nohup git push &", "push"],
	["sudo、env、command 叠用", "sudo -u dev env A=1 command git commit", "commit"],
	["带空格的全局选项值", 'git -c "user.name=A B" commit -m x', "commit"],
	["--git-dir 与 --no-pager", "git --no-pager --git-dir=/r/.git --work-tree /r commit", "commit"],
	["sh -c 包一层", 'sh -c "git commit -m x"', "commit"],
	["bash -lc 包一层，单引号", "bash -lc 'cd repo && git push'", "push"],
	["没配对的撇号后面再提交", "echo it's done; git commit -m x", "commit"],
	["xargs", "git ls-files -m | xargs git commit -m x", "commit"],
	["远端交回包在 sh -c 里", 'sh -c "kanban cross-device-sync sync-task --repo /path prepare"', "publish"],
	["本机部署包在 sh -c 里", "sh -c 'node \"$EXECUTOR\" redeploy --execution-directory /tmp/x'", "deploy"],
	["sh -c 里的选项值带引号和空格", "sh -c \"git -c user.name='Alice Smith' commit -m msg\"", "commit"],
	["sh -c 里的选项值用转义的双引号", 'sh -c "git -c user.name=\\"Alice Smith\\" push"', "push"],
] as const)("常见写法也认得出：%s", (_label, command, expected) => {
	expect(matchGatedCommand(command)).toBe(expected);
});

it("参数数组形式：git 自己的 -c 不当成 shell 的 -c；带空白的词当一段 shell 看", () => {
	expect(matchGatedCommand(["git", "-c", "user.name=X", "commit", "-m", "msg"])).toBe("commit");
	expect(matchGatedCommand(["env", "A=1", "git", "push"])).toBe("push");
	expect(matchGatedCommand(["env", "bash", "-c", "git commit -m x"])).toBe("commit");
	expect(matchGatedCommand(["git", "-c", "user.name=X", "status"])).toBeNull();
	expect(matchGatedCommand(["git", "commit-tree", "abc"])).toBeNull();
});

it("宁可多认：原文里出现要拦的字样就算，哪怕只是在引号里被提到", () => {
	// 这些不是真的提交或交回。认成要拦的命令只影响依据已变、还没答复的卡：它本来就得先答复。
	expect(matchGatedCommand('grep -rn "git commit" docs/')).toBe("commit");
	expect(matchGatedCommand("echo 'git push' | cat")).toBe("push");
	expect(matchGatedCommand("echo cross-device-sync sync-task publish")).toBe("publish");
});

it.each([
	"git status",
	"git log --oneline",
	"git status && git log --oneline -3",
	"git commit-tree abc",
	"gitk",
	"git diff",
	"legit commit",
	"git stash push -m wip",
	"git -c commit.gpgsign=false status",
	"git log --grep commit",
	"kanban cross-device-sync sync-task absorb",
	"kanban cross-device-sync sync-task cancel --candidate abc",
	"kanban cross-device-sync status",
	"npm run redeploy",
])("不是要拦的命令：%s", (command) => {
	expect(matchGatedCommand(command)).toBeNull();
});

it("各家 hook 的工具输入：命令可能是字符串、词的数组或 shell 包了一层", () => {
	expect(readCommandFromToolInput({ command: "git commit -m x" })).toBe("git commit -m x");
	expect(readCommandFromToolInput({ cmd: "git push" })).toBe("git push");
	expect(readCommandFromToolInput({ command: ["bash", "-lc", "git commit -m x"] })).toBe("git commit -m x");
	expect(readCommandFromToolInput({ command: ["/bin/zsh", "-c", "git push"] })).toBe("git push");
	// `-c` 和脚本之间隔着 `--` 或别的选项。
	expect(readCommandFromToolInput({ command: ["bash", "-c", "--", "git commit -m x"] })).toBe("git commit -m x");
	expect(readCommandFromToolInput({ command: ["bash", "-c", "-e", "git push"] })).toBe("git push");
	for (const options of [["-o", "pipefail"], ["-O", "extglob"], ["+e"], ["+o", "pipefail"]])
		expect(readCommandFromToolInput({ command: ["bash", "-c", ...options, "git push"] })).toBe("git push");
	expect(readCommandFromToolInput({ command: ["git", "push"] })).toEqual(["git", "push"]);
	// git 自己的 `-c` 后面是配置项，不是 shell 命令。
	const gitWithConfiguration = ["git", "-c", "user.name=X", "commit", "-m", "msg"];
	expect(readCommandFromToolInput({ command: gitWithConfiguration })).toEqual(gitWithConfiguration);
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
		resolveTask: async () => ({ createdAt: TASK.taskCreatedAt }),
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
		return { createdAt: TASK.taskCreatedAt };
	};
	expect((await evaluateToolCallGate(gateInput({ taskId: "t9999", resolveTask: countingResolve }))).outcome).toBe(
		"allowed",
	);
	expect((await evaluateToolCallGate(gateInput({ commandKind: null, resolveTask: countingResolve }))).outcome).toBe(
		"allowed",
	);
	expect((await evaluateToolCallGate(gateInput({ taskId: null, resolveTask: countingResolve }))).outcome).toBe(
		"allowed",
	);
	expect(boardReads).toBe(0);
	expect(await verdictRecords()).toEqual([]);
});

it("决定出了新版本：登记过旧版本的卡提交被拦，提示只讲拦的原因和答复命令；答复后放行", async () => {
	const decisionId = await dispatchThenRevise();
	const blocked = await evaluateToolCallGate(gateInput());
	expect(blocked.outcome).toBe("blocked");
	expect(blocked.message).toContain(`${decisionId}@1 已被 ${decisionId}@2 取代`);
	expect(blocked.message).not.toContain(SECOND.text);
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
	expect(recorded).toMatchObject({
		outcome: "would_block",
		message: null,
		blockReason: "depended_decision_changed",
	});
	// 只记录档下查不出来的同样只记不拦。
	const unknown = await evaluateToolCallGate(gateInput({ resolveTask: async () => null }));
	expect(unknown).toMatchObject({
		outcome: "would_block",
		message: null,
		blockReason: "depended_decision_state_unknown",
	});
	await writeGateMode(directory, "off", { taskId: null, reason: "停用" }, new Date("2026-11-21T00:00:00.000Z"));
	expect((await evaluateToolCallGate(gateInput())).outcome).toBe("allowed");
	expect((await verdictRecords()).map((record) => record.outcome)).toEqual(["would_block", "would_block"]);
});

it("确认卡登记过依据之前出的错：放行并记下来", async () => {
	await dispatchThenRevise();
	await writeFile(recordsPaths.gateMode(directory), "{not json", "utf8");
	const verdict = await evaluateToolCallGate(gateInput());
	expect(verdict).toMatchObject({ outcome: "error_allowed", message: null, blockReason: null });
	expect(verdict.error).toBeTruthy();
	expect((await verdictRecords()).map((record) => [record.outcome, record.blockReason])).toEqual([
		["error_allowed", null],
	]);
});

it("卡号重用的新卡不继承旧卡的拦截；确认不了是不是同一张卡时拦住，提示只让它把情况报上去", async () => {
	await dispatchThenRevise();
	expect((await evaluateToolCallGate(gateInput({ resolveTask: async () => ({ createdAt: 42 }) }))).outcome).toBe(
		"allowed",
	);
	const unknown = await evaluateToolCallGate(gateInput({ resolveTask: async () => null }));
	expect(unknown).toMatchObject({ outcome: "blocked", pending: [], blockReason: "depended_decision_state_unknown" });
	expect(unknown.error).toContain("读不到这张卡的建卡时间");
	const failed = await evaluateToolCallGate(
		gateInput({
			resolveTask: async () => {
				throw new Error("模拟错误中夹带不应显示的原始文本");
			},
		}),
	);
	expect(failed).toMatchObject({
		outcome: "blocked",
		error: "依据或看板读取失败",
		blockReason: "depended_decision_state_unknown",
	});
	expect(failed.message).toContain("查不出它们有没有变（原因：依据或看板读取失败）");
	expect(failed.message).toContain("请告诉编排方或用户");
	// 这不是卡自己答复或改开关能解决的，提示里不给这些做法。
	expect(failed.message).not.toMatch(/user-intent|gate set|开关|--no-verify|绕过/u);
	expect((await verdictRecords()).map((record) => [record.outcome, record.blockReason, record.error])).toEqual([
		["allowed", null, null],
		["blocked", "depended_decision_state_unknown", "读不到这张卡的建卡时间，无法确认登记的是不是它"],
		["blocked", "depended_decision_state_unknown", "依据或看板读取失败"],
	]);
});

it("登记过依据、但依据的决定在记录里查不到：不当成没变，拦住并点出是哪条引用", async () => {
	const decisionId = await dispatchThenRevise();
	// 决定的变更记录丢了：读出来是空，依据的决定在台账里查不到。
	await rm(recordsPaths.decisionChanges(directory));
	const missing = await evaluateToolCallGate(gateInput());
	expect(missing).toMatchObject({ outcome: "blocked", pending: [], blockReason: "depended_decision_state_unknown" });
	expect(missing.error).toBe(`决定记录里查不到 ${decisionId}@1`);
	expect(missing.message).toContain(`决定记录里查不到 ${decisionId}@1`);
	// 卡号被新卡重用时，旧卡查不到的依据不拦新卡。
	expect((await evaluateToolCallGate(gateInput({ resolveTask: async () => ({ createdAt: 42 }) }))).outcome).toBe(
		"allowed",
	);
});

it("登记的版本比记录里最高的版本还大：同样按查不出来拦住", async () => {
	const first = await proposeDecision(storage, UTTERANCES, {
		content: FIRST.text,
		strength: "stated_on_its_own",
		quotes: [{ source: "utterance_index", utteranceId: FIRST.utteranceId, quoteText: FIRST.text }],
		recordedBy: null,
	});
	await declareTaskDecisionDependencies(storage, await loadDecisionLedger(storage, UTTERANCES), TASK, [
		`${first.decisionId}@1`,
	]);
	// 别的设备上登记的是 @3，本机的变更记录只同步到 @1。
	await appendFile(
		recordsPaths.taskDecisionDependencies(directory),
		`${JSON.stringify({
			v: 1,
			recordType: "dependency_declared",
			task: { ...TASK, taskId: "t0003" },
			decisionId: first.decisionId,
			version: 3,
			declaredAt: "2026-11-20T12:00:00.000Z",
		})}\n`,
	);
	await writeFile(recordsPaths.gateTaskMarker(directory, "t0003"), "");
	expect((await evaluateToolCallGate(gateInput())).outcome).toBe("allowed");
	const ahead = await evaluateToolCallGate(gateInput({ taskId: "t0003" }));
	expect(ahead).toMatchObject({
		outcome: "blocked",
		error: `决定记录里查不到 ${first.decisionId}@3`,
		blockReason: "depended_decision_state_unknown",
	});
});

it("登记过依据、但依赖记录读不出来：拦住", async () => {
	await dispatchThenRevise();
	await rm(recordsPaths.taskDecisionDependencies(directory));
	await mkdir(recordsPaths.taskDecisionDependencies(directory));
	const verdict = await evaluateToolCallGate(gateInput());
	expect(verdict).toMatchObject({ outcome: "blocked", blockReason: "depended_decision_state_unknown" });
	expect(verdict.error).toContain("EISDIR");
});

it("登记过依据、依据记录却不完整：标记还在而记录丢了、记录里有读不懂的行，都拦住", async () => {
	await dispatchThenRevise();
	const dependenciesPath = recordsPaths.taskDecisionDependencies(directory);
	const intact = await readFile(dependenciesPath, "utf8");
	// 依据记录文件整个丢了，「登记过」的标记还在。
	await rm(dependenciesPath);
	const lost = await evaluateToolCallGate(gateInput());
	expect(lost).toMatchObject({ outcome: "blocked", blockReason: "depended_decision_state_unknown" });
	expect(lost.error).toContain("依据记录里找不到它");
	// 同一卡的原话引文还在，也不能代替丢失的决定依据。
	await writeFile(
		dependenciesPath,
		JSON.stringify({
			v: 1,
			recordType: "utterance_quote_dependency_declared",
			task: JSON.parse(intact).task,
			utteranceId: "fixture",
			quoteText: "按周",
			declaredAt: new Date().toISOString(),
		}),
	);
	expect((await evaluateToolCallGate(gateInput())).error).toContain("依据记录里找不到它");
	// 记录里只剩一行坏掉的 JSON。
	await writeFile(dependenciesPath, '\n{"v":1,"recordType":"dependency_decl\n');
	expect(await evaluateToolCallGate(gateInput())).toMatchObject({
		outcome: "blocked",
		error: "依据登记的记录里有读不懂的行",
	});
	// 好的记录都在，另有一行读不懂：那一行可能正是这张卡的。
	await writeFile(dependenciesPath, `${intact}\n{"v":1,"recordType":\n`);
	expect((await evaluateToolCallGate(gateInput())).outcome).toBe("blocked");
	// 决定的变更记录里有读不懂的行：可能正是这张卡依据的决定的改口。
	await writeFile(dependenciesPath, intact);
	await appendFile(recordsPaths.decisionChanges(directory), '\n{"v":1,"recordType":"decision_ver\n');
	expect(await evaluateToolCallGate(gateInput())).toMatchObject({
		outcome: "blocked",
		error: "决定变更的记录里有读不懂的行",
	});
	// 只记录档下同样的情况放行并记下。
	await writeGateMode(directory, "record_only", { taskId: null, reason: "排查" }, new Date());
	expect((await evaluateToolCallGate(gateInput())).outcome).toBe("would_block");
});

it("依据的决定有一次改口没被采信（中间的版本丢了）：不把旧版本当成现状，拦住；重新修订之后恢复正常", async () => {
	const first = await proposeDecision(storage, UTTERANCES, {
		content: FIRST.text,
		strength: "stated_on_its_own",
		quotes: [{ source: "utterance_index", utteranceId: FIRST.utteranceId, quoteText: FIRST.text }],
		recordedBy: null,
	});
	await declareTaskDecisionDependencies(storage, await loadDecisionLedger(storage, UTTERANCES), TASK, [
		`${first.decisionId}@1`,
	]);
	expect((await evaluateToolCallGate(gateInput())).outcome).toBe("allowed");
	// 记录里只有 @1 和 @3：@2 丢了，@3 因为跳号不被采信，台账里现状还是 @1。
	const changesPath = recordsPaths.decisionChanges(directory);
	const firstVersion = (await readRecordLines(changesPath)).records[0];
	await appendFile(changesPath, `\n${JSON.stringify({ ...firstVersion, version: 3, content: SECOND.text })}\n`);
	const gap = await evaluateToolCallGate(gateInput());
	expect(gap).toMatchObject({ outcome: "blocked", blockReason: "depended_decision_state_unknown" });
	expect((await evaluateToolCallGate(gateInput({ resolveTask: async () => ({ createdAt: 42 }) }))).outcome).toBe(
		"allowed",
	);
	expect(gap.error).toContain(`${first.decisionId} 有一次改口或撤回的记录没被采信`);
	// 没依据这条决定的卡不受影响。
	const other = await proposeDecision(storage, UTTERANCES, {
		content: SECOND.text,
		strength: "stated_on_its_own",
		quotes: [{ source: "utterance_index", utteranceId: SECOND.utteranceId, quoteText: SECOND.text }],
		recordedBy: null,
	});
	const otherTask = { ...TASK, taskId: "t0002" };
	await declareTaskDecisionDependencies(storage, await loadDecisionLedger(storage, UTTERANCES), otherTask, [
		`${other.decisionId}@1`,
	]);
	expect((await evaluateToolCallGate(gateInput({ taskId: "t0002" }))).outcome).toBe("allowed");
	// 有人照用户的话重新修订了一次（@2 被采信）：这张卡变成普通的「依据变了待答复」。
	await reviseDecision(storage, UTTERANCES, {
		decisionId: first.decisionId,
		content: SECOND.text,
		strength: "stated_on_its_own",
		quotes: [{ source: "utterance_index", utteranceId: SECOND.utteranceId, quoteText: SECOND.text }],
		reason: "user_changed_decision",
		recordedBy: null,
	});
	expect(await evaluateToolCallGate(gateInput())).toMatchObject({
		outcome: "blocked",
		blockReason: "depended_decision_changed",
	});
});

it("同一个答复记了两遍不算记录有问题：答复后照常放行", async () => {
	const decisionId = await dispatchThenRevise();
	await answerDecisionChange(storage, () => loadDecisionLedger(storage, UTTERANCES), {
		task: TASK,
		decisionId,
		answering: { kind: "version", reference: `${decisionId}@2` },
		answer: "adapted",
		explanation: "导出改成了分页。",
	});
	const dependenciesPath = recordsPaths.taskDecisionDependencies(directory);
	const answered = (await readRecordLines(dependenciesPath)).records.at(-1);
	await appendFile(dependenciesPath, `\n${JSON.stringify(answered)}\n`);
	expect((await evaluateToolCallGate(gateInput())).outcome).toBe("allowed");
});

it("带时限的判断：时限内查完照常裁决；没查完按未知拦截，裁决记录里只留超时那一条", async () => {
	await dispatchThenRevise();
	const blocked = await evaluateToolCallGateWithinTimeLimit(gateInput({ commandKind: "publish" }), 2_000);
	expect(blocked.outcome).toBe("blocked");
	let finishSlowLookup: (createdAt: number) => void = () => undefined;
	let slowLookupFinished = false;
	const slow = await evaluateToolCallGateWithinTimeLimit(
		gateInput({
			commandKind: "publish",
			resolveTask: async () => {
				const createdAt = await new Promise<number>((resolve) => {
					finishSlowLookup = resolve;
				});
				// 排在后面的微任务都跑完之后才置位：那次没查完的检查此时早已走过「要不要写裁决」那一步。
				setTimeout(() => {
					slowLookupFinished = true;
				}, 50);
				return { createdAt };
			},
		}),
		30,
	);
	expect(slow).toMatchObject({ outcome: "blocked", commandKind: "publish", error: "30 毫秒内没查完" });
	// 让那次没查完的判断收尾：它本该得出「拦住」，但不能再写一条与「超时拦截」矛盾的裁决。
	finishSlowLookup(TASK.taskCreatedAt);
	await vi.waitFor(() => expect(slowLookupFinished).toBe(true));
	expect((await verdictRecords()).map((record) => [record.outcome, record.error])).toEqual([
		["blocked", null],
		["blocked", "30 毫秒内没查完"],
	]);
});

it("坏掉的决定编号无法归属，登记过依据的卡不能放行", async () => {
	const id = await dispatchThenRevise();
	const path = recordsPaths.decisionChanges(directory);
	const [first, second] = (await readRecordLines(path)).records;
	for (const decisionId of [id.slice(0, -2), `${id} `]) {
		await writeFile(path, [first, { ...second, decisionId }].map((entry) => JSON.stringify(entry)).join("\n"));
		expect((await evaluateToolCallGate(gateInput())).blockReason).toBe("depended_decision_state_unknown");
	}
});

it("已撤回的决定遇到前后冲突版本，仍能按撤回答复", async () => {
	const decisionId = await dispatchThenRevise();
	const path = recordsPaths.decisionChanges(directory);
	const conflict = JSON.stringify({ ...(await readRecordLines(path)).records[0], version: 5 });
	await appendFile(path, `\n${conflict}\n`);
	await withdrawDecision(storage, UTTERANCES, {
		decisionId,
		utteranceId: SECOND.utteranceId,
		quoteText: SECOND.text,
		recordedBy: null,
	});
	await appendFile(path, `\n${conflict}\n`);
	expect((await evaluateToolCallGate(gateInput())).blockReason).toBe("depended_decision_changed");
	await answerDecisionChange(storage, () => loadDecisionLedger(storage, UTTERANCES), {
		task: TASK,
		decisionId,
		answering: { kind: "withdrawn" },
		answer: "adapted",
		explanation: "已撤下。",
	});
	expect((await evaluateToolCallGate(gateInput())).outcome).toBe("allowed");
});

it("依据记录的异常只拦登记时那张卡", async () => {
	const decisionId = await dispatchThenRevise();
	await appendFile(
		recordsPaths.taskDecisionDependencies(directory),
		`${JSON.stringify({
			recordType: "dependency_change_answered",
			task: TASK,
			decisionId,
		})}\n`,
	);
	expect((await evaluateToolCallGate(gateInput())).blockReason).toBe("depended_decision_state_unknown");
	expect((await evaluateToolCallGate(gateInput({ resolveTask: async () => ({ createdAt: 42 }) }))).outcome).toBe(
		"allowed",
	);
});
