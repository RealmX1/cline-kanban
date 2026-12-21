import { TRPCClientError } from "@trpc/client";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { TaskCardCornerLayoutSettings } from "@/components/task-card-corner-layout-settings";
import { TaskCardCornerStatusIndicators } from "@/components/task-card-corner-status-indicators";
import { LayoutCustomizationsProvider } from "@/resize/layout-customizations";
import { LocalStorageKey, removeLocalStorageItem } from "@/storage/local-storage-store";

const query = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({ workUnit: { getTaskCreatorCategories: { query } } }),
}));

it("同项目重复卡片合并读取，未知创建者不显示；角标交换、关闭、恢复即时生效", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	const root = createRoot(host);
	const select = (label: string) => host.querySelector<HTMLSelectElement>(`[aria-label="${label}角标"]`)!;
	const set = (label: string, value: string) => {
		select(label).value = value;
		act(() => {
			select(label).dispatchEvent(new Event("change", { bubbles: true }));
		});
	};
	try {
		query.mockResolvedValueOnce(["human_user", null]);
		await act(async () => {
			root.render(
				<LayoutCustomizationsProvider onResetBottomTerminalLayoutCustomizations={() => {}}>
					<TaskCardCornerLayoutSettings />
					{[1, 1, 2].map((createdAt, index) => (
						<TaskCardCornerStatusIndicators
							key={index}
							taskId="same"
							createdAt={createdAt}
							workspaceId="corner-project"
							isPinned
							isAgentRunning={false}
							hasUnreadHandoffNotification={false}
						/>
					))}
				</LayoutCustomizationsProvider>,
			);
		});
		expect(query).toHaveBeenCalledTimes(1);
		expect(query.mock.calls[0]?.[0].tasks).toEqual([
			{ taskId: "same", createdAt: 1 },
			{ taskId: "same", createdAt: 2 },
		]);
		expect(host.querySelectorAll('[data-task-card-corner="bottomLeft"]')).toHaveLength(2);
		set("左上", "manual");
		expect(select("左下").value).toBe("pinned");
		expect(host.querySelectorAll('[data-task-card-corner="topLeft"]')).toHaveLength(2);
		set("左下", "off");
		expect(host.querySelector('[data-task-card-corner-status-indicator="pinned"]')).toBeNull();
		act(() => host.querySelector("button")?.click());
		expect(select("左上").value).toBe("pinned");
		expect(select("左下").value).toBe("manual");
	} finally {
		act(() => root.unmount());
		removeLocalStorageItem(LocalStorageKey.TaskCardCornerLayout);
		vi.unstubAllGlobals();
	}
});

it.each(["missing", "disconnected", "old-peer"])(
	"%s：共享来源读取失败后节制重试，原卡与悬浮副本同时更新",
	async (scenario) => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		const host = document.createElement("div");
		const root = createRoot(host);
		const render = (count: number) =>
			act(async () => {
				root.render(
					<>
						{Array.from({ length: count }, (_, index) => (
							<TaskCardCornerStatusIndicators
								key={index}
								taskId="shared"
								createdAt={1}
								workspaceId={scenario}
								isPinned={false}
								isAgentRunning={false}
								hasUnreadHandoffNotification={false}
							/>
						))}
					</>,
				);
			});
		try {
			query.mockReset();
			if (scenario === "old-peer") {
				query.mockRejectedValueOnce(
					TRPCClientError.from({ error: { message: "unknown", code: -32004, data: { code: "NOT_FOUND" } } }),
				);
			} else if (scenario === "disconnected") query.mockRejectedValueOnce(new Error("offline"));
			else query.mockResolvedValueOnce([null]);
			query.mockResolvedValueOnce(["human_user"]);
			await render(1);
			await render(2);
			await render(1);
			await render(2);
			const delay = scenario === "old-peer" ? 300_000 : 1000;
			await act(async () => {
				await vi.advanceTimersByTimeAsync(delay - 1);
			});
			expect(query).toHaveBeenCalledTimes(1);
			expect(host.querySelectorAll('[aria-label="手动创建"]')).toHaveLength(0);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(1);
			});
			expect(query).toHaveBeenCalledTimes(2);
			expect(host.querySelectorAll('[aria-label="手动创建"]')).toHaveLength(2);
		} finally {
			await act(async () => root.unmount());
			vi.useRealTimers();
			vi.unstubAllGlobals();
		}
	},
);
