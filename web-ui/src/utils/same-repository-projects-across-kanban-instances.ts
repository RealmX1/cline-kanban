import { deriveCrossDeviceRepositoryIdentityKeyFromGitRemoteUrl } from "@runtime-git-remote-repository-identity";

import type { RuntimeProjectSummary } from "@/runtime/types";

// 跨实例统一看板里「同一个仓库出现在多台设备上」的呈现规则（9256f）。
//
// 本机与已配对设备各自登记的项目是互相独立的工作区（ID、任务号、看板都各归各的），这里只决定界面怎么摆：
// 能核验为同一仓库的条目在项目列表里合成一项，并标出它出现在哪些设备；任务仍按原来的实例与 workspace 归属读写、
// 打开和建卡。同源证据只认 origin 的网络地址（规范化后相同）；没有 origin、origin 是本地路径的项目一律单独成项，
// 同名也不合并。同一台设备上有多个项目指向同一仓库时（例如重复登记），那台设备的这些项目都不并入，免得替用户挑一个。

type ProjectWithRepositoryEvidence = Pick<
	RuntimeProjectSummary,
	"id" | "gitRemoteOriginUrl" | "owningPeerKanbanInstance"
> &
	Partial<Pick<RuntimeProjectSummary, "availability">>;

const LOCAL_KANBAN_INSTANCE_GROUPING_KEY = "local";

// 能跨设备核验的仓库身份：项目 origin 的网络地址（规范化后）。没有 origin、或 origin 是本地路径时为 null。
export function resolveCrossDeviceRepositoryIdentityKeyOfProject(
	project: Pick<RuntimeProjectSummary, "gitRemoteOriginUrl">,
): string | null {
	return deriveCrossDeviceRepositoryIdentityKeyFromGitRemoteUrl(project.gitRemoteOriginUrl);
}

function kanbanInstanceGroupingKeyOfProject(project: Pick<RuntimeProjectSummary, "owningPeerKanbanInstance">): string {
	return project.owningPeerKanbanInstance?.persistentKanbanInstanceId ?? LOCAL_KANBAN_INSTANCE_GROUPING_KEY;
}

// 本机上与给定项目同一个仓库的项目。只在恰好一个时返回：本机有多个项目指向同一仓库时不替用户挑。
export function findUniqueLocalProjectOfSameRepository<TProject extends ProjectWithRepositoryEvidence>(
	projects: readonly TProject[],
	project: ProjectWithRepositoryEvidence | null | undefined,
): TProject | null {
	const identityKey = project ? resolveCrossDeviceRepositoryIdentityKeyOfProject(project) : null;
	if (!identityKey) return null;
	const candidates = projects.filter(
		(candidate) =>
			!candidate.owningPeerKanbanInstance &&
			candidate.id !== project?.id &&
			resolveCrossDeviceRepositoryIdentityKeyOfProject(candidate) === identityKey,
	);
	return candidates.length === 1 ? (candidates[0] ?? null) : null;
}

export interface SameRepositoryProjectGroup<TProject extends ProjectWithRepositoryEvidence> {
	// 稳定的分组键：合并项取 `repository:<身份>`，单独成项取 `project:<项目 ID>`。
	groupKey: string;
	// 合并项里本机的排在最前，其余按输入顺序；单独成项时只有它自己。
	members: TProject[];
	// 点这一项时打开的项目：当前项目在组内时就是它，否则优先可用的本机项目，再其次任一可用的项目。
	primaryMember: TProject;
	spansMultipleKanbanInstances: boolean;
}

/**
 * 把项目列表按「同一仓库、不同设备」分组。输出顺序跟随每组第一个成员在输入里出现的位置，
 * 调用方原有的排序（按路径、按最近使用等）因此保持不变。
 */
