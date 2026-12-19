// 提交、推送、公开交回、本机部署之前的拦截判断。由 agent 的工具调用 hook 和发布命令调用。
// 每次工具调用都会经过这里，所以按从便宜到贵的顺序判断：先看命令（不读任何文件），再看这张卡有没有登记过依据
// （只看一个空文件在不在），登记过的才去读记录。得出「这张卡确实被拦」之前出的任何错都放行并记下来。
import { projectDecisionLedger } from "./decision-ledger";
import {
	AGENT_FACING_KANBAN_COMMAND_PREFIX,
	appendRecordLines,
	isPlainRecord,
	readJsonFileIfPresent,
	readRecordLines,
	recordsPaths,
	writeJsonFileAtomic,
} from "./records-storage";
import {
	findPendingDecisionChanges,
	hasTaskIdDeclaredAnyDependency,
	type PendingDecisionChange,
	projectTaskDecisionDependencies,
} from "./task-decision-dependencies";

export const GATED_COMMAND_KINDS = ["commit", "push", "publish", "deploy"] as const;
export type GatedCommandKind = (typeof GATED_COMMAND_KINDS)[number];

const GATED_COMMAND_KIND_LABELS: Record<GatedCommandKind, string> = {
	commit: "提交",
	push: "推送",
	publish: "公开交回",
	deploy: "本机部署",
};

/** 按 shell 的引号规则把一行命令拆成若干段（`&&`、`||`、`;`、`|`、换行分隔），每段是一串词。 */
function splitCommandIntoSegments(command: string): string[][] {
	const segments: string[][] = [];
	let words: string[] = [];
	let word = "";
	let hasWord = false;
	let quote: '"' | "'" | null = null;
	const endWord = () => {
		if (hasWord) words.push(word);
		word = "";
		hasWord = false;
	};
	const endSegment = () => {
		endWord();
		if (words.length > 0) segments.push(words);
		words = [];
	};
	for (let index = 0; index < command.length; index += 1) {
		const character = command[index] ?? "";
		if (quote) {
			if (character === quote) quote = null;
			else if (character === "\\" && quote === '"' && index + 1 < command.length) {
				index += 1;
				word += command[index] ?? "";
			} else word += character;
			continue;
		}
		if (character === '"' || character === "'") {
			quote = character;
			hasWord = true;
		} else if (character === "\\" && index + 1 < command.length) {
			index += 1;
			word += command[index] ?? "";
			hasWord = true;
		} else if (character === "\n" || character === ";" || character === "|" || character === "&") {
			endSegment();
		} else if (character === " " || character === "\t") {
			endWord();
		} else {
			word += character;
			hasWord = true;
		}
	}
	endSegment();
	return segments;
}

const GIT_GLOBAL_OPTIONS_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);
const DEPLOYMENT_ENTRY_SUBCOMMANDS = new Set(["redeploy", "prepare-redeployment", "start-redeployment"]);

function basename(word: string): string {
	return word.slice(word.lastIndexOf("/") + 1);
}

function matchSegment(words: readonly string[]): GatedCommandKind | null {
	// 跳过开头的环境变量赋值（FOO=bar git commit）。
	let start = 0;
	while (start < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[start] ?? "")) start += 1;
	const head = words[start];
	if (!head) return null;
	if (basename(head) === "git") {
		let index = start + 1;
		while (index < words.length) {
			const option = words[index] ?? "";
			if (!option.startsWith("-")) break;
			index += GIT_GLOBAL_OPTIONS_WITH_VALUE.has(option) ? 2 : 1;
		}
		const subcommand = words[index];
		return subcommand === "commit" ? "commit" : subcommand === "push" ? "push" : null;
	}
	const rest = words.slice(start);
	const syncTaskIndex = rest.findIndex(
		(word, index) => word === "sync-task" && index > 0 && rest[index - 1] === "cross-device-sync",
	);
	if (syncTaskIndex !== -1) {
		const mode = rest[syncTaskIndex + 1];
		if (mode === "prepare" || mode === "publish") return "publish";
	}
	if (
		rest.some((word) => DEPLOYMENT_ENTRY_SUBCOMMANDS.has(word)) &&
		rest.some((word) => word === "--execution-directory" || word.startsWith("--execution-directory="))
	)
		return "deploy";
	return null;
}

/**
 * 这条命令是不是要拦的那几种。只看字面上直接执行的命令：
 * 引号里的字样不算（`grep "git commit"` 不是提交）；包在 `sh -c "…"`、脚本文件或别名里的认不出来。
 */
