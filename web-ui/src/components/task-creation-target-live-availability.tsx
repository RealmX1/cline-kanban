import { createContext, type ReactElement, type ReactNode, useContext, useMemo } from "react";

import type { RuntimeProjectSummary } from "@/runtime/types";
import {
	buildTaskCreationTargetAvailabilityByWorkspaceId,
	type TaskCreationTargetAvailability,
} from "@/utils/task-creation-target-selectable-projects";

// 每个项目此刻能不能作为建卡目标，随项目目录实时更新（9256f）。
//
// 任务编辑器是常驻宿主里的浮窗，打开那一刻就捕获了选项列表；远端设备打开后才恢复、或打开后才关掉「接收新任务」时，
// 编辑器要按此刻的状态放行或拦下，所以拦截判据经这份 Context 读，而不是只读打开时的选项。宿主 Provider 挂在 App 之内，
// 浮窗也读得到这份 Context。

const TaskCreationTargetLiveAvailabilityContext = createContext<ReadonlyMap<
	string,
	TaskCreationTargetAvailability
> | null>(null);

// 只按影响判据与设备标识的字段重算：项目目录每次广播都换引用，不能让已打开的编辑器跟着每次广播重渲染。不可用的
// 原因也算（读不到与目录缺失的说明不同）。上次成功读取时间有意不算：它只出现在离线标识的悬停说明里，转为离线
// 那一刻按可达状态的变化重算，已带上当时的值；在线时每次读取都会刷新它，算进来会让编辑器随每次读取重渲染。
function taskCreationTargetAvailabilitySignature(projects: readonly RuntimeProjectSummary[]): string {
	return JSON.stringify(
		projects.map((project) => {
			const owner = project.owningPeerKanbanInstance;
			return [
				project.id,
				project.availability.status,
				project.availability.status === "unavailable" ? project.availability.reason : null,
				project.gitRemoteOriginUrl ?? null,
				owner
					? [
							owner.persistentKanbanInstanceId,
							owner.displayName,
							owner.reachabilityStatus,
							owner.peerProtocolVersionCompatible ?? null,
							owner.grantedPermissionLevel ?? null,
							owner.acceptsNewTasksFromPeerInstances ?? null,
							owner.acceptsPeerFileTransfers ?? null,
							owner.supportsGitRepositoryInfo ?? false,
							owner.defaultAgentId ?? null,
							owner.installedAgentIds ?? null,
						]
					: null,
			];
		}),
	);
}

export function TaskCreationTargetLiveAvailabilityProvider({
	projects,
	children,
}: {
	projects: readonly RuntimeProjectSummary[];
	children: ReactNode;
}): ReactElement {
	const signature = taskCreationTargetAvailabilitySignature(projects);
	// 签名相同则判据相同：有意只按签名缓存，projects 换引用但判据没变时沿用上一份。
	const availabilityByWorkspaceId = useMemo(
		() => buildTaskCreationTargetAvailabilityByWorkspaceId(projects),
		[signature],
	);
	return (
		<TaskCreationTargetLiveAvailabilityContext.Provider value={availabilityByWorkspaceId}>
			{children}
		</TaskCreationTargetLiveAvailabilityContext.Provider>
	);
}

// 没有 Provider（单独渲染编辑器的测试、预览页）时为 null：编辑器只用打开时选项里带的判据。
export function useTaskCreationTargetLiveAvailability(): ReadonlyMap<string, TaskCreationTargetAvailability> | null {
	return useContext(TaskCreationTargetLiveAvailabilityContext);
}
