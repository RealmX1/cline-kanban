import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeProjectSummary } from "@/runtime/types";
import { MainlineTestTrainWarningBanner } from "./mainline-test-train-warning-banner";

const local: RuntimeProjectSummary = {
	id: "repo",
	path: "/repo",
	name: "主项目",
	availability: { status: "available" },
	taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
	inProgressTaskDetails: [],
	crossProjectTaskSwitcherEntries: [],
	mainlineTestTrainWarnings: [
		{
			reason: "fallback",
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			sinceMs: 1,
			targetCommit: "a".repeat(40),
			severity: "critical",
			inFlight: 1,
			nextRetryAtMs: 60_000,
		},
	],
};

function remote(
	status: NonNullable<RuntimeProjectSummary["owningPeerKanbanInstance"]>["reachabilityStatus"],
): RuntimeProjectSummary {
	return {
		...local,
		id: "peer~repo",
		name: "远端项目",
		mainlineTestTrainWarnings: [
			{ reason: "environment_blocked", baseRef: "main", platformKey: "darwin-arm64-node22", sinceMs: 2 },
		],
		owningPeerKanbanInstance: {
			persistentKanbanInstanceId: "peer",
			displayName: "设备甲",
			reachabilityStatus: status,
			lastSuccessfulReadAtEpochMs: 300,
		},
	};
}

describe("主线列车告警横幅", () => {
	let container: HTMLDivElement;
	let root: Root;
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
	});
	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	});
	function render(projects: RuntimeProjectSummary[], currentProjectId: string | null = "repo") {
		act(() =>
			root.render(<MainlineTestTrainWarningBanner projects={projects} currentProjectId={currentProjectId} />),
		);
	}

	it.each([360, 1440])("宽度 %i 下聚合当前项目和配对项目，保留展开状态并在恢复后消警", (width) => {
		vi.stubGlobal("innerWidth", width);
		render([remote("reachable"), local, local]);
		expect(container.querySelectorAll("summary")).toHaveLength(1);
		expect(container.querySelector("summary")?.textContent).toContain("主线列车覆盖待恢复");
		expect(container.textContent).not.toContain("逐项跑全量");
		act(() => container.querySelector("summary")?.click());
		expect(container.querySelector("details")?.open).toBe(true);
		expect(container.querySelectorAll("li")).toHaveLength(2);
		for (const text of [
			"主项目",
			"设备甲",
			"darwin-arm64-node22",
			"aaaaaaaaaa",
			"严重",
			"在途 1 趟",
			"计划重试",
			"检查 Node 版本",
		])
			expect(container.textContent).toContain(text);
		render([remote("reachable")], null);
		expect(container.querySelector("details")?.open).toBe(true);
		expect(container.querySelector("summary")?.textContent).toContain("运行环境异常");
		render([{ ...local, mainlineTestTrainWarnings: undefined }]);
		expect(container.childElementCount).toBe(0);
	});
	it("离线快照不冒充现状，撤权时丢弃快照", () => {
		render([remote("unreachable")]);
		expect(container.textContent).toContain("当前状态未知");
		expect(container.textContent).toContain("上次同步");
		expect(container.textContent).not.toContain("检查 Node 版本");
		render([remote("access_denied")]);
		expect(container.childElementCount).toBe(0);
	});
});
