import { isTaskCardMovedOutToPeerInstance } from "@runtime-contract";
import {
	type CrossProjectTaskSwitcherEntryInProject,
	collectActivePeerClaimSuccessorsBySupersededSourceTaskIncarnationKey,
	formatTaskIncarnationKeyInUnifiedBoard,
	isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance,
} from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import {
	buildPeerKanbanInstanceQualifiedWorkspaceId,
	looksLikePeerKanbanInstanceQualifiedWorkspaceId,
	parsePeerKanbanInstanceQualifiedWorkspaceId,
} from "@runtime-peer-kanban-instance-qualified-workspace-id";
import type { RuntimeProjectSummary, RuntimeTaskPeerInstanceOwnershipTransfer } from "@/runtime/types";
import type { BoardCard, BoardData } from "@/types";

// 卡片上跨实例认领相关的判定与文案（纯函数，便于测试）。卡片字段 `taskPeerInstanceOwnershipTransfer` 的语义见
// src/core/peer-task-claim-contract.ts：A 上 releasing（requested／frozen 时被围栏，released 是已迁出的墓碑卡），
// B 上 claimed（awaiting_source_release 时被围栏）或 copied（复制为独立新任务，可执行）。

// 已建任务只要求操作权限，所属设备的「接收新任务」开关不参与。
export function canOperateProjectTasks(
	workspaceId: string,
	project: RuntimeProjectSummary | null | undefined,
): boolean {
	const owner = project?.owningPeerKanbanInstance;
	if (project && project.availability.status !== "available") return false;
	if (!owner) return !looksLikePeerKanbanInstanceQualifiedWorkspaceId(workspaceId);
	return (
		owner.reachabilityStatus === "reachable" &&
		(owner.grantedPermissionLevel === "operate" || owner.grantedPermissionLevel === "act_as_user") &&
		owner.peerProtocolVersionCompatible !== false
	);
}

type CardWithTransfer = Pick<BoardCard, "taskPeerInstanceOwnershipTransfer">;

export type ClaimedOrCopiedTaskPeerInstanceOwnershipTransfer = Extract<
	RuntimeTaskPeerInstanceOwnershipTransfer,
	{ role: "claimed_from_peer_instance" | "copied_from_peer_instance_without_release_evidence" }
>;

// 迁移进行中、两侧都被围栏的卡：界面不给启动、移列、编辑与搁置。已迁出的墓碑卡另算（见下）。
export function isTaskCardFencedByPeerInstanceOwnershipTransfer(card: CardWithTransfer): boolean {
	const transfer = card.taskPeerInstanceOwnershipTransfer;
	return (
		(transfer?.role === "releasing_to_peer_instance" && transfer.phase !== "released") ||
		(transfer?.role === "claimed_from_peer_instance" && transfer.phase === "awaiting_source_release")
	);
}

// 已迁出、或迁移进行中：卡上不给任何会改动执行或位置的动作。
export function isTaskCardExecutionWithheldByPeerInstanceOwnershipTransfer(card: CardWithTransfer): boolean {
	const transfer = card.taskPeerInstanceOwnershipTransfer;
	return (
		isTaskCardFencedByPeerInstanceOwnershipTransfer(card) ||
		(transfer?.role === "releasing_to_peer_instance" && transfer.phase === "released")
	);
}

// 迁出去向在文案里的写法：迁到的就是本机时写「本机」，否则写本机给那台实例起的名字。本机实例 ID 还没读到时按名字写。
export function describePeerInstanceReleaseDestination(
	transfer: Extract<RuntimeTaskPeerInstanceOwnershipTransfer, { role: "releasing_to_peer_instance" }>,
	localPersistentKanbanInstanceId: string | null,
): string {
	return localPersistentKanbanInstanceId !== null &&
		transfer.claimingPeerInstance.persistentKanbanInstanceId === localPersistentKanbanInstanceId
		? "本机"
		: `「${transfer.claimingPeerInstance.displayName}」`;
}

export function findProjectSummary(
	projects: readonly RuntimeProjectSummary[],
	workspaceId: string | null,
): RuntimeProjectSummary | null {
	if (!workspaceId) return null;
	return projects.find((project) => project.id === workspaceId) ?? null;
}

