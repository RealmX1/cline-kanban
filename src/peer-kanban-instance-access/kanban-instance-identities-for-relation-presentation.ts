import { listIssuedPeerKanbanInstanceAccessGrants } from "./issued-peer-kanban-instance-access-grant-store";
import { listPairedPeerKanbanInstances } from "./paired-peer-kanban-instance-store";
import { readPersistentKanbanInstanceIdentityIfAlreadyCreated } from "./persistent-kanban-instance-identity-store";

// 10d58：关系与任务创始来源里「另一实例」的显示名，以及本机的持久身份。只影响展示：任何一份读不到就当没有，
// 调用方回落到事件当时的快照或持久实例 ID，绝不让展示名把读请求拖成失败。
// - 来访实例（grant 的绑定方）：取签发时所属实例管理员起的名字；
// - 已配对、可以拨出去访问的所属实例：取配对记录的名字（优先，因为那是本机用户在界面上看到的名字）。
export interface KanbanInstanceIdentitiesForRelationPresentation {
	localKanbanInstance: { persistentKanbanInstanceId: string; displayName: string } | null;
	displayNameByPersistentKanbanInstanceId: Map<string, string>;
}

export async function readKanbanInstanceIdentitiesForRelationPresentation(): Promise<KanbanInstanceIdentitiesForRelationPresentation> {
	const [identity, pairedPeers, issuedGrants] = await Promise.all([
		readPersistentKanbanInstanceIdentityIfAlreadyCreated().catch(() => null),
		listPairedPeerKanbanInstances().catch(() => []),
		listIssuedPeerKanbanInstanceAccessGrants().catch(() => []),
	]);
	const displayNameByPersistentKanbanInstanceId = new Map<string, string>();
	for (const grant of issuedGrants) {
		if (grant.boundAccessorPersistentKanbanInstanceId) {
			displayNameByPersistentKanbanInstanceId.set(
				grant.boundAccessorPersistentKanbanInstanceId,
				grant.accessorDisplayNameDeclaredAtIssue ||
					grant.boundAccessorDisplayName ||
					grant.boundAccessorPersistentKanbanInstanceId,
			);
		}
	}
	for (const peer of pairedPeers) {
		displayNameByPersistentKanbanInstanceId.set(peer.persistentKanbanInstanceId, peer.displayName);
	}
	if (identity) {
		displayNameByPersistentKanbanInstanceId.set(identity.persistentKanbanInstanceId, identity.displayName);
	}
	return {
		localKanbanInstance: identity
			? { persistentKanbanInstanceId: identity.persistentKanbanInstanceId, displayName: identity.displayName }
			: null,
		displayNameByPersistentKanbanInstanceId,
	};
}
