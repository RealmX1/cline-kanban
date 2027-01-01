import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { createInitialBoardData } from "@/data/board-data";
import { useDocumentVisibility } from "@/hooks/use-document-visibility";
import type { RuntimeProjectSummary, RuntimeTaskSessionSummary } from "@/runtime/types";
import { fetchWorkspaceState } from "@/runtime/workspace-state-query";
import { normalizeBoardData } from "@/state/board-state";
import type { BoardCard, BoardData } from "@/types";
import { useInterval } from "@/utils/react-use";

// 同源项目合成看板的兄弟成员（组里其他设备上的项目）的整板快照（9256f 第二轮）。
//
// 浏览器的状态流一条连接只绑当前项目，兄弟成员的看板因此在这里经 workspace.getState 另读（只读，不切换 runtime 的
// active workspace；远端由本机 runtime 转发，并顺带写入「上次读到的看板」缓存）。读到的卡与会话只给合成看板显示，
// 绝不写进 App 的 board / sessions。以后把兄弟板改由状态流推送时，只换这里的数据源，合成层不用改。
//
// - 本机兄弟与远端兄弟均由项目摘要的「变化提示」驱动去抖重读（对端状态流实时推来 projects_updated），
//   另有 15 秒低频兜底轮询，避免对大看板每 2.5 秒重复拉取整板。
//   所属实例读不到、拒绝访问、协议不一致或项目不可用时停止轮询，保留上一份快照（卡转为只读）。
// - 共同：页面隐藏时不读，重新可见时立即补读；按成员单飞，请求序号丢弃过期响应；读失败保留上一份；内容不变不
//   setState，卡与会话按内容复用旧对象，卡体 memo 照常生效。

const LOCAL_SIBLING_MEMBER_BOARD_CHANGE_HINT_REREAD_DEBOUNCE_MS = 300;
const LOCAL_SIBLING_MEMBER_BOARD_FALLBACK_POLL_INTERVAL_MS = 15_000;
const REMOTE_SIBLING_MEMBER_BOARD_POLL_INTERVAL_MS = 15_000;
const POLL_TICK_MS = 500;

export interface SameRepositoryMemberBoardSnapshot {
	workspaceId: string;
	board: BoardData;
	sessions: Readonly<Record<string, RuntimeTaskSessionSummary>>;
	workspacePath: string | null;
}

export type SameRepositoryMemberBoardReadStatus =
	// 还没有快照，正在读。
	| "loading"
	| "loaded"
	// 最近一次读取失败（有快照时仍显示上一份）。
	| "failed"
	// 所属设备此刻不可读（离线、拒绝访问、协议不一致或项目不可用）：停止轮询，有快照时显示上一份。
	| "paused";

export interface SameRepositorySiblingMemberToRead {
	workspaceId: string;
	isOnAnotherKanbanInstance: boolean;
	isReadable: boolean;
	// 项目摘要推导出的变化提示，变了就去抖重读（见 deriveSameRepositoryMemberBoardChangeHintFromProjectSummary）。
	changeHint: string;
}

/**
 * 只取会随卡片或会话的「看得见的变化」而变的字段：计数，以及每个条目的列、标题、会话三元组、置顶、搁置与迁出状态。
 * 不取 lastOutputAt 这类每个输出块都变的时间戳，否则 agent 一边输出一边就把请求打满。
 */
export function deriveSameRepositoryMemberBoardChangeHintFromProjectSummary(
	project: Pick<RuntimeProjectSummary, "taskCounts" | "crossProjectTaskSwitcherEntries" | "availability">,
): string {
	return JSON.stringify([
		project.availability.status,
		project.taskCounts,
		project.crossProjectTaskSwitcherEntries.map((entry) => [
			entry.taskId,
			entry.createdAt,
			entry.columnId,
			entry.title,
			entry.taskSubtitle,
			entry.turnOwner,
			entry.liveness,
			entry.userTurnKind,
			entry.pinnedToTaskPinboardAt,
			entry.taskPinboardPinRevisitWithinMs ?? null,
			entry.taskInitiative?.initiativeId ?? null,
			entry.taskInitiative?.availability ?? null,
			entry.taskInitiative?.title ?? null,
			entry.taskInitiative?.isArchived ?? null,
			entry.taskShelvingState?.isShelved ?? false,
			entry.taskPeerInstanceOwnershipTransfer?.role ?? null,
			entry.taskPeerInstanceOwnershipTransfer?.lastChangedAtEpochMs ?? null,
		]),
	]);
}