export function matchGatedCommand(command: string | readonly string[]): GatedCommandKind | null {
	const segments = typeof command === "string" ? splitCommandIntoSegments(command) : [[...command]];
	for (const words of segments) {
		const kind = matchSegment(words);
		if (kind) return kind;
	}
	return null;
}

/** 从各家 hook 的工具输入里取出命令：可能是字符串，也可能是词的数组，字段名是 `command` 或 `cmd`。 */
export function readCommandFromToolInput(toolInput: unknown): string | readonly string[] | null {
	if (!isPlainRecord(toolInput)) return null;
	for (const key of ["command", "cmd"]) {
		const value = toolInput[key];
		if (typeof value === "string" && value.trim()) return value;
		if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string")) {
			// `["bash", "-lc", "git commit …"]` 这种形状：真正的命令是最后那个字符串。
			const strings = value as string[];
			const shellIndex = strings.findIndex((item) => /^-[a-z]*c$/u.test(item));
			const script = shellIndex !== -1 ? strings[shellIndex + 1] : undefined;
			return script ?? strings;
		}
	}
	return null;
}

export const GATE_MODES = ["off", "record_only", "block"] as const;
export type GateMode = (typeof GATE_MODES)[number];

/** 开关没设过、或里面的值不认识时是「拦」。文件本身读不出来会抛错，由调用方按出错处理（放行并记下来）。 */
export async function readGateMode(rootDirectory: string): Promise<GateMode> {
	const stored = await readJsonFileIfPresent(recordsPaths.gateMode(rootDirectory));
	const mode = isPlainRecord(stored) ? stored.mode : undefined;
	return GATE_MODES.includes(mode as GateMode) ? (mode as GateMode) : "block";
}

export async function writeGateMode(
	rootDirectory: string,
	mode: GateMode,
	changedBy: { taskId: string | null; reason: string },
	now: Date,
): Promise<void> {
	await writeJsonFileAtomic(recordsPaths.gateMode(rootDirectory), {
		mode,
		changedAt: now.toISOString(),
		changedBy,
	});
	await appendRecordLines(recordsPaths.gateVerdicts(rootDirectory), [
		{ v: 1, recordType: "gate_mode_changed", mode, at: now.toISOString(), changedBy },
	]);
}

export type GateOutcome = "allowed" | "blocked" | "would_block" | "error_allowed";

export interface GateVerdict {
	outcome: GateOutcome;
	commandKind: GatedCommandKind | null;
	pending: PendingDecisionChange[];
	/** 拦住时给 agent 看的话；其余情况为 null。 */
	message: string | null;
	error: string | null;
}

const ALLOWED_WITHOUT_RECORD: GateVerdict = {
	outcome: "allowed",
	commandKind: null,
	pending: [],
	message: null,
	error: null,
};

const MAXIMUM_CONTENT_CHARACTERS_IN_MESSAGE = 160;

/** 拦截提示只写三件事：谁拦的、为什么、用哪条命令答复。不提别的做法。 */
export function formatGateBlockMessage(
	commandKind: GatedCommandKind,
	pending: readonly PendingDecisionChange[],
): string {
	const lines = [
		`「原话与决定」拦下了这次${GATED_COMMAND_KIND_LABELS[commandKind]}：这张卡依据的决定变了，还没有答复。`,
	];
	for (const change of pending) {
		if (change.change.kind === "withdrawn") {
			lines.push(`- ${change.dependedReference} 已被用户撤回。`);
			lines.push(
				`  答复：${AGENT_FACING_KANBAN_COMMAND_PREFIX} user-intent answer --decision ${change.decisionId} --answering withdrawn --answer <not_affected|adapted> --explanation "<一句话>"`,
			);
			continue;
		}
		const content = change.change.currentContent;
		const shown =
			content.length > MAXIMUM_CONTENT_CHARACTERS_IN_MESSAGE
				? `${content.slice(0, MAXIMUM_CONTENT_CHARACTERS_IN_MESSAGE)}…`
				: content;
		lines.push(`- ${change.dependedReference} 已被 ${change.change.currentReference} 取代：${shown}`);
		lines.push(
			`  答复：${AGENT_FACING_KANBAN_COMMAND_PREFIX} user-intent answer --decision ${change.decisionId} --answering ${change.change.currentReference} --answer <not_affected|adapted> --explanation "<一句话>"`,
		);
	}
	lines.push(
		"只需回答一个问题：新的决定影响不影响你，影响的话怎么改。先单独运行答复命令，再重试；答复和这次的命令写在同一条里还是会被拦。",
	);
	return lines.join("\n");
}

