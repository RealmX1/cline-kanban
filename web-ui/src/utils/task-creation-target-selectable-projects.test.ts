import { describe, expect, it } from "vitest";

import type { RuntimeProjectSummary } from "@/runtime/types";
import {
	buildTaskCreationTargetAvailabilityByWorkspaceId,
	buildTaskCreationTargetSelectableProjects,
	overlayLiveTaskCreationTargetAvailability,
	resolveDefaultTaskCreationTargetWorkspaceIdPreferringLocalMemberOfSameRepository,
	resolveSelectedTaskCreationTargetUnavailableReason,
	resolveTaskEditorSessionAndTargetForBoardScopeCreation,
} from "@/utils/task-creation-target-selectable-projects";

const EMPTY_COUNTS = { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 };

function project(
	overrides: Partial<RuntimeProjectSummary> & Pick<RuntimeProjectSummary, "id" | "name">,
): RuntimeProjectSummary {
	return {
		path: `/repos/${overrides.name}`,
		taskCounts: EMPTY_COUNTS,
		availability: { status: "available" },
		inProgressTaskDetails: [],
		crossProjectTaskSwitcherEntries: [],
		...overrides,
	};
}

function m2(
	acceptsNewTasksFromPeerInstances: boolean | null,
	reachabilityStatus: "reachable" | "unreachable" = "reachable",
) {
	return {
		persistentKanbanInstanceId: "m2m2m2m2m2m2",
		displayName: "M2",
		reachabilityStatus,
		lastSuccessfulReadAtEpochMs: 1,
		grantedPermissionLevel: "operate" as const,
		acceptsNewTasksFromPeerInstances,
		peerProtocolVersionCompatible: true,
	};
}

const localKanban = project({
	id: "cline-kanban",
	name: "cline-kanban",
	gitRemoteOriginUrl: "git@github.com:example/cline-kanban.git",
});
const localOther = project({ id: "notes", name: "notes", gitRemoteOriginUrl: null });
const localUnavailable = project({
	id: "gone",
	name: "gone",
	availability: { status: "unavailable", reason: "project_path_missing" },
});
const m2KanbanRefusing = project({
	id: "m2m2m2m2m2m2~cline-kanban",
	name: "cline-kanban",
	gitRemoteOriginUrl: "https://github.com/example/cline-kanban",
	owningPeerKanbanInstance: m2(false),
});
const m2NetworkRefusing = project({
	id: "m2m2m2m2m2m2~network-connection",
	name: "network-connection",
	gitRemoteOriginUrl: "https://github.com/example/network-connection",
	owningPeerKanbanInstance: m2(false),
});

