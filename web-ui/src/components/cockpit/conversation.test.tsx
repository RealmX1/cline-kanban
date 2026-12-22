import type { CockpitAction, CockpitItem } from "@runtime-contract";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CockpitActions } from "./actions";
import { ConversationCard } from "./conversation";

const api = vi.hoisted(() => ({
	getItem: { mutate: vi.fn() },
	getConflict: { mutate: vi.fn() },
	handleItem: { mutate: vi.fn() },
	saveDraft: { mutate: vi.fn() },
	getHandlingResult: { mutate: vi.fn() },
}));
vi.mock("./entry", () => ({ cockpitClient: async () => api }));

const itemRef = { itemId: "paper", occurrenceId: "issue", questionId: "cover", revision: "r1" };
const item: CockpitItem = {
	...itemRef,
	section: "pending",
	source: "native",
	handlingVersion: "open",
	workspaceId: "studio",
	taskId: "print",
	taskCreatedAt: 1,
	conversationSessionId: "press",
	headline: "哪种纸张？",
	waitingOn: "你",
	deliveryOutcome: "not_applicable",
	detectedAt: null,
	revisitAt: null,
	href: "/",
	comments: [],
	draft: null,
	sourceRef: { instanceId: "local", kind: "native", sourceId: "paper", version: "r1" },
	sourceStatus: "待答",
	observedAt: 1,
	firstDetectedAt: null,
	earliestSignAt: null,
	question: "哪种纸张？",
	recommendation: null,
	risk: null,
	confidence: null,
	nextStep: null,
	evidence: [],
	capabilities: ["answer"],
	handling: null,
	orderedQuestions: [
		{
			decisionQuestionId: "type",
			headerMarkdown: null,
			questionMarkdown: "内页",
			selectionMode: "single",
			options: [{ optionId: "matte", label: "哑光纸" }],
			allowsFreeformAnswer: false,
		},
	],
};
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const openDetail = vi.fn(),
	changed = vi.fn();