// 某台实例上的项目在本机统一看板里的摘要：那台实例就是本机时是裸 workspaceId 的本机项目，否则是限定 ID
// `<实例>~<workspaceId>` 的远端项目；那台实例不在本机配对列表里（没有这个项目）、或本机实例 ID 还没读到时为 null。
export function findProjectOfKanbanInstance(
	projects: readonly RuntimeProjectSummary[],
	persistentKanbanInstanceId: string,
	workspaceId: string,
	localPersistentKanbanInstanceId: string | null,
): RuntimeProjectSummary | null {
	if (localPersistentKanbanInstanceId !== null && persistentKanbanInstanceId === localPersistentKanbanInstanceId)
		return projects.find((project) => project.id === workspaceId && !project.owningPeerKanbanInstance) ?? null;
	let qualifiedWorkspaceId: string;
	try {
		qualifiedWorkspaceId = buildPeerKanbanInstanceQualifiedWorkspaceId({ persistentKanbanInstanceId, workspaceId });
	} catch {
		return null;
	}
	return findProjectSummary(projects, qualifiedWorkspaceId);
}

// 远端项目里的卡能不能从这里发起「认领到本机」：依据本机最近一次读到的所属实例状态；未知时放行，由所属实例判定。
// 返回 null 表示可以；否则是给人看的原因。本机项目的卡不显示入口（返回 undefined）。
export function describeWhyClaimingTaskFromPeerInstanceProjectIsUnavailable(
	project: Pick<RuntimeProjectSummary, "id" | "availability" | "owningPeerKanbanInstance"> | null,
	card: Pick<BoardCard, "taskPeerInstanceOwnershipTransfer">,
): string | null | undefined {
	const owner = project?.owningPeerKanbanInstance;
	if (!project || !owner || !looksLikePeerKanbanInstanceQualifiedWorkspaceId(project.id)) return undefined;
	const transfer = card.taskPeerInstanceOwnershipTransfer;
	if (transfer?.role === "releasing_to_peer_instance")
		return transfer.phase === "released"
			? `这张卡已经迁到「${transfer.claimingPeerInstance.displayName}」。`
			: `这张卡正在迁到「${transfer.claimingPeerInstance.displayName}」。`;
	if (transfer?.role === "claimed_from_peer_instance" && transfer.phase === "awaiting_source_release")
		return "这张卡本身还在等它的来源实例确认迁出，激活之前不能再认领。";
	if (project.availability.status !== "available" || owner.reachabilityStatus !== "reachable")
		return `「${owner.displayName}」当前读不到，暂时不能认领它的任务。`;
	if (owner.peerProtocolVersionCompatible === false)
		return `「${owner.displayName}」与本机的跨实例协议版本不一致；请把两台设备升级到相同版本后再认领。`;
	if (owner.grantedPermissionLevel === "read")
		return `「${owner.displayName}」给本机的是只读权限（read），认领需要 operate 或以上。`;
	if (owner.releasesTasksToPeerInstances === false)
		return `「${owner.displayName}」没有开放认领；需要在那台设备上运行 kanban instance settings --releases-tasks true。`;
	return null;
}

export function parseRemoteProjectId(workspaceId: string) {
	return looksLikePeerKanbanInstanceQualifiedWorkspaceId(workspaceId)
		? parsePeerKanbanInstanceQualifiedWorkspaceId(workspaceId)
		: null;
}

const MAIN_SESSION_CONTINUATION_LABEL = {
	native_resume: "主会话按原生对话续接",
	fresh_session: "主会话是全新会话（原生对话没能迁过来）",
	no_session: "来源没有会话",
} as const;

export function describeMainSessionContinuation(
	transfer: Extract<
		RuntimeTaskPeerInstanceOwnershipTransfer,
		{ role: "claimed_from_peer_instance" | "copied_from_peer_instance_without_release_evidence" }
	>,
): string | null {
	if (transfer.mainSessionNativeConversationDivergence) {
		return "主会话原生对话与本机副本存在分叉（待人工或 Agent 处置）";
	}
	return transfer.mainSessionContinuation ? MAIN_SESSION_CONTINUATION_LABEL[transfer.mainSessionContinuation] : null;
}

export type CopiedTaskSourceReconciliationPresentation = {
	label: string;
	tone: "neutral" | "warning";
	detail: string | null;
	canStop: boolean;
};

