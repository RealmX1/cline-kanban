import * as Popover from "@radix-ui/react-popover";
import { ChevronDown } from "lucide-react";
import { useState } from "react";
import {
	describeOwningKanbanInstanceDevice,
	KanbanInstanceDeviceChip,
	useKanbanInstanceDeviceLabels,
} from "@/components/kanban-instance-device-label";
import type { CrossProjectRecentlyActiveTaskSwitcherSectionsModel } from "@/hooks/use-cross-project-recently-active-task-switcher-sections";
import { resolveOwningKanbanInstanceDeviceOfProject } from "@/utils/same-repository-projects-across-kanban-instances";

/** 项目多选保留在共享模型；搜索和弹层开关只属于当前呈现面。空项目选择表示全部项目。 */
export function CrossProjectTaskSwitcherRecentProjectMultiSelectFilter({
	projectOptions,
	selectedProjectWorkspaceIds,
	onSelectedProjectWorkspaceIdsChange,
}: {
	projectOptions: CrossProjectRecentlyActiveTaskSwitcherSectionsModel["recentProjectFilterOptions"];
	selectedProjectWorkspaceIds: readonly string[];
	onSelectedProjectWorkspaceIdsChange: (workspaceIds: readonly string[]) => void;
}) {
	const [projectSearchText, setProjectSearchText] = useState("");
	const normalizedSearchText = projectSearchText.trim().toLocaleLowerCase();
	const { localKanbanInstanceDisplayName } = useKanbanInstanceDeviceLabels();
	// 合成的选项按组内每台设备上的名字、路径与设备名搜（同一仓库在各设备上的目录名可能不同）。设备名按标识上写的
	// 文案搜（「本机」「本机 · ws-b」、远端设备名），只在选项显示了设备标识时才算。
	const matchingProjects = projectOptions.filter((project) =>
		[
			project.projectName,
			project.projectPath,
			...project.memberProjects.flatMap((member) => [
				member.name,
				member.path,
				project.showsOwningDevices
					? describeOwningKanbanInstanceDevice(
							resolveOwningKanbanInstanceDeviceOfProject(member),
							localKanbanInstanceDisplayName,
						)
					: "",
			]),
		]
			.join("\n")
			.toLocaleLowerCase()
			.includes(normalizedSearchText),
	);
	// 合成的选项（同一仓库在多台设备上）代表组内全部项目：全部选中才算选中，只选中一部分时显示半选（例如某台设备
	// 离线时选的、后来才合成一项），点一下补齐全部。
	const countSelectedMembers = (project: (typeof projectOptions)[number]) =>
		project.memberWorkspaceIds.filter((workspaceId) => selectedProjectWorkspaceIds.includes(workspaceId)).length;
	const isOptionSelected = (project: (typeof projectOptions)[number]) =>
		countSelectedMembers(project) === project.memberWorkspaceIds.length;
	// 触发按钮上的数：选中了（哪怕一部分）的选项，加上不在选项里的已选项目（例如此刻离线、暂不列出的项目）。
	const selectedFilterEntryCount =
		projectOptions.filter((project) => countSelectedMembers(project) > 0).length +
		selectedProjectWorkspaceIds.filter(
			(workspaceId) => !projectOptions.some((project) => project.memberWorkspaceIds.includes(workspaceId)),
		).length;
	return (
		<Popover.Root onOpenChange={() => setProjectSearchText("")}>
			<Popover.Trigger asChild>
				<button
					type="button"
					aria-label="Filter recent tasks by project"
					className="inline-flex h-7 min-w-0 cursor-pointer items-center gap-1 rounded-md border border-border-bright bg-surface-2 px-2 text-xs text-text-primary hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent"
				>
					<span className="truncate">
						{selectedProjectWorkspaceIds.length === 0 ? "Projects: All" : `Projects: ${selectedFilterEntryCount}`}
					</span>
					<ChevronDown size={12} aria-hidden className="shrink-0" />
				</button>
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Content
					align="start"
					sideOffset={5}
					collisionPadding={8}
					aria-label="Choose projects for recent tasks"
					className="z-50 flex w-72 max-w-[calc(100vw-2rem)] flex-col gap-2 rounded-lg border border-border bg-surface-2 p-2 text-xs text-text-primary"
				>
					<input
						type="search"
						aria-label="Search projects for recent tasks"
						placeholder="Search projects"
						value={projectSearchText}
						onChange={(event) => setProjectSearchText(event.target.value)}
						className="h-8 w-full rounded-md border border-border bg-surface-1 px-2 text-text-primary placeholder:text-text-secondary focus-visible:outline-2 focus-visible:outline-accent"
					/>
					<label className="flex cursor-pointer items-center gap-2 rounded-md px-1 py-1.5 hover:bg-surface-3">
						<input
							type="checkbox"
							checked={selectedProjectWorkspaceIds.length === 0}
							onChange={() => onSelectedProjectWorkspaceIdsChange([])}
							className="accent-accent"
						/>
						All projects
					</label>
					<div className="max-h-60 overflow-y-auto border-t border-border pt-1">
						{matchingProjects.map((project) => {
							const isSelected = isOptionSelected(project);
							const isPartiallySelected = !isSelected && countSelectedMembers(project) > 0;
							return (
								<label
									key={project.workspaceId}
									title={project.projectPath}
									className="flex min-w-0 cursor-pointer items-center gap-2 rounded-md px-1 py-2 hover:bg-surface-3"
								>
									<input
										type="checkbox"
										checked={isSelected}
										ref={(element) => {
											if (element) element.indeterminate = isPartiallySelected;
										}}
										aria-checked={isPartiallySelected ? "mixed" : isSelected}
										onChange={() =>
											onSelectedProjectWorkspaceIdsChange(
												isSelected
													? selectedProjectWorkspaceIds.filter(
															(workspaceId) => !project.memberWorkspaceIds.includes(workspaceId),
														)
													: [
															...selectedProjectWorkspaceIds,
															...project.memberWorkspaceIds.filter(
																(workspaceId) => !selectedProjectWorkspaceIds.includes(workspaceId),
															),
														],
											)
										}
										className="shrink-0 accent-accent"
									/>
									<span className="flex min-w-0 flex-col gap-1">
										<span className="truncate">{project.projectName}</span>
										<span className="truncate text-[10px] text-text-secondary">{project.projectPath}</span>
										{project.showsOwningDevices ? (
											<span className="flex flex-wrap gap-1">
												{project.memberProjects.map((member) => (
													<KanbanInstanceDeviceChip
														key={member.id}
														device={resolveOwningKanbanInstanceDeviceOfProject(member)}
														localKanbanInstanceDisplayName={localKanbanInstanceDisplayName}
														size="xs"
													/>
												))}
											</span>
										) : null}
									</span>
								</label>
							);
						})}
						{matchingProjects.length === 0 ? (
							<p className="m-0 px-1 py-2 text-text-secondary">No matching projects.</p>
						) : null}
					</div>
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}
