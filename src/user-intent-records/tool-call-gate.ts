// 提交、推送、远端交回、本机部署之前的拦截判断。由 agent 的工具调用 hook 和发布命令调用。
// 每次工具调用都会经过这里，所以按从便宜到贵的顺序判断：先看命令（不读任何文件），再看这张卡有没有登记过依据
// （只看一个空文件在不在），登记过的才去读记录。确认登记过依据之前出的错放行并记下来；
// 确认之后查不出依据有没有变的，按拦住处理。
import { findDecisionsWithUnappliedChange, projectDecisionLedger } from "./decision-ledger";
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
	DECISION_CHANGE_ANSWER_GUIDANCE,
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
	publish: "远端交回",
	deploy: "本机部署",
};

/** 反斜杠接换行是续行。先并成空格，后面两层识别都在并完的原文上做（`git add . && \` 换行 `git commit`）。 */
function joinLineContinuations(command: string): string {
	return command.replace(/\\\r?\n/gu, " ");
}

interface PendingHeredoc {
	delimiter: string;
	/** `<<-`：正文和结束行开头的 tab 不算。 */
	stripLeadingTabs: boolean;
}

/** 读出 `<<` 后面的结束词（可带引号）。`start` 指向 `<<` 之后的第一个字符。 */
function readHeredocOperator(command: string, start: number): PendingHeredoc & { nextIndex: number } {
	let index = start;
	const stripLeadingTabs = command[index] === "-";
	if (stripLeadingTabs) index += 1;
	while (command[index] === " " || command[index] === "\t") index += 1;
	let delimiter = "";
	for (; index < command.length; index += 1) {
		const character = command[index] ?? "";
		if (/[\s;&|()<>]/u.test(character)) break;
		if (character === "'" || character === '"') {
			const close = command.indexOf(character, index + 1);
			if (close === -1) return { delimiter: "", stripLeadingTabs, nextIndex: command.length };
			delimiter += command.slice(index + 1, close);
			index = close;
		} else if (character === "\\" && index + 1 < command.length) {
			index += 1;
			delimiter += command[index] ?? "";
		} else delimiter += character;
	}
	return { delimiter, stripLeadingTabs, nextIndex: index };
}

/** 跳过若干段 heredoc 正文，返回正文之后第一个字符的位置。找不到结束行就跳到末尾（兜底那一层照样看得到原文）。 */
function skipHeredocBodies(command: string, start: number, heredocs: readonly PendingHeredoc[]): number {
	let position = start;
	for (const heredoc of heredocs) {
		while (position < command.length) {
			const lineEnd = command.indexOf("\n", position);
			let line = command.slice(position, lineEnd === -1 ? command.length : lineEnd).replace(/\r$/u, "");
			if (heredoc.stripLeadingTabs) line = line.replace(/^\t+/u, "");
			position = lineEnd === -1 ? command.length : lineEnd + 1;
			if (line === heredoc.delimiter) break;
		}
	}
	return position;
}

/**
 * 按 shell 的引号规则把命令拆成若干段，每段是一串词。分隔：换行、`;`、`&`、`|`、`(`、`)`、反引号，
 * 以及词首的 `{`、`}`（`$(…)` 因此也会断开）。词首的 `#` 到行尾是注释；heredoc 正文整段跳过：
 * 这两处常带撇号，不剥掉的话撇号会被当成引号开头，把后面真正的命令吞掉。
 */
