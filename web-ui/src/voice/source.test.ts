import { expect, it } from "vitest";
import {
	EMPTY_TASK_MESSAGE_DRAFT_CONTENT as empty,
	mergeTaskMessageDraftContent,
} from "@/state/task-message-draft-document-merge";
import { editVoice, joinVoice, keyboardEdit } from "./source";

it("先粘贴再说话时保守标记整条拼接，之后键入也不洗掉来源", () => {
	const mixed = editVoice(undefined, "粘贴", "粘贴语音", "语音");
	expect(mixed?.composed).toBe(true);
	expect(editVoice(mixed, "粘贴语音", "粘贴语音修改", undefined, true)?.composed).toBe(true);
});
it("只保留识别原文，打字校对不算粘贴，后粘贴和清空分别处理", () => {
	const first = editVoice(undefined, "", "识别", "识别");
	const edited = editVoice(first, "识别", "校对", undefined, true);
	expect(edited).toEqual({ original: "识别", composed: false });
	expect(editVoice(edited, "校对", "校对粘贴")?.composed).toBe(true);
	expect(editVoice(edited, "校对", "")).toBeUndefined();
});
it("按词删除和手机校对不改变本人来源，粘贴、撤销和未知操作保守处理", () => {
	for (const inputType of ["deleteWordBackward", "deleteSoftLineBackward", "insertFromDictation", "deleteByCut"])
		expect(keyboardEdit(new InputEvent("input", { inputType }))).toBe(true);
	expect(keyboardEdit(new InputEvent("input", { inputType: "insertText", data: "字" }))).toBe(true);
	expect(keyboardEdit(new InputEvent("input", { inputType: "insertText", data: "整段插入" }))).toBe(false);
	expect(keyboardEdit(new InputEvent("input", { inputType: "insertText", data: "候选词", isComposing: true }))).toBe(
		true,
	);
	for (const inputType of [
		"insertReplacementText",
		"insertFromPaste",
		"insertFromDrop",
		"insertFromYank",
		"historyUndo",
		"historyRedo",
		"",
	])
		expect(keyboardEdit(new InputEvent("input", { inputType }))).toBe(false);
});
it("原文超限时保住草稿，合并超限不丢弃任一原文", () => {
	const first = { original: "甲", composed: false };
	expect(editVoice(first, "甲", "甲乙", "乙", true, 2)).toEqual({ original: "甲\n", composed: true });
	expect(joinVoice(first, { original: "乙".repeat(500000), composed: false })).toBeNull();
	const local = { ...empty, text: "同一份", voiceInput: first };
	const remote = { ...local, voiceInput: { ...first, composed: true } };
	expect(mergeTaskMessageDraftContent(empty, local, remote).content.voiceInput?.composed).toBe(true);
});
it("已证实的键入前缀仍属于本人，来源不明的旧草稿保持保守", () => {
	expect(editVoice(undefined, "输入", "输入语音", "语音", true, 500, true)?.composed).toBe(false);
	expect(editVoice(undefined, "输入", "输入语音", "语音", true, 500, false)?.composed).toBe(true);
});