// 复制卡与来源的对账状态。没有这个字段的旧卡（复制早于对账功能）不显示。
export function describeCopiedTaskSourceReconciliation(
	transfer: Extract<
		RuntimeTaskPeerInstanceOwnershipTransfer,
		{ role: "copied_from_peer_instance_without_release_evidence" }
	>,
): CopiedTaskSourceReconciliationPresentation | null {
	const reconciliation = transfer.sourceReconciliation;
	if (!reconciliation) return null;
	if (reconciliation.state === "watching")
		return {
			label: "正在与来源对账",
			tone: "neutral",
			detail: `来源重连、仍冻结且冻结之后没被改过时，这张卡自动转为正常认领；来源已中止迁出时标记为分叉。`,
			canStop: true,
		};
	if (reconciliation.state === "diverged")
		return { label: "与来源分叉", tone: "warning", detail: reconciliation.message, canStop: false };
	return { label: "已停止与来源对账", tone: "neutral", detail: reconciliation.message, canStop: false };
}

// 本机给各配对设备起的显示名（按持久实例 ID），取自项目目录里远端项目的所属实例。
export function buildDisplayNameByPeerKanbanInstanceId(
	projects: readonly RuntimeProjectSummary[],
): ReadonlyMap<string, string> {
	const displayNameById = new Map<string, string>();
	for (const project of projects) {
		const owner = project.owningPeerKanbanInstance;
		if (owner && !displayNameById.has(owner.persistentKanbanInstanceId)) {
			displayNameById.set(owner.persistentKanbanInstanceId, owner.displayName);
		}
	}
	return displayNameById;
}

// 来自目录、整板、聚合条目的迁移证据与可见性必须使用同一套授权判据。
export function isProjectReadableForTaskDiscovery(project: RuntimeProjectSummary): boolean {
	if (project.availability.status !== "available") return false;
	const owner = project.owningPeerKanbanInstance;
	if (!owner) return !looksLikePeerKanbanInstanceQualifiedWorkspaceId(project.id);
	return (
		parseRemoteProjectId(project.id)?.persistentKanbanInstanceId === owner.persistentKanbanInstanceId &&
		owner.reachabilityStatus === "reachable" &&
		owner.peerProtocolVersionCompatible !== false
	);
}

/**
 * 普通搜索不收的来源卡（按 formatTaskIncarnationKeyInUnifiedBoard 的「workspace + 任务号 + 代次」键）：项目目录里已
 * 显示为已迁出的条目，以及已被认领接续卡取代、却还没显示成已迁出（例如当前打开的是另一台设备上的项目、读到的是它离线前的旧快照；或跨项目搜索索引是在迁出
 * 之前读到的）。接续卡从项目目录里各项目的跨项目条目与当前项目自己的卡里找，判据同 All projects 分区
 * （collectActivePeerClaimSuccessorsBySupersededSourceTaskIncarnationKey）。
 */
