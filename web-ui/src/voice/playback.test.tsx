import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { RuntimeTaskChatMessage } from "@/runtime/types";
import { useAnswerPlayback } from "./playback";
import { conclusion } from "./speech";

afterEach(() => {
	vi.unstubAllGlobals();
	localStorage.removeItem("kanban.voice.automatic");
});
it("只念结论，跳过编号、代码与链接地址", () => {
	const text = conclusion("详细过程\n## TL;DR\n卡号 ab123，决定 D-a1b2@2，Q17。已完成 [检查](https://example.test)。");
	expect(text).toContain("已完成");
	expect(text).not.toMatch(/详细过程|ab123|a1b2|Q17|example/u);
});
function Harness({
	answer,
	hidden = false,
	busy = false,
}: {
	answer: RuntimeTaskChatMessage;
	hidden?: boolean;
	busy?: boolean;
}) {
	const render = useAnswerPlayback("test", [answer], hidden, busy);
	return render(answer);
}
it("默认不念历史，手动和自动朗读均不依赖通知授权", async () => {
	const spoken: string[] = [];
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("Notification", undefined);
	vi.stubGlobal(
		"SpeechSynthesisUtterance",
		class {
			constructor(public text: string) {}
		},
	);
	vi.stubGlobal("speechSynthesis", {
		cancel: vi.fn(),
		getVoices: () => [],
		speak: (u: SpeechSynthesisUtterance) => {
			spoken.push(u.text);
			queueMicrotask(() => u.onend?.call(u, {} as SpeechSynthesisEvent));
		},
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const answer: RuntimeTaskChatMessage = {
		id: "old",
		content: "第一段结论。",
		role: "assistant",
		createdAt: 1,
		meta: { assistantTier: "turn_final_response" },
	};
	try {
		await act(async () => root.render(<Harness answer={answer} />));
		expect(spoken).toHaveLength(0);
		await act(async () => host.querySelector("button")?.click());
		expect(spoken[0]).toContain("第一段");
		await act(async () => host.querySelector("input")?.click());
		expect(spoken).toHaveLength(1);
		const next = { ...answer, id: "new", createdAt: 2, content: "下一段结论。" };
		await act(async () => root.render(<Harness answer={next} busy />));
		expect(spoken).toHaveLength(1);
		await act(async () => root.render(<Harness answer={next} />));
		await act(async () => root.render(<Harness answer={{ ...next }} />));
		expect(spoken).toHaveLength(2);
		expect(spoken[1]).toContain("下一段");
		const other = { ...next, id: "hidden" };
		await act(async () => root.render(<Harness answer={other} hidden />));
		await act(async () => root.render(<Harness answer={other} busy />));
		await act(async () => root.render(<Harness answer={other} />));
		expect(spoken).toHaveLength(2);
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});

it("纯数量、普通英文和中文主语保留", () => {
	const text = conclusion("卡片 added 共 10000 行，编号 12345 仅供查看。");
	expect(text).toContain("卡片");
	expect(text).toContain("added");
	expect(text).toContain("10000");
	expect(text).not.toContain("12345");
});
it("纯英文摘要用英文标点", () => {
	const text = conclusion("The result is ready\nYou can open it");
	expect(text).not.toMatch(/[，。]/u);
});
