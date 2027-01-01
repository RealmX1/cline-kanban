import type { TaskCreationTargetProjectField } from "@/components/task-creation-target-project-field";
import type { RuntimeAgentId, RuntimeProjectSummary } from "@/runtime/types";
import {
	areProjectsOnTheSameKanbanInstance,
	describeWhyTaskCreationInProjectOfAnotherKanbanInstanceIsUnavailable,
} from "@/utils/describe-why-task-creation-in-peer-kanban-instance-project-is-unavailable";
import { canOperateProjectTasks } from "@/utils/peer-task-claim-card-presentation";
import {
	describeProjectNameWithOwningDevice,
	findUniqueLocalProjectOfSameRepository,
	groupProjectsBySameRepositoryAcrossKanbanInstances,
	type OwningKanbanInstanceDevice,
	resolveOwningKanbanInstanceDeviceOfProject,
} from "@/utils/same-repository-projects-across-kanban-instances";

export interface TaskCreationTargetOwningPeerInstanceAgentSettings {
	owningDisplayName: string;
	defaultAgentId: RuntimeAgentId | null;
	installedAgentIds: RuntimeAgentId[] | null;
}

export interface TaskCreationTargetOwningPeerInstanceFileTransferAccess {
	canUpload: boolean;
	unavailableReason: string | null;
}

export interface TaskCreationTargetAvailability {
	supportsTaskSubtitle?: boolean;
	supportsGitRepositoryInfo?: boolean;
	canOperateTasks: boolean;
	taskCreationUnavailableReason: string | null;
	sameRepositoryLocalWorkspaceId: string | null;
	// 所属设备与它此刻的可达状态：「建在」的设备标识跟着更新，不停在打开时的在线 / 离线（9256f 审核）。
	owningKanbanInstanceDevice: OwningKanbanInstanceDevice;
	// 仅其他已配对实例项目有值：所属实例当前通告的默认 Agent 与已安装列表，供建卡与编辑准确绘制。
	owningPeerKanbanInstanceAgentSettings: TaskCreationTargetOwningPeerInstanceAgentSettings | null;
	// 仅其他已配对实例项目有值：所属实例是否允许通过受管文件交换通道上传 Prompt 附件。
	owningPeerKanbanInstanceFileTransferAccess?: TaskCreationTargetOwningPeerInstanceFileTransferAccess | null;
}

// 浮窗打开后项目从目录里消失（项目被移除、所属设备解除配对）：仍列出，但拦下，不沿用打开时「能建卡」的判断。
export const TASK_CREATION_TARGET_NO_LONGER_LISTED_REASON =
	"这个项目已不在项目列表里（可能已被移除，或所属设备已解除配对），不能在里面建卡。";

// 每个项目此刻能不能作为建卡目标（远端项目按所属实例的可达性、档位与「接收新任务」开关），以及不能时本机的同仓库项目。
// 浮窗在打开那一刻捕获选项列表，这一份随项目目录实时更新，由编辑器叠加在选项上（见 overlay 函数）。
export function buildTaskCreationTargetAvailabilityByWorkspaceId(
	projects: readonly RuntimeProjectSummary[],
): Map<string, TaskCreationTargetAvailability> {
	const availableProjects = projects.filter((candidate) => candidate.availability.status === "available");
	const availabilityByWorkspaceId = new Map<string, TaskCreationTargetAvailability>();
	for (const project of projects) {
		const taskCreationUnavailableReason =
			describeWhyTaskCreationInProjectOfAnotherKanbanInstanceIsUnavailable(project);
		availabilityByWorkspaceId.set(project.id, {
			...(project.owningPeerKanbanInstance
				? {
						supportsTaskSubtitle: project.owningPeerKanbanInstance.supportsTaskSubtitle === true,
						...(project.owningPeerKanbanInstance.supportsGitRepositoryInfo
							? { supportsGitRepositoryInfo: true }
							: {}),
					}
				: {}),
			canOperateTasks: canOperateProjectTasks(project.id, project),
			taskCreationUnavailableReason,
			sameRepositoryLocalWorkspaceId: taskCreationUnavailableReason
				? (findUniqueLocalProjectOfSameRepository(availableProjects, project)?.id ?? null)
				: null,
			owningKanbanInstanceDevice: resolveOwningKanbanInstanceDeviceOfProject(project),
			owningPeerKanbanInstanceAgentSettings: project.owningPeerKanbanInstance
				? {
						owningDisplayName: project.owningPeerKanbanInstance.displayName,
						defaultAgentId: project.owningPeerKanbanInstance.defaultAgentId ?? null,
						installedAgentIds: project.owningPeerKanbanInstance.installedAgentIds ?? null,
					}
				: null,
			owningPeerKanbanInstanceFileTransferAccess: project.owningPeerKanbanInstance
				? (() => {
						const owner = project.owningPeerKanbanInstance;
						if (owner.reachabilityStatus !== "reachable") {
							return {
								canUpload: false,
								unavailableReason: `所属设备「${owner.displayName}」当前不可达，暂不能上传跨实例文件附件。`,
							};
						}
						if (owner.peerProtocolVersionCompatible === false) {
							return {
								canUpload: false,
								unavailableReason: `所属设备「${owner.displayName}」的跨实例协议版本不一致，请先升级两边版本后再上传文件附件。`,
							};
						}
						if (owner.grantedPermissionLevel === "read" || !owner.grantedPermissionLevel) {
							return {
								canUpload: false,
								unavailableReason: `对「${owner.displayName}」的授权档位为只读（read），上传跨实例文件附件至少需要 operate 档位。`,
							};
						}
						if (owner.acceptsPeerFileTransfers !== true) {
							return {
								canUpload: false,
								unavailableReason: `所属设备「${owner.displayName}」未开启「允许其他设备向本机推送文件」（acceptsPeerFileTransfers）开关，暂不支持文件附件。`,
							};
						}
						return { canUpload: true, unavailableReason: null };
					})()
				: null,
		});
	}
	return availabilityByWorkspaceId;
}

