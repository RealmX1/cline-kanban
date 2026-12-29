import type { RuntimeAppRouterOutputs } from "@runtime-trpc";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { TaskEvidenceSearchPanel } from "./task-evidence-search-panel";

const mutate = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-is-mobile", () => ({ useIsMobile: () => true }));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({ support: { searchTaskEvidence: { mutate } } }),
}));

type Result = RuntimeAppRouterOutputs["support"]["searchTaskEvidence"];
const coverage = {
	searched: true,
	device: "本机",
	project: "test",
	workspaceId: "a",
	cards: 3,
	sessions: 2,
	indexed: 1,
	gaps: ["部分会话未读完"],
};
const response: Result = {
	scope: "same_repository",
	coverageStatus: "partial",
	coverage: [coverage],
	gaps: ["设备 B 离线"],
	hits: [],
	includeToolOutput: false,
};
const remote: Result = {
	...response,
	scope: "all_projects",
	includeToolOutput: true,
	coverage: [{ ...coverage, workspaceId: "peer~a", device: "设备 C" }],
	hits: [
		{
			workspaceId: "peer~a",
			taskId: "id",
			createdAt: 123,
			title: "跨设备任务",
			sessionId: "main",
			messageId: "m1",
			timestamp: 456,
			kind: "tool_output",
			exact: true,
			score: 1,
			excerpt: "命中",
		},
	],
};
const independent = { signal: expect.any(AbortSignal), context: { sendAsIndependentHttpRequest: true } };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const dispose of cleanup.splice(0)) await dispose();
	mutate.mockReset();
});

async function mount(all = false, initialQuery?: string, selectedProjects?: string[], hasLocalContext = true) {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	cleanup.push(async () => {
		await act(async () => root.unmount());
		host.remove();
	});
	const open = vi.fn();
	const add = vi.fn();
	const render = (hidden = false) =>
		act(async () =>
			root.render(
				<TaskEvidenceSearchPanel
					workspaceId="a"
					projects={selectedProjects?.map((id) => ({ id, name: id }))}
					selectedProjects={selectedProjects}
					hasLocalContext={hasLocalContext}
					initialQuery={initialQuery}
					projectName="项目 A"
					hidden={hidden}
					includeAllProjectsByDefault={all}
					onOpenTask={open}
					onAddToDraft={add}
				/>,
			),
		);
	await render();
	const field = host.querySelector("input");
	const form = host.querySelector("form");
	if (!field || !form) throw Error("缺少输入框");
	if (initialQuery === undefined)
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, "查找");
			field.dispatchEvent(new Event("input", { bubbles: true }));
		});
	const submit = () =>
		act(async () => {
			form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
	return { host, render, submit, open, add, field };
}

it("默认本项目，展示覆盖和缺口，切换范围后清除旧命中并以任务代次打开结果", async () => {
	mutate.mockResolvedValueOnce(response).mockResolvedValueOnce(remote);
	const { host, submit, open, add, field, render } = await mount();
	await submit();
	expect(mutate).toHaveBeenCalledWith(
		{
			workspaceId: "a",
			query: "查找",
			allProjects: false,
			includeToolOutput: false,
			limit: 5,
		},
		independent,
	);
	expect(host.textContent).toContain("项目 A");
	expect(host.textContent).toContain("设备 B 离线");
	expect(host.textContent).toContain("1/2 个会话 · 部分会话未读完");
	expect(host.querySelector('[role="status"]')?.textContent).toContain("仅覆盖部分范围");
	await act(async () => {
		for (const input of host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) input.click();
		const limit = host.querySelector("select");
		if (!limit) throw Error("缺少条数");
		limit.value = "20";
		limit.dispatchEvent(new Event("change", { bubbles: true }));
	});
	expect(host.textContent).not.toContain("设备 B 离线");
	await submit();
	expect(mutate).toHaveBeenLastCalledWith(
		{
			workspaceId: undefined,
			query: "查找",
			allProjects: true,
			includeToolOutput: true,
			limit: 20,
		},
		independent,
	);
	expect(add).not.toHaveBeenCalled();
	await render(true);
	await render(false);
	expect(field.value).toBe("查找");
	expect(host.textContent).toContain("命中");
	const [jump, cite] = host.querySelectorAll<HTMLButtonElement>("article button");
	if (!jump || !cite) throw Error("缺少跳转或引用操作");
	expect(host.textContent).toContain("连续匹配");
	expect(host.textContent).not.toContain("可能只包含部分关键词");
	expect(cite.getAttribute("aria-label")).toContain("任务 id");
	cite.click();
	expect(add).toHaveBeenCalledWith(expect.stringContaining("命中"));
	expect(add).toHaveBeenCalledWith(expect.stringContaining('"workspaceId":"peer~a"'));
	expect(add).toHaveBeenCalledWith(expect.stringContaining('"messageId":"m1"'));
	expect(mutate).toHaveBeenCalledTimes(2);
	jump.click();
	expect(open).toHaveBeenCalledWith("peer~a", "id", 123);
});

it("提示多词查询，保留用户原文并区分词项匹配与连续匹配", async () => {
	const query = "草稿 切换 保存";
	const { host, field, submit } = await mount(false, query);
	const descriptions = field.getAttribute("aria-describedby")?.split(" ") ?? [];
	expect(descriptions).toContain("task-evidence-scope");
	expect(host.querySelector("#task-evidence-query-tip")?.textContent).toContain("完整标识符可以单独搜");
	expect(descriptions.map((id) => host.querySelector(`#${id}`)?.textContent).join(" ")).toContain("用空格分隔关键词");
	expect(mutate).not.toHaveBeenCalled();
	const termHit = {
		...remote.hits[0],
		workspaceId: coverage.workspaceId,
		kind: "user_prompt" as const,
		exact: false,
		excerpt: "切换窗口",
	};
	mutate.mockResolvedValueOnce({ ...response, hits: [termHit] });
	await submit();
	expect(mutate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ query }), independent);
	const status = host.querySelector('[role="status"]')?.textContent;
	expect(status).toContain("部分覆盖");
	expect(status).toContain("可能只包含部分关键词");
	const article = host.querySelector("article");
	expect(article?.textContent).toContain("本机");
	expect(article?.textContent).toContain("词项匹配");
	expect(article?.textContent).not.toContain("连续匹配");

	mutate.mockResolvedValueOnce({
		...response,
		hits: [{ ...termHit, messageId: "m2", exact: true, excerpt: query }, termHit],
	});
	await submit();
	expect(host.querySelector('[role="status"]')?.textContent).toContain("可能只包含部分关键词");
	const articles = host.querySelectorAll("article");
	expect(articles[0]?.textContent).toContain("连续匹配");
	expect(articles[1]?.textContent).toContain("词项匹配");
});

