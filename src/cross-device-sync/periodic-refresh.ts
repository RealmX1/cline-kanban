// runtime 内的定时跨设备拉取：逐个已登记项目做一次 ff-only 拉取（见 refresh.ts），结果留在内存里供状态查询。
//
// - 串行执行，同一 git common dir 只拉一次（多个项目可能登记在同一仓库的不同目录）；
// - 单飞：上一轮未结束时跳过新一轮；
// - 仓库关掉 `kanban.crossDeviceSync.autoRefresh` 时不拉；
// - 任何异常只记一条告警，不影响下一轮，也不影响 runtime 其他服务。

import pLimit from "p-limit";
import { isCrossDeviceAutoRefreshDisabledByEnvironment, readCrossDeviceSyncConfig } from "./config";
import { fetchAllCoordinationRefs } from "./coordination";
import type { MaintenanceSnapshot } from "./dependency-maintenance";
import { type DeployFollowEvaluation, type DeployFollowTaskDispatcher, evaluateDeployFollow } from "./deploy-follow";
import { resolveRepositoryGitIdentity } from "./git-refs";
import {
	DEPLOY_IMPACT_NOTES_REF,
	GREEN_ATTESTATION_NOTES_REF,
	type NotesSyncOutcome,
	syncNotesWithCoordinationRemote,
} from "./notes";
import { digest, publicMainRef } from "./public-first";
import { type BaseRefreshResult, refreshLocalBaseFromPublicRemote } from "./refresh";
import { type LocalTrainGreenRepublication, republishLocalTrainGreenWatermarks } from "./train-integration";

export const CROSS_DEVICE_PERIODIC_REFRESH_INTERVAL_MS = 5 * 60_000;
/** runtime 启动后先等这么久再拉第一轮，不和启动恢复抢 git 与网络。 */
export const CROSS_DEVICE_PERIODIC_REFRESH_INITIAL_DELAY_MS = 90_000;

export interface CrossDeviceRefreshRecord {
	repositoryKey: string;
	autoDeployDisabled?: boolean;
	maintenance?: MaintenanceSnapshot;
	workspaceId: string;
	checkedAtEpochMs: number;
	result: BaseRefreshResult | null;
	error: string | null;
	/** 配置了协调远端时：协调 ref 与 notes 的同步结果；未配置时为 null。 */
	coordination: CoordinationSyncResult | null;
	/** 协调状态取回成功时：deploy-ready 与当前部署的比较及跟进派发结果。 */
	deployFollow: DeployFollowEvaluation | null;
}

/** 区分已停用、已移除与暂时读不到。缺证提醒只依据同一轮的仓库集合和跟进结果。 */
export function observedDeployFollow(records: readonly CrossDeviceRefreshRecord[], now: number) {
	return records.map(
		({ repositoryKey, workspaceId, checkedAtEpochMs, maintenance, deployFollow, autoDeployDisabled, error }) => ({
			repositoryKey,
			workspaceId,
			checkedAtEpochMs,
			maintenance: now - checkedAtEpochMs > 2 * CROSS_DEVICE_PERIODIC_REFRESH_INTERVAL_MS ? undefined : maintenance,
			candidate: deployFollow?.deployReadyOid ?? null,
			missing:
				error || now - checkedAtEpochMs > 2 * CROSS_DEVICE_PERIODIC_REFRESH_INTERVAL_MS
					? null
					: autoDeployDisabled
						? []
						: (deployFollow?.missingPeerEvidence ?? null),
		}),
	);
}

export interface CoordinationSyncResult {
	refs: "fetched" | "unknown";
	notes: Record<string, NotesSyncOutcome>;
	/** 本机测试列车记录的绿水位补推与 deploy-ready 重算结果。 */
	republished: LocalTrainGreenRepublication | null;
	detail: string | null;
}

/** 两份 notes 本轮都同步成功（取回或推送）时为 true。 */
export function areCoordinationNotesSynced(result: CoordinationSyncResult | null): boolean {
	if (!result || result.refs !== "fetched") return false;
	return [DEPLOY_IMPACT_NOTES_REF, GREEN_ATTESTATION_NOTES_REF].every((notesRef) => {
		const outcome = result.notes[notesRef];
		return outcome !== undefined && outcome !== "unknown";
	});
}

/**
 * 取回协调 ref，双向同步两份 notes（本机有未推送的声明或判绿证明时一并推送），并补推本机列车的绿水位。不抛出。
 */
export async function syncCoordinationState(repoPath: string, baseRef: string | null): Promise<CoordinationSyncResult> {
	const result: CoordinationSyncResult = { refs: "fetched", notes: {}, republished: null, detail: null };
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
	if (baseRef) {
		result.republished = await republishLocalTrainGreenWatermarks({ repoPath, baseRef }).catch(() => null);
	}
	return result;
}