function splitCommandIntoSegments(command: string): string[][] {
	const segments: string[][] = [];
	let words: string[] = [];
	let word = "";
	let hasWord = false;
	let quote: '"' | "'" | null = null;
	let pendingHeredocs: PendingHeredoc[] = [];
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
		} else if (character === "#" && !hasWord) {
			// 注释到行尾；换行本身留给下一轮当分隔。
			const lineEnd = command.indexOf("\n", index);
			index = (lineEnd === -1 ? command.length : lineEnd) - 1;
		} else if (command.startsWith("<<<", index)) {
			// here-string 不带正文，后面的词照常读。
			endWord();
			index += 2;
		} else if (command.startsWith("<<", index)) {
			endWord();
			const heredoc = readHeredocOperator(command, index + 2);
			if (heredoc.delimiter) pendingHeredocs.push(heredoc);
			index = heredoc.nextIndex - 1;
		} else if (character === "\n") {
			endSegment();
			if (pendingHeredocs.length > 0) {
				index = skipHeredocBodies(command, index + 1, pendingHeredocs) - 1;
				pendingHeredocs = [];
			}
		} else if (";&|()`".includes(character) || ((character === "{" || character === "}") && !hasWord)) {
			endSegment();
		} else if (character === " " || character === "\t" || character === "\r") {
			endWord();
		} else {
			word += character;
			hasWord = true;
		}
	}
	endSegment();
	return segments;
}

const GIT_GLOBAL_OPTIONS_WITH_VALUE = new Set([
	"-C",
	"-c",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--super-prefix",
	"--config-env",
	"--attr-source",
]);
const DEPLOYMENT_ENTRY_SUBCOMMANDS = new Set(["redeploy", "prepare-redeployment", "start-redeployment"]);

/** 段首这些 shell 关键字后面跟的才是命令（`if git commit …; then git push; fi`）。 */
const SHELL_KEYWORDS_BEFORE_COMMAND = new Set(["if", "then", "else", "elif", "do", "while", "until", "!"]);
const ENVIRONMENT_ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*\+?=/u;

/** 前置词：它后面才是真正执行的命令。记下各自哪些选项还带一个值、选项之后还要跳过几个词。 */
const COMMAND_PREFIXES = new Map<string, { optionsWithValue: ReadonlySet<string>; positionalCount: number }>([
	[
		"env",
		{ optionsWithValue: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]), positionalCount: 0 },
	],
	["command", { optionsWithValue: new Set(), positionalCount: 0 }],
	["builtin", { optionsWithValue: new Set(), positionalCount: 0 }],
	["exec", { optionsWithValue: new Set(["-a"]), positionalCount: 0 }],
	["time", { optionsWithValue: new Set(["-f", "--format", "-o", "--output"]), positionalCount: 0 }],
	["nohup", { optionsWithValue: new Set(), positionalCount: 0 }],
	// `timeout 60 git push`：选项之后那个词是时长。
	["timeout", { optionsWithValue: new Set(["-s", "--signal", "-k", "--kill-after"]), positionalCount: 1 }],
	[
		"sudo",
		{
			optionsWithValue: new Set([
				"-u",
				"-g",
				"-h",
				"-p",
				"-C",
				"-D",
				"-R",
				"-T",
				"-U",
				"-r",
				"-t",
				"--user",
				"--group",
			]),
			positionalCount: 0,
		},
	],
]);

const SHELL_PROGRAM_NAMES = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "fish"]);

function basename(word: string): string {
	return word.slice(word.lastIndexOf("/") + 1);
}

/** 跳过段首的关键字、环境变量赋值（`FOO=bar git commit`）和前置词，返回真正命令的位置。 */
function skipCommandPrefixes(words: readonly string[]): number {
	let index = 0;
	while (index < words.length) {
		const word = words[index] ?? "";
		if (SHELL_KEYWORDS_BEFORE_COMMAND.has(word) || ENVIRONMENT_ASSIGNMENT_PATTERN.test(word)) {
			index += 1;
			continue;
		}
		const prefix = COMMAND_PREFIXES.get(basename(word));
		if (!prefix) break;
		index += 1;
		while (index < words.length && (words[index] ?? "").startsWith("-")) {
			const option = words[index] ?? "";
			index += prefix.optionsWithValue.has(option) ? 2 : 1;
			if (option === "--") break;
		}
		index += prefix.positionalCount;
	}
	return index;
}