it("带入超长查询时读屏说明包含原因，修正后移除错误关联", async () => {
	const { host, field, submit } = await mount(false, "长".repeat(513));
	expect(field.getAttribute("aria-invalid")).toBe("true");
	expect(field.getAttribute("aria-describedby")?.split(" ")).toContain("task-evidence-query-error");
	expect(host.querySelector("#task-evidence-query-error")?.textContent).toContain("512");
	await submit();
	expect(mutate).not.toHaveBeenCalled();
	await act(async () => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, "短".repeat(512));
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});
	expect(field.getAttribute("aria-invalid")).toBe("false");
	expect(field.getAttribute("aria-describedby")?.split(" ")).toEqual([
		"task-evidence-scope",
		"task-evidence-query-tip",
	]);
	expect(host.querySelector("#task-evidence-query-error")).toBeNull();
	expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false);
});

it("带入关键词并聚焦，等待用户选择范围，不可用时不会误称没有匹配项", async () => {
	const { host, field, submit } = await mount(false, "原话");
	expect(document.activeElement).toBe(field);
	expect(field.value).toBe("原话");
	expect(field.classList.contains("text-base")).toBe(true);
	expect(mutate).not.toHaveBeenCalled();
	mutate.mockResolvedValueOnce({
		...response,
		coverageStatus: "unavailable",
		coverage: [{ ...coverage, searched: false, cards: 0, indexed: 0, sessions: 0, gaps: ["设备离线"] }],
	});
	await submit();
	expect(host.textContent).toContain("未能检索任何项目");
	expect(host.textContent).not.toContain("没有匹配项");
	expect(host.textContent).not.toContain("0/0");
	mutate.mockResolvedValueOnce({
		...response,
		coverageStatus: "complete",
		gaps: [],
		coverage: [{ ...coverage, indexed: 2, gaps: [] }],
	});
	await act(async () => host.querySelector<HTMLButtonElement>('button[type="submit"]')?.click());
	expect(host.textContent).toContain("已检索的范围内没有匹配项");
});

it("停止等待会中止请求并归还焦点，不会重新提交", async () => {
	let release: (value: Result) => void = () => {};
	mutate.mockReturnValueOnce(
		new Promise<Result>((resolve) => {
			release = resolve;
		}),
	);
	const { host, field, submit } = await mount();
	await submit();
	expect(host.querySelector('[role="status"]')?.textContent).toContain("正在检索");
	await act(async () => host.querySelector<HTMLButtonElement>("form button")?.click());
	expect(mutate.mock.calls[0]?.[1].signal.aborted).toBe(true);
	await act(async () => release(remote));
	expect(mutate).toHaveBeenCalledTimes(1);
	expect(document.activeElement).toBe(field);
	expect(host.textContent).not.toContain("命中");
});

