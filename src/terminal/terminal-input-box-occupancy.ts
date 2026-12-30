// 终端输入框「占用」跟踪：从**输入侧字节流**推断「框里此刻有没有用户尚未提交的内容」，
// 并为被 TUI 折叠成 `[Pasted text #N +M lines]` 的粘贴留一份原文账本。
//
// 与 terminal-input-box-reader.ts 的分工（两个模块合起来才是完整判据）：
//
//   terminal-input-box-reader    读**屏幕**：框在哪、框里渲染出来的文本是什么。
//   terminal-input-box-occupancy 读**键盘**：用户敲进去了什么、提交了没有、粘贴原文是什么。
//
// 为什么判空必须由输入侧负责、而不能读屏：Claude 有时在空框里渲染占位提示
// （`❯ Try "edit session-manager.ts to..."`），出现与否不确定（同一命令同一 cwd，一次探针拍到、
// 随后 6 次连拍 12 秒都没有）；用户按 Home 后的光标位置与空框也完全相同（都是 cursorX=2）。
// 读屏因此**无法**区分空与非空。而键盘字节流里「敲了可打印字符」「按了回车提交」是确定的事件，
// 不受 TUI 画法影响。
//
// 为什么粘贴账本必须在输入侧：TUI 把 ≥4 行（或超长单行）的粘贴折叠成占位符后，
// **视口里不留任何原文**；`~/.claude/paste-cache/` 又只在消息被提交时才落盘（实测：粘贴后 0
// 新增、Ctrl+S 后 0 新增、进程退出后 0 新增）。未提交的粘贴原文在世界上只剩一处能拿到：
// 它流过服务端 writeInput 的那一刻。
//
// ## 两条硬规则
//
// 1. **保守方向永远是「有内容」。** 判据不确定时（未知转义序列、退格、Ctrl+U 杀行）一律
//    维持既有状态而不清空。误判成「有内容」的后果是程序化投递让路、最终以诚实的
//    `human_terminal_contention_timeout` 失败并可重投；误判成「空」的后果是把 paste 插进
//    人类打了一半的那一行。两者不对称，只能往前者偏。
// 2. **绝不静默丢内容。** 载荷超出留存上限时保留计量、丢弃正文并计入
//    `unrecoverablePasteCount`，让回填侧知道「这里还原不了」而拒绝猜测。
//
// ## 只看得见人类输入，这正是想要的
//
// 程序化投递（task-chat / RVF followup / 自动续跑）走 `active.session.write` 直写 PTY，
// **不过** writeInput，因此不进这本账、也不会把自己记成「用户正在打字」。

import { StringDecoder } from "node:string_decoder";

import type { readClaudeComposerForDelivery, TerminalInputBoxReading } from "./terminal-input-box-reader";

// ── 输入字节语义（真机实测，Claude Code v2.1.227）────────────────────────────────
//
// 提交与换行是**两个不同的字节**，不能混为一谈：
//   - 回车（Enter）→ CR，提交当前消息，框被清空。
//   - Shift+Enter → LF（web-ui 的 SHIFT_ENTER_SEQUENCE 就是 "\n"），在框内插入换行，内容仍未提交。
// 把 `\n` 与 `\r` 一起当提交处理，会把「用户正按 Shift+Enter 写多行」误判成「框已空」。
//
// 控制字符一律写成 \u 转义：它们在编辑器里不可见，字面量形式极易在复制粘贴中被悄悄弄丢。
const CARRIAGE_RETURN_SUBMITS_CURRENT_COMPOSITION = "\u000d";
const LINE_FEED_INSERTS_NEWLINE_WITHOUT_SUBMITTING = "\u000a";
// Ctrl+C：实测是唯一能整框清空的控制键（Ctrl+U 只是杀行，清不掉整框）。
const END_OF_TEXT_CLEARS_INPUT_BOX = "\u0003";
// Ctrl+S：Claude 的 stash——清空输入框并在状态栏显示 `› stashed`。W2 把它改写成「存进
// Prompt Library」之后仍会把这个字节转发给 Claude，所以两条路径下框最终都会被清空。
const DEVICE_CONTROL_3_STASHES_AND_CLEARS_INPUT_BOX = "\u0013";
const ESCAPE = "\u001b";
const BELL = "\u0007";
// bracketed paste 的起止标记。浏览器 xterm 在 bracketed paste 模式下把它们原样交给 onData，
// 于是原封不动地流到服务端 writeInput（sendIoData → tRPC / WebSocket → writeInput）。
const BRACKETED_PASTE_START_MARKER = "\u001b[200~";
const BRACKETED_PASTE_END_MARKER = "\u001b[201~";
// 只删不增、也不移动光标的控制键：退格（0x08 / 0x7F）、Ctrl+U、Ctrl+W。
const DELETION_ONLY_CONTROL_CHARACTERS: ReadonlySet<string> = new Set(["\u0008", "\u007f", "\u0015", "\u0017"]);

// ── 留存上限 ────────────────────────────────────────────────────────────────────
//
// 账本按「当前这次未提交组合」存活：一提交 / 一清空就整本作废，所以上限管的是「一次组合里
// 粘了多少东西」，而不是会话累计量。