describe("任务编辑器的所属项目选项", () => {
	it("另一台设备不接收新任务时：本机项目照常可选，远端项目列出原因，并指向本机的同仓库项目", () => {
		const options = buildTaskCreationTargetSelectableProjects({
			projects: [m2NetworkRefusing, localUnavailable, m2KanbanRefusing, localOther, localKanban],
			editingTaskId: null,
			editTaskWorkspaceId: null,
			localKanbanInstanceDisplayName: "ws-b",
		});
		expect(options.map((option) => [option.workspaceId, option.projectName])).toEqual([
			["cline-kanban", "cline-kanban · 本机 ws-b"],
			["m2m2m2m2m2m2~cline-kanban", "cline-kanban · M2"],
			["m2m2m2m2m2m2~network-connection", "network-connection · M2"],
			["notes", "notes"],
		]);
		const byId = new Map(options.map((option) => [option.workspaceId, option]));
		expect(byId.get("cline-kanban")?.taskCreationUnavailableReason).toBeNull();
		expect(byId.get("notes")?.taskCreationUnavailableReason).toBeNull();
		expect(byId.get("m2m2m2m2m2m2~cline-kanban")?.taskCreationUnavailableReason).toContain(
			"--accepts-new-tasks true",
		);
		expect(byId.get("m2m2m2m2m2m2~cline-kanban")?.sameRepositoryLocalWorkspaceId).toBe("cline-kanban");
		expect(byId.get("m2m2m2m2m2m2~network-connection")?.sameRepositoryLocalWorkspaceId).toBeNull();
	});

	it("另一台设备离线时同样只拦它；能受理的远端项目没有原因", () => {
		const offline = project({
			...m2KanbanRefusing,
			availability: { status: "unavailable", reason: "owning_peer_kanban_instance_unreachable" },
			owningPeerKanbanInstance: m2(null, "unreachable"),
		});
		const accepting = project({ ...m2NetworkRefusing, owningPeerKanbanInstance: m2(true) });
		const options = buildTaskCreationTargetSelectableProjects({
			projects: [localKanban, offline, accepting],
			editingTaskId: null,
			editTaskWorkspaceId: null,
			localKanbanInstanceDisplayName: null,
		});
		const byId = new Map(options.map((option) => [option.workspaceId, option]));
		expect(byId.get(offline.id)?.taskCreationUnavailableReason).toContain("读不到");
		expect(byId.get(accepting.id)?.taskCreationUnavailableReason).toBeNull();
		expect(byId.get("cline-kanban")?.projectName).toBe("cline-kanban · 本机");
	});

	it("编辑本机任务只列本机可用项目；编辑远端任务只列它自己所在的项目", () => {
		const projects = [localKanban, localOther, localUnavailable, m2KanbanRefusing];
		expect(
			buildTaskCreationTargetSelectableProjects({
				projects,
				editingTaskId: "abcde",
				editTaskWorkspaceId: "cline-kanban",
				localKanbanInstanceDisplayName: "ws-b",
			}).map((option) => option.workspaceId),
		).toEqual(["cline-kanban", "notes"]);
		const editingRemote = buildTaskCreationTargetSelectableProjects({
			projects,
			editingTaskId: "abcde",
			editTaskWorkspaceId: m2KanbanRefusing.id,
			localKanbanInstanceDisplayName: "ws-b",
		});
		expect(editingRemote.map((option) => option.workspaceId)).toEqual([m2KanbanRefusing.id]);
		expect(editingRemote[0]?.taskCreationUnavailableReason).toBeNull();
	});

	it("选项带不带设备后缀的项目名，供「改在本机」按钮使用，避免写成「本机的『cline-kanban · 本机 ws-b』」", () => {
		const options = buildTaskCreationTargetSelectableProjects({
			projects: [localKanban, m2KanbanRefusing],
			editingTaskId: null,
			editTaskWorkspaceId: null,
			localKanbanInstanceDisplayName: "ws-b",
		});
		expect(options.find((option) => option.workspaceId === "cline-kanban")?.bareProjectName).toBe("cline-kanban");
	});

	it("已打开的编辑器按此刻的项目目录判定：远端打开后才恢复就放行，打开后才关掉接收就拦下", () => {
		const capturedWhileRefusing = buildTaskCreationTargetSelectableProjects({
			projects: [localKanban, m2KanbanRefusing],
			editingTaskId: null,
			editTaskWorkspaceId: null,
			localKanbanInstanceDisplayName: "ws-b",
		});
		const field = {
			taskCreationTargetProjectFieldPresentation: "target_project_selectable_in_board_scope" as const,
			selectableProjects: capturedWhileRefusing,
			selectedTargetWorkspaceId: m2KanbanRefusing.id,
			onSelectTargetWorkspaceId: () => undefined,
		};
		expect(resolveSelectedTaskCreationTargetUnavailableReason(field)).toContain("--accepts-new-tasks true");
		const nowAccepting = buildTaskCreationTargetAvailabilityByWorkspaceId([
			localKanban,
			{ ...m2KanbanRefusing, owningPeerKanbanInstance: m2(true) },
		]);
		expect(
			resolveSelectedTaskCreationTargetUnavailableReason(
				overlayLiveTaskCreationTargetAvailability(field, nowAccepting),
			),
		).toBeNull();
		const nowOffline = buildTaskCreationTargetAvailabilityByWorkspaceId([
			localKanban,
			{ ...m2KanbanRefusing, owningPeerKanbanInstance: m2(true, "unreachable") },
		]);
		expect(
			resolveSelectedTaskCreationTargetUnavailableReason(
				overlayLiveTaskCreationTargetAvailability(field, nowOffline),
			),
		).toContain("读不到");
		// 没有实时数据（没有 Provider）时沿用打开时的判据。
		expect(
			resolveSelectedTaskCreationTargetUnavailableReason(overlayLiveTaskCreationTargetAvailability(field, null)),
		).toContain("--accepts-new-tasks true");
	});

	it("已打开的编辑器里，设备标识的在线 / 离线跟着目录更新；打开后从目录消失的目标被拦下", () => {
		const captured = buildTaskCreationTargetSelectableProjects({
			projects: [localKanban, { ...m2KanbanRefusing, owningPeerKanbanInstance: m2(true, "unreachable") }],
			editingTaskId: null,
			editTaskWorkspaceId: null,
			localKanbanInstanceDisplayName: "ws-b",
		});
		const field = {
			taskCreationTargetProjectFieldPresentation: "target_project_selectable_in_board_scope" as const,
			selectableProjects: captured,
			selectedTargetWorkspaceId: m2KanbanRefusing.id,
			onSelectTargetWorkspaceId: () => undefined,
		};
		const deviceOf = (overlaid: typeof field | undefined, workspaceId: string) =>
			overlaid?.selectableProjects.find((option) => option.workspaceId === workspaceId)?.owningKanbanInstanceDevice;
		expect(deviceOf(field, m2KanbanRefusing.id)).toMatchObject({ reachabilityStatus: "unreachable" });
		const backOnline = overlayLiveTaskCreationTargetAvailability(
			field,
			buildTaskCreationTargetAvailabilityByWorkspaceId([
				localKanban,
				{ ...m2KanbanRefusing, owningPeerKanbanInstance: m2(true) },
			]),
		);
		expect(deviceOf(backOnline as typeof field, m2KanbanRefusing.id)).toMatchObject({
			reachabilityStatus: "reachable",
		});
		expect(resolveSelectedTaskCreationTargetUnavailableReason(backOnline)).toBeNull();

		// M2 解除配对：它的项目从目录里消失，打开时捕获的选项不能沿用「能建卡」。
		const afterUnpairing = overlayLiveTaskCreationTargetAvailability(
			field,
			buildTaskCreationTargetAvailabilityByWorkspaceId([localKanban]),
		);
		expect(resolveSelectedTaskCreationTargetUnavailableReason(afterUnpairing)).toContain("已不在项目列表里");
		expect(
			resolveSelectedTaskCreationTargetUnavailableReason(
				overlayLiveTaskCreationTargetAvailability(
					{ ...field, selectedTargetWorkspaceId: localKanban.id },
					buildTaskCreationTargetAvailabilityByWorkspaceId([localKanban]),
				),
			),
		).toBeNull();
		// 目录整体还没读到（空）时不判「已不在列表里」，免得误拦全部选项。
		expect(
			resolveSelectedTaskCreationTargetUnavailableReason(
				overlayLiveTaskCreationTargetAvailability(field, new Map()),
			),
		).toContain("读不到");
	});

	it("Board Scope 建卡的默认目标此刻不可用时，编辑器会话放在可用的项目上，远端目标仍预选", () => {
		const m2Offline = project({
			...m2KanbanRefusing,
			availability: { status: "unavailable", reason: "owning_peer_kanban_instance_unreachable" },
			owningPeerKanbanInstance: m2(true, "unreachable"),
		});
		// 远端离线：会话放在本机同仓库项目，目标仍是 M2（编辑器说明原因并给出改到本机的按钮）。
		expect(
			resolveTaskEditorSessionAndTargetForBoardScopeCreation([localOther, m2Offline, localKanban], m2Offline.id),
		).toEqual({ editorSessionWorkspaceId: "cline-kanban", targetWorkspaceId: m2Offline.id });
		// 没有同仓库的本机项目：任一可用的本机项目。
		expect(resolveTaskEditorSessionAndTargetForBoardScopeCreation([localOther, m2Offline], m2Offline.id)).toEqual({
			editorSessionWorkspaceId: "notes",
			targetWorkspaceId: m2Offline.id,
		});
		// 本机项目不可用（目录缺失）：它不在选项里，会话与目标都改到可用的项目。
		expect(
			resolveTaskEditorSessionAndTargetForBoardScopeCreation([localUnavailable, localOther], localUnavailable.id),
		).toEqual({ editorSessionWorkspaceId: "notes", targetWorkspaceId: "notes" });
		// 默认目标可用（包括在线但不接收新任务的远端项目）：照旧，原因由编辑器说明。
		expect(
			resolveTaskEditorSessionAndTargetForBoardScopeCreation([localKanban, m2KanbanRefusing], m2KanbanRefusing.id),
		).toEqual({ editorSessionWorkspaceId: m2KanbanRefusing.id, targetWorkspaceId: m2KanbanRefusing.id });
		expect(resolveTaskEditorSessionAndTargetForBoardScopeCreation([m2Offline], m2Offline.id)).toBeNull();
	});

	it("默认建在本机：上下文是另一台设备上的项目、本机恰有同一仓库的可用项目时取本机那个", () => {
		const m2KanbanAccepting = project({ ...m2KanbanRefusing, owningPeerKanbanInstance: m2(true) });
		const projects = [localKanban, localOther, m2KanbanAccepting, m2NetworkRefusing];
		expect(
			resolveDefaultTaskCreationTargetWorkspaceIdPreferringLocalMemberOfSameRepository(
				projects,
				m2KanbanAccepting.id,
			),
		).toBe("cline-kanban");
		// 本机项目本身、只在远端的项目、本机没有同仓库项目时：保持上下文项目。
		expect(resolveDefaultTaskCreationTargetWorkspaceIdPreferringLocalMemberOfSameRepository(projects, "notes")).toBe(
			"notes",
		);
		expect(
			resolveDefaultTaskCreationTargetWorkspaceIdPreferringLocalMemberOfSameRepository(
				projects,
				m2NetworkRefusing.id,
			),
		).toBe(m2NetworkRefusing.id);
		// 本机那个不可用（目录缺失）：不改到它。
		const localKanbanMissing = project({
			...localKanban,
			availability: { status: "unavailable", reason: "project_path_missing" },
		});
		expect(
			resolveDefaultTaskCreationTargetWorkspaceIdPreferringLocalMemberOfSameRepository(
				[localKanbanMissing, m2KanbanAccepting],
				m2KanbanAccepting.id,
			),
		).toBe(m2KanbanAccepting.id);
	});

	it("同一仓库跨设备的选项带同一个分组键与各自的设备，单独成项的没有分组键", () => {
		const options = buildTaskCreationTargetSelectableProjects({
			projects: [localKanban, m2KanbanRefusing, m2NetworkRefusing, localOther],
			editingTaskId: null,
			editTaskWorkspaceId: null,
			localKanbanInstanceDisplayName: "ws-b",
		});
		const byId = new Map(options.map((option) => [option.workspaceId, option]));
		expect(byId.get("cline-kanban")?.sameRepositoryGroupKey).toBe("repository:github.com/example/cline-kanban");
		expect(byId.get(m2KanbanRefusing.id)?.sameRepositoryGroupKey).toBe(
			byId.get("cline-kanban")?.sameRepositoryGroupKey,
		);
		expect(byId.get("cline-kanban")?.owningKanbanInstanceDevice).toEqual({ kind: "local" });
		expect(byId.get(m2KanbanRefusing.id)?.owningKanbanInstanceDevice).toMatchObject({
			kind: "peer",
			displayName: "M2",
		});
		expect(byId.get(m2NetworkRefusing.id)?.sameRepositoryGroupKey).toBeNull();
		expect(byId.get("notes")?.sameRepositoryGroupKey).toBeNull();
	});
});
