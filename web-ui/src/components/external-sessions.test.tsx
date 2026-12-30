import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { ExternalSessionForm, ExternalSessionsPanel } from "./external-sessions";

const { query, mutate } = vi.hoisted(() => ({ query: vi.fn(), mutate: vi.fn() }));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({ runtime: { externalDelegation: { query }, updateExternalDelegation: { mutate } } }),
}));

describe("远程侧会话设备选择", () => {
	it("只显示目标实际返回的 Claude 模型并按稳定实例 ID 派发", async () => {
		query
			.mockResolvedValueOnce({
				action: "targets",
				targets: [{ id: "paired", name: "ws-a" }],
				defaultTarget: "paired",
			})
			.mockResolvedValueOnce({
				action: "hosts",
				hosts: [{ agent: "claude", available: true, models: ["remote-v1"] }],
			});
		mutate.mockResolvedValueOnce({ action: "create", id: "created" });
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		const onCreated = vi.fn();
		try {
			await act(async () =>
				root.render(
					<ExternalSessionForm
						workspaceId="ws"
						taskId="task"
						incarnation={8}
						sessionRole="by_the_way"
						onCreated={onCreated}
					/>,
				),
			);
			expect(query).toHaveBeenLastCalledWith(
				expect.objectContaining({ executionInstance: "paired", action: "hosts" }),
			);
			expect(container.textContent).toContain("remote-v1");
			expect(container.textContent).not.toContain("本机");
			await act(async () => {
				const field = container.querySelector("textarea");
				Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, "只读问题");
				field?.dispatchEvent(new Event("input", { bubbles: true }));
			});
			await act(async () => container.querySelector("button")?.click());
			expect(mutate).toHaveBeenCalledWith(
				expect.objectContaining({
					action: "create",
					taskId: "task",
					incarnation: 8,
					role: "by_the_way",
					agent: "claude",
					executionInstance: "paired",
					prompt: "只读问题",
				}),
			);
			expect(onCreated).toHaveBeenCalledOnce();
		} finally {
			await act(async () => root.unmount());
			container.remove();
		}
	});
});
it("Done 记录保留历史且隐藏写操作，不重复显示错误与提取原文", async () => {
	query
		.mockResolvedValueOnce({
			action: "list",
			records: [
				{
					id: "r",
					agent: "claude",
					access: "discussion",
					executionInstance: "paired",
					nativeId: "prior",
					name: "审查",
					status: "failed",
					prompt: "原问题",
					error: "已中断",
					history: [
						{ prompt: "原问题\n\n--- 已提取的上下文（仅供参考） ---\n不显示", report: "第一轮报告" },
						{ prompt: "追问", error: "已中断" },
					],
				},
			],
		})
		.mockResolvedValueOnce({ action: "targets", targets: [{ id: "paired", name: "ws-a" }] });
	const container = document.createElement("div");
	const root = createRoot(container);
	try {
		await act(async () =>
			root.render(<ExternalSessionsPanel workspaceId="ws" taskId="task" incarnation={8} readOnly />),
		);
		expect(container.textContent).toContain("第一轮报告");
		expect(container.textContent).toContain("ws-a");
		expect(container.textContent?.match(/已中断/g)).toHaveLength(1);
		expect(container.textContent).not.toContain("不显示");
		expect(container.textContent).not.toContain("回报创建者");
		expect(container.querySelector("textarea")).toBeNull();
	} finally {
		await act(async () => root.unmount());
	}
});
it("已释放快照保留报告且不再提供追问", async () => {
	query
		.mockResolvedValueOnce({
			action: "list",
			records: [
				{
					id: "r",
					agent: "claude",
					access: "read",
					executionInstance: "paired",
					nativeId: "prior",
					released: true,
					status: "completed",
					prompt: "原问题",
					history: [{ prompt: "原问题", report: "历史报告" }],
				},
			],
		})
		.mockResolvedValueOnce({ action: "targets", targets: [] });
	const container = document.createElement("div");
	const root = createRoot(container);
	try {
		await act(async () => root.render(<ExternalSessionsPanel workspaceId="ws" taskId="task" incarnation={8} />));
		expect(container.textContent).toContain("历史报告");
		expect(container.textContent).toContain("快照已释放");
		expect(container.querySelector("textarea")).toBeNull();
	} finally {
		await act(async () => root.unmount());
	}
});