const props = {
	reference: { inputId: "message", itemRef },
	selected: item,
	generation: "one",
	online: true,
	expanded: true,
	expand: vi.fn(),
	changed,
	openDetail,
};
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal(
		"IntersectionObserver",
		class {
			constructor(private notify: (entries: { isIntersecting: boolean }[]) => void) {}
			observe() {
				this.notify([{ isIntersecting: true }]);
			}
			disconnect() {}
		},
	);
	history.replaceState(null, "", "/studio?view=cockpit");
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});
afterEach(() => {
	act(() => root.unmount());
	container.remove();
	sessionStorage.clear();
	vi.unstubAllGlobals();
	vi.resetAllMocks();
});
function submitButtons() {
	return Array.from(container.querySelectorAll("button")).filter((b) => b.textContent === "提交回答");
}
it("同时打开答卷，相同题号的单选组相互独立，处理请求共用一个提交位", async () => {
	let finish!: (value: object) => void;
	api.handleItem.mutate.mockReturnValue(
		new Promise((resolve) => {
			finish = resolve;
		}),
	);
	await act(async () =>
		root.render(
			<>
				<CockpitActions
					item={item}
					onChange={changed}
					move={vi.fn()}
					readonly={false}
					part={null}
					closePart={vi.fn()}
				/>
				<ConversationCard {...props} />
			</>,
		),
	);
	const choices = container.querySelectorAll("input");
	expect(choices).toHaveLength(2);
	act(() => choices[0]?.click());
	act(() => choices[1]?.click());
	expect(choices[0]?.checked).toBe(true);
	expect(choices[1]?.checked).toBe(true);
	await act(async () => {
		submitButtons()[1]?.click();
		submitButtons()[0]?.click();
	});
	expect(api.handleItem.mutate).toHaveBeenCalledTimes(1);
	expect(api.saveDraft.mutate).not.toHaveBeenCalled();
	const submitted = api.handleItem.mutate.mock.calls[0]?.[0] as CockpitAction;
	expect(submitted).toMatchObject({
		kind: "answer",
		channel: "conversation",
		expectedHandlingVersion: "open",
		expectedRevision: "r1",
		occurrenceId: "issue",
		questionId: "cover",
		orderedQuestionAnswers: [{ decisionQuestionId: "type", selectedOptionIds: ["matte"] }],
	});
	expect(submitButtons().every((b) => b.disabled)).toBe(true);
	await act(async () => finish({ ...submitted, result: "recorded", recordId: "saved" }));
	expect(changed).toHaveBeenCalledOnce();
	expect(sessionStorage.length).toBe(0);
});
it("对话里的引用必须精确匹配，失效后不展示新题或继续作答", async () => {
	api.getItem.mutate.mockResolvedValue({ ...item, revision: "other", headline: "另一版" });
	await act(async () => root.render(<ConversationCard {...props} selected={null} />));
	expect(api.getItem.mutate).toHaveBeenCalledWith(itemRef);
	expect(container.textContent).toContain("原引用不可用");
	expect(container.textContent).not.toContain("另一版");
	expect(submitButtons()).toHaveLength(0);
	api.getItem.mutate.mockResolvedValue({
		...item,
		section: "handled",
		handling: "已从驾驶舱回答",
		capabilities: [],
		deliveryOutcome: "unknown",
	});
	await act(async () => root.render(<ConversationCard {...props} generation="two" selected={null} />));
	expect(container.textContent).toContain("已处理");
	expect(container.textContent).toContain("结果未知");
	expect(submitButtons()).toHaveLength(0);
	act(() => container.querySelector("a")?.click());
	expect(openDetail).toHaveBeenCalledWith(
		"/studio?view=cockpit&item=paper&occ=issue&rev=r1&question=cover",
		"message",
	);
	await act(async () =>
		root.render(<ConversationCard {...props} generation="three" selected={null} online={false} />),
	);
	expect(container.textContent).not.toContain(item.headline);
});
it("矛盾只查原判断与所引段落，保留项目路径和消息号", async () => {
	const conflictRef = { conflictId: "bound", revision: "r2", partId: "quote" };
	api.getConflict.mutate.mockResolvedValue({
		...item,
		source: "conflict",
		conflictId: "bound",
		revision: "r2",
		capabilities: ["acceptAsIs"],
		evidence: [{ partId: "quote", label: "原话", text: "打样" }],
	});
	await act(async () => root.render(<ConversationCard {...props} reference={{ inputId: "thread", conflictRef }} />));
	expect(api.getItem.mutate).not.toHaveBeenCalled();
	expect(api.getConflict.mutate).toHaveBeenCalledWith(conflictRef);
	act(() => container.querySelector("a")?.click());
	expect(openDetail).toHaveBeenCalledWith("/studio?view=cockpit&conflict=bound&rev=r2&part=quote", "thread");
	expect(submitButtons()).toHaveLength(0);
});
it("响应丢失只按原请求查回执，不产生另一次提交", async () => {
	api.handleItem.mutate.mockRejectedValue(new Error("响应中断"));
	await act(async () => root.render(<ConversationCard {...props} />));
	act(() => container.querySelector("input")?.click());
	await act(async () => submitButtons()[0]?.click());
	expect(container.textContent).toContain("结果未知");
	const requestId = api.handleItem.mutate.mock.calls[0]?.[0]?.requestId;
	api.getHandlingResult.mutate.mockResolvedValue({ requestId, result: "recorded", recordId: "saved", kind: "answer" });
	await act(async () =>
		Array.from(container.querySelectorAll("button"))
			.find((b) => b.textContent === "核对回执")
			?.click(),
	);
	expect(api.getHandlingResult.mutate).toHaveBeenCalledWith({ itemId: "paper", requestId });
	expect(api.handleItem.mutate).toHaveBeenCalledOnce();
});

