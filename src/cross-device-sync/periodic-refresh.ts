// runtime 内的定时跨设备拉取：逐个已登记项目做一次 ff-only 拉取（见 refresh.ts），结果留在内存里供状态查询。
//
// - 串行执行，同一 git common dir 只拉一次（多个项目可能登记在同一仓库的不同目录）；
// - 单飞：上一轮未结束时跳过新一轮；
// - 仓库关掉 `kanban.crossDeviceSync.autoRefresh` 时不拉；
// - 任何异常只记一条告警，不影响下一轮，也不影响 runtime 其他服务。

import { isAbsolute, resolve } from "node:path";
import { runGit } from "../workspace/git-utils";
import { readCrossDeviceSyncConfig } from "./config";
import { fetchAllCoordinationRefs } from "./coordination";
import { type DeployFollowEvaluation, type DeployFollowTaskDispatcher, evaluateDeployFollow } from "./deploy-follow";
import {
	DEPLOY_IMPACT_NOTES_REF,
	GREEN_ATTESTATION_NOTES_REF,
	type NotesSyncOutcome,
	syncNotesWithCoordinationRemote,
} from "./notes";
import { type BaseRefreshResult, refreshLocalBaseFromPublicRemote } from "./refresh";

export const CROSS_DEVICE_PERIODIC_REFRESH_INTERVAL_MS = 5 * 60_000;
/** runtime 启动后先等这么久再拉第一轮，不和启动恢复抢 git 与网络。 */
export const CROSS_DEVICE_PERIODIC_REFRESH_INITIAL_DELAY_MS = 90_000;
export const CROSS_DEVICE_AUTO_REFRESH_DISABLED_ENV_NAME = "KANBAN_CROSS_DEVICE_AUTO_REFRESH_DISABLED";

export interface CrossDeviceRefreshRecord {
	workspaceId: string;
	checkedAtEpochMs: number;
	result: BaseRefreshResult | null;
	error: string | null;
	/** 配置了协调远端时：协调 ref 与 notes 的同步结果；未配置时为 null。 */
	coordination: CoordinationSyncResult | null;
	/** 协调状态取回成功时：deploy-ready 与当前部署的比较及跟进派发结果。 */
	deployFollow: DeployFollowEvaluation | null;
}

export interface CoordinationSyncResult {
	refs: "fetched" | "unknown";
	notes: Record<string, NotesSyncOutcome>;
	detail: string | null;
}

/** 取回协调 ref，并双向同步两份 notes（本机有未推送的声明或判绿证明时一并推送）。不抛出。 */
export async function syncCoordinationState(repoPath: string): Promise<CoordinationSyncResult> {
	const result: CoordinationSyncResult = { refs: "fetched", notes: {}, detail: null };
	try {
		await fetchAllCoordinationRefs(repoPath);
	} catch (error) {
		result.refs = "unknown";
		result.detail = error instanceof Error ? error.message : String(error);
		return result;
	}
	for (const notesRef of [DEPLOY_IMPACT_NOTES_REF, GREEN_ATTESTATION_NOTES_REF]) {
		const synced = await syncNotesWithCoordinationRemote({ repoPath, notesRef, push: true });
		result.notes[notesRef] = synced.outcome;
		if (synced.detail) result.detail = synced.detail;
	}
	return result;
}

export interface CrossDevicePeriodicRefreshService {
	start(): void;
	/** 立即跑一轮（已有一轮在跑时等它结束并返回它的结果）。 */
	runOnce(): Promise<CrossDeviceRefreshRecord[]>;
	listLatestRecords(): CrossDeviceRefreshRecord[];
	close(): Promise<void>;
}

export function isCrossDeviceAutoRefreshDisabledByEnvironment(): boolean {
	const raw = process.env[CROSS_DEVICE_AUTO_REFRESH_DISABLED_ENV_NAME]?.trim().toLowerCase();
	return raw === "1" || raw === "true";
}

async function resolveGitCommonDirectory(repoPath: string): Promise<string | null> {
	const result = await runGit(repoPath, ["rev-parse", "--git-common-dir"]);
	if (!result.ok || !result.stdout) return null;
	return isAbsolute(result.stdout) ? result.stdout : resolve(repoPath, result.stdout);
}

