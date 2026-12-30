import type { CockpitAction, CockpitItem } from "@runtime-contract";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as windows from "@/chief-of-staff/agent-window";
import { CockpitActions, clearAnswerDrafts, hasUnsavedAnswers } from "./actions";
import { ConversationCard, ConversationDock } from "./conversation";

const api = vi.hoisted(() => ({
	getInboxBadgeSummary: { mutate: vi.fn() },
	getItem: { mutate: vi.fn() },
	getConflict: { mutate: vi.fn() },
	handleItem: { mutate: vi.fn() },
	saveDraft: { mutate: vi.fn() },
	getHandlingResult: { mutate: vi.fn() },
}));
vi.mock("./entry", async (importOriginal) => ({ ...(await importOriginal<object>()), cockpitClient: async () => api }));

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
	clearAnswerDrafts();
	sessionStorage.clear();
	vi.unstubAllGlobals();
	vi.useRealTimers();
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
	expect(container.textContent).toContain("连接中断");
	expect(container.textContent).toContain(item.headline);
	expect(submitButtons()).toHaveLength(0);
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
	expect(container.textContent).toContain("稍后再定");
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
	act(() => click("自己写答案（可不选）"));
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

function click(label: string) {
	const button = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === label);
	if (!button) throw new Error(`缺少按钮 ${label}`);
	button.click();
}
it("旧设备未声明编辑保护时，聚焦不发新请求，填写仍按旧协议保存", async () => {
	vi.useFakeTimers();
	api.saveDraft.mutate.mockResolvedValue(true);
	const legacy = { ...item, source: "ask" as const, owner: "legacy", capabilities: ["answer", "returnQuestion"] };
	await act(async () =>
		root.render(
			<CockpitActions
				item={legacy}
				onChange={changed}
				move={vi.fn()}
				readonly={false}
				part={null}
				closePart={vi.fn()}
			/>,
		),
	);
	const field = container.querySelector<HTMLInputElement>('input[type="radio"]');
	if (!field) throw new Error("缺少选项");
	await act(async () => field.focus());
	await act(async () => vi.advanceTimersByTimeAsync(61000));
	expect(api.saveDraft.mutate).not.toHaveBeenCalled();
	await act(async () => field.click());
	await act(async () => vi.advanceTimersByTimeAsync(500));
	expect(api.saveDraft.mutate).toHaveBeenCalledOnce();
	expect(api.saveDraft.mutate.mock.calls[0]?.[0]).toEqual({
		...itemRef,
		answerDraftEditVersion: expect.any(Number),
		orderedQuestionAnswers: expect.any(Array),
	});
});
it("只有退回能力的提问也能保存标注，切走后按服务端草稿恢复且不阻塞离开", async () => {
	vi.useFakeTimers();
	api.saveDraft.mutate.mockResolvedValue(true);
	const current = { ...item, source: "ask" as const, capabilities: ["protectEdit", "returnQuestion"] };
	const form = (
		<CockpitActions
			item={current}
			onChange={changed}
			move={vi.fn()}
			readonly={false}
			part={null}
			closePart={vi.fn()}
		/>
	);
	await act(async () => root.render(form));
	expect(api.saveDraft.mutate).not.toHaveBeenCalled();
	const field = container.querySelector<HTMLInputElement>("input[aria-label='标注问题']");
	if (!field) throw new Error("缺少退回标注");
	await act(async () => field.focus());
	expect(api.saveDraft.mutate).toHaveBeenCalledWith(
		expect.objectContaining({ editing: true, orderedQuestionAnswers: [] }),
	);
	await act(async () => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, "请补克重");
		field.dispatchEvent(new InputEvent("input", { bubbles: true }));
		field.blur();
	});
	expect(api.saveDraft.mutate).toHaveBeenCalledWith(
		expect.objectContaining({ returnNote: "请补克重", orderedQuestionAnswers: [] }),
	);
	expect(hasUnsavedAnswers()).toBe(false);
	await act(async () => root.render(null));
	await act(async () => vi.advanceTimersByTimeAsync(61000));
	current.draft = { savedAt: Date.now(), orderedQuestionAnswers: [], returnNote: { text: "请补克重", version: 1 } };
	await act(async () => root.render(form));
	expect(container.querySelector<HTMLInputElement>("input[aria-label='标注问题']")?.value).toBe("请补克重");
});
it("支持撤下的题只立即保存首笔，等待远端更新时后续输入仍合并", async () => {
	vi.useFakeTimers();
	api.saveDraft.mutate.mockResolvedValue(true);
	const current = {
		...item,
		source: "ask" as const,
		capabilities: ["protectEdit", "answer"],
		orderedQuestions: [{ ...item.orderedQuestions[0]!, options: [], allowsFreeformAnswer: true }],
	};
	await act(async () =>
		root.render(
			<CockpitActions
				item={current}
				onChange={changed}
				move={vi.fn()}
				readonly={false}
				part={null}
				closePart={vi.fn()}
			/>,
		),
	);
	const field = container.querySelector("textarea");
	if (!field) throw new Error("缺少答卷");
	for (const text of ["选", "选哑", "选哑光"]) {
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, text);
			field.dispatchEvent(new InputEvent("input", { bubbles: true }));
		});
		expect(api.saveDraft.mutate).toHaveBeenCalledTimes(1);
	}
	await act(async () => vi.advanceTimersByTimeAsync(500));
	expect(api.saveDraft.mutate).toHaveBeenCalledTimes(2);
	expect(api.saveDraft.mutate.mock.calls[1]?.[0].orderedQuestionAnswers[0].freeformText).toBe("选哑光");
});
function editCard(id: string) {
	const target = { ...item, itemId: id };
	const reference = { inputId: id, itemRef: { ...itemRef, itemId: id } };
	return { ...props, selected: target, reference };
}
it("离线超过退避时间仍可核对刚填的答卷，重连后补存一次", async () => {
	vi.useFakeTimers();
	const view = editCard("offline");
	api.saveDraft.mutate.mockRejectedValue(new Error("断线"));
	await act(async () => root.render(<ConversationCard {...view} />));
	act(() => container.querySelector("input")?.click());
	await act(async () => root.render(<ConversationCard {...view} online={false} />));
	await act(async () => vi.advanceTimersByTimeAsync(31_000));
	expect(container.textContent).toContain("待核对");
	expect(container.querySelector("input")?.checked).toBe(true);
	expect(submitButtons()[0]?.disabled).toBe(true);
	expect(api.saveDraft.mutate).not.toHaveBeenCalled();
	api.saveDraft.mutate.mockResolvedValue(true);
	await act(async () => root.render(<ConversationCard {...view} generation="fresh" />));
	await act(async () => vi.advanceTimersByTimeAsync(500));
	expect(container.querySelector("input")?.checked).toBe(true);
	expect(api.saveDraft.mutate).toHaveBeenCalledTimes(1);
	expect(api.handleItem.mutate).not.toHaveBeenCalled();
});
it("切换详情复用同一世代，读失败保留同版答卷，核实失效才移除", async () => {
	const view = editCard("refetch");
	api.getItem.mutate.mockRejectedValueOnce(new Error("中断")).mockResolvedValueOnce(null);
	api.saveDraft.mutate.mockResolvedValue(true);
	await act(async () => root.render(<ConversationCard {...view} />));
	const original = container.querySelector("input");
	act(() => original?.click());
	await act(async () => root.render(<ConversationCard {...view} selected={null} />));
	expect(api.getItem.mutate).not.toHaveBeenCalled();
	await act(async () => root.render(<ConversationCard {...view} selected={null} generation="changed" />));
	expect(container.querySelector("input")).toBe(original);
	expect(submitButtons()[0]?.disabled).toBe(true);
	expect(container.textContent).toContain("暂时无法读取引用");
	await act(async () => click("重试读取"));
	expect(container.textContent).toContain("原引用不可用");
	expect(container.querySelector("input")).toBeNull();
});
it("收起时补存失败，重挂从共享版本恢复并补存，不重复写两份", async () => {
	vi.useFakeTimers();
	const view = editCard("reopen");
	api.saveDraft.mutate.mockRejectedValueOnce(new Error("网络波动")).mockResolvedValue(true);
	await act(async () => root.render(<ConversationCard {...view} />));
	act(() => container.querySelector("input")?.click());
	await act(async () => root.render(<ConversationCard {...view} expanded={false} />));
	expect(api.saveDraft.mutate).toHaveBeenCalledTimes(1);
	await act(async () => vi.advanceTimersByTimeAsync(31_000));
	await act(async () =>
		root.render(
			<>
				<ConversationCard {...view} />
				<ConversationCard {...view} />
			</>,
		),
	);
	expect(container.querySelectorAll("input:checked")).toHaveLength(2);
	await act(async () => vi.advanceTimersByTimeAsync(500));
	expect(api.saveDraft.mutate).toHaveBeenCalledTimes(2);
	expect(api.saveDraft.mutate.mock.calls[1]?.[0]).toEqual(api.saveDraft.mutate.mock.calls[0]?.[0]);
	expect(container.textContent).toContain("已保存草稿");
});
it("提交被明确拒绝后继续保存编辑，不自动重新提交", async () => {
	vi.useFakeTimers();
	const view = editCard("declined");
	api.handleItem.mutate.mockRejectedValue(Object.assign(new Error(), { data: { code: "BAD_REQUEST" } }));
	api.saveDraft.mutate.mockResolvedValue(true);
	await act(async () => root.render(<ConversationCard {...view} />));
	act(() => container.querySelector("input")?.click());
	await act(async () => click("提交回答"));
	await act(async () => vi.advanceTimersByTimeAsync(500));
	expect(api.handleItem.mutate).toHaveBeenCalledTimes(1);
	expect(api.saveDraft.mutate).toHaveBeenCalledTimes(1);
});
it("取消遇到版本冲突时保留原号并允许查询迟到的回执", async () => {
	const view = editCard("cancel");
	const key = "cockpit.request.cancel.issue.r1";
	sessionStorage.setItem(key, "original");
	api.getHandlingResult.mutate
		.mockResolvedValueOnce(null)
		.mockResolvedValueOnce({ kind: "answer", result: "recorded" });
	api.handleItem.mutate.mockRejectedValue(Object.assign(new Error(), { data: { code: "CONFLICT" } }));
	await act(async () => root.render(<ConversationCard {...view} />));
	await act(async () => click("取消未受理请求"));
	expect(sessionStorage.getItem(key)).toBe("original");
	expect(container.textContent).toContain("取消未确认");
	expect(changed).toHaveBeenCalled();
	await act(async () => click("核对回执"));
	expect(api.getHandlingResult.mutate).toHaveBeenLastCalledWith({ itemId: "cancel", requestId: "original" });
	expect(sessionStorage.getItem(key)).toBeNull();
	expect(api.handleItem.mutate).toHaveBeenCalledTimes(1);
});
it("首次提交被拒绝不设未知号，查询和取消失去权限仅保留原号", async () => {
	const view = editCard("auth");
	const key = "cockpit.request.auth.issue.r1";
	api.handleItem.mutate.mockRejectedValue(Object.assign(new Error(), { data: { code: "UNAUTHORIZED" } }));
	await act(async () => root.render(<ConversationCard {...view} />));
	act(() => container.querySelector("input")?.click());
	await act(async () => click("提交回答"));
	expect(sessionStorage.getItem(key)).toBeNull();
	expect(changed).toHaveBeenCalledWith("accessLost");
	await act(async () => root.render(null));
	changed.mockClear();
	sessionStorage.setItem(key, "earlier");
	api.getHandlingResult.mutate.mockRejectedValue(
		Object.assign(new Error(), { meta: { response: new Response(null, { status: 401 }) } }),
	);
	await act(async () => root.render(<ConversationCard {...view} />));
	expect(changed).toHaveBeenCalledWith("accessLost");
	expect(sessionStorage.getItem(key)).toBe("earlier");
	changed.mockClear();
	await act(async () => click("取消未受理请求"));
	expect(changed).toHaveBeenCalledWith("accessLost");
	expect(sessionStorage.getItem(key)).toBe("earlier");
});
it("首屏等待清单不报断线，读取无权限时立即通知页面遮蔽", async () => {
	const view = editCard("access");
	await act(async () => root.render(<ConversationCard {...view} online={false} generation="" selected={null} />));
	expect(container.textContent).not.toContain("连接中断");
	api.getItem.mutate.mockRejectedValue(Object.assign(new Error(), { data: { code: "FORBIDDEN" } }));
	await act(async () => root.render(<ConversationCard {...view} selected={null} />));
	expect(changed).toHaveBeenCalledWith("accessLost");
	expect(container.textContent).not.toContain(item.headline);
});

