import type { ProjectVisualIdentity } from "@runtime-project-visual-identity";
import { AlertTriangle } from "lucide-react";
import type { ReactElement } from "react";
import {
	describeOwningKanbanInstanceDevice,
	KanbanInstanceDeviceChip,
	useKanbanInstanceDeviceLabels,
} from "@/components/kanban-instance-device-label";
import { taskEditorTargetProjectRepositoryPathSelectorAnchorKey } from "@/components/post-deploy-verification/verification-anchor-registry";
import { ProjectIcon } from "@/components/project-visual-identity";

import { SearchSelectDropdown } from "@/components/search-select-dropdown";
import { Button } from "@/components/ui/button";
import type { OwningKanbanInstanceDevice } from "@/utils/same-repository-projects-across-kanban-instances";
import { resolveSelectedTaskCreationTargetUnavailableReason } from "@/utils/task-creation-target-selectable-projects";

/** 编辑器内的项目选择只修改草稿归属，不改变背景导航；迁移在保存时执行。 */
export type TaskCreationTargetProjectField =
	| {
			taskCreationTargetProjectFieldPresentation: "target_project_selectable_in_board_scope";
			selectableProjects: ReadonlyArray<{
				workspaceId: string;
				projectName: string;
				repositoryPath?: string;
				visualIdentity?: ProjectVisualIdentity;
				// 不带设备后缀的项目名（projectName 可能写成「cline-kanban · 本机 ws-b」），用于按钮等已写明设备的文案。
				bareProjectName?: string;
				// 此刻不能在这个目标建卡的原因（另一台设备读不到、只给了只读、关着「接收新任务」等）。仍然列出：
				// 选中时字段下说明原因、编辑器禁止提交，只拦这一个目标，不影响改选其他项目。
				taskCreationUnavailableReason?: string | null;
				// 不能建卡的远端目标在本机的同仓库项目（按 origin 核验、恰好一个时才有），字段据此给出一键改到本机。
				sameRepositoryLocalWorkspaceId?: string | null;
				// 同一仓库跨设备的选项共享的键：下拉合成一项，下方逐台列出设备。null / 缺省 = 单独成项。
				sameRepositoryGroupKey?: string | null;
				owningKanbanInstanceDevice?: OwningKanbanInstanceDevice;
			}>;
			selectedTargetWorkspaceId: string | null;
			onSelectTargetWorkspaceId: (workspaceId: string) => void;
	  }
	| {
			taskCreationTargetProjectFieldPresentation: "target_project_shown_read_only";
			projectName: string;
			workspaceId?: string;
			visualIdentity?: ProjectVisualIdentity;
	  };

type SelectableTargetProject = Extract<
	TaskCreationTargetProjectField,
	{ taskCreationTargetProjectFieldPresentation: "target_project_selectable_in_board_scope" }
>["selectableProjects"][number];

interface SelectableTargetProjectGroup {
	// 下拉里这一项的值：选中的目标在组内时就是它，否则是选这一项时默认落到的设备（本机优先、能受理的优先）。
	value: string;
	members: SelectableTargetProject[];
}

// 选中一个跨设备的仓库时默认建在哪台：能受理的本机 → 能受理的任一台 → 本机 → 第一台（9256f 第二轮：默认本机）。
function pickDefaultMemberOfSelectableTargetProjectGroup(members: readonly SelectableTargetProject[]) {
	const isLocal = (member: SelectableTargetProject) => member.owningKanbanInstanceDevice?.kind !== "peer";
	return (
		members.find((member) => isLocal(member) && !member.taskCreationUnavailableReason) ??
		members.find((member) => !member.taskCreationUnavailableReason) ??
		members.find(isLocal) ??
		members[0]
	);
}

export function groupSelectableTargetProjectsBySameRepository(
	selectableProjects: readonly SelectableTargetProject[],
	selectedTargetWorkspaceId: string | null,
): SelectableTargetProjectGroup[] {
	const groups: SelectableTargetProjectGroup[] = [];
	const groupByKey = new Map<string, SelectableTargetProjectGroup>();
	for (const project of selectableProjects) {
		const groupKey = project.sameRepositoryGroupKey;
		const existing = groupKey ? groupByKey.get(groupKey) : undefined;
		if (existing) {
			existing.members.push(project);
			continue;
		}
		const group = { value: project.workspaceId, members: [project] };
		groups.push(group);
		if (groupKey) groupByKey.set(groupKey, group);
	}
	for (const group of groups) {
		group.value =
			group.members.find((member) => member.workspaceId === selectedTargetWorkspaceId)?.workspaceId ??
			pickDefaultMemberOfSelectableTargetProjectGroup(group.members)?.workspaceId ??
			group.value;
	}
	return groups;
}