export function createCrossDevicePeriodicRefreshService(deps: {
	listRepositories: () => Promise<Array<{ workspaceId: string; repoPath: string }>>;
	onRecord?: (record: CrossDeviceRefreshRecord) => void;
	/** 读该项目当前部署的源提交（跟进 deploy-ready 用）；不提供时不评估跟进部署。 */
	readDeployedOid?: (workspaceId: string) => Promise<string | null>;
	/** 开启自动部署时派发跟进任务。 */
	dispatchDeployFollowTask?: DeployFollowTaskDispatcher;
	warn: (message: string) => void;
	intervalMs?: number;
	initialDelayMs?: number;
}): CrossDevicePeriodicRefreshService {
	const latestRecordByWorkspaceId = new Map<string, CrossDeviceRefreshRecord>();
	let inFlightRound: Promise<CrossDeviceRefreshRecord[]> | null = null;
	let initialTimer: NodeJS.Timeout | null = null;
	let intervalTimer: NodeJS.Timeout | null = null;
	let closed = false;

	const runRound = async (): Promise<CrossDeviceRefreshRecord[]> => {
		const records: CrossDeviceRefreshRecord[] = [];
		const visitedCommonDirectories = new Set<string>();
		let repositories: Array<{ workspaceId: string; repoPath: string }>;
		try {
			repositories = await deps.listRepositories();
		} catch (error) {
			deps.warn(`跨设备定时拉取读取项目列表失败：${error instanceof Error ? error.message : String(error)}`);
			return records;
		}
		for (const { workspaceId, repoPath } of repositories) {
			if (closed) break;
			const record: CrossDeviceRefreshRecord = {
				workspaceId,
				checkedAtEpochMs: Date.now(),
				result: null,
				error: null,
				coordination: null,
				deployFollow: null,
			};
			try {
				const commonDirectory = await resolveGitCommonDirectory(repoPath);
				if (!commonDirectory || visitedCommonDirectories.has(commonDirectory)) continue;
				visitedCommonDirectories.add(commonDirectory);
				const config = await readCrossDeviceSyncConfig(repoPath);
				if (!config.autoRefresh) continue;
				record.result = await refreshLocalBaseFromPublicRemote({ repoPath, ownerLabel: "periodic-refresh" });
				if (config.coordinationRemote) {
					record.coordination = await syncCoordinationState(repoPath);
					if (record.coordination.refs === "fetched" && record.result?.baseRef && deps.readDeployedOid) {
						const readDeployedOid = deps.readDeployedOid;
						record.deployFollow = await evaluateDeployFollow({
							repoPath,
							baseRef: record.result.baseRef,
							readDeployedOid: () => readDeployedOid(workspaceId),
							dispatchFollowTask: deps.dispatchDeployFollowTask,
						});
					}
				}
			} catch (error) {
				record.error = error instanceof Error ? error.message : String(error);
				deps.warn(`跨设备定时拉取 ${repoPath} 失败：${record.error}`);
			}
			latestRecordByWorkspaceId.set(workspaceId, record);
			records.push(record);
			deps.onRecord?.(record);
		}
		return records;
	};

	const runOnce = async (): Promise<CrossDeviceRefreshRecord[]> => {
		if (inFlightRound) return await inFlightRound;
		inFlightRound = runRound().finally(() => {
			inFlightRound = null;
		});
		return await inFlightRound;
	};

	return {
		start: () => {
			if (closed || initialTimer || intervalTimer || isCrossDeviceAutoRefreshDisabledByEnvironment()) return;
			initialTimer = setTimeout(() => {
				initialTimer = null;
				void runOnce();
				intervalTimer = setInterval(
					() => void runOnce(),
					deps.intervalMs ?? CROSS_DEVICE_PERIODIC_REFRESH_INTERVAL_MS,
				);
				intervalTimer.unref();
			}, deps.initialDelayMs ?? CROSS_DEVICE_PERIODIC_REFRESH_INITIAL_DELAY_MS);
			initialTimer.unref();
		},
		runOnce,
		listLatestRecords: () => [...latestRecordByWorkspaceId.values()],
		close: async () => {
			closed = true;
			if (initialTimer) clearTimeout(initialTimer);
			if (intervalTimer) clearInterval(intervalTimer);
			initialTimer = null;
			intervalTimer = null;
			await inFlightRound?.catch(() => undefined);
		},
	};
}

/**
 * 新建任务工作树之前的一次拉取：只在仓库开启自动拉取时进行，任何失败都吞掉（返回 null），绝不阻塞建工作树。
 * fetch 超时取短值，网络慢时宁可基于本地 base 创建。
 */
export async function refreshBaseBeforeTaskWorktreeCreation(input: {
	repoPath: string;
	baseRef: string;
}): Promise<BaseRefreshResult | null> {
	if (isCrossDeviceAutoRefreshDisabledByEnvironment()) return null;
	try {
		if (!(await readCrossDeviceSyncConfig(input.repoPath)).autoRefresh) return null;
		const localBranch = await runGit(input.repoPath, [
			"show-ref",
			"--verify",
			"--quiet",
			`refs/heads/${input.baseRef}`,
		]);
		// baseRef 不是本地分支（远端引用、tag、sha）时没有可追的本地 base。
		if (!localBranch.ok) return null;
		return await refreshLocalBaseFromPublicRemote({
			repoPath: input.repoPath,
			baseRef: input.baseRef,
			ownerLabel: "task-worktree-creation",
			fetchTimeoutMs: 8_000,
		});
	} catch {
		return null;
	}
}