function matchSegment(words: readonly string[]): GatedCommandKind | null {
	const rest = words.slice(skipCommandPrefixes(words));
	const head = rest[0];
	if (!head) return null;
	if (basename(head) === "git") {
		// 跳过 git 自己的全局选项（`-c k=v`、`-C <目录>`、`--git-dir=…`、`--no-pager` 等），再看子命令。
		let index = 1;
		while (index < rest.length) {
			const option = rest[index] ?? "";
			if (!option.startsWith("-")) break;
			index += GIT_GLOBAL_OPTIONS_WITH_VALUE.has(option) ? 2 : 1;
		}
		const subcommand = rest[index];
		return subcommand === "commit" ? "commit" : subcommand === "push" ? "push" : null;
	}
	const syncTaskIndex = rest.findIndex(
		(word, index) => word === "sync-task" && index > 0 && rest[index - 1] === "cross-device-sync",
	);
	// 模式不一定紧跟在 `sync-task` 后面（`sync-task --repo /path prepare`），所以看它后面所有的词。
	if (syncTaskIndex !== -1 && rest.slice(syncTaskIndex + 1).some((word) => word === "prepare" || word === "publish"))
		return "publish";
	if (
		rest.some((word) => DEPLOYMENT_ENTRY_SUBCOMMANDS.has(word)) &&
		rest.some((word) => word === "--execution-directory" || word.startsWith("--execution-directory="))
	)
		return "deploy";
	return null;
}

// 一个选项值：不带空白的字符和成对引号里的内容可以混着来（`user.name='A B'`、`"k=v"`、`k=v`）。
// 三种分支按首字符互斥，不会回溯成平方级；长度封顶。
const UNQUOTED_OR_QUOTED_VALUE_SOURCE = String.raw`(?:[^\s"']|"[^"]*"|'[^']*'){1,400}`;
/**
 * `git`（可带全局选项）后面直接是 `commit` 或 `push`。`gitk`、`legit commit`、`git commit-tree`、`git stash push` 都不算。
 * 重复次数都封了顶：每次工具调用都要跑，不能让一条很长的命令把匹配拖成平方级。
 */
