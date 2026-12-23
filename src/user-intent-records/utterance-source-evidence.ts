// 共享包决定消息正文。只核对原生来源和操作位置，避免把缺省来源、按钮文案或中断当作本人键入。
import { isPlainRecord } from "./records-storage";
import type { ParsedUserInput } from "./utterance-collection";

type RecordAtLine = (line: number) => Record<string, unknown> | null;

export function verifiedAntigravityInput(
	recordAt: RecordAtLine,
	start: number,
	end: number,
	kind: "prompt" | "answer",
): boolean {
	const startRecord = recordAt(start);
	if (
		!startRecord ||
		startRecord.isSidechain === true ||
		startRecord.status !== "DONE" ||
		typeof startRecord.step_index !== "number" ||
		!Number.isSafeInteger(startRecord.step_index) ||
		startRecord.step_index < 0
	)
		return false;
	if (kind === "prompt") return startRecord.source === "USER_EXPLICIT" && startRecord.type === "USER_INPUT";
	const result = recordAt(end);
	if (
		startRecord.source !== "MODEL" ||
		startRecord.type !== "PLANNER_RESPONSE" ||
		!Array.isArray(startRecord.tool_calls) ||
		!result ||
		result.source !== "MODEL" ||
		result.status !== "DONE" ||
		result.type !== "GENERIC" ||
		result.isSidechain === true ||
		typeof result.step_index !== "number"
	)
		return false;
	const call = startRecord.tool_calls[result.step_index - startRecord.step_index - 1];
	if (!isPlainRecord(call) || call.name !== "ask_question") return false;
	// 步号在回退后会重用，不能跨过新一轮输入配对。
	for (let line = start + 1; line < end; line++) {
		const row = recordAt(line);
		if (!row || row.type === "USER_INPUT" || row.type === "PLANNER_RESPONSE") return false;
	}
	return true;
}

// 单独出现的固定英文句子没有来源证明。只认从计划切回执行、且同一轮有设置生效记录的整句。
export function codexCollaborationMode(value: unknown) {
	return isPlainRecord(value) ? value.mode : value;
}

export function hasCodexPlanApprovalEvidence(
	recordAt: RecordAtLine,
	promptLine: number,
	previousInputLine: number,
): boolean | "check_parent" {
	let currentMode = false;
	let switched = false;
	for (let line = promptLine - 1; line > 0; line--) {
		const row = recordAt(line);
		if (!row) continue;
		if (!switched && line === previousInputLine) return false;
		if (!isPlainRecord(row.payload)) continue;
		const payload = row.payload;
		// 用共享包解出的上一条实际输入作边界，原始 user 行也可能是系统注入或双写的另一半。
		if (row.type === "turn_context") {
			const mode = codexCollaborationMode(payload.collaboration_mode);
			if (currentMode) return switched && mode === "plan";
			if (mode !== "default") return false;
			currentMode = true;
		} else if (row.type === "event_msg" && payload.type === "thread_settings_applied" && currentMode && !switched) {
			const settings = payload.thread_settings;
			if (!isPlainRecord(settings)) return false;
			if (settings.collaboration_mode === undefined) continue;
			if (codexCollaborationMode(settings.collaboration_mode) !== "default") return false;
			switched = true;
		} else if (row.type === "event_msg" && payload.type === "task_complete" && !switched) return false;
	}
	return switched ? "check_parent" : false;
}

function typedDraft(row: Record<string, unknown> | null, sessionId: string) {
	if (
		!row ||
		row.type !== "user" ||
		row.isSidechain !== false ||
		row.sessionId !== sessionId ||
		!isPlainRecord(row.origin) ||
		row.origin.kind !== "human" ||
		row.promptSource !== "typed" ||
		(row.parentUuid !== null && (typeof row.parentUuid !== "string" || !row.parentUuid)) ||
		typeof row.promptId !== "string" ||
		!row.promptId ||
		!isPlainRecord(row.turnPosition) ||
		!Number.isSafeInteger(row.turnPosition.promptIndex) ||
		!Number.isSafeInteger(row.turnPosition.turnIndex)
	)
		return null;
	return { parent: row.parentUuid, position: row.turnPosition, promptId: row.promptId, uuid: row.uuid };
}

function uninterruptedDraftPosition(
	recordAt: RecordAtLine,
	start: number,
	end: number,
	isInterrupt: (row: Record<string, unknown>) => boolean,
) {
	for (let i = start + 1; i < end; i++) {
		const row = recordAt(i);
		if (
			!row ||
			row.subtype === "turn_duration" ||
			row.type === "result" ||
			(row.type === "user" && !isInterrupt(row))
		)
			return false;
		if (row.type === "assistant") {
			const message = row.message;
			if (
				!isPlainRecord(message) ||
				message.stop_reason ||
				!Array.isArray(message.content) ||
				message.content.some((block) => !isPlainRecord(block) || block.type === "tool_use")
			)
				return false;
		}
	}
	return true;
}

/** Claude 撤回后同一父节点的同一输入位置会换 promptId。普通中断、回退或相似文本都不足以证明替换。 */
export function markClaudeDraftReplacements(
	inputs: ParsedUserInput[],
	sessionId: string,
	recordAt: RecordAtLine,
	isInterrupt: (row: Record<string, unknown>) => boolean,
) {
	for (const [i, next] of inputs.entries()) {
		const prior = inputs[i - 1];
		if (
			prior?.kind !== "prompt" ||
			next.kind !== "prompt" ||
			prior.messageId === next.messageId ||
			next.startLine <= prior.startLine
		)
			continue;
		const old = typedDraft(recordAt(prior.startLine), sessionId);
		const fresh = typedDraft(recordAt(next.startLine), sessionId);
		if (
			!old ||
			!fresh ||
			old.uuid !== prior.messageId ||
			fresh.uuid !== next.messageId ||
			old.promptId === fresh.promptId ||
			old.parent !== fresh.parent ||
			old.position.promptIndex !== fresh.position.promptIndex ||
			old.position.turnIndex !== fresh.position.turnIndex
		)
			continue;
		if (uninterruptedDraftPosition(recordAt, prior.startLine, next.startLine, isInterrupt))
			prior.replacedByMessageId = next.messageId;
	}
}