/** 一条记录里值得告警的状况（相同状况连续出现只告警一次）。 */
function describeRecordAlert(record: CrossDeviceRefreshRecord): string | null {
	const parts: string[] = [];
	const status = record.result?.status;
	if (status && !["already_equal", "fast_forwarded", "local_ahead"].includes(status)) {
		parts.push(`拉取 ${status}${record.result?.detail ? `（${record.result.detail}）` : ""}`);
	}
	if (record.result?.changedDependencyManifestPaths.length) {
		parts.push(
			`快进改动了依赖清单，需要在该仓库补装依赖：${record.result.changedDependencyManifestPaths.join(", ")}`,
		);
	}
	if (record.coordination && !areCoordinationNotesSynced(record.coordination)) {
		parts.push(`协调状态同步未完成：${record.coordination.detail ?? "未知原因"}`);
	}
	const republished = record.coordination?.republished;
	for (const [platformKey, outcome] of Object.entries(republished?.greenByPlatformKey ?? {})) {
		if (outcome === "unknown" || outcome === "not_descendant") parts.push(`绿水位 ${platformKey} 补推 ${outcome}`);
	}
	if (republished?.deployReady?.outcome === "unknown" || republished?.deployReady?.outcome === "not_descendant") {
		parts.push(`deploy-ready 重算 ${republished.deployReady.outcome}`);
	}
	const dispatch = record.deployFollow?.dispatch;
	if (dispatch?.outcome === "disabled" && record.deployFollow?.missingPeerEvidence?.length)
		parts.push(`自动部署暂停 ${record.deployFollow.deployReadyOid?.slice(0, 12)}，${dispatch.reason}`);
	if (record.deployFollow?.planError) parts.push(`部署计划失败：${record.deployFollow.planError}`);
	if (dispatch?.outcome === "failed") parts.push(`跟进部署派发失败：${dispatch.detail}`);
	if (dispatch?.outcome === "dispatched" && !dispatch.started) {
		parts.push(`跟进部署任务 ${dispatch.taskId} 已创建但未能启动`);
	}
	return parts.length > 0 ? parts.join("；") : null;
}

export interface CrossDevicePeriodicRefreshService {
	start(): void;
	/** 立即跑一轮（已有一轮在跑时等它结束并返回它的结果）。 */
	runOnce(): Promise<CrossDeviceRefreshRecord[]>;
	listLatestRecords(): CrossDeviceRefreshRecord[];
	observeDeployFollow(now: number): { complete: boolean; records: ReturnType<typeof observedDeployFollow> };
	close(): Promise<void>;
}