it("原请求结果未知时不补存，确认取消后只恢复草稿保存", async () => {
	vi.useFakeTimers();
	const view = editCard("unknown");
	api.handleItem.mutate
		.mockRejectedValueOnce(new Error("未收到响应"))
		.mockResolvedValueOnce({ kind: "cancelUnreceived", result: "cancelled" });
	api.saveDraft.mutate.mockResolvedValue(true);
	await act(async () => root.render(<ConversationCard {...view} />));
	act(() => container.querySelector("input")?.click());
	await act(async () => click("提交回答"));
	await act(async () => vi.advanceTimersByTimeAsync(1500));
	expect(api.saveDraft.mutate).not.toHaveBeenCalled();
	const original = api.handleItem.mutate.mock.calls[0]?.[0].requestId;
	await act(async () => click("取消未受理请求"));
	await act(async () => vi.advanceTimersByTimeAsync(500));
	expect(api.saveDraft.mutate).toHaveBeenCalledOnce();
	expect(api.handleItem.mutate).toHaveBeenCalledTimes(2);
	expect(api.handleItem.mutate).toHaveBeenLastCalledWith(
		expect.objectContaining({ kind: "cancelUnreceived", requestId: original }),
	);
	expect(container.querySelector("input")?.checked).toBe(true);
});