// 账本条目数上限。它同时是**数组长度**的硬上限：超出后的粘贴连只剩计量的空壳条目都不再留，
// 只累加 unrecoverablePasteCount。
const MAX_RETAINED_PASTE_LEDGER_ENTRY_COUNT = 32;
// 全账本载荷字符上限（1 MiB）。超出后新粘贴仍然入账，但只留计量、不留正文。
const MAX_RETAINED_PASTE_LEDGER_TOTAL_CHARACTER_COUNT = 1_048_576;
// 未闭合粘贴（起始标记已到、结束标记未到）的缓冲上限。超出即判定这段粘贴不可还原并停止留正文，
// 避免一个畸形 / 被截断的粘贴把整个会话的内存吃掉。
const MAX_OPEN_PASTE_PAYLOAD_CHARACTER_COUNT = MAX_RETAINED_PASTE_LEDGER_TOTAL_CHARACTER_COUNT;
// 尾部「疑似不完整转义序列」最多留多长的回车带。超过即认定它不是一条能补全的序列（键盘不会发出
// 这么长的序列），消费掉那个 ESC 继续扫描，免得一个孤立 ESC 把解析器永久卡住。
const MAX_INCOMPLETE_ESCAPE_SEQUENCE_CARRY_LENGTH = 64;
// 一段未闭合粘贴（起始标记已到、结束标记始终没来）最多能挂多久；到点强制封账。
//
// 为什么必须有这条上界：未闭合期间**所有**后续字节都被 appendToOpenBracketedPastePayload 当成粘贴
// 载荷吞掉，包括提交用的 CR——它在那里只被计成一次换行，永远走不到
// recordTerminalInputBytesIntoOccupancyTracker 里那句 resetTerminalInputBoxOccupancyTrackerComposition。
// 也就是说结束标记一旦丢失（TUI 中途关掉 bracketed paste 模式、传输被截断、用户在粘贴途中
// refresh 终端），`hasUncommittedInputFromInputSideByteTracking` 就在这条 PTY 的**余生**恒为 true：
// 此后每一条程序化投递都判成人类争用，100% 挂到预算耗尽——2026-08-20 那次 RVF 决策点横幅静默消失
// 就是这个形态。上界把「永久」换成「有界」。
//
// 为什么按**时长**而不是「跨了多少次 writeInput 调用」：一次粘贴是终端发出的**一阵**字节，被传输层
// 切成几片纯属偶然——12 KB 的粘贴按 64 字节分片就是 192 次调用，用次数作界会把这种完全正常的大粘贴
// 中途腰斩。而「这阵字节持续了多久」不受分片影响：真实粘贴（哪怕 1 MiB）在本地 WebSocket 上远在
// 一秒内走完；挂到 10 秒还没见到结束标记的，只可能是标记丢了、后面那些字节其实是人在逐键敲。
//
// 封账走 closeOpenBracketedPaste 且带 payloadIsKnownIncomplete：条目照常入账、计量照常记，但**正文
// 一律不留**并计入 unrecoverablePasteCount——结束标记既然没来，手上这半截就一定不完整，把它当完整正文
// 入账正是硬规则 2 要防的那种静默丢字（回填侧会拿腰斩文本替换占位符）。
// hasUncommittedInputFromInputSideByteTracking 仍为 true，只是恢复了后续 CR 的复位能力。
const MAX_MILLISECONDS_AN_UNTERMINATED_BRACKETED_PASTE_MAY_STAY_OPEN = 10_000;
// 输入侧闩与「读屏确证为空」对账时，要求连续多少拍读数一致才复位。争用重探节拍是 1.5s，
// 故 3 拍 ≈ 4.5s：足以跨过 TUI 重绘、清框回显这类瞬态，又远短于让路预算。
//
// 导出是给争用侧当**下界**用的：那边「连续同一 outcome 就快速收尾」的阈值必须严格大于这个数，
// 否则自愈窗口会被收尾抢先掐掉（见 session-manager.ts 的
// MAX_CONSECUTIVE_IDENTICAL_PREEMPTION_DECLINES_BEFORE_SETTLING）。
export const CONSECUTIVE_CONFIRMED_EMPTY_SCREEN_READINGS_REQUIRED_TO_RECONCILE_INPUT_SIDE_LATCH = 3;

// 账本里的一条粘贴。
export interface TerminalInputBoxPasteLedgerEntry {
	// 在「当前这次未提交组合」里的出现序号，从 1 起。占位符回填靠的是顺序而不是 Claude 的全局
	// `#N`——后者只有被折叠的粘贴才占号、且跨组合单调递增，与本账本对不上。
	pasteOrdinalWithinCurrentComposition: number;
	// 粘贴原文。null = 载荷超出留存上限被丢弃，只剩计量；回填侧见到 null 必须拒绝猜测。
	payloadText: string | null;
	// 载荷行数（末尾那个换行不额外算一行）。占位符 `+M lines` 里的 M == lineCount - 1，
	// 是回填配对的校验量。空载荷为 0。
	lineCount: number;
	// 载荷字符数（UTF-16 码元数）。无 lines 后缀的超长单行占位符靠它校验。
	characterCount: number;
}

// 跟踪器状态。可变，一个 active PTY 会话一份，随会话创建 / 销毁。
export interface TerminalInputBoxOccupancyTrackerState {
	// 输入侧字节跟踪给出的结论：当前组合里有没有尚未提交的内容。
	hasUncommittedInputFromInputSideByteTracking: boolean;
	// 是否从已知空框开始跟踪当前组合。接管既有 PTY 时为 false：空账本无法证明重启前没有草稿。
	// 观察到提交 / 整框清空后重新建立起点，不能因接管后收到任意一个按键就把未知变成已知。
	inputSideByteTrackingHasKnownEmptyBaselineForCurrentComposition: boolean;
	// 这条 PTY 一生中有没有从 writeInput 收到过哪怕一个人类字节。**不随提交 / 清空复位**——它衡量的
	// 不是「框里有什么」，而是「输入侧这只眼睛到底接没接上人」。
	//
	// Claude 不凭历史按键推断当前框空。首条提交的转录缺失证据只对没有过人工输入的新进程有效。
	hasEverObservedHumanInputBytesFromWriteInput: boolean;
	// 最近一次人类输入的到达时刻。
	lastInputAtEpochMs: number | null;
	// 最近一次**可能增加内容**的输入到达时，PTY 已送达多少块输出。删除键与单独的 Esc 不刷新它：空框上多按
	// 一次退格不会引起重绘，拿它当重绘起点就永远等不到。null = 不知道。
	outputChunkArrivalSequenceNumberAtLastContentInput: number | null;
	// 本次组合里光标可能离开过末尾。没离开过时，「光标停在正文起点」就等于框空，连残留空格都排除了。
	cursorMayHaveLeftEndWithinCurrentComposition: boolean;
	pasteLedger: TerminalInputBoxPasteLedgerEntry[];
	// 本次组合里载荷已被丢弃（超上限）的粘贴条数。>0 意味着「无损暂存」的前提不成立——
	// W1 争用抢占必须据此降级为挂起可见、不抢占，绝不为投递成功率去赌一段还原不了的人类输入。
	unrecoverablePasteCount: number;
	// 当前是否处于 bracketed paste 之中（起始标记已到、结束标记未到）。
	insideBracketedPaste: boolean;
	// 未闭合粘贴已留下的载荷正文（超上限后停止增长）。
	openPastePayloadText: string;
	// 未闭合粘贴的真实字符数（**含**已被丢弃的部分），入账时作为 characterCount。
	openPastePayloadCharacterCount: number;
	// 未闭合粘贴里已见到的换行分隔符数（`\r\n` 只算一次）。
	openPastePayloadNewlineSeparatorCount: number;
	// 上一个字符是不是 CR：`\r\n` 可能被 chunk 边界切开，跨 chunk 也要只算一次换行。
	openPastePayloadPreviousCharacterWasCarriageReturn: boolean;
	// 上一个字符是不是换行分隔符：用于在封账时把「以换行结尾」的载荷少算一行。
	openPastePayloadPreviousCharacterWasNewlineSeparator: boolean;
	// 未闭合粘贴是否已因超上限停止留正文。
	openPastePayloadExceededRetentionLimit: boolean;
	// 当前这段未闭合粘贴的起始标记是什么时候到的（null = 此刻不在粘贴中）。挂过
	// MAX_MILLISECONDS_AN_UNTERMINATED_BRACKETED_PASTE_MAY_STAY_OPEN 即强制封账。
	openBracketedPasteStartedAtEpochMs: number | null;
	// 本次组合里有没有出现过**非空白**内容（可打印非空白字符，或任何一段粘贴）。
	//
	// 为什么单独记这一位、而不是靠读屏区分：读屏**做不到**。terminal-input-box-reader 会先剥掉每行的
	// 行尾空白（stripTrailingWhitespace），再丢掉尾部纯空白的逻辑行——于是「空框」与「框里只有几个
	// 空格 / 几个 Shift+Enter 空行」在读屏侧读回来完全一样，都是空串。对账若只看读屏，就会把后者
	// 当成前者复位掉闩，而后者恰恰是闩说**对**了的情形（框里确实有他未提交的组合），复位之后
	// 程序化投递会把 paste 接在那段空白后面一并提交，等于替他发出了一条他没写完的消息。
	//
	// 有了这一位，对账的前提就精确成了「输入侧见过非空白内容、而屏上现在什么都没有」——那才是
	// 真正的闩死（内容被退格删光了，复位事件却没能到达）。纯空白组合则一律不复位。
	compositionHasEverContainedNonWhitespaceCharacterFromInputSideByteTracking: boolean;
	// 连续有多少拍读屏**确证**了「框在屏上、框是空的、且这一帧已反映最后一次按键」，而输入侧闩仍咬定非空。
	// 只由 reconcileInputSideOccupancyLatchAgainstConfirmedEmptyScreenReading 维护，见其注释。
	consecutiveConfirmedEmptyScreenReadingsWhileInputSideLatchSaysNonEmpty: number;
	// 已入账载荷的总字符数（只数真正留了正文的那些）。
	retainedPasteLedgerTotalCharacterCount: number;
	// 本次组合累计出现过的粘贴条数（含只留计量的），用于给序号。
	pasteCountWithinCurrentComposition: number;
	// 尚未解析完的尾巴：被 chunk 边界切断的转义序列 / 粘贴标记。
	pendingUnparsedText: string;
	// UTF-8 流式解码器。WebSocket 二进制帧可能把一个多字节字符切成两半，逐 chunk 各自
	// `toString("utf8")` 会把中文粘贴解成乱码；StringDecoder 负责把半个字符留到下一 chunk。
	utf8StreamDecoder: StringDecoder;
}