const GIT_COMMIT_OR_PUSH_ANYWHERE_PATTERN = new RegExp(
	String.raw`(?<![\w.-])git["']?(?:\s+(?:(?:-[cC]|--(?:git-dir|work-tree|namespace|super-prefix|config-env|attr-source))\s+${UNQUOTED_OR_QUOTED_VALUE_SOURCE}|--?[A-Za-z][\w-]*(?:=${UNQUOTED_OR_QUOTED_VALUE_SOURCE})?)){0,16}\s+["']?(commit|push)(?![\w.-])`,
	"gu",
);
const PUBLICATION_ANYWHERE_PATTERN =
	/cross-device-sync["']?\s+["']?sync-task(?![\w-])[^\n;&|]{0,2000}?(?<![\w-])(?:prepare|publish)(?![\w-])/u;
const DEPLOYMENT_ENTRY_ANYWHERE_PATTERN = /(?<![\w-])(?:redeploy|prepare-redeployment|start-redeployment)(?![\w-])/u;

/** 兜底：不看引号，在整段原文里找要拦的命令字样。分段解析被引号、`sh -c "…"`、没配对的撇号挡住时靠它。 */
function matchAnywhereIgnoringQuotes(text: string): GatedCommandKind | null {
	let commit = false;
	for (const git of text.matchAll(GIT_COMMIT_OR_PUSH_ANYWHERE_PATTERN)) {
		if (git[1] === "push") return "push";
		commit = true;
	}
	if (commit) return "commit";
	if (PUBLICATION_ANYWHERE_PATTERN.test(text)) return "publish";
	if (DEPLOYMENT_ENTRY_ANYWHERE_PATTERN.test(text) && text.includes("--execution-directory")) return "deploy";
	return null;
}

function matchCommandText(command: string): GatedCommandKind | null {
	const joined = joinLineContinuations(command);
	let first: GatedCommandKind | null = null;
	for (const words of splitCommandIntoSegments(joined)) {
		const kind = matchSegment(words);
		if (kind === "push") return kind;
		const head = basename(words[skipCommandPrefixes(words)] ?? "");
		if ((SHELL_PROGRAM_NAMES.has(head) || head === "eval") && matchAnywhereIgnoringQuotes(words.join(" ")) === "push")
			return "push";
		if (kind) first ??= kind;
	}
	return first ?? matchAnywhereIgnoringQuotes(joined);
}

/**
 * 这条命令是不是要拦的那几种。取向是宁可多认、不可漏认：这个判断只对「登记过依据、依据已变、还没答复」的卡起作用，
 * 这种卡本来就得先答复；把一条不是提交的命令认成提交，代价只是提前提示它去答复。漏认则是没答复就提交出去了。
 *
 * 两层：先分段解析（认续行、注释、heredoc、子 shell 与花括号、`if/then`、`env`/`time`/`timeout` 等前置词、
 * git 全局选项）；没认出来再不看引号地在整段原文里找字样。
 *
 * 因此会多认的：命令原文里只要出现这些字样就算，例如 `grep -rn "git commit" docs/`、
 * `echo cross-device-sync sync-task publish`、注释、提交说明或 heredoc 正文里写着 `git push`。
 * 仍然认不出的：藏在脚本文件、别名、变量（`$GIT commit`、`sync-task "$MODE"`）里的；词中间断开的续行。
 */
export function matchGatedCommand(command: string | readonly string[]): GatedCommandKind | null {
	if (typeof command === "string") return matchCommandText(command);
	// 参数数组：整体当一条命令看；带空白的词可能本身是一段 shell（`["env", "bash", "-c", "git commit"]`）。
	const direct = matchSegment(command);
	if (direct) return direct;
	let first: GatedCommandKind | null = null;
	for (const word of command) {
		const kind = /\s/u.test(word) ? matchCommandText(word) : null;
		if (kind === "push") return kind;
		if (kind) first ??= kind;
	}
	return first ?? matchAnywhereIgnoringQuotes(command.join(" "));
}

/** 从各家 hook 的工具输入里取出命令：可能是字符串，也可能是词的数组，字段名是 `command` 或 `cmd`。 */
export function readCommandFromToolInput(toolInput: unknown): string | readonly string[] | null {
	if (!isPlainRecord(toolInput)) return null;
	for (const key of ["command", "cmd"]) {
		const value = toolInput[key];
		if (typeof value === "string" && value.trim()) return value;
		if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string")) {
			const strings = value as string[];
			// `["bash", "-lc", "git commit …"]`：程序是 shell 时，`-c` 后面那个词才是一段 shell 命令。
			// 别的程序不这么读：git 自己也有 `-c`（`["git", "-c", "user.name=X", "commit"]`）。
			if (SHELL_PROGRAM_NAMES.has(basename(strings[0] ?? ""))) {
				const shellIndex = strings.findIndex((item, index) => index > 0 && /^-[a-z]*c$/u.test(item));
				// `-c` 和脚本之间还可以有别的选项或 `--`（`["bash", "-c", "--", "git commit"]`）：取后面第一个不是选项的词。
				if (shellIndex !== -1) {
					for (let i = shellIndex + 1; i < strings.length; i += 1) {
						const word = strings[i] ?? "";
						if (word === "--") return strings[i + 1] ?? strings;
						if (/^[-+][oO]$/u.test(word)) i += 1;
						else if (!/^[-+]/u.test(word)) return word;
					}
				}
			}
			return strings;
		}
	}
	return null;
}

export const GATE_MODES = ["off", "record_only", "block"] as const;
export type GateMode = (typeof GATE_MODES)[number];

/**
 * 开关没设过、或里面的值不认识时是「拦」。文件本身读不出来会抛错，由调用方按出错处理
 * （这一步在确认卡登记过依据之前，所以是放行并记下来）。
 */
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
	await writeJsonFileAtomic(
		recordsPaths.gateMode(rootDirectory),
		{
			mode,
			changedAt: now.toISOString(),
			changedBy,
		},
		rootDirectory,
	);
	await appendRecordLines(
		recordsPaths.gateVerdicts(rootDirectory),
		[{ v: 1, recordType: "gate_mode_changed", mode, at: now.toISOString(), changedBy }],
		rootDirectory,
	);
}

