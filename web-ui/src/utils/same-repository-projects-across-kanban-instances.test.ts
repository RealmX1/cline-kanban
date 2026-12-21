// @vitest-environment node
import { describe, expect, it } from "vitest";

import type { RuntimeProjectSummary } from "@/runtime/types";
import {
	buildOwningKanbanInstanceDeviceByWorkspaceIdForTaskLabels,
	describeProjectNameWithOwningDevice,
	findUniqueLocalProjectOfSameRepository,
	groupProjectsBySameRepositoryAcrossKanbanInstances,
} from "@/utils/same-repository-projects-across-kanban-instances";

type Project = Pick<RuntimeProjectSummary, "id" | "name" | "gitRemoteOriginUrl" | "owningPeerKanbanInstance">;

function peer(id: string, displayName = "M2"): NonNullable<RuntimeProjectSummary["owningPeerKanbanInstance"]> {
	return {
		persistentKanbanInstanceId: id,
		displayName,
		reachabilityStatus: "reachable",
		lastSuccessfulReadAtEpochMs: 1,
		acceptsNewTasksFromPeerInstances: false,
	};
}

const localKanban: Project = {
	id: "cline-kanban",
	name: "cline-kanban",
	gitRemoteOriginUrl: "git@github.com:Example/cline-kanban.git",
};
const m2Kanban: Project = {
	id: "m2m2m2m2m2m2~cline-kanban",
	name: "cline-kanban",
	gitRemoteOriginUrl: "https://github.com/example/cline-kanban",
	owningPeerKanbanInstance: peer("m2m2m2m2m2m2"),
};