export function createTerminalInputBoxOccupancyTrackerState(
	inputBoxContentAtTrackingStart: "known_empty" | "unknown" = "known_empty",
): TerminalInputBoxOccupancyTrackerState {
	return {
		hasUncommittedInputFromInputSideByteTracking: false,
		inputSideByteTrackingHasKnownEmptyBaselineForCurrentComposition: inputBoxContentAtTrackingStart === "known_empty",
		hasEverObservedHumanInputBytesFromWriteInput: false,
		lastInputAtEpochMs: null,
		outputChunkArrivalSequenceNumberAtLastContentInput: null,
		cursorMayHaveLeftEndWithinCurrentComposition: false,
		pasteLedger: [],
		unrecoverablePasteCount: 0,
		insideBracketedPaste: false,
		openPastePayloadText: "",
		openPastePayloadCharacterCount: 0,
		openPastePayloadNewlineSeparatorCount: 0,
		openPastePayloadPreviousCharacterWasCarriageReturn: false,
		openPastePayloadPreviousCharacterWasNewlineSeparator: false,
		openPastePayloadExceededRetentionLimit: false,
		openBracketedPasteStartedAtEpochMs: null,
		compositionHasEverContainedNonWhitespaceCharacterFromInputSideByteTracking: false,
		consecutiveConfirmedEmptyScreenReadingsWhileInputSideLatchSaysNonEmpty: 0,
		retainedPasteLedgerTotalCharacterCount: 0,
		pasteCountWithinCurrentComposition: 0,
		pendingUnparsedText: "",
		utf8StreamDecoder: new StringDecoder("utf8"),
	};
}

// 一次组合结束（提交 / 整框清空）：账本与判空一起归零。粘贴序号也随之重来，因为占位符配对
// 只在同一次组合内有意义。
//
// 供 W2 的暂存 procedure 在「读框 → 回填 → 写库 → 转发 Ctrl+S 字节清框」这条原子链路末尾显式调用：
// 前端拦截 Ctrl+S 后不会再把该字节交给 onData，服务端转发的那一份也走 session.write 直写 PTY，
// 两条路都不经过 writeInput，跟踪器只能靠调用方通知。
export function resetTerminalInputBoxOccupancyTrackerComposition(state: TerminalInputBoxOccupancyTrackerState): void {
	state.hasUncommittedInputFromInputSideByteTracking = false;
	state.inputSideByteTrackingHasKnownEmptyBaselineForCurrentComposition = true;
	state.pasteLedger = [];
	state.unrecoverablePasteCount = 0;
	state.insideBracketedPaste = false;
	state.openPastePayloadText = "";
	state.openPastePayloadCharacterCount = 0;
	state.openPastePayloadNewlineSeparatorCount = 0;
	state.openPastePayloadPreviousCharacterWasCarriageReturn = false;
	state.openPastePayloadPreviousCharacterWasNewlineSeparator = false;
	state.openPastePayloadExceededRetentionLimit = false;
	state.openBracketedPasteStartedAtEpochMs = null;
	state.compositionHasEverContainedNonWhitespaceCharacterFromInputSideByteTracking = false;
	state.cursorMayHaveLeftEndWithinCurrentComposition = false;
	state.consecutiveConfirmedEmptyScreenReadingsWhileInputSideLatchSaysNonEmpty = 0;
	state.retainedPasteLedgerTotalCharacterCount = 0;
	state.pasteCountWithinCurrentComposition = 0;
	// pendingUnparsedText 与解码器**不**清：它们装的是「被 chunk 边界切断的半个字符 / 半条序列」，
	// 属于传输层残留而非组合内容，清掉等于主动制造乱码。
	// hasEverObservedHumanInputBytesFromWriteInput 同样**不**清：它是「这条 PTY 的输入侧接没接上人」，
	// 与「当前组合里有什么」正交，一次提交不会让输入侧重新变瞎。
}

// 一条转义序列有多长。返回 "incomplete" 表示当前文本还不足以判断——调用方应把它整段留到下一 chunk。
//
// escapeCharacterWasCarriedOverFromPreviousChunk：这个 ESC 是上一 chunk 结转过来的（它到达时，那一
// chunk 就在它后面断掉了）。此时不能再把它与本 chunk 的下一个字符合成 Alt 组合键——见下方注释。
function measureEscapeSequenceLength(
	text: string,
	startIndex: number,
	escapeCharacterWasCarriedOverFromPreviousChunk: boolean,
): number | "incomplete" {
	const nextCharacter = text[startIndex + 1];
	if (nextCharacter === undefined) {
		return "incomplete";
	}
	if (nextCharacter === "[") {
		// CSI：参数字节 0x30–0x3F、中间字节 0x20–0x2F，终止于 0x40–0x7E。方向键、Home/End 之类
		// 都走这里——它们是导航而非内容，绝不能被记成「用户打了字」。
		for (let index = startIndex + 2; index < text.length; index += 1) {
			const codeUnit = text.charCodeAt(index);
			if (codeUnit >= 0x40 && codeUnit <= 0x7e) {
				return index - startIndex + 1;
			}
		}
		return "incomplete";
	}
	if (nextCharacter === "]") {
		// OSC：以 BEL 或 ST（ESC \）收尾。
		for (let index = startIndex + 2; index < text.length; index += 1) {
			if (text[index] === BELL) {
				return index - startIndex + 1;
			}
			if (text[index] === ESCAPE && text[index + 1] === "\\") {
				return index - startIndex + 2;
			}
		}
		return "incomplete";
	}
	if (nextCharacter === "O") {
		// SS3：应用光标键模式下的方向键（ESC O A 等），固定 3 字符。
		return text[startIndex + 2] === undefined ? "incomplete" : 3;
	}
	if (escapeCharacterWasCarriedOverFromPreviousChunk) {
		// 真正的 Alt 组合键由终端在同一次 onData 里原子发出，ESC 与那个字符之间不会骑上 chunk 边界。
		// 所以「上一 chunk 以孤立 ESC 结尾、本 chunk 另起一个非 [ / ] / O 的字符」只可能是**两次**输入：
		// 用户先按了 Escape，随后又敲了字符 / 粘了东西。把它们合成 Alt 序列整体吞掉有两个后果：
		//   ① 那个字符不被记成内容，判空往「空」的方向撒谎（违反硬规则 1）；
		//   ② 若后面紧跟的是粘贴，被吞掉的正是粘贴起始标记的首字节 ESC，起始标记识别不出来，
		//      整段粘贴的原文既进不了账本、也不会计入 unrecoverablePasteCount（违反硬规则 2）。
		// 只消费 ESC 自身，让后面的字节按自己的语义继续扫描。注意 [ / ] / O 三种续接仍照旧粘合——
		// 那正是 carry 存在的理由（起始标记 `ESC[200~` 被切在 ESC 之后必须能拼回）。
		return 1;
	}
	// ESC + 单字符：Alt 组合键等。按 2 字符消费，且**不**改判空状态——Alt+Backspace 删词之类
	// 会让框变空，但我们宁可继续认为「有内容」（硬规则 1）。
	return 2;
}

