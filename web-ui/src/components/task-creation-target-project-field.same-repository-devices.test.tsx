import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	groupSelectableTargetProjectsBySameRepository,
	type TaskCreationTargetProjectField,
	TaskCreationTargetProjectFieldControl,
} from "@/components/task-creation-target-project-field";
import { TooltipProvider } from "@/components/ui/tooltip";

type SelectableField = Extract<
	TaskCreationTargetProjectField,
	{ taskCreationTargetProjectFieldPresentation: "target_project_selectable_in_board_scope" }
>;

const GROUP = "repository:github.com/example/cline-kanban";
const M2 = {
	kind: "peer" as const,
	persistentKanbanInstanceId: "m2m2m2m2m2m2",
	displayName: "M2",
	reachabilityStatus: "reachable" as const,
	lastSuccessfulReadAtEpochMs: 1,
};
const REFUSING =
	"「M2」当前不接收其他设备的新任务；需要在那台设备上运行 kanban instance settings --accepts-new-tasks true。";

function selectableProjects(m2Reason: string | null): SelectableField["selectableProjects"] {
	return [
		{
			workspaceId: "cline-kanban",
			projectName: "cline-kanban · 本机",
			bareProjectName: "cline-kanban",
			repositoryPath: "/repos/cline-kanban",
			sameRepositoryGroupKey: GROUP,
			owningKanbanInstanceDevice: { kind: "local" },
		},
		{
			workspaceId: "m2m2m2m2m2m2~cline-kanban",
			projectName: "cline-kanban · M2",
			bareProjectName: "cline-kanban",
			repositoryPath: "/m2/cline-kanban",
			sameRepositoryGroupKey: GROUP,
			owningKanbanInstanceDevice: M2,
			taskCreationUnavailableReason: m2Reason,
			sameRepositoryLocalWorkspaceId: m2Reason ? "cline-kanban" : null,
		},
		{
			workspaceId: "notes",
			projectName: "notes",
			bareProjectName: "notes",
			repositoryPath: "/repos/notes",
			sameRepositoryGroupKey: null,
			owningKanbanInstanceDevice: { kind: "local" },
		},
	];
}