export interface GateEvaluationInput {
	rootDirectory: string;
	/** 卡号（不是会话 ID）。没有卡号的进程不拦。 */
	taskId: string | null;
	commandKind: GatedCommandKind | null;
	/** 读出这张卡此刻的建卡时间，用来排除卡号重用；读不到时抛错或返回 null。只在确实有待答复的变更时才调用。 */
	resolveTaskCreatedAt: () => Promise<number | null>;
	now: () => Date;
}

async function recordVerdict(input: GateEvaluationInput, verdict: GateVerdict, startedAt: number, mode: GateMode) {
	await appendRecordLines(recordsPaths.gateVerdicts(input.rootDirectory), [
		{
			v: 1,
			recordType: "gate_verdict",
			at: input.now().toISOString(),
			taskId: input.taskId,
			commandKind: verdict.commandKind,
			mode,
			outcome: verdict.outcome,
			pendingReferences: verdict.pending.map((change) => change.dependedReference),
			elapsedMs: Date.now() - startedAt,
			error: verdict.error,
		},
	]).catch(() => undefined);
}

/**
 * 判断一次要拦的操作放不放行。没登记过依据的卡不读任何记录、也不留记录；登记过的每次裁决都记下来。
 * 决定的状态只看变更记录里的版本和撤回，不需要原话索引。
 */
export async function evaluateToolCallGate(input: GateEvaluationInput): Promise<GateVerdict> {
	if (!input.commandKind || !input.taskId) return ALLOWED_WITHOUT_RECORD;
	const startedAt = Date.now();
	const commandKind = input.commandKind;
	let mode: GateMode = "block";
	try {
		mode = await readGateMode(input.rootDirectory);
		if (mode === "off") return ALLOWED_WITHOUT_RECORD;
		if (!(await hasTaskIdDeclaredAnyDependency(input.rootDirectory, input.taskId))) return ALLOWED_WITHOUT_RECORD;
		const dependencyRead = await readRecordLines(recordsPaths.taskDecisionDependencies(input.rootDirectory));
		const changeRead = await readRecordLines(recordsPaths.decisionChanges(input.rootDirectory));
		const ledger = projectDecisionLedger(changeRead.records, []);
		const ofThisTaskId = projectTaskDecisionDependencies(dependencyRead.records).dependencies.filter(
			(dependency) => dependency.task.taskId === input.taskId,
		);
		let pending = findPendingDecisionChanges(ledger, ofThisTaskId);
		if (pending.length > 0) {
			const taskCreatedAt = await input.resolveTaskCreatedAt();
			if (taskCreatedAt === null) throw new Error("读不到这张卡的建卡时间，无法确认登记的是不是它");
			pending = pending.filter((change) => change.task.taskCreatedAt === taskCreatedAt);
		}
		const verdict: GateVerdict =
			pending.length === 0
				? { outcome: "allowed", commandKind, pending: [], message: null, error: null }
				: {
						outcome: mode === "block" ? "blocked" : "would_block",
						commandKind,
						pending,
						message: mode === "block" ? formatGateBlockMessage(commandKind, pending) : null,
						error: null,
					};
		await recordVerdict(input, verdict, startedAt, mode);
		return verdict;
	} catch (error) {
		const verdict: GateVerdict = {
			outcome: "error_allowed",
			commandKind,
			pending: [],
			message: null,
			error: error instanceof Error ? error.message : String(error),
		};
		await recordVerdict(input, verdict, startedAt, mode);
		return verdict;
	}
}

/**
 * 同上，但给一个时限：发布命令在主线锁里调用它，不能让别人等。
 * 时限内没查完按出错放行，并留下一条裁决记录，巡检会把它报出来。
 */
export async function evaluateToolCallGateWithinTimeLimit(
	input: GateEvaluationInput,
	timeLimitMs: number,
): Promise<GateVerdict> {
	if (!input.commandKind || !input.taskId) return ALLOWED_WITHOUT_RECORD;
	const startedAt = Date.now();
	let timer: NodeJS.Timeout | undefined;
	const timedOut = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), timeLimitMs);
	});
	try {
		const verdict = await Promise.race([evaluateToolCallGate(input), timedOut]);
		if (verdict) return verdict;
		const timeoutVerdict: GateVerdict = {
			outcome: "error_allowed",
			commandKind: input.commandKind,
			pending: [],
			message: null,
			error: `${timeLimitMs} 毫秒内没查完`,
		};
		await recordVerdict(input, timeoutVerdict, startedAt, "block");
		return timeoutVerdict;
	} finally {
		clearTimeout(timer);
	}
}