// text 末尾有多长的一段是 marker 的真前缀（即「标记被 chunk 边界切开了」）。返回这段的起点下标；
// 没有则返回 text.length。只需检查最后 marker.length - 1 个字符。
function locateTrailingPartialMarkerStartIndex(text: string, searchFromIndex: number, marker: string): number {
	const maximumPartialLength = Math.min(marker.length - 1, text.length - searchFromIndex);
	for (let partialLength = maximumPartialLength; partialLength >= 1; partialLength -= 1) {
		if (text.endsWith(marker.slice(0, partialLength))) {
			return text.length - partialLength;
		}
	}
	return text.length;
}

function appendToOpenBracketedPastePayload(state: TerminalInputBoxOccupancyTrackerState, segment: string): void {
	for (let index = 0; index < segment.length; index += 1) {
		const character = segment[index];
		if (character === CARRIAGE_RETURN_SUBMITS_CURRENT_COMPOSITION) {
			state.openPastePayloadNewlineSeparatorCount += 1;
			state.openPastePayloadPreviousCharacterWasCarriageReturn = true;
			state.openPastePayloadPreviousCharacterWasNewlineSeparator = true;
			continue;
		}
		if (character === LINE_FEED_INSERTS_NEWLINE_WITHOUT_SUBMITTING) {
			// CRLF 只算一次换行；CR 与 LF 可能落在不同 chunk，故这个「上一字符是 CR」的标记是跨 chunk 的。
			if (!state.openPastePayloadPreviousCharacterWasCarriageReturn) {
				state.openPastePayloadNewlineSeparatorCount += 1;
			}
			state.openPastePayloadPreviousCharacterWasCarriageReturn = false;
			state.openPastePayloadPreviousCharacterWasNewlineSeparator = true;
			continue;
		}
		state.openPastePayloadPreviousCharacterWasCarriageReturn = false;
		state.openPastePayloadPreviousCharacterWasNewlineSeparator = false;
	}
	state.openPastePayloadCharacterCount += segment.length;
	if (state.openPastePayloadExceededRetentionLimit) {
		return;
	}
	if (state.openPastePayloadText.length + segment.length > MAX_OPEN_PASTE_PAYLOAD_CHARACTER_COUNT) {
		// 只留计量、丢正文。半截正文比没有正文更危险：回填侧会拿一段被腰斩的文本去替换占位符，
		// 用户看不出少了什么。要么完整，要么明说还原不了。
		state.openPastePayloadExceededRetentionLimit = true;
		state.openPastePayloadText = "";
		return;
	}
	state.openPastePayloadText += segment;
}

function openBracketedPaste(state: TerminalInputBoxOccupancyTrackerState, nowEpochMs: number): void {
	state.insideBracketedPaste = true;
	state.openBracketedPasteStartedAtEpochMs = nowEpochMs;
	// 起始标记一到就置位，不等结束标记（硬规则 1）。粘贴被切成多个 chunk 送达时，「起始标记与部分
	// 正文已到、结束标记未到」是一个真实存在的中间窗口；若判空要等到 closeOpenBracketedPaste 才置位，
	// 争用判据在这个窗口里会读到「框是空的」，程序化投递被放行、插进人类正在进行中的粘贴。
	state.hasUncommittedInputFromInputSideByteTracking = true;
	// 粘贴载荷对我们不透明，一律按「非空白内容」记：它要么在屏上直接可见，要么被折叠成同样可见的
	// `[Pasted text #N +M lines]` 占位符，两种形态都不会让读屏读成空框。
	state.compositionHasEverContainedNonWhitespaceCharacterFromInputSideByteTracking = true;
	state.openPastePayloadText = "";
	state.openPastePayloadCharacterCount = 0;
	state.openPastePayloadNewlineSeparatorCount = 0;
	state.openPastePayloadPreviousCharacterWasCarriageReturn = false;
	state.openPastePayloadPreviousCharacterWasNewlineSeparator = false;
	state.openPastePayloadExceededRetentionLimit = false;
}