export type GateOutcome = "allowed" | "blocked" | "would_block" | "error_allowed";

/**
 * 拦住（或「只记录」档下本该拦住）的原因：
 * - `depended_decision_changed`：依据的决定变了，还没答复。
 * - `depended_decision_state_unknown`：确认这张卡登记过依据，但查不出依据有没有变。不能确认没变，所以也拦。
 * - correction_missing 缺少修正提交，check_timeout 交付核验超时。
 */
export type GateBlockReason =
	| "depended_decision_changed"
	| "depended_decision_state_unknown"
	| "correction_missing"
	| "check_timeout";

export interface GateVerdict {
	outcome: GateOutcome;
	commandKind: GatedCommandKind | null;
	pending: PendingDecisionChange[];
	/** 拦住时给 agent 看的话；其余情况为 null。 */
	message: string | null;
	/** 出错放行、或查不出来而拦住时的原因；其余情况为 null。 */
	error: string | null;
	/** `outcome` 是 `blocked` 或 `would_block` 时说明是哪一种；其余情况为 null。 */
	blockReason: GateBlockReason | null;
}

const ALLOWED_WITHOUT_RECORD: GateVerdict = {
	outcome: "allowed",
	commandKind: null,
	pending: [],
	message: null,
	error: null,
	blockReason: null,
};

const safeDecisionId = (id: string) => (/^D-[a-z0-9]{4}$/u.test(id) ? id : "未知决定");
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
		const inspect = `  查看：${AGENT_FACING_KANBAN_COMMAND_PREFIX} user-intent decision show ${change.decisionId}`;
		if (change.change.kind === "withdrawn") {
			lines.push(`- ${change.dependedReference} 已被用户撤回。`, inspect);
			lines.push(
				`  答复：${AGENT_FACING_KANBAN_COMMAND_PREFIX} user-intent answer --decision ${change.decisionId} --answering withdrawn --answer <not_affected|adapted> --explanation "<一句话>"`,
			);
			continue;
		}
		lines.push(`- ${change.dependedReference} 已被 ${change.change.currentReference} 取代。`, inspect);
		lines.push(
			`  答复：${AGENT_FACING_KANBAN_COMMAND_PREFIX} user-intent answer --decision ${change.decisionId} --answering ${change.change.currentReference} --answer <not_affected|adapted> --explanation "<一句话>"`,
		);
	}
	lines.push(DECISION_CHANGE_ANSWER_GUIDANCE, "请单独运行答复命令，再重试。答复和这次的命令写在同一条里还是会被拦。");
	return lines.join("\n");
}

/**
 * 查不出依据有没有变时的拦截提示。这不是卡自己答复能解决的，所以只让它把情况报上去；
 * 不提开关：让干活的 agent 自己关掉拦截等于没有拦截。
 */
export function formatGateUnknownStateMessage(commandKind: GatedCommandKind, reason: string): string {
	const shown =
		reason.length > MAXIMUM_CONTENT_CHARACTERS_IN_MESSAGE
			? `${reason.slice(0, MAXIMUM_CONTENT_CHARACTERS_IN_MESSAGE)}…`
			: reason;
	return `「原话与决定」拦下了这次${GATED_COMMAND_KIND_LABELS[commandKind]}：这张卡登记过依据的决定，但现在查不出它们有没有变（原因：${shown}）。不能确认没变，所以先拦下。请告诉编排方或用户；记录修好后重试。`;
}

export interface GateEvaluationInput {
	rootDirectory: string;
	/** 卡号（不是会话 ID）。没有卡号的进程不拦。 */
	taskId: string | null;
	commandKind: GatedCommandKind | null;
	/** 一次读取建卡身份和工作树模式。只有明确标为原地工作的同代卡才免查修正提交。 */
	resolveTask: () => Promise<{ createdAt: number | null; inplace?: boolean } | null>;
	now: () => Date;
	hasCorrection?: (since: number) => Promise<boolean>;
}