// 把实时的目标可用性叠加到（打开时捕获的）选项上。只用于建卡：编辑已有卡不按目标可用性拦。
// 实时目录里没有的选项按「已不在列表里」拦下；实时目录整体为空（尚未读到）时不做这个判断，免得误拦全部选项。
export function overlayLiveTaskCreationTargetAvailability(
	taskCreationTargetProjectField: TaskCreationTargetProjectField | undefined,
	liveAvailabilityByWorkspaceId: ReadonlyMap<string, TaskCreationTargetAvailability> | null,
): TaskCreationTargetProjectField | undefined {
	if (
		!liveAvailabilityByWorkspaceId ||
		taskCreationTargetProjectField?.taskCreationTargetProjectFieldPresentation !==
			"target_project_selectable_in_board_scope"
	)
		return taskCreationTargetProjectField;
	return {
		...taskCreationTargetProjectField,
		selectableProjects: taskCreationTargetProjectField.selectableProjects.map((project) => {
			const live = liveAvailabilityByWorkspaceId.get(project.workspaceId);
			if (live) return { ...project, ...live };
			if (liveAvailabilityByWorkspaceId.size === 0) return project;
			return {
				...project,
				taskCreationUnavailableReason: TASK_CREATION_TARGET_NO_LONGER_LISTED_REASON,
				sameRepositoryLocalWorkspaceId: null,
			};
		}),
	};
}

/**
 * Board Scope 建卡时编辑器会话放在哪个项目、目标预选哪个。默认目标此刻可用时两者都是它。
 *
 * 默认目标（上下文项目）此刻不可用——典型是读不到的远端项目——时，编辑器会话不能放在它上面（App 不打开会话项目
 * 不可用的编辑器），否则连改选本机项目的机会都没有（9256f 复审）。会话改放在可用的项目上：本机同仓库项目优先，
 * 其次任一可用的本机项目，再其次任一可用项目。远端目标仍预选，让编辑器说明原因并给出改到本机的按钮；本机的不可用
 * 项目本就不在选项里，直接预选会话项目。没有任何可用项目时返回 null。
 */
export function resolveTaskEditorSessionAndTargetForBoardScopeCreation(
	projects: readonly RuntimeProjectSummary[],
	defaultTargetWorkspaceId: string,
): { editorSessionWorkspaceId: string; targetWorkspaceId: string } | null {
	const defaultTarget = projects.find((project) => project.id === defaultTargetWorkspaceId);
	if (!defaultTarget || defaultTarget.availability.status === "available") {
		return { editorSessionWorkspaceId: defaultTargetWorkspaceId, targetWorkspaceId: defaultTargetWorkspaceId };
	}
	const availableProjects = projects.filter((project) => project.availability.status === "available");
	const sessionProject =
		findUniqueLocalProjectOfSameRepository(availableProjects, defaultTarget) ??
		availableProjects.find((project) => !project.owningPeerKanbanInstance) ??
		availableProjects[0];
	if (!sessionProject) return null;
	return {
		editorSessionWorkspaceId: sessionProject.id,
		targetWorkspaceId: defaultTarget.owningPeerKanbanInstance ? defaultTarget.id : sessionProject.id,
	};
}

/**
 * 建卡默认建在本机（9256f 第二轮，用户要求）：上下文项目是另一台设备上的项目、而本机恰有一个同一仓库的可用项目时，
 * 默认目标改为本机那个；其余情况（本机没有这个仓库、本机那个不可用、上下文本就是本机项目）保持上下文项目。
 * 用户仍可在编辑器里改选设备（同一仓库的项目在「所属项目」里合成一项，下方逐台列出设备）。
 */