// payloadIsKnownIncomplete = true：这段粘贴不是正常收到结束标记而结束的，而是被超时强制封账的
// （见 MAX_MILLISECONDS_AN_UNTERMINATED_BRACKETED_PASTE_MAY_STAY_OPEN）。此时手上这半截正文**一定**
// 不完整——结束标记没来，后面可能还有真正的载荷尾部（延迟到达的分片就是这个形态）。把它当作完整条目
// 入账是硬规则 2 明令禁止的那种静默丢字：回填侧会拿一段被腰斩的文本去替换占位符，用户看不出少了什么。
// 所以强制封账一律只留计量、丢正文，并计入 unrecoverablePasteCount，让回填侧知道「这里还原不了」。
// 副作用是正确的：unrecoverablePasteCount > 0 会让争用抢占降级为挂起（无损暂存的前提不成立），
// 机器不会拿一段还原不了的人类输入去换一次投递成功。
function closeOpenBracketedPaste(
	state: TerminalInputBoxOccupancyTrackerState,
	options: { payloadIsKnownIncomplete: boolean } = { payloadIsKnownIncomplete: false },
): void {
	const payloadCharacterCount = state.openPastePayloadCharacterCount;
	// 以换行结尾的载荷不额外算出一个空行：粘 3 行文本时用户与 TUI 都认为它是 3 行。
	const lineCount =
		payloadCharacterCount === 0
			? 0
			: state.openPastePayloadNewlineSeparatorCount +
				1 -
				(state.openPastePayloadPreviousCharacterWasNewlineSeparator ? 1 : 0);
	const retainPayload =
		!options.payloadIsKnownIncomplete &&
		!state.openPastePayloadExceededRetentionLimit &&
		state.pasteLedger.length < MAX_RETAINED_PASTE_LEDGER_ENTRY_COUNT &&
		state.retainedPasteLedgerTotalCharacterCount + state.openPastePayloadText.length <=
			MAX_RETAINED_PASTE_LEDGER_TOTAL_CHARACTER_COUNT;
	state.pasteCountWithinCurrentComposition += 1;
	if (retainPayload) {
		state.retainedPasteLedgerTotalCharacterCount += state.openPastePayloadText.length;
	} else {
		state.unrecoverablePasteCount += 1;
	}
	// 条目数硬上限。既有的两个上限都只决定「要不要留正文」，条目对象本身仍是无条件 push 的——
	// 一次长时间未提交的组合里连续小粘贴，账本数组会一直涨（实测 10000 次小粘贴 = 10000 个对象），
	// 而其中超出第 32 条的那些 payloadText 本来就已经是 null、只剩计量。既然它们还原不了，就不必
	// 为每一条各留一个对象：不入账，但 pasteCountWithinCurrentComposition 与 unrecoverablePasteCount
	// 照常累加——「这次组合里有还原不了的粘贴」这个结论仍然到得了回填侧（硬规则 2 要的是不静默丢，
	// 而不是每条都留壳）。
	if (state.pasteLedger.length < MAX_RETAINED_PASTE_LEDGER_ENTRY_COUNT) {
		state.pasteLedger.push({
			pasteOrdinalWithinCurrentComposition: state.pasteCountWithinCurrentComposition,
			payloadText: retainPayload ? state.openPastePayloadText : null,
			lineCount: Math.max(lineCount, payloadCharacterCount === 0 ? 0 : 1),
			characterCount: payloadCharacterCount,
		});
	}
	state.insideBracketedPaste = false;
	state.openPastePayloadText = "";
	state.openPastePayloadCharacterCount = 0;
	state.openPastePayloadNewlineSeparatorCount = 0;
	state.openPastePayloadPreviousCharacterWasCarriageReturn = false;
	state.openPastePayloadPreviousCharacterWasNewlineSeparator = false;
	state.openPastePayloadExceededRetentionLimit = false;
	state.openBracketedPasteStartedAtEpochMs = null;
	// 粘贴本身就是往框里放内容，无论是否留得住正文。
	state.hasUncommittedInputFromInputSideByteTracking = true;
	state.compositionHasEverContainedNonWhitespaceCharacterFromInputSideByteTracking = true;
}

// 摄入一段流向 PTY 的人类输入字节。writeInput 每次调用一次；同一段粘贴被切成多个 chunk 送达也能拼回。
export function recordTerminalInputBytesIntoOccupancyTracker(
	state: TerminalInputBoxOccupancyTrackerState,
	data: Buffer,
	// 本次字节到达的时刻。由调用方传入而不是模块自己读时钟：本模块其余部分是纯状态机，
	// 唯一用到时间的是未闭合粘贴的封账上界，把它留在参数上，判据就能在测试里被直接钉住。
	nowEpochMs: number,
	options?: {
		/**
		 * 特定 harness 的额外「直接提交并清框」转义序列（例如 Antigravity CLI 的 Alt+M `\u001bm`）。
		 * 仅在同一次 onData 原子到达时识别（不跨越上一 chunk 结转的孤立 ESC），避免把「先按 Esc 再打字」误判为提交。
		 */
		additionalSubmissionEscapeSequences?: readonly string[];
		// 此刻 PTY 已送达的输出块数，用来判断之后有没有重绘。不给就按「不知道」处理。
		outputChunkArrivalSequenceNumber?: number;
	},
): {
	submissionCarriageReturnObserved: boolean;
	externalEditorShortcutObserved?: boolean;
	contentInputObserved: boolean;
} {
	let submissionCarriageReturnObserved = false;
	let externalEditorShortcutObserved = false;
	let contentInputObserved = false;
	// 上一 chunk 结转过来的那截未解析尾巴总是以 ESC 开头（它就是「疑似被切断的转义序列 / 粘贴标记」），
	// 且总是坐在拼接后文本的最前面。记下它的长度，就能认出「哪个 ESC 跨过了 chunk 边界」。
	const carriedOverUnparsedTextLength = state.pendingUnparsedText.length;
	// 只要有字节流过这里，输入侧这只眼睛就是接在人身上的（本函数唯一的喂养者是 writeInput，
	// 而程序化投递直写 session.write、永远到不了这里）。空 Buffer 也算：它同样只可能来自人类那一侧。
	state.hasEverObservedHumanInputBytesFromWriteInput = true;
	state.lastInputAtEpochMs = nowEpochMs;
	// 新按键的回显可能还没画出来，之前攒的空框读数不能替它作证。
	state.consecutiveConfirmedEmptyScreenReadingsWhileInputSideLatchSaysNonEmpty = 0;
	let mayHaveAddedContent = false;
	// 未闭合粘贴的强制封账，必须在本 chunk 被解析**之前**做：本 chunk 里可能正躺着一个提交用的 CR，
	// 先封账它才走得到下面那句 resetTerminalInputBoxOccupancyTrackerComposition，而不是又被当成
	// 粘贴载荷里的一次换行吞掉。见 MAX_MILLISECONDS_AN_UNTERMINATED_BRACKETED_PASTE_MAY_STAY_OPEN 的注释。
	if (
		state.insideBracketedPaste &&
		state.openBracketedPasteStartedAtEpochMs !== null &&
		nowEpochMs - state.openBracketedPasteStartedAtEpochMs >=
			MAX_MILLISECONDS_AN_UNTERMINATED_BRACKETED_PASTE_MAY_STAY_OPEN
	) {
		closeOpenBracketedPaste(state, { payloadIsKnownIncomplete: true });
	}
	const text = state.pendingUnparsedText + state.utf8StreamDecoder.write(data);
	let index = 0;
	while (index < text.length) {
		if (state.insideBracketedPaste) {
			mayHaveAddedContent = true;
			const endMarkerIndex = text.indexOf(BRACKETED_PASTE_END_MARKER, index);
			if (endMarkerIndex === -1) {
				// 结束标记可能正被 chunk 边界切开，尾部那截真前缀必须留到下一 chunk 再判，
				// 否则它会被当成粘贴正文吃进载荷。
				const carryStartIndex = locateTrailingPartialMarkerStartIndex(text, index, BRACKETED_PASTE_END_MARKER);
				const pasteSegment = text.slice(index, carryStartIndex);
				if (pasteSegment.length > 0) contentInputObserved = true;
				appendToOpenBracketedPastePayload(state, pasteSegment);
				index = carryStartIndex;
				break;
			}
			const pasteSegment = text.slice(index, endMarkerIndex);
			if (pasteSegment.length > 0) contentInputObserved = true;
			appendToOpenBracketedPastePayload(state, pasteSegment);
			closeOpenBracketedPaste(state);
			index = endMarkerIndex + BRACKETED_PASTE_END_MARKER.length;
			continue;
		}
		const character = text[index];
		if (character === ESCAPE) {
			if (text.startsWith(BRACKETED_PASTE_START_MARKER, index)) {
				openBracketedPaste(state, nowEpochMs);
				mayHaveAddedContent = true;
				index += BRACKETED_PASTE_START_MARKER.length;
				continue;
			}
			if (index >= carriedOverUnparsedTextLength && options?.additionalSubmissionEscapeSequences?.length) {
				const matchedSubmissionSequence = options.additionalSubmissionEscapeSequences.find((sequence) =>
					text.startsWith(sequence, index),
				);
				if (matchedSubmissionSequence) {
					submissionCarriageReturnObserved = true;
					resetTerminalInputBoxOccupancyTrackerComposition(state);
					index += matchedSubmissionSequence.length;
					continue;
				}
			}
			const escapeSequenceLength = measureEscapeSequenceLength(text, index, index < carriedOverUnparsedTextLength);
			if (escapeSequenceLength === "incomplete") {
				if (text.length - index <= MAX_INCOMPLETE_ESCAPE_SEQUENCE_CARRY_LENGTH) {
					break;
				}
				// 等不到终止字节了：只消费掉这个 ESC，让后面的字节按普通内容继续扫描。方向偏向
				// 「有内容」，符合硬规则 1。
				index += 1;
				continue;
			}
			// 单独的 Esc 与连按两次 Esc（Claude 的清框）不移动光标；方向键、Home、历史召回、Alt 组合键都可能。
			if (escapeSequenceLength > 1 && text[index + 1] !== ESCAPE) {
				mayHaveAddedContent = true;
				state.cursorMayHaveLeftEndWithinCurrentComposition = true;
			}
			// 未闭合的粘贴结束标记（无起始标记）也会落在这里被当成一条普通 CSI 消费掉，正确。
			index += escapeSequenceLength;
			continue;
		}
		if (
			character === CARRIAGE_RETURN_SUBMITS_CURRENT_COMPOSITION ||
			character === END_OF_TEXT_CLEARS_INPUT_BOX ||
			character === DEVICE_CONTROL_3_STASHES_AND_CLEARS_INPUT_BOX
		) {
			if (character === CARRIAGE_RETURN_SUBMITS_CURRENT_COMPOSITION) submissionCarriageReturnObserved = true;
			resetTerminalInputBoxOccupancyTrackerComposition(state);
			index += 1;
			continue;
		}
		if (character === LINE_FEED_INSERTS_NEWLINE_WITHOUT_SUBMITTING) {
			state.hasUncommittedInputFromInputSideByteTracking = true;
			contentInputObserved = true;
			mayHaveAddedContent = true;
			index += 1;
			continue;
		}
		const codeUnit = text.charCodeAt(index);
		if (character === BELL) externalEditorShortcutObserved = true;
		// 其余 C0 控制字符与 DEL（退格 0x08 / macOS 退格 0x7F / Tab / Ctrl+U 杀行）一律**不改状态**：
		// 它们可能把框删空，但「删到空了没有」无法从字节流单独判定，只能保守留在「有内容」。
		if (!DELETION_ONLY_CONTROL_CHARACTERS.has(character)) {
			mayHaveAddedContent = true;
			// 其余控制键（Ctrl+A / Ctrl+B / Tab / Ctrl+R …）逐个都不分辨，一律当作可能移动光标。
			if (codeUnit < 0x20) state.cursorMayHaveLeftEndWithinCurrentComposition = true;
		}
		if (codeUnit >= 0x20 && codeUnit !== 0x7f) {
			state.hasUncommittedInputFromInputSideByteTracking = true;
			contentInputObserved = true;
			// 「非空白」这条判据必须与**读屏侧的归一化**同口径：reader 用 `\s+$` 剥行尾空白，
			// 所以这里也用 `\s` 判空白。口径不同就会在两侧之间留下一条缝——对账正是在这条缝上出事的。
			if (!/^\s$/u.test(character)) {
				state.compositionHasEverContainedNonWhitespaceCharacterFromInputSideByteTracking = true;
			}
		}
		index += 1;
	}
	state.pendingUnparsedText = text.slice(index);
	if (mayHaveAddedContent) {
		state.outputChunkArrivalSequenceNumberAtLastContentInput = options?.outputChunkArrivalSequenceNumber ?? null;
	}
	return {
		submissionCarriageReturnObserved,
		...(externalEditorShortcutObserved ? { externalEditorShortcutObserved } : {}),
		contentInputObserved,
	};
}

