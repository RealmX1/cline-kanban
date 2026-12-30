import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeSystemLoadAndRuntimeStatus } from "@/components/runtime-system-load-and-runtime-status";
import type { RuntimeSystemLoadAndRuntimeStatusSnapshot } from "@/runtime/types";
import {
	observeRuntimeSystemLoadAndRuntimeStatusSnapshot,
	updateRuntimeSystemStatusStreamConnectionState,
} from "@/stores/runtime-system-load-and-runtime-status-store";

const getBackupStatus = vi.hoisted(() => vi.fn());
const readActivity = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		runtime: { getBackupStatus: { query: getBackupStatus } },
		deviceActivity: { read: { query: readActivity } },
	}),
}));
const snapshot: RuntimeSystemLoadAndRuntimeStatusSnapshot = {
	sampledAtEpochMs: 1,
	cpuUsagePercent: 24,
	memory: { usedBytes: 18 * 1024 ** 3, totalBytes: 32 * 1024 ** 3 },
	disk: { availableBytes: 100 * 1024 ** 3, totalBytes: 500 * 1024 ** 3 },
	runtimeUptimeSeconds: 3661,
	liveAgentSessionCount: 7,
};

describe("全局系统概况入口", () => {
	let root: Root;
	let container: HTMLDivElement;
	beforeEach(() => {
		vi.useFakeTimers();
		getBackupStatus.mockReset().mockResolvedValue({ summary: "自动备份未启用", warning: false });
		readActivity.mockReset().mockResolvedValue({
			status: "available",
			data: {
				active: 0,
				queued: 0,
				incomplete: false,
				trainIncomplete: false,
				sampledAt: Date.now(),
				resources: null,
				more: false,
				tests: [],
				trains: [],
			},
		});
		snapshot.sampledAtEpochMs = Date.now();
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});
	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.useRealTimers();
	});

	it("只在打开时读取双端状态，重开时刷新且不展示异常原文", async () => {
		act(() => root.render(<RuntimeSystemLoadAndRuntimeStatus isMobile />));
		expect(getBackupStatus).not.toHaveBeenCalled();
		const open = () =>
			act(async () => {
				container.querySelector("button")?.click();
			});
		getBackupStatus.mockResolvedValueOnce({ summary: "私有仓 12:00  ZoroCloud 待上传", warning: true });
		await open();
		expect(document.body.textContent).toContain("本机台账备份");
		expect(document.body.textContent).toContain("ZoroCloud 待上传");
		expect(document.body.textContent).toContain("高负载并发");
		expect(document.body.textContent).toContain("全量运行 0");
		await act(async () => vi.advanceTimersByTime(10_000));
		expect(readActivity).toHaveBeenCalledTimes(2);
		expect(getBackupStatus).toHaveBeenCalledTimes(1);
		await open();
		getBackupStatus.mockRejectedValueOnce(new Error("dummy-private"));
		await open();
		expect(getBackupStatus).toHaveBeenCalledTimes(2);
		expect(document.body.textContent).not.toContain("dummy-private");
		expect(document.querySelector('[aria-label="本机台账备份"]')?.textContent).toContain("暂不可用");
		expect(document.body.textContent).toContain("高负载并发");
	});
	it("桌面概况独立订阅，无需重绘父工作台，15 秒后过期且收样后恢复", () => {
		let parentRenderCount = 0;
		function Workbench() {
			parentRenderCount += 1;
			return <RuntimeSystemLoadAndRuntimeStatus isMobile={false} />;
		}
		act(() => {
			observeRuntimeSystemLoadAndRuntimeStatusSnapshot(snapshot);
			root.render(<Workbench />);
		});
		expect(container.textContent).toContain("24%");
		expect(container.textContent).toContain("18/32 GB");
		expect(container.querySelector("svg.lucide-cpu")).not.toBeNull();
		expect(container.querySelector("svg.lucide-memory-stick")).not.toBeNull();
		act(() => {
			observeRuntimeSystemLoadAndRuntimeStatusSnapshot({ ...snapshot, cpuUsagePercent: 50 });
		});
		expect(container.textContent).toContain("50%");
		expect(parentRenderCount).toBe(1);
		act(() => vi.advanceTimersByTime(15_001));
		expect(container.querySelector("svg.lucide-clock-alert")).not.toBeNull();
		expect(container.querySelector("button")?.getAttribute("title")).toContain("数据已过期");
		act(() => observeRuntimeSystemLoadAndRuntimeStatusSnapshot({ ...snapshot, sampledAtEpochMs: Date.now() }));
		expect(container.querySelector("svg.lucide-clock-alert")).toBeNull();
		expect(container.querySelector("button")?.getAttribute("title")).not.toContain("数据已过期");
	});

	it("手机保持有可访问名称的图标入口，展开后展示完整指标与连接状态", async () => {
		act(() => {
			observeRuntimeSystemLoadAndRuntimeStatusSnapshot(snapshot);
			updateRuntimeSystemStatusStreamConnectionState("reconnecting");
			root.render(<RuntimeSystemLoadAndRuntimeStatus isMobile />);
		});
		const button = container.querySelector("button");
		expect(button?.getAttribute("aria-label")).toBe("查看系统负载与运行状态");
		expect(button?.textContent).toBe("");
		await act(async () => button?.click());
		expect(document.body.textContent).toContain("自动备份未启用");
		expect(document.body.textContent).toContain("重连中");
		expect(document.body.textContent).toContain("含缓存");
		expect(document.body.textContent).toContain("100 GB");
		expect(document.body.textContent).toContain("1 小时 1 分钟");
		expect(document.body.textContent).toContain("7");
		act(() => updateRuntimeSystemStatusStreamConnectionState("connected"));
		expect(document.body.textContent).toContain("已连接");
	});

	it("失败指标显示暂不可用，合法的零 CPU 仍显示 0%", async () => {
		act(() => {
			observeRuntimeSystemLoadAndRuntimeStatusSnapshot({
				...snapshot,
				cpuUsagePercent: 0,
				memory: null,
				disk: null,
				liveAgentSessionCount: null,
			});
			root.render(<RuntimeSystemLoadAndRuntimeStatus isMobile={false} />);
		});
		expect(container.textContent).toContain("0%");
		expect(container.querySelector("button")?.getAttribute("title")).toContain("CPU 0%");
		await act(async () => container.querySelector("button")?.click());
		expect(document.body.textContent).toContain("暂不可用");
	});
});