it("卡号筛选须有明确输入，范围标出条件，未处理会话提示继续检索，旧响应不冒充筛选结果", async () => {
	const { host, submit } = await mount();
	const mode = host.querySelector<HTMLSelectElement>('select[aria-label="卡号筛选"]');
	if (!mode) throw Error("无卡号筛选");
	await act(async () => {
		mode.value = "only";
		mode.dispatchEvent(new Event("change", { bubbles: true }));
	});
	await submit();
	expect(mutate).not.toHaveBeenCalled();
	const id = host.querySelector('input[aria-label="任务卡号"]');
	expect(host.querySelector("#task-evidence-scope")?.textContent).toContain("请先输入卡号");
	expect(id?.getAttribute("aria-describedby")).toBe("task-evidence-scope");
	await act(async () => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(id, "abc12");
		id?.dispatchEvent(new Event("input", { bubbles: true }));
	});
	const taskFilter = { mode: "only", taskId: "abc12" };
	mutate
		.mockResolvedValueOnce({ ...response, taskFilter, coverage: [{ ...coverage, pendingSessions: 1 }] })
		.mockResolvedValueOnce(response);
	await submit();
	expect(mutate.mock.calls[0]?.[0].taskFilter).toEqual(taskFilter);
	expect(host.querySelector("#task-evidence-scope")?.textContent).toContain("只搜卡号 abc12");
	expect(host.textContent).toContain("只搜卡号 abc12");
	expect(host.textContent).not.toContain("跨设备全部卡");
	expect(host.textContent).toContain("还有 1 个会话未读完");
	expect(host.querySelector('button[type="submit"]')?.textContent).toBe("继续检索");
	await submit();
	expect(host.querySelector('[role="alert"]')?.textContent).toContain("未确认卡号筛选");
});

it("沿用 Spotlight 多选范围，草稿不可用时仍可搜索，改词保留已标记的结果，换项目才清空", async () => {
	const selected = ["b", "c"];
	mutate.mockResolvedValue({ ...remote, scope: "selected_projects", includeToolOutput: false });
	const { host, field, submit } = await mount(false, "回查", selected, false);
	await submit();
	expect(mutate.mock.calls[0]?.[0]).toMatchObject({ workspaceIds: selected, allProjects: false });
	expect(mutate.mock.calls[0]?.[0].workspaceId).toBeUndefined();
	expect(host.textContent).toContain("AI 查卡需要本机项目");
	expect(host.querySelector<HTMLButtonElement>('article button[aria-label*="加入"]')?.disabled).toBe(true);
	await act(async () => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, "回查决定");
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});
	expect(host.textContent).toContain("修改后的关键词尚未提交");
	expect(host.textContent).toContain("命中");
	const project = host.querySelector<HTMLSelectElement>('select[aria-label="会话检索项目"]');
	if (!project) throw new Error("未提供项目选择");
	await act(async () => {
		project.value = "c";
		project.dispatchEvent(new Event("change", { bubbles: true }));
	});
	expect(host.textContent).not.toContain("命中");
	await submit();
	expect(mutate.mock.calls[1]?.[0]).toMatchObject({ workspaceId: "c", allProjects: false, query: "回查决定" });
	expect(mutate.mock.calls[1]?.[0].workspaceIds).toBeUndefined();
});

it("全项目首页忽略后台项目，切换范围终止旧请求，迟到的结果不覆盖新错误", async () => {
	let resolveOld: (result: Result) => void = () => {};
	mutate
		.mockReturnValueOnce(
			new Promise<Result>((resolve) => {
				resolveOld = resolve;
			}),
		)
		.mockRejectedValueOnce(new Error("找不到指定项目"));
	const { host, submit } = await mount(true);
	await submit();
	expect(mutate).toHaveBeenCalledWith(
		expect.objectContaining({ allProjects: true, workspaceId: undefined }),
		independent,
	);
	const signal: AbortSignal = mutate.mock.calls[0]?.[1].signal;
	await act(async () => {
		host.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click();
	});
	expect(signal.aborted).toBe(true);
	await submit();
	await act(async () => resolveOld(remote));
	expect(host.querySelector('[role="alert"]')?.textContent).toContain("找不到指定项目");
	expect(host.textContent).not.toContain("命中");
});