describe("同一仓库在多台设备上的项目", () => {
	it("按 origin 合成一项：本机排前、优先打开本机，当前项目在组内时打开当前那个", () => {
		const groups = groupProjectsBySameRepositoryAcrossKanbanInstances([m2Kanban, localKanban]);
		expect(groups).toHaveLength(1);
		expect(groups[0]?.spansMultipleKanbanInstances).toBe(true);
		expect(groups[0]?.members.map((member) => member.id)).toEqual(["cline-kanban", "m2m2m2m2m2m2~cline-kanban"]);
		expect(groups[0]?.primaryMember.id).toBe("cline-kanban");
		const withCurrentRemote = groupProjectsBySameRepositoryAcrossKanbanInstances([localKanban, m2Kanban], {
			preferredPrimaryProjectId: m2Kanban.id,
		});
		expect(withCurrentRemote[0]?.primaryMember.id).toBe(m2Kanban.id);
	});

	it("同名但不同仓库、没有 origin、或 origin 只是本地路径的项目不合并", () => {
		const otherRepositorySameName: Project = {
			...m2Kanban,
			gitRemoteOriginUrl: "https://github.com/someone-else/cline-kanban.git",
		};
		const noOrigin: Project = { ...m2Kanban, id: "m2m2m2m2m2m2~no-origin", gitRemoteOriginUrl: null };
		const localNoOrigin: Project = { ...localKanban, id: "no-origin", gitRemoteOriginUrl: null };
		const localPathRemote: Project = { ...localKanban, id: "path-a", gitRemoteOriginUrl: "/Users/me/repos/x" };
		const remotePathRemote: Project = {
			...m2Kanban,
			id: "m2m2m2m2m2m2~path-a",
			gitRemoteOriginUrl: "/Users/me/repos/x",
		};
		for (const projects of [
			[localKanban, otherRepositorySameName],
			[localNoOrigin, noOrigin],
			[localPathRemote, remotePathRemote],
		]) {
			const groups = groupProjectsBySameRepositoryAcrossKanbanInstances(projects);
			expect(groups.map((group) => group.spansMultipleKanbanInstances)).toEqual([false, false]);
		}
	});

	it("同一设备上有两个项目指向同一仓库时，这台设备的项目不并入，其余设备照常分组", () => {
		const duplicateLocal: Project = { ...localKanban, id: "cline-kanban-ap5x" };
		const groups = groupProjectsBySameRepositoryAcrossKanbanInstances([localKanban, duplicateLocal, m2Kanban]);
		expect(groups.map((group) => group.members.map((member) => member.id))).toEqual([
			["cline-kanban"],
			["cline-kanban-ap5x"],
			["m2m2m2m2m2m2~cline-kanban"],
		]);
		expect(findUniqueLocalProjectOfSameRepository([localKanban, duplicateLocal, m2Kanban], m2Kanban)).toBeNull();
	});

	it("三台设备上的同一仓库合成一项", () => {
		const third: Project = {
			...m2Kanban,
			id: "wsawsawsawsa~cline-kanban",
			owningPeerKanbanInstance: peer("wsawsawsawsa", "ws-a"),
		};
		const groups = groupProjectsBySameRepositoryAcrossKanbanInstances([m2Kanban, third, localKanban]);
		expect(groups).toHaveLength(1);
		expect(groups[0]?.members.map((member) => member.id)).toEqual([
			"cline-kanban",
			"m2m2m2m2m2m2~cline-kanban",
			"wsawsawsawsa~cline-kanban",
		]);
	});

	it("任务设备标注：列表里有其他设备的项目时每个项目都标（本机标本机），只有本机项目时都不标", () => {
		const localOnly: Project = { id: "local-only", name: "local-only", gitRemoteOriginUrl: "https://github.com/a/b" };
		const peerOnly: Project = {
			...m2Kanban,
			id: "m2m2m2m2m2m2~peer-only",
			gitRemoteOriginUrl: "https://github.com/c/d",
		};
		const devices = buildOwningKanbanInstanceDeviceByWorkspaceIdForTaskLabels([
			localKanban,
			m2Kanban,
			localOnly,
			peerOnly,
		]);
		expect(devices.get("cline-kanban")).toEqual({ kind: "local" });
		expect(devices.get(m2Kanban.id)).toMatchObject({ kind: "peer", displayName: "M2" });
		expect(devices.get(peerOnly.id)).toMatchObject({ kind: "peer", displayName: "M2" });
		expect(devices.get("local-only")).toEqual({ kind: "local" });
		expect(buildOwningKanbanInstanceDeviceByWorkspaceIdForTaskLabels([localKanban, localOnly]).size).toBe(0);
	});

	it("没指定当前项目时优先打开可用的本机项目；本机不可用时打开可用的远端项目", () => {
		const unavailableLocal = {
			...localKanban,
			availability: { status: "unavailable", reason: "project_path_missing" } as const,
		};
		const availableRemote = { ...m2Kanban, availability: { status: "available" } as const };
		expect(
			groupProjectsBySameRepositoryAcrossKanbanInstances([unavailableLocal, availableRemote])[0]?.primaryMember.id,
		).toBe(m2Kanban.id);
		expect(
			groupProjectsBySameRepositoryAcrossKanbanInstances([
				{ ...localKanban, availability: { status: "available" } as const },
				availableRemote,
			])[0]?.primaryMember.id,
		).toBe("cline-kanban");
	});

	it("找本机同仓库项目：恰好一个时给出", () => {
		expect(findUniqueLocalProjectOfSameRepository([localKanban, m2Kanban], m2Kanban)?.id).toBe("cline-kanban");
		expect(findUniqueLocalProjectOfSameRepository([m2Kanban], m2Kanban)).toBeNull();
	});

	it("带设备的项目名区分本机与远端", () => {
		expect(describeProjectNameWithOwningDevice(localKanban, "ws-b")).toBe("cline-kanban · 本机 ws-b");
		expect(describeProjectNameWithOwningDevice(localKanban, null)).toBe("cline-kanban · 本机");
		expect(describeProjectNameWithOwningDevice(m2Kanban, "ws-b")).toBe("cline-kanban · M2");
	});
});