async function recordVerdict(input: GateEvaluationInput, verdict: GateVerdict, startedAt: number, mode: GateMode) {
	// 记不下来不能影响裁决，也不能让没人等的那次检查留下未处理的拒绝。
	try {
		await appendRecordLines(
			recordsPaths.gateVerdicts(input.rootDirectory),
			[
				{
					v: 1,
					recordType: "gate_verdict",
					at: input.now().toISOString(),
					taskId: input.taskId,
					commandKind: verdict.commandKind,
					mode,
					outcome: verdict.outcome,
					blockReason: verdict.blockReason,
					pendingReferences: verdict.pending.map((change) => change.dependedReference),
					elapsedMs: Date.now() - startedAt,
					error: verdict.error,
				},
			],
			input.rootDirectory,
		);
	} catch {
		// 见上。
	}
}

function describeError(error: unknown): string {
	const code = error instanceof Error && "code" in error ? String(error.code) : "";
	return /^[A-Z_]{2,20}$/u.test(code) ? `依据或看板读取失败 ${code}` : "依据或看板读取失败";
}

/** 这次裁决要不要由这次检查来记。带时限的版本用它保证超时之后只留超时那一条。 */
type ClaimVerdictRecord = (verdict: GateVerdict) => boolean;

async function evaluateGate(
	input: GateEvaluationInput,
	claimVerdictRecord: ClaimVerdictRecord,
	onModeRead: (mode: GateMode) => void = () => {},
): Promise<GateVerdict> {
	const { commandKind, taskId } = input;
	if (!commandKind || !taskId) return ALLOWED_WITHOUT_RECORD;
	const startedAt = Date.now();
	let mode: GateMode = "block";
	const settle = async (verdict: GateVerdict): Promise<GateVerdict> => {
		if (claimVerdictRecord(verdict)) await recordVerdict(input, verdict, startedAt, mode);
		return verdict;
	};
	// 第一段：还不知道这张卡登记没登记过依据。这里出的错放行并记下来——绝大多数卡没登记过，不能因为记录坏了就都跑不了。
	try {
		mode = await readGateMode(input.rootDirectory);
		onModeRead(mode);
		if (mode === "off") return ALLOWED_WITHOUT_RECORD;
		if (!(await hasTaskIdDeclaredAnyDependency(input.rootDirectory, taskId))) return ALLOWED_WITHOUT_RECORD;
	} catch (error) {
		if (commandKind === "publish")
			return settle({
				outcome: "blocked",
				commandKind,
				pending: [],
				message: `卡 ${taskId} ${formatGateUnknownStateMessage(commandKind, "无法核验登记或模式")}`,
				error: describeError(error),
				blockReason: "depended_decision_state_unknown",
			});
		return settle({
			outcome: "error_allowed",
			commandKind,
			pending: [],
			message: null,
			error: describeError(error),
			blockReason: null,
		});
	}
	// 第二段：已确认登记过依据。从这里起查不出来的一律按拦住处理：放行等于替它断定「没变」。
	const blocking = mode === "block";
	const stateUnknown = (reason: string): GateVerdict => ({
		outcome: blocking ? "blocked" : "would_block",
		commandKind,
		pending: [],
		message: blocking ? `卡 ${taskId} ${formatGateUnknownStateMessage(commandKind, reason)}` : null,
		error: reason,
		blockReason: "depended_decision_state_unknown",
	});
	try {
		const dependencyRead = await readRecordLines(recordsPaths.taskDecisionDependencies(input.rootDirectory));
		const changeRead = await readRecordLines(recordsPaths.decisionChanges(input.rootDirectory));
		const ledger = projectDecisionLedger(changeRead.records, []);
		const projection = projectTaskDecisionDependencies(dependencyRead.records);
		const ofThisTaskId = projection.dependencies.filter((dependency) => dependency.task.taskId === taskId);
		// 记录本身不完整时，「没查到变更」不等于「没变」：读不懂的那一行可能正是这张卡的依据，或它依据的决定的改口。
		if (dependencyRead.unreadableLineCount > 0 || projection.unattributableRecordCount > 0)
			return settle(stateUnknown("依据登记的记录里有读不懂的行"));
		if (changeRead.unreadableLineCount > 0) return settle(stateUnknown("决定变更的记录里有读不懂的行"));
		// 标记只在确有依据记录时才写。标记在、记录里却一条都没有这张卡：记录丢了。
		if (
			!dependencyRead.records.some(
				(record) =>
					record.recordType === "dependency_declared" &&
					isPlainRecord(record.task) &&
					record.task.taskId === taskId,
			)
		)
			return settle(stateUnknown("这张卡登记过依据，但依据记录里找不到它"));
		let unsettledPairs = projection.unsettledTaskDecisionPairs.filter((pair) => pair.taskId === taskId);
		// 这张卡依据的决定有一次改口或撤回没被采信（跳号、重号、读不懂）：现在的版本说不准。
		const unapplied = findDecisionsWithUnappliedChange(changeRead.records);
		if (unapplied.unattributableRecordCount > 0)
			return settle(stateUnknown("决定变更的记录里有看不出属于哪条决定的记录"));
		let unsettledDecisions = ofThisTaskId.filter((dependency) => unapplied.decisionIds.has(dependency.decisionId));
		// 依据的决定在记录里查不到（编号不存在，或登记的版本比记录里最高的还大）：多半是变更记录丢了或没同步过来。
		// 「查不到」不等于「没变」。
		let unresolvable = ofThisTaskId.filter((dependency) => {
			const decision = ledger.decisions.find((candidate) => candidate.decisionId === dependency.decisionId);
			return !decision || dependency.version > decision.currentVersion;
		});
		let pending = findPendingDecisionChanges(ledger, ofThisTaskId);
		let corrections =
			(commandKind === "push" || commandKind === "publish") && input.hasCorrection
				? projection.answers.filter((a) => a.task.taskId === taskId && a.answer === "adapted")
				: [];

		if (
			corrections.length ||
			pending.length ||
			unresolvable.length ||
			unsettledPairs.length ||
			unsettledDecisions.length
		) {
			const task = await input.resolveTask();
			const taskCreatedAt = task?.createdAt ?? null;
			if (taskCreatedAt === null) return settle(stateUnknown("读不到这张卡的建卡时间，无法确认登记的是不是它"));
			unsettledPairs = unsettledPairs.filter((pair) => pair.taskCreatedAt === taskCreatedAt);
			unsettledDecisions = unsettledDecisions.filter((entry) => entry.task.taskCreatedAt === taskCreatedAt);
			corrections = task?.inplace ? [] : corrections.filter((a) => a.task.taskCreatedAt === taskCreatedAt);
			pending = pending.filter((change) => change.task.taskCreatedAt === taskCreatedAt);
			unresolvable = unresolvable.filter((dependency) => dependency.task.taskCreatedAt === taskCreatedAt);
		}
		if (unsettledPairs[0])
			return settle(
				stateUnknown(`这张卡对 ${safeDecisionId(unsettledPairs[0].decisionId)} 的依据记录有一条没被采信`),
			);
		if (unsettledDecisions[0])
			return settle(
				stateUnknown(
					`${safeDecisionId(unsettledDecisions[0].decisionId)} 有一次改口或撤回的记录没被采信，重新修订一次即可`,
				),
			);
		if (unresolvable.length > 0) {
			const references = unresolvable.map(
				(dependency) => `${safeDecisionId(dependency.decisionId)}@${dependency.version}`,
			);
			return settle(stateUnknown(`决定记录里查不到 ${references.join("、")}`));
		}
		if (!pending.length && corrections.length) {
			const since = Math.max(...corrections.map((a) => Date.parse(a.answeredAt)));
			if (!Number.isFinite(since) || !(await input.hasCorrection?.(since))) {
				const refs = corrections.map((a) => {
					const id = safeDecisionId(a.decisionId);
					return `${id}@${a.fromVersion} → ${a.toVersion === null ? "已撤回" : `${id}@${a.toVersion}`}`;
				});
				const reason = `卡 ${taskId} ${refs.join("、")} 缺少答复后的本卡新提交，请换含修正的候选。直接推送时请在本卡工作树单独运行 git push origin HEAD:<目标分支>。`;
				return settle({
					...stateUnknown(reason),
					blockReason: "correction_missing",
					message: blocking ? reason : null,
				});
			}
		}
		if (pending.length === 0)
			return settle({ outcome: "allowed", commandKind, pending: [], message: null, error: null, blockReason: null });
		return settle({
			outcome: blocking ? "blocked" : "would_block",
			commandKind,
			pending,
			message: blocking ? `卡 ${taskId} ${formatGateBlockMessage(commandKind, pending)}` : null,
			error: null,
			blockReason: "depended_decision_changed",
		});
	} catch (error) {
		return settle(stateUnknown(describeError(error)));
	}
}