describe("「所属项目」把同一仓库跨设备的项目合成一项，下方选设备", () => {
	let container: HTMLDivElement;
	let root: Root;
	const onSelectSpy = vi.fn();

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);
		onSelectSpy.mockReset();
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		document.body.replaceChildren();
		vi.unstubAllGlobals();
	});

	function Field({ initial, m2Reason }: { initial: string; m2Reason: string | null }) {
		const [selected, setSelected] = useState(initial);
		return (
			<TooltipProvider>
				<TaskCreationTargetProjectFieldControl
					taskCreationTargetProjectField={{
						taskCreationTargetProjectFieldPresentation: "target_project_selectable_in_board_scope",
						selectableProjects: selectableProjects(m2Reason),
						selectedTargetWorkspaceId: selected,
						onSelectTargetWorkspaceId: (workspaceId) => {
							onSelectSpy(workspaceId);
							setSelected(workspaceId);
						},
					}}
				/>
			</TooltipProvider>
		);
	}

	function deviceChip(label: string): HTMLButtonElement | null {
		return container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
	}

	it("选中跨设备的仓库时逐台列出设备；点 M2 就建在 M2，不能受理时说明原因并可一键改回本机", async () => {
		await act(async () => root.render(<Field initial="cline-kanban" m2Reason={REFUSING} />));
		const choices = container.querySelector('[data-testid="task-creation-target-device-choices"]');
		expect(choices).not.toBeNull();
		expect(deviceChip("建在本机上")?.getAttribute("aria-pressed")).toBe("true");
		expect(deviceChip("建在M2上（暂不能建卡）")?.getAttribute("aria-pressed")).toBe("false");
		expect(container.querySelector('[data-testid="task-creation-target-unavailable-notice"]')).toBeNull();

		await act(async () => deviceChip("建在M2上（暂不能建卡）")?.click());
		expect(onSelectSpy).toHaveBeenLastCalledWith("m2m2m2m2m2m2~cline-kanban");
		expect(deviceChip("建在M2上（暂不能建卡）")?.getAttribute("aria-pressed")).toBe("true");
		expect(container.querySelector('[data-testid="task-creation-target-unavailable-notice"]')?.textContent).toContain(
			"--accepts-new-tasks true",
		);
		const backToLocal = Array.from(container.querySelectorAll("button")).find(
			(button) => button.textContent === "改在本机的「cline-kanban」建卡",
		);
		await act(async () => backToLocal?.click());
		expect(onSelectSpy).toHaveBeenLastCalledWith("cline-kanban");
	});

	it("不能受理的设备在标识旁写明「暂不能建卡」，悬停给出原因；能受理的不写", async () => {
		await act(async () => root.render(<Field initial="cline-kanban" m2Reason={REFUSING} />));
		const labels = Array.from(
			container.querySelectorAll<HTMLElement>('[data-testid="task-creation-target-device-unavailable-label"]'),
		);
		expect(labels).toHaveLength(1);
		expect(labels[0]?.textContent).toContain("暂不能建卡");
		expect(labels[0]?.getAttribute("title")).toBe(REFUSING);
		expect(labels[0]?.parentElement?.querySelector('button[aria-label="建在M2上（暂不能建卡）"]')).not.toBeNull();
	});

	it("合成项的说明逐台注明不能受理的设备；整组都不能受理时开头写「暂不能建卡」", async () => {
		const renderWith = async (projects: SelectableField["selectableProjects"]) =>
			act(async () =>
				root.render(
					<TooltipProvider>
						<TaskCreationTargetProjectFieldControl
							taskCreationTargetProjectField={{
								taskCreationTargetProjectFieldPresentation: "target_project_selectable_in_board_scope",
								selectableProjects: projects,
								selectedTargetWorkspaceId: "cline-kanban",
								onSelectTargetWorkspaceId: () => undefined,
							}}
						/>
					</TooltipProvider>,
				),
			);
		const fieldText = () =>
			container.querySelector('[data-testid="task-creation-target-project-field"]')?.textContent ?? "";
		await renderWith(selectableProjects(REFUSING));
		expect(fieldText()).toContain("在 本机、M2（暂不能建卡） 上｜/repos/cline-kanban");
		await renderWith(
			selectableProjects(REFUSING).map((project) =>
				project.workspaceId === "cline-kanban"
					? { ...project, taskCreationUnavailableReason: "目录缺失" }
					: project,
			),
		);
		expect(fieldText()).toContain("暂不能建卡：本机、M2 此刻都不能受理｜/repos/cline-kanban");
	});

	it("单独成项的项目不显示设备选择", async () => {
		await act(async () => root.render(<Field initial="notes" m2Reason={null} />));
		expect(container.querySelector('[data-testid="task-creation-target-device-choices"]')).toBeNull();
	});
});

describe("groupSelectableTargetProjectsBySameRepository", () => {
	it("合成一项；值是组内已选中的设备，否则默认能受理的本机", () => {
		const groups = groupSelectableTargetProjectsBySameRepository(selectableProjects(null), "notes");
		expect(groups.map((group) => [group.value, group.members.length])).toEqual([
			["cline-kanban", 2],
			["notes", 1],
		]);
		expect(
			groupSelectableTargetProjectsBySameRepository(selectableProjects(null), "m2m2m2m2m2m2~cline-kanban")[0]?.value,
		).toBe("m2m2m2m2m2m2~cline-kanban");
	});

	it("本机不能受理而远端可以时，默认落到远端", () => {
		const projects = selectableProjects(null).map((project) =>
			project.workspaceId === "cline-kanban" ? { ...project, taskCreationUnavailableReason: "目录缺失" } : project,
		);
		expect(groupSelectableTargetProjectsBySameRepository(projects, "notes")[0]?.value).toBe(
			"m2m2m2m2m2m2~cline-kanban",
		);
	});
});