// 输入侧字节跟踪与读屏两路汇合后的占用结论。
export interface TerminalInputBoxOccupancy {
	// **保守的并**：任一路说「有内容」即为 true，程序化投递据此让路。
	hasUncommittedInput: boolean;
	// 输入侧字节跟踪这一路的结论。看不见经 tmux / 原生终端直连同一 PTY 的输入，也看不见
	// runtime 重启前敲下的内容——这正是需要读屏那一路补位的地方。
	inputSideByteTrackingSaysNonEmpty: boolean;
	// false 表示接管前的组合没有被跟踪；此时输入侧报告非空仍可信，报告空却不能证明没有旧草稿。
	inputSideByteTrackingHasKnownEmptyBaselineForCurrentComposition: boolean;
	// 读屏那一路的结论；null = 当前屏上定位不到输入框（TUI 尚未渲染或正被全屏输出覆盖）。
	//
	// Claude 的原始读数包含占位字。只在投递判断中另看同帧的样式和光标证据。
	screenReadingSaysNonEmpty: boolean | null;
	claudeComposerForDelivery?: ReturnType<typeof readClaudeComposerForDelivery>;
	// 仅在读屏同时采集了 dim 区间时填充：true 表示输入框内存在非 dim 的可见字符，
	// 可将 Claude 的 dim 占位提示与真实未发草稿区分开。
	screenReadingHasNonDimmedContent?: boolean | null;
	// 本次组合里还原不了正文的粘贴条数（见 unrecoverablePasteCount）。
	unrecoverablePasteCount: number;
}

export function resolveTerminalInputBoxOccupancy(args: {
	trackerState: TerminalInputBoxOccupancyTrackerState;
	inputBoxReading: TerminalInputBoxReading | null;
}): TerminalInputBoxOccupancy {
	const inputSideByteTrackingSaysNonEmpty = args.trackerState.hasUncommittedInputFromInputSideByteTracking;
	const screenReadingSaysNonEmpty = args.inputBoxReading ? args.inputBoxReading.text.trim().length > 0 : null;
	return {
		hasUncommittedInput: inputSideByteTrackingSaysNonEmpty || screenReadingSaysNonEmpty === true,
		inputSideByteTrackingSaysNonEmpty,
		inputSideByteTrackingHasKnownEmptyBaselineForCurrentComposition:
			args.trackerState.inputSideByteTrackingHasKnownEmptyBaselineForCurrentComposition,
		screenReadingSaysNonEmpty,
		unrecoverablePasteCount: args.trackerState.unrecoverablePasteCount,
	};
}

