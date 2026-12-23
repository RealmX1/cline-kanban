// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { RuntimeProjectSummary } from "@/runtime/types";
import {
	areProjectsOnTheSameKanbanInstance,
	describeWhyTaskCreationInProjectOfAnotherKanbanInstanceIsUnavailable,
} from "@/utils/describe-why-task-creation-in-peer-kanban-instance-project-is-unavailable";

type Owner = NonNullable<RuntimeProjectSummary["owningPeerKanbanInstance"]>;
function remoteProject(owner: Partial<Owner> = {}, available = true) {
	return {
		availability: available
			? ({ status: "available" } as const)
			: ({ status: "unavailable", reason: "owning_peer_kanban_instance_unreachable" } as const),
		owningPeerKanbanInstance: {
			persistentKanbanInstanceId: "bbbbbbbbbbbb",
			displayName: "ws-b",
			reachabilityStatus: "reachable" as const,
			lastSuccessfulReadAtEpochMs: 1,
			grantedPermissionLevel: "operate" as const,
			acceptsNewTasksFromPeerInstances: true,
			...owner,
		},
	};
}

describe("能否在另一台设备的项目里建卡", () => {
	it("本机项目与可受理的远端项目放行；状态未知时交给所属实例判定", () => {
		expect(
			describeWhyTaskCreationInProjectOfAnotherKanbanInstanceIsUnavailable({
				availability: { status: "available" },
			}),
		).toBeNull();
		expect(describeWhyTaskCreationInProjectOfAnotherKanbanInstanceIsUnavailable(remoteProject())).toBeNull();
		expect(
			describeWhyTaskCreationInProjectOfAnotherKanbanInstanceIsUnavailable(
				remoteProject({ grantedPermissionLevel: null, acceptsNewTasksFromPeerInstances: null }),
			),
		).toBeNull();
	});

	it("读不到、只读授权、关着「接收新任务」各自说明原因", () => {
		expect(describeWhyTaskCreationInProjectOfAnotherKanbanInstanceIsUnavailable(remoteProject({}, false))).toContain(
			"读不到",
		);
		expect(
			describeWhyTaskCreationInProjectOfAnotherKanbanInstanceIsUnavailable(
				remoteProject({ reachabilityStatus: "unreachable" }),
			),
		).toContain("读不到");
		// 所属实例在线、项目本身不可用：说项目不可用，不说读不到，同样拦下。
		const pathMissing = {
			...remoteProject(),
			availability: { status: "unavailable", reason: "project_path_missing" } as const,
		};
		expect(describeWhyTaskCreationInProjectOfAnotherKanbanInstanceIsUnavailable(pathMissing)).toContain("此刻不可用");
		expect(
			describeWhyTaskCreationInProjectOfAnotherKanbanInstanceIsUnavailable(
				remoteProject({ grantedPermissionLevel: "read" }),
			),
		).toContain("只读权限");
		expect(
			describeWhyTaskCreationInProjectOfAnotherKanbanInstanceIsUnavailable(
				remoteProject({ acceptsNewTasksFromPeerInstances: false }),
			),
		).toContain("--accepts-new-tasks true");
	});

	it("同一实例的判定：都在本机，或属于同一台设备", () => {
		expect(areProjectsOnTheSameKanbanInstance({}, {})).toBe(true);
		expect(areProjectsOnTheSameKanbanInstance(remoteProject(), remoteProject())).toBe(true);
		expect(areProjectsOnTheSameKanbanInstance({}, remoteProject())).toBe(false);
		expect(
			areProjectsOnTheSameKanbanInstance(
				remoteProject(),
				remoteProject({ persistentKanbanInstanceId: "cccccccccccc" }),
			),
		).toBe(false);
	});
});