export function collectPeerClaimEvidenceInProjectCatalog(input: {
	currentProjectId: string | null;
	currentProjectBoard: BoardData;
	projects: readonly RuntimeProjectSummary[];
	localPersistentKanbanInstanceId: string | null;
	// 统一任务视图数据源层里比目录更全的条目（浏览器读到的远端成员整板投影、扩展快照）：接续卡在这些条目里、
	// 却超出目录 7 天取景时也要认出来源卡。
	additionalEntriesInProjects?: readonly CrossProjectTaskSwitcherEntryInProject[];
}) {
	const { currentProjectBoard, localPersistentKanbanInstanceId } = input;
	// 断连时详情可以保留旧板，撤权时目录也可能先于旧板清空。两者都不再提供跨设备认领证据。
	const projects = input.projects.filter(isProjectReadableForTaskDiscovery);
	const allowed = new Set(projects.map((project) => project.id));
	const accepts = (id: string) => !looksLikePeerKanbanInstanceQualifiedWorkspaceId(id) || allowed.has(id);
	const currentProjectId = input.currentProjectId && accepts(input.currentProjectId) ? input.currentProjectId : null;
	const additionalEntriesInProjects = (input.additionalEntriesInProjects ?? []).filter((item) =>
		accepts(item.workspaceId),
	);
	const successors = collectActivePeerClaimSuccessorsBySupersededSourceTaskIncarnationKey(
		[
			...additionalEntriesInProjects.map(({ workspaceId, entry }) => ({
				workspaceId,
				taskId: entry.taskId,
				createdAt: entry.createdAt,
				taskPeerInstanceOwnershipTransfer: entry.taskPeerInstanceOwnershipTransfer,
			})),
			...projects.flatMap((project) =>
				project.crossProjectTaskSwitcherEntries.map((entry) => ({
					workspaceId: project.id,
					taskId: entry.taskId,
					createdAt: entry.createdAt,
					taskPeerInstanceOwnershipTransfer: entry.taskPeerInstanceOwnershipTransfer,
				})),
			),
			...(currentProjectId
				? currentProjectBoard.columns.flatMap((column) =>
						column.cards.map((card) => ({
							workspaceId: currentProjectId,
							taskId: card.id,
							createdAt: card.createdAt,
							taskPeerInstanceOwnershipTransfer: card.taskPeerInstanceOwnershipTransfer,
						})),
					)
				: []),
		],
		localPersistentKanbanInstanceId,
	);
	const keys = new Set(successors.keys());
	if (currentProjectId) {
		for (const column of currentProjectBoard.columns) {
			for (const card of column.cards) {
				if (isTaskCardMovedOutToPeerInstance(card))
					keys.add(formatTaskIncarnationKeyInUnifiedBoard(currentProjectId, card.id, card.createdAt));
			}
		}
	}
	// 目录已显示为已迁出的条目也算：迁出前读到的跨项目索引（弹层开着时不刷新）里那张卡同样不再出现。
	for (const project of projects) {
		for (const entry of project.crossProjectTaskSwitcherEntries) {
			if (isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance(entry)) {
				keys.add(formatTaskIncarnationKeyInUnifiedBoard(project.id, entry.taskId, entry.createdAt));
			}
		}
	}
	for (const { workspaceId, entry } of additionalEntriesInProjects) {
		if (isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance(entry)) {
			keys.add(formatTaskIncarnationKeyInUnifiedBoard(workspaceId, entry.taskId, entry.createdAt));
		}
	}
	return { sourceKeys: keys, successors };
}

type TaskCardWithPeerInstanceOwnershipTransfer = {
	createdAt: number;
	taskPeerInstanceOwnershipTransfer?: RuntimeTaskPeerInstanceOwnershipTransfer;
};
const taskCardWithPeerTaskReleaseFromEntryByOriginal = new WeakMap<
	object,
	{ transfer: RuntimeTaskPeerInstanceOwnershipTransfer; card: TaskCardWithPeerInstanceOwnershipTransfer }
>();

/**
 * All projects「已迁出」条目展开成卡时，卡是重新从看板或远端快照读的。条目在分区时已按「接续卡已激活 ⇒ 来源已迁出」
 * 补成已迁出（见 projectPeerTaskReleaseImpliedByActiveClaimSuccessor），读回来的卡若还不是已迁出、且是同一代次，
 * 就带上条目里的迁出状态显示，展开卡上的「已迁到 X」与跳转与精简行一致。按原卡缓存，引用稳定。
 */
export function presentTaskCardWithPeerTaskReleaseKnownFromCrossProjectEntry<
	TaskCard extends TaskCardWithPeerInstanceOwnershipTransfer,
>(
	card: TaskCard,
	entry: { createdAt: number; taskPeerInstanceOwnershipTransfer?: RuntimeTaskPeerInstanceOwnershipTransfer },
): TaskCard {
	const entryTransfer = entry.taskPeerInstanceOwnershipTransfer;
	if (
		!entryTransfer ||
		entryTransfer.role !== "releasing_to_peer_instance" ||
		entryTransfer.phase !== "released" ||
		entry.createdAt !== card.createdAt ||
		isTaskCardMovedOutToPeerInstance(card)
	) {
		return card;
	}
	const cached = taskCardWithPeerTaskReleaseFromEntryByOriginal.get(card);
	if (cached?.transfer === entryTransfer) return cached.card as TaskCard;
	const presented: TaskCard = { ...card, taskPeerInstanceOwnershipTransfer: entryTransfer };
	taskCardWithPeerTaskReleaseFromEntryByOriginal.set(card, { transfer: entryTransfer, card: presented });
	return presented;
}