// ── 输入侧闩与读屏的对账自愈 ────────────────────────────────────────────────────
//
// 解决的是一个**确定性死局**：`hasUncommittedInputFromInputSideByteTracking` 只被流过 writeInput 的
// CR / Ctrl+C / Ctrl+S 复位（见 recordTerminalInputBytesIntoOccupancyTracker）。退格、DEL、Ctrl+U
// 按设计不复位；未闭合的 bracketed paste 更是把 CR 整个吞掉。于是只要复位事件一次都没能到达，这个闩
// 在这条 PTY 的**余生**恒为 true，而争用判据 resolveProgrammaticDeliveryInputBoxContention 见它即返回
// human_uncommitted_input_present ⇒ 此后每一条程序化投递都被判成人类争用、100% 挂到预算耗尽。
// 2026-08-20 那次 RVF 决策点横幅静默消失（连续 ~50 次抢占被拒、烧完 75s 预算）正是这个形态。
// 重试不可能成功：闩不会因为再等 1.5 秒而变。
//
// **它没有推翻文件头硬规则 1。** 硬规则 1 防的是「读屏看不见的输入」——判据不确定时（未知转义序列、
// 退格、Ctrl+U 杀行）保守留在「有内容」。本对账的前提恰恰相反：读屏这一帧**确实定位到了框**、
// 框里**确实是空的**，而且连续多拍都是这个读数。此时坚持「有内容」已经不是保守，而是把这条会话
// 永久变成不可投递——那比一次误判更坏。session-manager.ts 里为 codex / kimi / droid 放行读屏恒为 null
// 的那一段（「把它们一并判成争用等于让每一条投递都以 human_terminal_contention_timeout 收场——
// 比修复前更差」）用的是同一条理由。
//
// 三条前提缺一不可，任一不成立即把连拍计数清零重来：
//   ① 读屏这一帧定位到了输入框。**没定位到 ≠ 框是空的**——TUI 正在重绘 / 框被全屏输出盖住 /
//      该 agent 的输入框语法根本没建模，都会读不到框。拿「读不到」当「空」正是这条工作流要根除的
//      那种反向撒谎。
//   ② 框里文本为空——**一个字符都没有**，不是 trim 之后为空。Claude 的淡色占位提示只在最后一次按键
//      之后终端确有重绘时才等同空框（isClaudeFrameProofOfEmptyInputBox）；其余屏上有字的情形一律不复位。
//   ②b 输入侧在本次组合里**见过非空白内容**。这一条是 ② 补不上的那半边：读屏侧会先剥掉行尾空白、
//      再丢掉尾部纯空白逻辑行，于是「空框」与「框里只有几个空格 / 几个 Shift+Enter 空行」读回来
//      完全一样。只靠 ② 就会把后者当成前者复位掉闩——而后者恰恰是闩说**对**了的情形，复位之后
//      paste 会接在那段空白后面一并提交，等于替用户发出一条他没写完的消息。加上 ②b，对账的前提
//      才精确成「输入侧见过真内容、而屏上现在什么都没有」= 真正的闩死。
//   ③ 屏上这一帧已经反映了人的最后一次按键。满足其一即可：人已离开这个终端足够久；或（仅 Claude）
//      isClaudeFrameProofOfEmptyInputBox 成立。只认前者不够：离开窗是 5 分钟，而一条投递的总预算约 75 秒，
//      人刚删空输入框时每条投递都会以「有未提交的输入」失败（2026-12-30，5194b）。人在场本身不妨碍
//      投递：他刚按完回车、闩已复位时，投递本来就照常写入。
//
// 为什么复位可以连粘贴账本一起清（不违反硬规则 2「绝不静默丢内容」）：账本的**唯一**用途是把屏上
// 那些被 TUI 折叠成 `[Pasted text #N +M lines]` 的占位符回填成原文。而占位符本身是屏上的可见文本——
// 框里若真还留着一段粘贴，读屏拿到的就是那行占位符，前提 ② 当场不成立。也就是说「屏上确证为空」
// 与「账本里还有该还原的东西」不可能同时为真，这里清掉的账本对应的框里什么都没有。
// SGR（`<按键码;`）与 X10（`M` 后一个字节，值为按键码 + 32）两种鼠标上报的按键码。
const MOUSE_REPORT_BUTTON_CODE_PATTERN = new RegExp(`${ESCAPE}\\[(?:<(\\d+);|M([\\s\\S]))`, "gu");

// 鼠标上报不算按键、不进字节跟踪，但 Claude 会把光标移到点击处（2.1.358 实测），须单独记下。
export function recordMouseReportThatMayMoveInputBoxCursor(
	state: TerminalInputBoxOccupancyTrackerState,
	rawTerminalReport: string,
): void {
	// 已知空框里光标无处可移。切回页面先点一下终端很常见，不能因此让随后的删空退回 5 分钟。
	if (
		!state.hasUncommittedInputFromInputSideByteTracking &&
		state.inputSideByteTrackingHasKnownEmptyBaselineForCurrentComposition
	) {
		return;
	}
	for (const [, sgrButtonCode, x10ButtonByte] of rawTerminalReport.matchAll(MOUSE_REPORT_BUTTON_CODE_PATTERN)) {
		const buttonCode = sgrButtonCode === undefined ? x10ButtonByte.charCodeAt(0) - 32 : Number(sgrButtonCode);
		// 位 64 = 滚轮；位 32 = 移动，低两位全 1 = 没有按键。修饰键占位 4 / 8 / 16，不影响判断。
		const isWheel = (buttonCode & 64) !== 0;
		const isMotionWithoutButton = (buttonCode & 32) !== 0 && (buttonCode & 3) === 3;
		if (!isWheel && !isMotionWithoutButton) state.cursorMayHaveLeftEndWithinCurrentComposition = true;
	}
}

// 人的最后一次按键要停稳这么久。实测按键到重绘在 0.5s 内；取 3s 给繁忙的 TUI 留余量，再加连续三拍读数，
// 仍远短于一条投递约 75s 的预算。
const CLAUDE_INPUT_SETTLED_BEFORE_FRAME_PROVES_EMPTY_MS = 3_000;

// 人仍在终端前时，Claude 的这一帧能不能证明框是空的。以下情形一律不能（2.1.358 隔离实测）：
//   - 粘贴或转义序列还没收完：未闭合的粘贴在屏上完全看不见，退格、Ctrl+U、连按 Esc 也清不掉它。超时封账只是
//     本侧不再等结束标记，Claude 仍在等，所以有过还原不了的粘贴也算；
//   - 最后一次可能增加内容的输入之后还没有任何输出：内容可能还没画出来；
//   - 光标离开过末尾、且屏上只是空白：先打「空格 空格 x」再删 x、按 Ctrl+A，两个空格仍在，读屏却与空框相同。
// 淡色占位提示不受最后一条限制：框里哪怕只有空格，Claude 也不会画它。
export function isClaudeFrameProofOfEmptyInputBox(args: {
	trackerState: TerminalInputBoxOccupancyTrackerState;
	composer: ReturnType<typeof readClaudeComposerForDelivery>;
	outputChunkArrivalSequenceNumber: number;
	nowEpochMs: number;
}): boolean {
	const { trackerState } = args;
	if (
		trackerState.lastInputAtEpochMs === null ||
		trackerState.outputChunkArrivalSequenceNumberAtLastContentInput === null ||
		trackerState.insideBracketedPaste ||
		trackerState.unrecoverablePasteCount > 0 ||
		// 单独按过的 Esc 会一直留在这里；更长的尾巴才是没收完的序列。
		trackerState.pendingUnparsedText.length > 1 ||
		args.nowEpochMs - trackerState.lastInputAtEpochMs < CLAUDE_INPUT_SETTLED_BEFORE_FRAME_PROVES_EMPTY_MS ||
		args.outputChunkArrivalSequenceNumber <= trackerState.outputChunkArrivalSequenceNumberAtLastContentInput
	) {
		return false;
	}
	return (
		args.composer === "placeholder" ||
		(args.composer === "empty" && !trackerState.cursorMayHaveLeftEndWithinCurrentComposition)
	);
}

