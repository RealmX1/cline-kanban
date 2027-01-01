import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { ProjectReflection } from "@/components/project-reflection";

beforeEach(() => {
	vi.clearAllMocks();
});

const rpc = vi.hoisted(() => ({
	status: vi.fn(),
	configure: vi.fn(),
	read: vi.fn(),
	list: vi.fn(),
	decide: vi.fn(),
	resume: vi.fn(),
}));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		reflection: {
			status: { query: rpc.status },
			configure: { mutate: rpc.configure },
			resumeProfile: { mutate: rpc.resume },
			read: { query: rpc.read },
			listApprovals: { query: rpc.list },
			decide: { mutate: rpc.decide },
		},
	}),
}));

it("分身命令只能在展开的试点项目内单次决定，正文按纯文本展示", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div"),
		root = createRoot(host);
	rpc.status.mockResolvedValue({
		revision: 1,
		config: { mode: "pilot", maxCalls: 10, maxColdInputTokens: 1000000, allowSupplement: false },
		chargedCalls: 0,
		eligiblePairs: 0,
		sampledPairs: 0,
		completePairs: 0,
		changedAt: 1,
		recent: [
			"history_record_too_large",
			"capability_unavailable",
			"tool_profile_timeout",
			"native_chat_unavailable",
		].map((reason) => ({
			id: reason,
			taskId: "task",
			status: "observed",
			reason,
			at: 123,
			triggers: ["handback"],
			minimumCalls: null,
			minimumColdInputTokens: null,
		})),
		paused: [{ profile: "a".repeat(64), at: 123, reason: "unverified_cache" }],
		chargedColdInputTokens: 0,
		measuredCalls: 0,
		measuredColdInputTokens: 0,
		observations: 1,
		reports: 0,
	});
	const cmd = {
		id: "request-1",
		taskId: "task",
		childId: "isolated",
		command: "echo '<h1>test</h1>'",
		cwd: "/here",
		expiresAt: Date.now() + 60000,
	};
	rpc.list.mockResolvedValue([cmd]);
	rpc.decide.mockImplementation(async () => {
		rpc.list.mockResolvedValue([]);
		return true;
	});
	try {
		await act(async () => {
			root.render(<ProjectReflection workspaceId="project" />);
		});
		const details = host.querySelector("details");
		if (!details) throw Error("未显示反思设置");
		await act(async () => {
			details.open = true;
			details.dispatchEvent(new Event("toggle"));
		});
		expect(host.querySelector("h1")).toBeNull();
		expect(host.textContent).toContain("父会话转录中有单条记录超过 8 MiB");
		expect(host.textContent).toContain("所需的分身能力尚未验证");
		expect(host.textContent).toContain("分身工具目录查询超时");
		expect(host.textContent).toContain("Codex 原生对话尚未接入热反思");
		expect(host.textContent).not.toMatch(/history_record_too_large|capability_unavailable|tool_profile_timeout/u);
		expect(host.querySelector("li time")?.getAttribute("datetime")).toBe(new Date(123).toISOString());
		expect(host.textContent).toContain("受管 Codex 终端");
		expect(host.textContent).toContain(cmd.command);
		await act(async () => {
			Array.from(host.querySelectorAll("button"))
				.find((b) => b.textContent === "仅允许这一次")
				?.click();
		});
		expect(rpc.decide).toHaveBeenCalledExactlyOnceWith({ id: cmd.id, accepted: true });
		expect(host.textContent).not.toContain(cmd.command);
		expect(host.textContent).toContain("缓存未达标");
		const supplement = host.querySelector<HTMLInputElement>('input[type="checkbox"]');
		if (!supplement) throw Error("缺少补证设置");
		act(() => supplement.click());
		expect(supplement.checked).toBe(true);
		rpc.resume.mockResolvedValue(true);
		await act(async () => {
			Array.from(host.querySelectorAll("button"))
				.find((b) => b.textContent === "已核查，恢复此配置")
				?.click();
		});
		expect(rpc.resume).toHaveBeenCalledExactlyOnceWith({ profile: "a".repeat(64), at: 123 });
		expect(host.textContent).toContain("已解除暂停");
		expect(host.textContent).not.toContain("缓存未达标");
		expect(rpc.status).toHaveBeenCalledTimes(1);
		expect(supplement.checked).toBe(true);
	} finally {
		act(() => root.unmount());
		vi.unstubAllGlobals();
	}
});

it("项目设置仅展开时读取，试点要求明确预算，观察可单独保存，切换项目不泄露报告", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	const root = createRoot(host);
	const status = {
		revision: 0,
		config: { mode: "off", maxCalls: 0, maxColdInputTokens: 0, allowSupplement: false },
		reports: 1,
		chargedCalls: 0,
		chargedColdInputTokens: 0,
		measuredCalls: 0,
		measuredColdInputTokens: 0,
		observations: 3,
		eligiblePairs: 0,
		sampledPairs: 0,
		completePairs: 0,
		recent: [],
		paused: [],
	};
	rpc.status.mockResolvedValue(status);
	rpc.configure.mockResolvedValue({ ...status, config: { ...status.config, mode: "observe" }, revision: 1 });
	rpc.read.mockResolvedValue({
		items: [
			{
				reportId: "report",
				source: { taskId: "task", turnId: "turn" },
				triggers: ["before_cold"],
				model: "test",
				text: "<a>私有报告</a>",
				warnings: ["limit_exceeded"],
				frozenAt: 100,
			},
		],
		more: false,
	});
	const button = (label: string) => Array.from(host.querySelectorAll("button")).find((b) => b.textContent === label);
	try {
		await act(async () => {
			root.render(<ProjectReflection workspaceId="project" />);
		});
		expect(rpc.status).not.toHaveBeenCalled();
		const details = host.querySelector("details");
		if (!details) throw Error("未显示反思设置");
		await act(async () => {
			details.open = true;
			details.dispatchEvent(new Event("toggle"));
		});
		const mode = host.querySelector("select");
		if (!mode) throw Error("缺少模式");
		const setMode = (value: string) =>
			act(() => {
				mode.value = value;
				mode.dispatchEvent(new Event("change", { bubbles: true }));
			});
		setMode("pilot");
		expect(button("单独保存反思设置")?.disabled).toBe(true);
		setMode("observe");
		await act(async () => {
			button("单独保存反思设置")?.click();
		});
		expect(rpc.configure).toHaveBeenCalledWith({ revision: 0, config: { ...status.config, mode: "observe" } });
		expect(rpc.read).not.toHaveBeenCalled();
		await act(async () => {
			button("查看本机首报")?.click();
		});
		expect(host.querySelector("pre")?.textContent).toBe("<a>私有报告</a>");
		expect(host.textContent).toContain("工具续轮超出预留");
		expect(host.querySelector("a")).toBeNull();
		await act(async () => {
			root.render(<ProjectReflection workspaceId="other" />);
		});
		expect(host.textContent).not.toContain("私有报告");
		await act(async () => {
			root.render(<ProjectReflection workspaceId="0wooj2qgl094~remote" />);
		});
		expect(host.textContent).toBe("");
	} finally {
		act(() => root.unmount());
		vi.unstubAllGlobals();
	}
});
