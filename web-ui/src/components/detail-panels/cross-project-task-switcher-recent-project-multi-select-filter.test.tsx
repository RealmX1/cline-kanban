import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CrossProjectTaskSwitcherRecentProjectMultiSelectFilter } from "@/components/detail-panels/cross-project-task-switcher-recent-project-multi-select-filter";
import type * as KanbanInstanceDeviceLabelModule from "@/components/kanban-instance-device-label";
import type { RuntimeProjectSummary } from "@/runtime/types";

const deviceLabelsState = vi.hoisted(() => ({ localKanbanInstanceDisplayName: null as string | null }));

vi.mock("@/components/kanban-instance-device-label", async (importOriginal) => {
	const actual = await importOriginal<typeof KanbanInstanceDeviceLabelModule>();
	return {
		...actual,
		useKanbanInstanceDeviceLabels: () => ({
			deviceByWorkspaceId: new Map(),
			localKanbanInstanceDisplayName: deviceLabelsState.localKanbanInstanceDisplayName,
		}),
	};
});

function project(overrides: Partial<RuntimeProjectSummary> & Pick<RuntimeProjectSummary, "id" | "name">) {
	return {
		path: `/repos/${overrides.name}`,
		taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
		availability: { status: "available" },
		inProgressTaskDetails: [],
		crossProjectTaskSwitcherEntries: [],
		...overrides,
	} satisfies RuntimeProjectSummary;
}

const m2 = {
	persistentKanbanInstanceId: "m2m2m2m2m2m2",
	displayName: "M2",
	reachabilityStatus: "reachable" as const,
	lastSuccessfulReadAtEpochMs: 1,
};
const localKanban = project({ id: "cline-kanban", name: "cline-kanban" });
const m2Kanban = project({
	id: "m2m2m2m2m2m2~cline-kanban",
	name: "kanban-on-m2",
	path: "/Users/m2/kanban-on-m2",
	owningPeerKanbanInstance: m2,
});
const m2Only = project({ id: "m2m2m2m2m2m2~notes", name: "notes", owningPeerKanbanInstance: m2 });
const localOnly = project({ id: "docs", name: "docs" });

const OPTIONS = [
	{
		workspaceId: localKanban.id,
		memberWorkspaceIds: [localKanban.id, m2Kanban.id],
		memberProjects: [localKanban, m2Kanban],
		showsOwningDevices: true,
		projectName: localKanban.name,
		projectPath: localKanban.path,
	},
	{
		workspaceId: localOnly.id,
		memberWorkspaceIds: [localOnly.id],
		memberProjects: [localOnly],
		showsOwningDevices: false,
		projectName: localOnly.name,
		projectPath: localOnly.path,
	},
	{
		workspaceId: m2Only.id,
		memberWorkspaceIds: [m2Only.id],
		memberProjects: [m2Only],
		showsOwningDevices: true,
		projectName: m2Only.name,
		projectPath: m2Only.path,
	},
];

describe("Focus View 最近任务的项目筛选", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);
	});

	afterEach(() => {
		deviceLabelsState.localKanbanInstanceDisplayName = null;
		act(() => root.unmount());
		container.remove();
		document.body.replaceChildren();
		vi.unstubAllGlobals();
	});

	async function openFilter(selectedProjectWorkspaceIds: readonly string[], onChange = vi.fn()) {
		await act(async () =>
			root.render(
				<CrossProjectTaskSwitcherRecentProjectMultiSelectFilter
					projectOptions={OPTIONS}
					selectedProjectWorkspaceIds={selectedProjectWorkspaceIds}
					onSelectedProjectWorkspaceIdsChange={onChange}
				/>,
			),
		);
		const trigger = container.querySelector<HTMLButtonElement>('[aria-label="Filter recent tasks by project"]');
		await act(async () => {
			trigger?.click();
		});
		return { trigger, onChange };
	}

	function optionLabel(text: string): HTMLLabelElement | undefined {
		return Array.from(document.body.querySelectorAll<HTMLLabelElement>("label")).find((label) =>
			label.textContent?.includes(text),
		);
	}

	it("合成选项只选中一部分时显示半选，点一下补齐组内全部；按钮上的数不漏算", async () => {
		// 某台设备离线时选的本机 cline-kanban，加上此刻不在选项里（离线、暂不列出）的另一个项目。
		const { trigger, onChange } = await openFilter([localKanban.id, "offline-project"]);
		expect(trigger?.textContent).toContain("Projects: 2");
		const checkbox = optionLabel("cline-kanban")?.querySelector<HTMLInputElement>('input[type="checkbox"]');
		expect(checkbox?.checked).toBe(false);
		expect(checkbox?.indeterminate).toBe(true);
		await act(async () => checkbox?.click());
		expect(onChange).toHaveBeenLastCalledWith([localKanban.id, "offline-project", m2Kanban.id]);
	});

	it("搜索覆盖组内其他设备上的目录名与设备名；只在其他设备上的项目也标出设备", async () => {
		await openFilter([]);
		const search = document.body.querySelector<HTMLInputElement>('[aria-label="Search projects for recent tasks"]');
		const typeQuery = async (value: string) => {
			await act(async () => {
				const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
				setter?.call(search, value);
				search?.dispatchEvent(new Event("input", { bubbles: true }));
			});
		};
		expect(optionLabel("notes")?.querySelector('[data-owning-kanban-instance-device="peer"]')?.textContent).toBe(
			"M2",
		);
		expect(optionLabel("docs")?.querySelector("[data-owning-kanban-instance-device]")).toBeNull();
		await typeQuery("kanban-on-m2");
		expect(optionLabel("cline-kanban")).not.toBeUndefined();
		expect(optionLabel("docs")).toBeUndefined();
		await typeQuery("m2");
		expect(optionLabel("cline-kanban")).not.toBeUndefined();
		expect(optionLabel("notes")).not.toBeUndefined();
		expect(optionLabel("docs")).toBeUndefined();
	});

	it("按设备标识上的「本机」与本机显示名也能搜到；没标设备的本机项目不按「本机」命中", async () => {
		deviceLabelsState.localKanbanInstanceDisplayName = "ws-b";
		await openFilter([]);
		const search = document.body.querySelector<HTMLInputElement>('[aria-label="Search projects for recent tasks"]');
		const typeQuery = async (value: string) => {
			await act(async () => {
				const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
				setter?.call(search, value);
				search?.dispatchEvent(new Event("input", { bubbles: true }));
			});
		};
		for (const query of ["本机", "ws-b"]) {
			await typeQuery(query);
			expect(optionLabel("cline-kanban")).not.toBeUndefined();
			expect(optionLabel("docs")).toBeUndefined();
			expect(optionLabel("notes")).toBeUndefined();
		}
	});
});