export function reconcileInputSideOccupancyLatchAgainstConfirmedEmptyScreenReading(
	state: TerminalInputBoxOccupancyTrackerState,
	screenReadingAndHumanPresenceObservation: {
		// 读屏这一帧有没有在屏上定位到输入框（inputBoxReading !== null）。
		screenReadingLocatedInputBox: boolean;
		// 定位到的那个框里的文本是不是**一个字符都没有**（`text.length === 0`，不是 trim 之后为空——
		// 见上面前提 ② 与 ②b）。未定位到时调用方传 false（「不知道」不是「空」）。
		screenReadingSaysInputBoxIsEmpty: boolean;
		// 这一帧是否已经反映人的最后一次按键（见上面前提 ③）。
		screenReadingReflectsLatestHumanInput: boolean;
		// Codex / Antigravity 判空校验精确光标列（cursorColumn === 2），可区分纯空格与真正空框；Claude 只在
		// isClaudeFrameProofOfEmptyInputBox 成立时可以。其余去尾空白的读屏保持保守。
		screenReadingDistinguishesWhitespaceFromEmpty?: boolean;
	},
): boolean {
	if (!state.hasUncommittedInputFromInputSideByteTracking) {
		// 闩本来就没咬住，无账可对。计数归零，免得把「闩曾经自己复位过」之前攒的拍数带到下一次组合。
		state.consecutiveConfirmedEmptyScreenReadingsWhileInputSideLatchSaysNonEmpty = 0;
		return false;
	}
	if (
		!state.compositionHasEverContainedNonWhitespaceCharacterFromInputSideByteTracking &&
		!screenReadingAndHumanPresenceObservation.screenReadingDistinguishesWhitespaceFromEmpty
	) {
		// 纯空白组合：闩是对的，读屏读回空只是它剥掉了空白。永不复位，也不攒连拍数。
		state.consecutiveConfirmedEmptyScreenReadingsWhileInputSideLatchSaysNonEmpty = 0;
		return false;
	}
	const screenReadingConfirmsTheInputBoxIsEmpty =
		screenReadingAndHumanPresenceObservation.screenReadingLocatedInputBox &&
		screenReadingAndHumanPresenceObservation.screenReadingSaysInputBoxIsEmpty;
	if (
		!screenReadingConfirmsTheInputBoxIsEmpty ||
		!screenReadingAndHumanPresenceObservation.screenReadingReflectsLatestHumanInput
	) {
		state.consecutiveConfirmedEmptyScreenReadingsWhileInputSideLatchSaysNonEmpty = 0;
		return false;
	}
	state.consecutiveConfirmedEmptyScreenReadingsWhileInputSideLatchSaysNonEmpty += 1;
	if (
		state.consecutiveConfirmedEmptyScreenReadingsWhileInputSideLatchSaysNonEmpty <
		CONSECUTIVE_CONFIRMED_EMPTY_SCREEN_READINGS_REQUIRED_TO_RECONCILE_INPUT_SIDE_LATCH
	) {
		return false;
	}
	// 复位整条组合：闩、粘贴账本、未闭合粘贴状态一起归零（连拍计数也在里面清）。
	// hasEverObservedHumanInputBytesFromWriteInput 照旧**不**清——它衡量的是「输入侧这只眼睛接没接上人」，
	// 与「框里此刻有什么」正交。
	resetTerminalInputBoxOccupancyTrackerComposition(state);
	return true;
}

// ── 程序化投递的争用判据 ────────────────────────────────────────────────────────
//
// 让路判据是「框空即放行」，但「框空」这件事有两个观测者，且它们的失效模式不同：
//
//   输入侧字节跟踪  确定性高（敲了什么、提交没提交是事件，不受 TUI 画法影响），
//                   但看不见经 tmux / 原生终端直连同一 PTY 的输入。
//   读屏            覆盖面全（屏上有什么就是什么），但有一个**已实测**的假阳性：
//                   Claude 偶发在空框里渲染占位提示 `Try "..."`。
//
// 单纯取「保守的并」在这里不成立：followup 投递的目标态恰恰是「agent 完工、框空」，而那正是占位
// 提示最可能出现的时刻——并死的结果是每一条 followup 都让路到预算耗尽、诚实地失败，比修复前更差。
//
// Claude 只看当前帧证据。过去经本运行时输入过，仍可能在 tmux 里另起草稿。
// 其他终端保留历史按键判据。
export type ProgrammaticDeliveryInputBoxContentionVerdict =
	// 框是空的（或屏上那点东西已被判定为 agent 自绘）：可以写。
	| "input_box_clear_for_programmatic_delivery"
	// 人类有尚未提交的内容，且是输入侧亲眼所见：真争用，进入分层策略（挂起可见 / 自动暂存抢占）。
	| "human_uncommitted_input_present"
	| "input_box_unreadable_while_input_side_tracking_is_blind"
	// 屏上有字，但本次组合未得到输入侧佐证 —— 无从判断那是
	// 人打的还是 agent 画的。绝不写（可能插进人类的行），也绝不抢占（抢占要入库，而把 agent 的 UI
	// 文案当用户资产存进库更糟）：只挂起，到预算耗尽诚实失败。
	| "screen_text_uncorroborated_while_input_side_tracking_is_blind";

export function resolveProgrammaticDeliveryInputBoxContention(args: {
	occupancy: TerminalInputBoxOccupancy;
	inputSideByteTrackingHasEverObservedHumanBytes: boolean;
}): ProgrammaticDeliveryInputBoxContentionVerdict {
	if (args.occupancy.inputSideByteTrackingSaysNonEmpty) {
		return "human_uncommitted_input_present";
	}
	switch (args.occupancy.claudeComposerForDelivery) {
		case "empty":
		case "placeholder":
			return "input_box_clear_for_programmatic_delivery";
		case "unreadable":
			return "input_box_unreadable_while_input_side_tracking_is_blind";
		case "unverified_text":
			return "screen_text_uncorroborated_while_input_side_tracking_is_blind";
	}
	if (args.occupancy.screenReadingSaysNonEmpty !== true) {
		return "input_box_clear_for_programmatic_delivery";
	}
	return args.inputSideByteTrackingHasEverObservedHumanBytes
		? "input_box_clear_for_programmatic_delivery"
		: "screen_text_uncorroborated_while_input_side_tracking_is_blind";
}