export function resolveDefaultTaskCreationTargetWorkspaceIdPreferringLocalMemberOfSameRepository(
	projects: readonly RuntimeProjectSummary[],
	contextWorkspaceId: string,
): string {
	const contextProject = projects.find((project) => project.id === contextWorkspaceId);
	if (!contextProject?.owningPeerKanbanInstance) return contextWorkspaceId;
	const availableProjects = projects.filter((project) => project.availability.status === "available");
	return findUniqueLocalProjectOfSameRepository(availableProjects, contextProject)?.id ?? contextWorkspaceId;
}

// 当前选中的建卡目标此刻不能建卡的原因；只读呈现与未列出的目标不拦。
export function resolveSelectedTaskCreationTargetUnavailableReason(
	taskCreationTargetProjectField: TaskCreationTargetProjectField | undefined,
): string | null {
	if (
		taskCreationTargetProjectField?.taskCreationTargetProjectFieldPresentation !==
		"target_project_selectable_in_board_scope"
	)
		return null;
	return (
		taskCreationTargetProjectField.selectableProjects.find(
			(project) => project.workspaceId === taskCreationTargetProjectField.selectedTargetWorkspaceId,
		)?.taskCreationUnavailableReason ?? null
	);
}

type SelectableTargetProject = Extract<
	TaskCreationTargetProjectField,
	{ taskCreationTargetProjectFieldPresentation: "target_project_selectable_in_board_scope" }
>["selectableProjects"][number];

/**
 * 任务编辑器「所属项目」下拉的选项。
 *
 * 建卡：本机可用的项目，加上其他设备的项目。其他设备此刻不能受理的（读不到、只读、关着「接收新任务」、协议不一致）
 * 照样列出并带上原因：选中时编辑器说明原因并禁止提交，同一仓库在本机有项目时给出一键改到本机。不能受理只拦那个目标，
 * 不拦打开编辑器、也不拦本机建卡（9256f）。
 * 编辑本机任务：只列本机项目——把任务挪到另一个实例永远不经对端通道。编辑另一台设备上的任务：只列它自己所在的
 * 项目——跨项目迁移不对来访实例开放。
 *
 * 同一仓库出现在多台设备上时，这些选项相邻排列（本机在前），名字带上设备：「cline-kanban · 本机 ws-b」「cline-kanban · M2」，
 * 并带同一个 sameRepositoryGroupKey：编辑器的「所属项目」据此合成一项，下方逐台列出设备（见 task-creation-target-project-field）。
 */
export function buildTaskCreationTargetSelectableProjects(input: {
	projects: readonly RuntimeProjectSummary[];
	editingTaskId: string | null;
	editTaskWorkspaceId: string | null;
	localKanbanInstanceDisplayName: string | null;
}): SelectableTargetProject[] {
	const { projects, editingTaskId, editTaskWorkspaceId, localKanbanInstanceDisplayName } = input;
	const projectOfEditedTask = editingTaskId
		? projects.find((candidate) => candidate.id === editTaskWorkspaceId)
		: undefined;
	const candidates = projects
		.filter((project) =>
			!editingTaskId && project.owningPeerKanbanInstance ? true : project.availability.status === "available",
		)
		.filter((project) => {
			if (!editingTaskId) return true;
			return projectOfEditedTask?.owningPeerKanbanInstance
				? project.id === projectOfEditedTask.id
				: areProjectsOnTheSameKanbanInstance(project, projectOfEditedTask);
		})
		.sort((left, right) => left.name.localeCompare(right.name) || left.path.localeCompare(right.path));
	const availabilityByWorkspaceId = editingTaskId ? null : buildTaskCreationTargetAvailabilityByWorkspaceId(projects);
	// 分组后按组名重排：同一仓库各设备上的目录名可能不同，组的位置跟着显示出来的名字走。
	return groupProjectsBySameRepositoryAcrossKanbanInstances(candidates)
		.sort((left, right) => left.primaryMember.name.localeCompare(right.primaryMember.name))
		.flatMap((group) =>
			group.members.map((project) => ({
				workspaceId: project.id,
				projectName:
					group.spansMultipleKanbanInstances || project.owningPeerKanbanInstance
						? describeProjectNameWithOwningDevice(project, localKanbanInstanceDisplayName)
						: project.name,
				bareProjectName: project.name,
				repositoryPath: project.path,
				visualIdentity: project.visualIdentity,
				taskCreationUnavailableReason:
					availabilityByWorkspaceId?.get(project.id)?.taskCreationUnavailableReason ?? null,
				sameRepositoryLocalWorkspaceId:
					availabilityByWorkspaceId?.get(project.id)?.sameRepositoryLocalWorkspaceId ?? null,
				// 同一仓库跨设备的选项共享这个键：「所属项目」下拉把它们合成一项，下方逐台列出设备供选择。
				sameRepositoryGroupKey: group.spansMultipleKanbanInstances ? group.groupKey : null,
				owningKanbanInstanceDevice: resolveOwningKanbanInstanceDeviceOfProject(project),
			})),
		);
}