function reuseUnchangedObjects<T>(next: T, previous: T | undefined, previousJson: string | undefined): [T, string] {
	const json = JSON.stringify(next);
	return previous !== undefined && json === previousJson ? [previous, json] : [next, json];
}

interface MemberSnapshotWithFingerprints {
	snapshot: SameRepositoryMemberBoardSnapshot;
	fingerprint: string;
	cardJsonById: Map<string, { card: BoardCard; json: string }>;
	sessionJsonById: Map<string, { session: RuntimeTaskSessionSummary; json: string }>;
}

// 新读到的看板与上一份逐张比较：内容相同的卡与会话沿用旧对象，整份没变时返回 null（不 setState）。
function buildMemberSnapshotReusingUnchangedObjects(
	workspaceId: string,
	response: Awaited<ReturnType<typeof fetchWorkspaceState>>,
	previous: MemberSnapshotWithFingerprints | undefined,
): MemberSnapshotWithFingerprints | null {
	const normalizedBoard = normalizeBoardData(response.board) ?? createInitialBoardData();
	const cardJsonById = new Map<string, { card: BoardCard; json: string }>();
	const board: BoardData = {
		columns: normalizedBoard.columns.map((column) => ({
			...column,
			cards: column.cards.map((card) => {
				const before = previous?.cardJsonById.get(card.id);
				const [reused, json] = reuseUnchangedObjects(card, before?.card, before?.json);
				cardJsonById.set(card.id, { card: reused, json });
				return reused;
			}),
		})),
	};
	const sessionJsonById = new Map<string, { session: RuntimeTaskSessionSummary; json: string }>();
	const sessions: Record<string, RuntimeTaskSessionSummary> = {};
	for (const [taskId, session] of Object.entries(response.sessions)) {
		const before = previous?.sessionJsonById.get(taskId);
		const [reused, json] = reuseUnchangedObjects(session, before?.session, before?.json);
		sessionJsonById.set(taskId, { session: reused, json });
		sessions[taskId] = reused;
	}
	const fingerprint = JSON.stringify([
		board.columns.map((column) => [column.id, column.cards.map((card) => cardJsonById.get(card.id)?.json)]),
		[...sessionJsonById.entries()].map(([taskId, entry]) => [taskId, entry.json]),
		response.repoPath,
	]);
	if (previous && previous.fingerprint === fingerprint) return null;
	return {
		snapshot: { workspaceId, board, sessions, workspacePath: response.repoPath },
		fingerprint,
		cardJsonById,
		sessionJsonById,
	};
}