it("折起时仍按原号恢复，核对期间不可从另一处同时取消", async () => {
	const id = "11111111-1111-4111-a111-111111111111";
	sessionStorage.setItem("cockpit.request.paper.issue.r1", id);
	let resolveReceipt!: (r: object) => void;
	api.getHandlingResult.mutate.mockResolvedValueOnce(null).mockReturnValueOnce(
		new Promise((resolve) => {
			resolveReceipt = resolve;
		}),
	);
	await act(async () =>
		root.render(
			<>
				<CockpitActions
					item={item}
					onChange={changed}
					move={vi.fn()}
					readonly={false}
					part={null}
					closePart={vi.fn()}
				/>
				<ConversationCard {...props} expanded={false} />
			</>,
		),
	);
	expect(api.getHandlingResult.mutate).toHaveBeenCalledOnce();
	const buttons = (name: string) =>
		Array.from(container.querySelectorAll("button")).filter((b) => b.textContent === name);
	expect(buttons("核对回执")).toHaveLength(2);
	const cancel = buttons("取消未受理请求")[0];
	await act(async () => {
		buttons("核对回执")[1]?.click();
		cancel?.click();
	});
	expect(api.handleItem.mutate).not.toHaveBeenCalled();
	await act(async () => resolveReceipt({ requestId: id, result: "recorded", recordId: "saved", kind: "answer" }));
	expect(container.textContent).not.toContain("没有找到回执");
	expect(buttons("核对回执")).toHaveLength(0);
	expect(sessionStorage.length).toBe(0);
	expect(container.textContent).toContain("已记录");
});
it("暂时读失败可在同一世代重试，留中显示再看时间", async () => {
	api.getItem.mutate.mockRejectedValueOnce(new Error("断线")).mockResolvedValueOnce({
		...item,
		section: "held",
		revisitAt: Date.now() + 60000,
		capabilities: ["resume"],
		recommendation: "一起打样",
		risk: "待复核",
	});
	await act(async () => root.render(<ConversationCard {...props} selected={null} />));
	expect(container.textContent).toContain("暂时无法读取引用");
	expect(container.textContent).not.toContain("原引用不可用");
	await act(async () => container.querySelector("button")?.click());
	expect(container.textContent).toContain("已留中");
	expect(container.textContent).toContain("再看");
	expect(container.textContent).not.toContain("在等你");
	expect(container.textContent).toContain("一起打样");
	expect(container.textContent).toContain("待复核");
});
it("另一入口刚改的答卷在展开对话时可见，评论未确认不锁住答卷", async () => {
	sessionStorage.setItem("cockpit.request.paper.issue.r1.comment", "comment");
	api.getHandlingResult.mutate.mockResolvedValue(null);
	const both = (open: boolean) => (
		<>
			<CockpitActions
				item={item}
				onChange={changed}
				move={vi.fn()}
				readonly={false}
				part={null}
				closePart={vi.fn()}
			/>
			<ConversationCard {...props} expanded={open} />
		</>
	);
	await act(async () => root.render(both(false)));
	act(() => container.querySelector("input")?.click());
	await act(async () => root.render(both(true)));
	expect(container.querySelectorAll("input:checked")).toHaveLength(2);
	expect(submitButtons()[1]?.disabled).toBe(false);
	expect(container.textContent).toContain("评论 ·");
});
it("缺少所答问题号只能看详情，原位置仍有版本锚点", async () => {
	const reference = { inputId: "old", itemRef: { ...itemRef, questionId: undefined } };
	await act(async () => root.render(<ConversationCard {...props} reference={reference} />));
	expect(container.querySelector("a")?.getAttribute("href")).toContain("rev=r1");
	expect(submitButtons()).toHaveLength(0);
});

it("非当前项刷新不打断正在编辑的答卷，快速收起再展开保留刚填的文字", async () => {
	const entry = {
		...item,
		itemId: "insert",
		orderedQuestions: [{ ...item.orderedQuestions[0], allowsFreeformAnswer: true }],
	};
	const reference = { inputId: "insert-message", itemRef: { ...itemRef, itemId: "insert" } };
	let resolveRead!: (result: object) => void;
	api.getItem.mutate.mockResolvedValueOnce(entry).mockReturnValueOnce(
		new Promise((resolve) => {
			resolveRead = resolve;
		}),
	);
	const card = (generation: string, expanded: boolean) => (
		<ConversationCard {...props} reference={reference} generation={generation} expanded={expanded} />
	);
	await act(async () => root.render(card("before", true)));
	const field = container.querySelector("textarea");
	if (!field) throw new Error("缺少答卷");
	field.focus();
	act(() => {
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, "另附说明");
		field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
	});
	await act(async () => root.render(card("after", true)));
	expect(document.activeElement).toBe(field);
	expect(field.matches(":disabled")).toBe(false);
	expect(submitButtons()[0]?.disabled).toBe(true);
	await act(async () => resolveRead(entry));
	expect(submitButtons()[0]?.disabled).toBe(false);
	await act(async () => root.render(card("after", false)));
	await act(async () => root.render(card("after", true)));
	expect(container.querySelector("textarea")?.value).toBe("另附说明");
});
it("告知带等待对象也不催答", async () => {
	const notice: CockpitItem = { ...item, section: "notice", source: "monitor", capabilities: [] };
	await act(async () => root.render(<ConversationCard {...props} selected={notice} />));
	expect(container.textContent).toContain("告知");
	expect(container.textContent).not.toContain("在等你");
	expect(submitButtons()).toHaveLength(0);
});