export function createCrossDevicePeriodicRefreshService(deps: {
	listRepositories: () => Promise<Array<{ workspaceId: string; repoPath: string }>>;
	checkDependencies?: (
		repo: string,
		groupIds: string[],
		refresh: BaseRefreshResult | null,
		workspacePaths: ReadonlyMap<string, string>,
	) => Promise<MaintenanceSnapshot | undefined>;
	checkConfiguration?: (repo: string, workspaceId: string, groupIds: string[]) => Promise<string | null>;
	onRecord?: (record: CrossDeviceRefreshRecord) => void;
	/** 读该项目当前部署的源提交（跟进 deploy-ready 用）；不提供时不评估跟进部署。 */
	readDeployedOid?: (workspaceId: string) => Promise<string | null>;
	/** 开启自动部署时派发跟进任务。 */
	dispatchDeployFollowTask?: DeployFollowTaskDispatcher;
	warn: (message: string) => void;
	intervalMs?: number;
	initialDelayMs?: number;
}): CrossDevicePeriodicRefreshService {
	let lastRound: CrossDeviceRefreshRecord[] = [];
	let disabled: CrossDeviceRefreshRecord[] = [];
	let registryComplete = false;
	const configurationAlerts = new Map<string, string | null>();
	const lastAlertByWorkspaceId = new Map<string, string | null>();
	let inFlightRound: Promise<CrossDeviceRefreshRecord[]> | null = null;
	let initialTimer: NodeJS.Timeout | null = null;
	let intervalTimer: NodeJS.Timeout | null = null;
	let closed = false;

	const runRound = async (): Promise<CrossDeviceRefreshRecord[]> => {
		const records: CrossDeviceRefreshRecord[] = [];
		const skipped: CrossDeviceRefreshRecord[] = [];
		let repositories: Array<{ workspaceId: string; repoPath: string }>;
		try {
			repositories = await deps.listRepositories();
		} catch (error) {
			registryComplete = false;
			deps.warn(`跨设备定时拉取读取项目列表失败：${error instanceof Error ? error.message : String(error)}`);
			return records;
		}
		// 同一 git common dir 的多个登记目录合为一组：只拉一次（以主工作树为锚，没有时取第一个），
		// 部署记录在组内任一 workspace 上即可。
		const groups = new Map<string, Array<{ workspaceId: string; repoPath: string; isMainWorktree: boolean }>>();
		let complete = true;
		for (const repository of repositories) {
			const identity = await resolveRepositoryGitIdentity(repository.repoPath).catch(() => null);
			if (!identity) {
				complete = false;
				continue;
			}
			const group = groups.get(identity.commonDirectory) ?? [];
			group.push({ ...repository, isMainWorktree: identity.isMainWorktree });
			groups.set(identity.commonDirectory, group);
		}
		const checks: Promise<void>[] = [];
		const limit = pLimit(2);
		for (const [commonDirectory, group] of groups) {
			if (closed) break;
			const anchor = group.find((member) => member.isMainWorktree) ?? group[0];
			if (!anchor) continue;
			const { workspaceId, repoPath } = anchor;
			const record: CrossDeviceRefreshRecord = {
				repositoryKey: digest(commonDirectory),
				workspaceId,
				checkedAtEpochMs: Date.now(),
				result: null,
				error: null,
				coordination: null,
				deployFollow: null,
			};
			try {
				const config = await readCrossDeviceSyncConfig(repoPath, { requireReadable: true });
				if (!config.autoRefresh) {
					lastAlertByWorkspaceId.delete(workspaceId);
					skipped.push({
						...record,
						autoDeployDisabled: true,
						maintenance: { root: null, "web-ui": null, train: null },
					});
					continue;
				}
				record.autoDeployDisabled = !config.coordinationRemote || !config.autoDeploy;
				try {
					record.result = await refreshLocalBaseFromPublicRemote({ repoPath, ownerLabel: "periodic-refresh" });
				} finally {
					// 拉取失败也须对账，交回和手工补装都可能独立改变现状。
					record.maintenance = await deps
						.checkDependencies?.(
							repoPath,
							group.map((member) => member.workspaceId),
							record.result,
							new Map(group.map((member) => [member.workspaceId, member.repoPath])),
						)
						.catch(() => {
							deps.warn(`主仓依赖检查暂不可用 ${workspaceId}`);
							return undefined;
						});
				}
				if (config.coordinationRemote && (record.result.remoteTip || !(await publicMainRef(repoPath)))) {
					record.coordination = await syncCoordinationState(repoPath, record.result.baseRef);
					if (record.coordination.refs === "fetched" && record.result.baseRef && deps.readDeployedOid) {
						const readDeployedOid = deps.readDeployedOid;
						record.deployFollow = await evaluateDeployFollow({
							repoPath,
							baseRef: record.result.baseRef,
							readDeployedOid: async () => {
								for (const member of group) {
									const deployed = await readDeployedOid(member.workspaceId).catch(() => null);
									if (deployed) return deployed;
								}
								return null;
							},
							dispatchFollowTask: deps.dispatchDeployFollowTask,
							workspaces: group,
							notesSynced: areCoordinationNotesSynced(record.coordination),
						});
					}
				}
			} catch (error) {
				record.error = error instanceof Error ? error.message : String(error);
			} finally {
				const check = deps.checkConfiguration;
				if (check)
					checks.push(
						limit(async () => {
							if (closed) return;
							const warning = await check(
								repoPath,
								workspaceId,
								group.map((member) => member.workspaceId),
							).catch(() => "配置状态暂不可查");
							if (warning && configurationAlerts.get(workspaceId) !== warning)
								deps.warn(`跨设备配置 ${workspaceId}：${warning}`);
							configurationAlerts.set(workspaceId, warning);
						}),
					);
			}
			const alert = record.error ? `跨设备同步 ${repoPath} 异常：${record.error}` : describeRecordAlert(record);
			if (alert && lastAlertByWorkspaceId.get(workspaceId) !== alert) {
				deps.warn(`[cross-device-sync] ${repoPath}：${alert}`);
			}
			lastAlertByWorkspaceId.set(workspaceId, alert);

			records.push(record);
			deps.onRecord?.(record);
		}
		await Promise.all(checks);
		if (!closed) {
			lastRound = records;
			disabled = skipped;
			registryComplete = complete;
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
		listLatestRecords: () => [...lastRound],
		observeDeployFollow: (now) => ({
			complete: registryComplete,
			records: observedDeployFollow([...lastRound, ...disabled], now),
		}),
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
