import type { RuntimeAppRouterOutputs } from "@runtime-trpc";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { TaskEvidenceSearchPanel } from "./task-evidence-search-panel";

const mutate = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({ support: { searchTaskEvidence: { mutate } } }),
}));

type Result = RuntimeAppRouterOutputs["support"]["searchTaskEvidence"];
const coverage = {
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

async function mount(all = false) {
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
	cite.click();
	expect(add).toHaveBeenCalledWith(expect.stringContaining("命中"));
	expect(add).toHaveBeenCalledWith(expect.stringContaining('"workspaceId":"peer~a"'));
	expect(add).toHaveBeenCalledWith(expect.stringContaining('"messageId":"m1"'));
	expect(mutate).toHaveBeenCalledTimes(2);
	jump.click();
	expect(open).toHaveBeenCalledWith("peer~a", "id", 123);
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