export function groupProjectsBySameRepositoryAcrossKanbanInstances<TProject extends ProjectWithRepositoryEvidence>(
	projects: readonly TProject[],
	options: { preferredPrimaryProjectId?: string | null } = {},
): SameRepositoryProjectGroup<TProject>[] {
	const projectsByIdentityKey = new Map<string, TProject[]>();
	for (const project of projects) {
		const identityKey = resolveCrossDeviceRepositoryIdentityKeyOfProject(project);
		if (!identityKey) continue;
		const list = projectsByIdentityKey.get(identityKey) ?? [];
		list.push(project);
		projectsByIdentityKey.set(identityKey, list);
	}
	// 每个身份下，每台设备恰好一个项目时才可以并入；同一设备上有多个的，这台设备的项目都单独成项。
	const mergedIdentityKeyByProjectId = new Map<string, string>();
	for (const [identityKey, candidates] of projectsByIdentityKey) {
		const countByInstance = new Map<string, number>();
		for (const candidate of candidates) {
			const instanceKey = kanbanInstanceGroupingKeyOfProject(candidate);
			countByInstance.set(instanceKey, (countByInstance.get(instanceKey) ?? 0) + 1);
		}
		const mergeable = candidates.filter(
			(candidate) => countByInstance.get(kanbanInstanceGroupingKeyOfProject(candidate)) === 1,
		);
		if (mergeable.length < 2) continue;
		for (const member of mergeable) mergedIdentityKeyByProjectId.set(member.id, identityKey);
	}

	const groups: SameRepositoryProjectGroup<TProject>[] = [];
	const groupByIdentityKey = new Map<string, SameRepositoryProjectGroup<TProject>>();
	for (const project of projects) {
		const identityKey = mergedIdentityKeyByProjectId.get(project.id);
		if (!identityKey) {
			groups.push({
				groupKey: `project:${project.id}`,
				members: [project],
				primaryMember: project,
				spansMultipleKanbanInstances: false,
			});
			continue;
		}
		const existing = groupByIdentityKey.get(identityKey);
		if (existing) {
			existing.members.push(project);
			continue;
		}
		const group: SameRepositoryProjectGroup<TProject> = {
			groupKey: `repository:${identityKey}`,
			members: [project],
			primaryMember: project,
			spansMultipleKanbanInstances: true,
		};
		groupByIdentityKey.set(identityKey, group);
		groups.push(group);
	}
	for (const group of groupByIdentityKey.values()) {
		group.members.sort(
			(left, right) =>
				Number(Boolean(left.owningPeerKanbanInstance)) - Number(Boolean(right.owningPeerKanbanInstance)),
		);
		const isAvailable = (member: TProject) => member.availability?.status !== "unavailable";
		group.primaryMember =
			group.members.find((member) => member.id === options.preferredPrimaryProjectId) ??
			group.members.find((member) => !member.owningPeerKanbanInstance && isAvailable(member)) ??
			group.members.find(isAvailable) ??
			group.members.find((member) => !member.owningPeerKanbanInstance) ??
			group.members[0] ??
			group.primaryMember;
	}
	return groups;
}

export type OwningKanbanInstanceDevice =
	| { kind: "local" }
	| {
			kind: "peer";
			persistentKanbanInstanceId: string;
			displayName: string;
			reachabilityStatus: NonNullable<RuntimeProjectSummary["owningPeerKanbanInstance"]>["reachabilityStatus"];
			lastSuccessfulReadAtEpochMs: number | null;
			grantedPermissionLevel?: NonNullable<
				RuntimeProjectSummary["owningPeerKanbanInstance"]
			>["grantedPermissionLevel"];
			peerProtocolVersionCompatible?: NonNullable<
				RuntimeProjectSummary["owningPeerKanbanInstance"]
			>["peerProtocolVersionCompatible"];
	  };

export function resolveOwningKanbanInstanceDeviceOfProject(
	project: Pick<RuntimeProjectSummary, "owningPeerKanbanInstance">,
): OwningKanbanInstanceDevice {
	const owner = project.owningPeerKanbanInstance;
	return owner
		? {
				kind: "peer",
				persistentKanbanInstanceId: owner.persistentKanbanInstanceId,
				displayName: owner.displayName,
				reachabilityStatus: owner.reachabilityStatus,
				lastSuccessfulReadAtEpochMs: owner.lastSuccessfulReadAtEpochMs,
				grantedPermissionLevel: owner.grantedPermissionLevel,
				peerProtocolVersionCompatible: owner.peerProtocolVersionCompatible,
			}
		: { kind: "local" };
}

/**
 * 哪些项目里的任务要标出所属设备：只要项目列表里出现了其他设备的项目，每张卡都标（本机的卡写「本机」），
 * 看板、跨项目面板与 All projects 首页里本机与远端的卡混在一起时不会有的标、有的不标。从没配对过其他设备的人
 * 列表里只有本机项目，不标，免得每张卡都多一枚没有信息量的徽标。
 */
export function buildOwningKanbanInstanceDeviceByWorkspaceIdForTaskLabels(
	projects: readonly Pick<RuntimeProjectSummary, "id" | "owningPeerKanbanInstance">[],
): Map<string, OwningKanbanInstanceDevice> {
	const devices = new Map<string, OwningKanbanInstanceDevice>();
	if (!projects.some((project) => project.owningPeerKanbanInstance)) return devices;
	for (const project of projects) devices.set(project.id, resolveOwningKanbanInstanceDeviceOfProject(project));
	return devices;
}

// 带设备的项目名：用于下拉、筛选这类只能放一行文字的地方。本机写「本机」（知道显示名时附上），远端写设备显示名。
export function describeProjectNameWithOwningDevice(
	project: Pick<RuntimeProjectSummary, "name" | "owningPeerKanbanInstance">,
	localKanbanInstanceDisplayName: string | null,
): string {
	if (project.owningPeerKanbanInstance) return `${project.name} · ${project.owningPeerKanbanInstance.displayName}`;
	return `${project.name} · 本机${localKanbanInstanceDisplayName ? ` ${localKanbanInstanceDisplayName}` : ""}`;
}