/**
 * 判断一次要拦的操作放不放行。没登记过依据的卡不读任何记录、也不留记录；登记过的每次裁决都记下来。
 * 确认登记过依据之前出的错放行（`error_allowed`）；之后查不出来的按拦住处理（`depended_decision_state_unknown`）。
 * 决定的状态只看变更记录里的版本和撤回，不需要原话索引。
 */
export async function evaluateToolCallGate(input: GateEvaluationInput): Promise<GateVerdict> {
	return evaluateGate(input, () => true);
}

/**
 * 同上，但给一个时限：发布命令在主线锁里调用它，不能让别人等。
 * 时限内没查完按状态未知处理，并留下一条裁决记录，巡检会把它报出来。
 * 没查完的那次检查还会跑完，但不再写自己的裁决：否则同一次操作会先记「超时」、后记「拦住」。
 */
export async function evaluateToolCallGateWithinTimeLimit(
	input: GateEvaluationInput,
	timeLimitMs: number,
): Promise<GateVerdict> {
	if (!input.commandKind || !input.taskId) return ALLOWED_WITHOUT_RECORD;
	const startedAt = Date.now();
	// 裁决记录归先认领的一方：检查得出裁决时认领，或时限到了由超时认领。
	const record: {
		claimedBy: "evaluation" | "time_limit" | null;
		evaluationVerdict: GateVerdict | null;
		mode: GateMode | null;
	} = { claimedBy: null, evaluationVerdict: null, mode: null };
	let timer: NodeJS.Timeout | undefined;
	const timedOut = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), timeLimitMs);
	});
	try {
		const evaluation = evaluateGate(
			input,
			(verdict) => {
				if (record.claimedBy) return false;
				record.claimedBy = "evaluation";
				record.evaluationVerdict = verdict;
				return true;
			},
			(mode) => {
				record.mode = mode;
			},
		);
		const verdict = await Promise.race([evaluation, timedOut]);
		if (verdict) return verdict;
		// 时限到时检查已经得出裁决、只差把记录写完：用它的裁决，不等写完。
		if (record.evaluationVerdict) return record.evaluationVerdict;
		record.claimedBy = "time_limit";
		const blocking = record.mode !== "record_only";
		const timeoutVerdict: GateVerdict = {
			outcome: blocking ? "blocked" : "would_block",
			commandKind: input.commandKind,
			pending: [],
			message: blocking ? `卡 ${input.taskId} 依据检查超时，请重试。` : null,
			error: `${timeLimitMs} 毫秒内没查完`,
			blockReason: "check_timeout",
		};
		// 不等这条记录写完：超时多半就是磁盘慢，等它等于把时限又让出去。写不成也不影响裁决。
		// 开关读到了就照实记；还没读到时记不出是哪一档，按默认的写。
		void recordVerdict(input, timeoutVerdict, startedAt, record.mode ?? "block");
		return timeoutVerdict;
	} finally {
		clearTimeout(timer);
	}
}