it("答卷另一入口仍在时，写回失败不谎报成功，重连后单次接管", async () => {
	vi.useFakeTimers();
	const view = editCard("handover");
	const both = (online: boolean, first: boolean) => (
		<>
			{first && <ConversationCard {...view} online={online} />}
			<ConversationCard {...view} online={online} />
		</>
	);
	api.saveDraft.mutate.mockRejectedValueOnce(new Error("无法保存")).mockResolvedValue(true);
	await act(async () => root.render(both(true, true)));
	act(() => container.querySelector("input")?.click());
	await act(async () => vi.advanceTimersByTimeAsync(500));
	expect(container.textContent?.match(/暂未保存/g)).toHaveLength(2);
	await act(async () => root.render(both(false, false)));
	await act(async () => root.render(both(true, false)));
	await act(async () => vi.advanceTimersByTimeAsync(500));
	expect(api.saveDraft.mutate).toHaveBeenCalledTimes(2);
	expect(container.textContent).toContain("已保存草稿");
	expect(container.querySelector("input")?.checked).toBe(true);
});

it("先前保存的草稿正常回显，写回失败在折起时补存同一版", async () => {
	vi.useFakeTimers();
	const view = editCard("previous");
	const saved = {
		...view.selected,
		draft: {
			answerDraftEditVersion: 42,
			savedAt: 100,
			orderedQuestionAnswers: [{ decisionQuestionId: "type", selectedOptionIds: [], freeformText: null }],
		},
	};
	api.saveDraft.mutate.mockRejectedValueOnce(new Error("无响应")).mockResolvedValue(true);
	await act(async () => root.render(<ConversationCard {...view} selected={saved} />));
	expect(container.textContent).not.toContain("其他入口");
	act(() => container.querySelector("input")?.click());
	await act(async () => vi.advanceTimersByTimeAsync(500));
	expect(container.textContent).toContain("暂未保存");
	await act(async () => root.render(<ConversationCard {...view} selected={saved} expanded={false} />));
	expect(api.saveDraft.mutate).toHaveBeenCalledTimes(2);
	expect(api.saveDraft.mutate.mock.calls[1]?.[0]).toEqual(api.saveDraft.mutate.mock.calls[0]?.[0]);
});