// 选中的仓库在多台设备上时，下拉下方逐台列出设备，点哪台就建在哪台。此刻不能受理的设备在标识旁写明「暂不能建卡」，
// 悬停给出原因（只变淡不够醒目，9256f 审核）；仍可点选，选中后字段下说明原因并给出改到本机的按钮。
function TaskCreationTargetDeviceChoices({
	members,
	selectedTargetWorkspaceId,
	onSelectTargetWorkspaceId,
}: {
	members: readonly SelectableTargetProject[];
	selectedTargetWorkspaceId: string | null;
	onSelectTargetWorkspaceId: (workspaceId: string) => void;
}): ReactElement {
	const { localKanbanInstanceDisplayName } = useKanbanInstanceDeviceLabels();
	return (
		<div
			role="group"
			aria-label="建在哪台设备"
			data-testid="task-creation-target-device-choices"
			className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-text-secondary"
		>
			<span>建在</span>
			{members.map((member) => {
				const device = member.owningKanbanInstanceDevice ?? { kind: "local" as const };
				const deviceText = describeOwningKanbanInstanceDevice(device, localKanbanInstanceDisplayName);
				const unavailableReason = member.taskCreationUnavailableReason ?? null;
				return (
					<span key={member.workspaceId} className="inline-flex items-center gap-1">
						<KanbanInstanceDeviceChip
							device={device}
							localKanbanInstanceDisplayName={localKanbanInstanceDisplayName}
							isActive={member.workspaceId === selectedTargetWorkspaceId}
							ariaLabel={unavailableReason ? `建在${deviceText}上（暂不能建卡）` : `建在${deviceText}上`}
							className={unavailableReason ? "opacity-60" : undefined}
							onSelect={() => onSelectTargetWorkspaceId(member.workspaceId)}
						/>
						{unavailableReason ? (
							<span
								data-testid="task-creation-target-device-unavailable-label"
								title={unavailableReason}
								className="inline-flex items-center gap-0.5 text-[10px] font-medium text-status-orange"
							>
								<AlertTriangle size={10} aria-hidden />
								暂不能建卡
							</span>
						) : null}
					</span>
				);
			})}
		</div>
	);
}

function SelectedTaskCreationTargetUnavailableNotice({
	reason,
	sameRepositoryLocalProject,
	onSelectTargetWorkspaceId,
}: {
	reason: string;
	sameRepositoryLocalProject: { workspaceId: string; projectName: string } | null;
	onSelectTargetWorkspaceId: (workspaceId: string) => void;
}): ReactElement {
	return (
		<div
			role="alert"
			data-testid="task-creation-target-unavailable-notice"
			className="mt-2 flex flex-col gap-2 rounded-md border border-status-orange/40 bg-status-orange/10 px-3 py-2 text-xs text-text-primary"
		>
			<p className="flex items-start gap-1.5">
				<AlertTriangle size={14} className="mt-px shrink-0 text-status-orange" />
				<span>{reason}只拦这一个目标：改选本机或其他能受理的项目即可建卡。</span>
			</p>
			{sameRepositoryLocalProject ? (
				<Button
					size="sm"
					className="self-start"
					onClick={() => onSelectTargetWorkspaceId(sameRepositoryLocalProject.workspaceId)}
				>
					改在本机的「{sameRepositoryLocalProject.projectName}」建卡
				</Button>
			) : null}
		</div>
	);
}