export function useSameRepositoryMemberBoardsReadFromRuntime(input: {
	siblingMembers: readonly SameRepositorySiblingMemberToRead[];
	// 主成员切换时，旧主成员最后一次水合好的看板：它变成兄弟成员后先用这份显示，不闪空。
	seedSnapshots: readonly SameRepositoryMemberBoardSnapshot[];
	enabled: boolean;
}): {
	snapshotsByWorkspaceId: ReadonlyMap<string, SameRepositoryMemberBoardSnapshot>;
	readStatusByWorkspaceId: ReadonlyMap<string, SameRepositoryMemberBoardReadStatus>;
	requestMemberReread: (workspaceId: string) => void;
} {
	const { siblingMembers, seedSnapshots, enabled } = input;
	const isDocumentVisible = useDocumentVisibility();
	const [snapshotStateByWorkspaceId, setSnapshotStateByWorkspaceId] = useState<
		ReadonlyMap<string, MemberSnapshotWithFingerprints>
	>(() => new Map());
	const [failedWorkspaceIds, setFailedWorkspaceIds] = useState<ReadonlySet<string>>(() => new Set());
	const snapshotStateRef = useRef(snapshotStateByWorkspaceId);
	snapshotStateRef.current = snapshotStateByWorkspaceId;
	const siblingMembersRef = useRef(siblingMembers);
	siblingMembersRef.current = siblingMembers;
	const enabledRef = useRef(enabled && isDocumentVisible);
	enabledRef.current = enabled && isDocumentVisible;
	const inFlightWorkspaceIdsRef = useRef(new Set<string>());
	const rereadRequestedWhileInFlightRef = useRef(new Set<string>());
	const requestSequenceByWorkspaceIdRef = useRef(new Map<string, number>());
	const lastReadStartedAtByWorkspaceIdRef = useRef(new Map<string, number>());
	const previousChangeHintByWorkspaceIdRef = useRef(new Map<string, string>());

	const readMember = useCallback((workspaceId: string) => {
		const member = siblingMembersRef.current.find((candidate) => candidate.workspaceId === workspaceId);
		if (!enabledRef.current || !member?.isReadable) return;
		if (inFlightWorkspaceIdsRef.current.has(workspaceId)) {
			rereadRequestedWhileInFlightRef.current.add(workspaceId);
			return;
		}
		inFlightWorkspaceIdsRef.current.add(workspaceId);
		lastReadStartedAtByWorkspaceIdRef.current.set(workspaceId, Date.now());
		const sequence = (requestSequenceByWorkspaceIdRef.current.get(workspaceId) ?? 0) + 1;
		requestSequenceByWorkspaceIdRef.current.set(workspaceId, sequence);
		const isCurrent = () =>
			requestSequenceByWorkspaceIdRef.current.get(workspaceId) === sequence &&
			siblingMembersRef.current.some((candidate) => candidate.workspaceId === workspaceId);
		void fetchWorkspaceState(workspaceId)
			.then((response) => {
				if (!isCurrent()) return;
				setFailedWorkspaceIds((previous) => {
					if (!previous.has(workspaceId)) return previous;
					const next = new Set(previous);
					next.delete(workspaceId);
					return next;
				});
				const next = buildMemberSnapshotReusingUnchangedObjects(
					workspaceId,
					response,
					snapshotStateRef.current.get(workspaceId),
				);
				if (!next) return;
				setSnapshotStateByWorkspaceId((previous) => new Map(previous).set(workspaceId, next));
			})
			.catch(() => {
				if (!isCurrent()) return;
				setFailedWorkspaceIds((previous) =>
					previous.has(workspaceId) ? previous : new Set(previous).add(workspaceId),
				);
			})
			.finally(() => {
				inFlightWorkspaceIdsRef.current.delete(workspaceId);
				if (rereadRequestedWhileInFlightRef.current.delete(workspaceId)) readMember(workspaceId);
			});
	}, []);

	// 离开兄弟集合的成员（变成了当前项目、被撤权、切去了别的仓库）：丢掉它的快照与读取记录。之后它再成为兄弟成员时
	// 按新成员处理——先用种子（切走前最后一次水合好的看板），并立即重读，不会回退到很久以前的那份。
	const siblingWorkspaceIdSignature = siblingMembers.map((member) => member.workspaceId).join("\n");
	useEffect(() => {
		const currentWorkspaceIds = new Set(siblingWorkspaceIdSignature ? siblingWorkspaceIdSignature.split("\n") : []);
		for (const workspaceId of [...previousChangeHintByWorkspaceIdRef.current.keys()]) {
			if (!currentWorkspaceIds.has(workspaceId)) previousChangeHintByWorkspaceIdRef.current.delete(workspaceId);
		}
		const isDeparted = (workspaceId: string) => !currentWorkspaceIds.has(workspaceId);
		setSnapshotStateByWorkspaceId((previous) => {
			if (![...previous.keys()].some(isDeparted)) return previous;
			return new Map([...previous].filter(([workspaceId]) => !isDeparted(workspaceId)));
		});
		setFailedWorkspaceIds((previous) => {
			if (![...previous].some(isDeparted)) return previous;
			return new Set([...previous].filter((workspaceId) => !isDeparted(workspaceId)));
		});
	}, [siblingWorkspaceIdSignature]);

	// 种子：成员还没有自己的快照时先用调用方给的那份。
	useEffect(() => {
		const missing = seedSnapshots.filter(
			(seed) =>
				!snapshotStateRef.current.has(seed.workspaceId) &&
				siblingMembers.some((member) => member.workspaceId === seed.workspaceId),
		);
		if (missing.length === 0) return;
		setSnapshotStateByWorkspaceId((previous) => {
			const next = new Map(previous);
			for (const seed of missing) {
				if (next.has(seed.workspaceId)) continue;
				next.set(seed.workspaceId, {
					snapshot: seed,
					fingerprint: "seed",
					cardJsonById: new Map(),
					sessionJsonById: new Map(),
				});
			}
			return next;
		});
	}, [seedSnapshots, siblingMembers]);

	// 成员集合、可读性、变化提示或可见性变化：新成员立即读，其余按提示去抖重读。
	const memberSignature = JSON.stringify(
		siblingMembers.map((member) => [member.workspaceId, member.isReadable, member.changeHint]),
	);
	useEffect(() => {
		if (!enabled || !isDocumentVisible) return;
		const immediate: string[] = [];
		const debounced: string[] = [];
		for (const member of siblingMembers) {
			const previousHint = previousChangeHintByWorkspaceIdRef.current.get(member.workspaceId);
			previousChangeHintByWorkspaceIdRef.current.set(member.workspaceId, member.changeHint);
			if (!snapshotStateRef.current.has(member.workspaceId) || previousHint === undefined)
				immediate.push(member.workspaceId);
			else if (previousHint !== member.changeHint) debounced.push(member.workspaceId);
		}
		for (const workspaceId of immediate) readMember(workspaceId);
		if (debounced.length === 0) return;
		const timer = window.setTimeout(() => {
			for (const workspaceId of debounced) readMember(workspaceId);
		}, LOCAL_SIBLING_MEMBER_BOARD_CHANGE_HINT_REREAD_DEBOUNCE_MS);
		return () => window.clearTimeout(timer);
	}, [enabled, isDocumentVisible, memberSignature, readMember]);

	// 页面重新可见：清掉提示记录，让上面的 effect 把每个成员都当新成员立即补读。
	useEffect(() => {
		if (!isDocumentVisible) previousChangeHintByWorkspaceIdRef.current.clear();
	}, [isDocumentVisible]);

	// 轮询：远端按固定间隔，本机按低频兜底。
	useInterval(
		() => {
			const nowMs = Date.now();
			for (const member of siblingMembersRef.current) {
				if (!member.isReadable) continue;
				const intervalMs = member.isOnAnotherKanbanInstance
					? REMOTE_SIBLING_MEMBER_BOARD_POLL_INTERVAL_MS
					: LOCAL_SIBLING_MEMBER_BOARD_FALLBACK_POLL_INTERVAL_MS;
				const lastStartedAt = lastReadStartedAtByWorkspaceIdRef.current.get(member.workspaceId) ?? 0;
				if (nowMs - lastStartedAt >= intervalMs) readMember(member.workspaceId);
			}
		},
		enabled && isDocumentVisible && siblingMembers.some((member) => member.isReadable) ? POLL_TICK_MS : null,
	);

	const snapshotsByWorkspaceId = useMemo(() => {
		const snapshots = new Map<string, SameRepositoryMemberBoardSnapshot>();
		for (const member of siblingMembers) {
			const state = snapshotStateByWorkspaceId.get(member.workspaceId);
			if (state) snapshots.set(member.workspaceId, state.snapshot);
		}
		return snapshots;
	}, [siblingMembers, snapshotStateByWorkspaceId]);

	const readStatusByWorkspaceId = useMemo(() => {
		const statuses = new Map<string, SameRepositoryMemberBoardReadStatus>();
		for (const member of siblingMembers) {
			const hasSnapshot = snapshotStateByWorkspaceId.has(member.workspaceId);
			statuses.set(
				member.workspaceId,
				!member.isReadable
					? "paused"
					: failedWorkspaceIds.has(member.workspaceId)
						? "failed"
						: hasSnapshot
							? "loaded"
							: "loading",
			);
		}
		return statuses;
	}, [failedWorkspaceIds, siblingMembers, snapshotStateByWorkspaceId]);

	const requestMemberReread = useCallback((workspaceId: string) => readMember(workspaceId), [readMember]);

	return { snapshotsByWorkspaceId, readStatusByWorkspaceId, requestMemberReread };
}