it("已保存但响应丢失时，以同版本同内容确认自己的草稿", async () => {
	vi.useFakeTimers();
	const view = editCard("reconcile");
	api.saveDraft.mutate.mockRejectedValueOnce(new Error("断线"));
	await act(async () => root.render(<ConversationCard {...view} />));
	act(() => container.querySelector("input")?.click());
	await act(async () => vi.advanceTimersByTimeAsync(500));
	const { answerDraftEditVersion, orderedQuestionAnswers } = api.saveDraft.mutate.mock.calls[0]?.[0] ?? {};
	const saved = { ...view.selected, draft: { answerDraftEditVersion, orderedQuestionAnswers, savedAt: 110 } };
	await act(async () => root.render(<ConversationCard {...view} selected={saved} />));
	expect(container.textContent).toContain("已保存草稿");
	expect(container.textContent).not.toContain("其他入口");
});

it("改期回执在简版只显示再看时间", async () => {
	const view = editCard("later");
	const held = { ...view.selected, section: "held" as const, revisitAt: Date.now() + 60000 };
	sessionStorage.setItem("cockpit.request.later.issue.r1", "later");
	api.getHandlingResult.mutate.mockResolvedValue({ kind: "reschedule", result: "recorded" });
	await act(async () => root.render(<ConversationCard {...view} selected={held} />));
	expect(container.textContent).toContain(Intl.DateTimeFormat().resolvedOptions().timeZone);
	expect(container.textContent).not.toContain("已记录");
});