export function TaskCreationTargetProjectFieldControl({
	taskCreationTargetProjectField,
}: {
	taskCreationTargetProjectField: TaskCreationTargetProjectField;
}): ReactElement {
	const selectedTargetUnavailableReason =
		resolveSelectedTaskCreationTargetUnavailableReason(taskCreationTargetProjectField);
	const sameRepositoryLocalProject =
		taskCreationTargetProjectField.taskCreationTargetProjectFieldPresentation ===
		"target_project_selectable_in_board_scope"
			? (() => {
					const selected = taskCreationTargetProjectField.selectableProjects.find(
						(project) => project.workspaceId === taskCreationTargetProjectField.selectedTargetWorkspaceId,
					);
					const local = selected?.sameRepositoryLocalWorkspaceId
						? taskCreationTargetProjectField.selectableProjects.find(
								(project) => project.workspaceId === selected.sameRepositoryLocalWorkspaceId,
							)
						: undefined;
					return local
						? { workspaceId: local.workspaceId, projectName: local.bareProjectName ?? local.projectName }
						: null;
				})()
			: null;
	const { localKanbanInstanceDisplayName } = useKanbanInstanceDeviceLabels();
	const selectableTargetProjectGroups =
		taskCreationTargetProjectField.taskCreationTargetProjectFieldPresentation ===
		"target_project_selectable_in_board_scope"
			? groupSelectableTargetProjectsBySameRepository(
					taskCreationTargetProjectField.selectableProjects,
					taskCreationTargetProjectField.selectedTargetWorkspaceId,
				)
			: [];
	const selectedTargetProject =
		taskCreationTargetProjectField.taskCreationTargetProjectFieldPresentation ===
		"target_project_selectable_in_board_scope"
			? taskCreationTargetProjectField.selectableProjects.find(
					(project) => project.workspaceId === taskCreationTargetProjectField.selectedTargetWorkspaceId,
				)
			: undefined;
	const selectedTargetProjectGroup =
		taskCreationTargetProjectField.taskCreationTargetProjectFieldPresentation ===
		"target_project_selectable_in_board_scope"
			? selectableTargetProjectGroups.find((group) =>
					group.members.some(
						(member) => member.workspaceId === taskCreationTargetProjectField.selectedTargetWorkspaceId,
					),
				)
			: undefined;
	return (
		<div
			data-testid="task-creation-target-project-field"
			data-verification-anchor={taskEditorTargetProjectRepositoryPathSelectorAnchorKey()}
		>
			{taskCreationTargetProjectField.taskCreationTargetProjectFieldPresentation ===
			"target_project_selectable_in_board_scope" ? (
				<>
					<SearchSelectDropdown
						options={selectableTargetProjectGroups.map(({ value, members }) => {
							const project = members.find((member) => member.workspaceId === value) ?? members[0];
							if (!project) throw new Error("建卡目标分组不能为空。");
							if (members.length === 1) {
								return {
									value,
									label: project.projectName,
									description: project.taskCreationUnavailableReason
										? `暂不能建卡：${project.taskCreationUnavailableReason}`
										: (project.repositoryPath ?? project.workspaceId),
									icon: (
										<ProjectIcon
											workspaceId={project.workspaceId}
											projectName={project.projectName}
											visualIdentity={project.visualIdentity}
										/>
									),
								};
							}
							// 同一仓库在多台设备上：合成一项，说明里列出设备（也让按设备名搜得到），选中后在下方选设备。
							// 不能受理的设备逐台注明；整组都不能受理时说明开头写「暂不能建卡」，与单个项目的写法一致。
							const describeMemberDevice = (member: SelectableTargetProject) =>
								describeOwningKanbanInstanceDevice(
									member.owningKanbanInstanceDevice ?? { kind: "local" },
									localKanbanInstanceDisplayName,
								);
							const repositoryPath = project.repositoryPath ?? project.workspaceId;
							const isEveryMemberUnavailable = members.every((member) => member.taskCreationUnavailableReason);
							const description = isEveryMemberUnavailable
								? `暂不能建卡：${members.map(describeMemberDevice).join("、")} 此刻都不能受理｜${repositoryPath}`
								: `在 ${members
										.map(
											(member) =>
												`${describeMemberDevice(member)}${member.taskCreationUnavailableReason ? "（暂不能建卡）" : ""}`,
										)
										.join("、")} 上｜${repositoryPath}`;
							return {
								value,
								label: project.bareProjectName ?? project.projectName,
								description,
								icon: (
									<ProjectIcon
										workspaceId={project.workspaceId}
										projectName={project.bareProjectName ?? project.projectName}
										visualIdentity={project.visualIdentity}
									/>
								),
							};
						})}
						selectedValue={taskCreationTargetProjectField.selectedTargetWorkspaceId}
						onSelect={taskCreationTargetProjectField.onSelectTargetWorkspaceId}
						icon={
							// 与下拉项的图标同一口径：不带设备后缀的项目名（设备在下方或说明里写明），带上选项的图标设置。
							<ProjectIcon
								workspaceId={taskCreationTargetProjectField.selectedTargetWorkspaceId ?? undefined}
								projectName={selectedTargetProject?.bareProjectName ?? selectedTargetProject?.projectName}
								visualIdentity={selectedTargetProject?.visualIdentity}
								size={22}
							/>
						}
						buttonClassName="min-h-9 font-medium"
						fill
						size="sm"
						placeholder="Search projects..."
						emptyText="No projects"
						noResultsText="No matching projects"
					/>
					{selectedTargetProjectGroup && selectedTargetProjectGroup.members.length > 1 ? (
						<TaskCreationTargetDeviceChoices
							members={selectedTargetProjectGroup.members}
							selectedTargetWorkspaceId={taskCreationTargetProjectField.selectedTargetWorkspaceId}
							onSelectTargetWorkspaceId={taskCreationTargetProjectField.onSelectTargetWorkspaceId}
						/>
					) : null}
					{selectedTargetUnavailableReason ? (
						<SelectedTaskCreationTargetUnavailableNotice
							reason={selectedTargetUnavailableReason}
							sameRepositoryLocalProject={sameRepositoryLocalProject}
							onSelectTargetWorkspaceId={taskCreationTargetProjectField.onSelectTargetWorkspaceId}
						/>
					) : null}
				</>
			) : (
				<div
					className="flex min-h-11 items-center gap-2 rounded-md border border-border bg-surface-2 px-3 text-base font-medium text-text-primary"
					role="group"
					aria-label="所属项目（只读）"
				>
					<ProjectIcon
						workspaceId={taskCreationTargetProjectField.workspaceId}
						projectName={taskCreationTargetProjectField.projectName}
						visualIdentity={taskCreationTargetProjectField.visualIdentity}
						size={22}
					/>
					<span className="truncate">{taskCreationTargetProjectField.projectName}</span>
				</div>
			)}
		</div>
	);
}
