import { describe, expect, it } from "vitest";
import { unwrapClaudeCodePastedContentWrappers } from "../../../src/agent-session-history/claude-code-pasted-content-wrapper-unwrapping";
import { extractSubmittedUserPromptFromTranscriptRecord } from "../../../src/agent-session-history/submitted-user-prompt-transcript-record-parser";

// 形态按 Claude Code 2.1.332 的 bracketed paste 写入转录的样子合成，不复制真实转录正文。
function wrapAsClaudeCodePaste(body: string, id = "1b10"): string {
	return `\n\n<pasted_content id="${id}">\n${body}\n</pasted_content id="${id}">\n`;
}

describe("unwrapClaudeCodePastedContentWrappers", () => {
	it("还原单块粘贴：吸收 Claude 自己加的前后换行，正文逐字保留", () => {
		const body = "第一行\n\n  缩进的第二行\n第三行";
		expect(unwrapClaudeCodePastedContentWrappers(wrapAsClaudeCodePaste(body))).toBe(body);
	});

	it("与键入文字交替的多块按原顺序拼回", () => {
		const text = `请看下面两段：${wrapAsClaudeCodePaste("甲段", "0a9f")}然后${wrapAsClaudeCodePaste("乙段", "0a9f")}结束`;
		expect(unwrapClaudeCodePastedContentWrappers(text)).toBe("请看下面两段：甲段然后乙段结束");
	});

	it("正文里出现的标签样文字不影响闭合判断", () => {
		const body = '文档里提到 <pasted_content id="zzzz"> 这种写法';
		expect(unwrapClaudeCodePastedContentWrappers(wrapAsClaudeCodePaste(body))).toBe(body);
	});

	it("非小写 hex 的 id、未闭合、闭合 id 不一致时原样保留", () => {
		for (const text of [
			'\n\n<pasted_content id="XXXX">\n正文\n</pasted_content id="XXXX">\n',
			'\n\n<pasted_content id="1B10">\n正文\n</pasted_content id="1B10">\n',
			'\n\n<pasted_content id="1b10">\n正文没有闭合',
			'\n\n<pasted_content id="1b10">\n正文\n</pasted_content id="2c20">\n',
		]) {
			expect(unwrapClaudeCodePastedContentWrappers(text)).toBe(text);
		}
	});

	it("空正文与 CRLF 正文", () => {
		expect(unwrapClaudeCodePastedContentWrappers('<pasted_content id="abcd">\n</pasted_content id="abcd">')).toBe("");
		expect(unwrapClaudeCodePastedContentWrappers(wrapAsClaudeCodePaste("a\r\nb"))).toBe("a\r\nb");
	});

	it("未包装文本返回同一字符串，解包幂等", () => {
		const plain = "普通键入的 prompt\n第二行";
		expect(unwrapClaudeCodePastedContentWrappers(plain)).toBe(plain);
		const once = unwrapClaudeCodePastedContentWrappers(wrapAsClaudeCodePaste("正文"));
		expect(unwrapClaudeCodePastedContentWrappers(once)).toBe(once);
	});
});

describe("extractSubmittedUserPromptFromTranscriptRecord 的粘贴包装处理", () => {
	const wrapped = wrapAsClaudeCodePaste("Kanban 投递的消息正文");

	it("Claude 真人 user 记录（字符串与文本块两种 content）都还原为原文", () => {
		for (const content of [wrapped, [{ type: "text", text: wrapped }]]) {
			const prompt = extractSubmittedUserPromptFromTranscriptRecord("claude", {
				type: "user",
				uuid: "message-1",
				promptSource: "typed",
				origin: { kind: "human" },
				timestamp: "2026-11-28T09:29:42.100Z",
				message: { role: "user", content },
			});
			expect(prompt?.text).toBe("Kanban 投递的消息正文");
		}
	});

	it("其他 agent 正文里的同样字面量是用户原文，不解包", () => {
		const codex = extractSubmittedUserPromptFromTranscriptRecord("codex", {
			type: "event_msg",
			payload: { type: "user_message", message: wrapped },
		});
		expect(codex?.text).toBe(wrapped);
		const omp = extractSubmittedUserPromptFromTranscriptRecord("omp", {
			type: "message",
			id: "omp-1",
			message: { role: "user", content: [{ type: "text", text: wrapped }] },
		});
		expect(omp?.text).toBe(wrapped);
	});
});