it("重启后原作答被拒只核实会话，不重投答案", async () => {
	const view = editCard("restart");
	api.handleItem.mutate.mockRejectedValue(Object.assign(new Error(), { data: { code: "FORBIDDEN" } }));
	api.getInboxBadgeSummary.mutate.mockResolvedValue({ complete: true });
	await act(async () => root.render(<ConversationCard {...view} />));
	act(() => container.querySelector("input")?.click());
	await act(async () => click("提交回答"));
	expect(api.handleItem.mutate).toHaveBeenCalledTimes(1);
	expect(api.getInboxBadgeSummary.mutate).toHaveBeenCalledOnce();
	expect(changed).toHaveBeenCalledWith();
	expect(sessionStorage.getItem("cockpit.request.restart.issue.r1")).toBeNull();
	expect(container.textContent).toContain("本次未受理");
	expect(container.querySelector("input")?.checked).toBe(true);
});

it("仅在本机确定未配置时使用来访对话，同号本机事项不能引用，历史只跳转到主持设备", async () => {
	const dock = vi.spyOn(windows, "AgentWindow").mockImplementation((p) => <>{p.renderReference?.(props.reference)}</>);
	try {
		const host = { id: "studio", label: "画室", supportsConversation: true };
		const render = async (status: "error" | "ready", owner?: string) => {
			const trial = { view: null, pending: null, error: "", act: vi.fn(), refresh: vi.fn(), left: [], status };
			await act(async () =>
				root.render(
					<ConversationDock
						{...props}
						selected={{ ...item, owner }}
						host={host}
						trial={trial}
						part={null}
						wide
						open
						show={vi.fn()}
						close={vi.fn()}
						trigger={{ current: null }}
					/>,
				),
			);
			return dock.mock.calls.at(-1)?.[0];
		};
		expect((await render("error", host.id))?.peer).toBeUndefined();
		expect(await render("ready")).toMatchObject({ foreignItem: true, subject: null });
		expect(await render("ready", host.id)).toMatchObject({ peer: host, subject: { itemRef } });
		act(() => container.querySelector("button")?.click());
		expect(openDetail).toHaveBeenCalledWith(expect.stringContaining("owner=studio"), "message");
		expect(api.handleItem.mutate).not.toHaveBeenCalled();
	} finally {
		dock.mockRestore();
	}
});
