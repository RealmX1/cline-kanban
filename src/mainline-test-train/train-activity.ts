import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
	type DeviceActivityQuery,
	type TrainActivity,
	type TrainEvent,
	type TrainNode,
	trainActivitySchema,
} from "../core/device-activity-contract";
import { readMainlineTrainRunTelemetrySidecar } from "./mainline-test-train-telemetry-sidecar";
import {
	readMainlineTrainRunRecord,
	resolveMainlineTestTrainRepoStateDirectory,
} from "./mainline-test-train-watermark-store";
import { readTrainProgress } from "./train-progress";
import { isTrainFlightStalled, readTrainSupervision } from "./train-supervision";

type Scope = {
	workspaceId: string;
	gitCommonDirectory: string;
	baseRef: string;
	platformKey: string;
	stateRootDirectory?: string;
};
type Flight = Awaited<ReturnType<typeof readTrainSupervision>>["inFlight"][number];

export function projectTrainNodes(
	plan: TrainNode[],
	events: TrainEvent[],
	ended: number | null,
	now: number,
): TrainActivity["nodes"] {
	return plan.map((node) => {
		const history = events.filter((item) => item.node === node);
		const last = history.at(-1);
		const inProgress = last?.state === "waiting" || last?.state === "running";
		const start = history
			.slice()
			.reverse()
			.find((item) => item.state === "running" || item.state === "waiting");
		const state =
			ended !== null && inProgress ? "aborted" : (last?.state ?? (ended === null ? "pending" : "unknown"));
		return {
			node,
			state,
			durationMs: start ? Math.max(0, (inProgress ? (ended ?? now) : (last?.at ?? now)) - start.at) : null,
		};
	});
}

async function readOne(scope: Scope, runId: string, flight: Flight | undefined, waiting: Map<string, TrainEvent[]>) {
	if (!trainActivitySchema.shape.runId.safeParse(runId).success) throw new Error("无效列车标识");
	const dir = resolveMainlineTestTrainRepoStateDirectory(scope);
	const [record, progress, telemetry] = await Promise.all([
		readMainlineTrainRunRecord({ ...scope, runId }),
		readTrainProgress(dir, runId),
		readMainlineTrainRunTelemetrySidecar({ ...scope, runId }),
	]);
	const matches = (data: { baseRef: string; platformKey: string }) =>
		data.baseRef === scope.baseRef && data.platformKey === scope.platformKey;
	if (record && !matches(record)) return null;
	if (flight && record && record.targetCommitSha !== flight.target) throw new Error("列车目标不匹配");
	const target = flight?.target ?? record?.targetCommitSha ?? progress?.target;
	const detail = progress && matches(progress) && progress.target === target ? progress : null;
	if (!flight && !record && (!detail || detail.plan.length === 1)) return null;
	const now = Date.now();
	const active = flight && !flight.retired;
	const triage =
		telemetry && telemetry.runId === runId && matches(telemetry) && telemetry.targetCommitSha === target
			? telemetry
			: null;
	const ended = active
		? null
		: (detail?.ended ??
			(triage?.triageEndedAtIso
				? Date.parse(triage.triageEndedAtIso)
				: record
					? Date.parse(record.concludedAtIso)
					: (detail?.events.at(-1)?.at ?? flight?.progress)));
	const events = detail?.events.slice() ?? [];
	if (!detail && triage?.triageStartedAtIso) {
		events.push({ node: "triage", state: "running", at: Date.parse(triage.triageStartedAtIso) });
		if (triage.triageEndedAtIso)
			events.push({
				node: "triage",
				state: triage.triageStatus === "failed" ? "failed" : "passed",
				at: Date.parse(triage.triageEndedAtIso),
			});
	}
	const wait = active ? waiting.get(runId) : undefined;
	// 闸门先取样，随后读到的进度可能已进入下一阶段。迟到的租约不能覆盖终态或重试。
	const first = wait?.[0];
	if (first && wait) {
		const last = events.filter((event) => event.node === first.node).at(-1);
		if (!last || (last.state === "running" && last.at <= first.at)) {
			for (const event of wait) {
				if (!events.some((item) => item.node === event.node && item.at === event.at && item.state === event.state))
					events.push(event);
			}
			events.sort((a, b) => a.at - b.at);
		}
	}
	const nodes: TrainActivity["nodes"] = detail
		? projectTrainNodes(detail.plan, events, ended ?? null, now)
		: (record?.stages ?? []).map(({ stage, status, durationMs }) => ({
				node: stage,
				state: status,
				durationMs: Math.round(durationMs),
			}));
	if (!detail && triage?.triageStartedAtIso) nodes.push(...projectTrainNodes(["triage"], events, ended ?? null, now));
	if (active && flight.phase !== "stage" && !nodes.some((item) => item.node === flight.phase))
		nodes.push({ node: flight.phase, state: "running", durationMs: Math.max(0, now - flight.progress) });
	// 结果落盘后监督仍可能在归因或发布。只用只读登记判断在途，不调用会回收锁的巡检。
	return trainActivitySchema.parse({
		workspaceId: scope.workspaceId,
		runId,
		target,
		started: detail?.started ?? flight?.started ?? Date.parse(record?.startedAtIso ?? ""),
		ended,
		status: active ? (isTrainFlightStalled(flight, now) ? "stalled" : "running") : (record?.status ?? "aborted"),
		nodes,
		events: events.slice(-512),
		failures: record?.failingTestFiles.length ?? 0,
	});
}

async function listIds(directory: string) {
	try {
		return (await readdir(directory))
			.filter((name) => !name.endsWith(".telemetry.json") && /^[\w.-]{1,128}\.json$/u.test(name))
			.map((name) => name.slice(0, -5));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}
// 重叠列车可能先发后到。按真正的结束时间分页，只缓存结束时间，不缓存授权、详情或在途状态。
// 其他平台的记录和缺少结论的旧检出短暂跳过，避免在每次刷新时反复读取。出现新结果立即重新核对。
type ArchiveIndexEntry = number | { retryAt: number; hasRecord: boolean };
const completionIndex = new Map<string, Map<string, ArchiveIndexEntry>>();
export async function readTrainActivity(
	scopes: Scope[],
	query: DeviceActivityQuery,
	waiting: Map<string, TrainEvent[]>,
) {
	const active: TrainActivity[] = [];
	let incomplete = false;
	const history = query.view === "history";
	const sources = await Promise.all(
		scopes.map(async (scope) => {
			try {
				const supervision = await readTrainSupervision(scope);
				const flights = new Map(supervision.inFlight.map((item) => [item.runId, item]));
				if (!history)
					for (const flight of flights.values()) {
						if (flight.retired) continue;
						const run = await readOne(scope, flight.runId, flight, waiting).catch(() => {
							incomplete = true;
							return null;
						});
						if (run) active.push(run);
					}
				return { scope, flights };
			} catch {
				incomplete = true;
				return null;
			}
		}),
	);
	const archive: Array<{ scope: Scope; runId: string; ended: number }> = [];
	if (history || !active.length)
		for (const source of sources) {
			if (!source) continue;
			const { scope, flights } = source;
			const directory = resolveMainlineTestTrainRepoStateDirectory(scope);
			const key = JSON.stringify([directory, scope.baseRef, scope.platformKey]);
			const index = completionIndex.get(key) ?? new Map<string, ArchiveIndexEntry>();
			if (index.size === 0 && completionIndex.size >= 64)
				completionIndex.delete(completionIndex.keys().next().value ?? "");
			completionIndex.set(key, index);
			try {
				const records = new Set(await listIds(join(directory, "runs")));
				const ids = new Set([...records, ...(await listIds(join(directory, "progress")))]);
				for (const [id, value] of index)
					if (
						!ids.has(id) ||
						flights.has(id) ||
						(typeof value !== "number" && (Date.now() >= value.retryAt || records.has(id) !== value.hasRecord))
					)
						index.delete(id);
				// 目录扫描可能跨越发车登记，再次排除在途项（包括仍未退场的被替代列车）。
				if ([...ids].some((id) => !index.has(id) && !flights.has(id))) {
					for (const flight of (await readTrainSupervision(scope)).inFlight) flights.set(flight.runId, flight);
				}
				const missing = [...ids].filter((id) => !flights.has(id) && !index.has(id));
				for (let i = 0; i < missing.length; i += 12) {
					await Promise.all(
						missing.slice(i, i + 12).map(async (id) => {
							try {
								const run = await readOne(scope, id, undefined, waiting);
								index.set(id, run?.ended ?? { retryAt: Date.now() + 300_000, hasRecord: records.has(id) });
							} catch {
								incomplete = true;
							}
						}),
					);
				}
				for (const [runId, ended] of index) if (typeof ended === "number") archive.push({ scope, runId, ended });
			} catch {
				incomplete = true;
			}
		}
	active.sort((a, b) => b.started - a.started || b.runId.localeCompare(a.runId));
	archive.sort((a, b) => b.ended - a.ended || b.runId.localeCompare(a.runId));
	const offset = history ? query.page * 20 : 0;
	const end = offset + (history ? 20 : 1);
	const selected = active.length
		? active
		: (
				await Promise.all(
					archive.slice(offset, end).map(({ scope, runId }) =>
						readOne(scope, runId, undefined, waiting).catch(() => {
							incomplete = true;
							return null;
						}),
					),
				)
			).filter((run): run is TrainActivity => run !== null);
	return {
		trains: query.view === "summary" ? selected.map((run) => ({ ...run, events: [] })) : selected,
		more: archive.length > end,
		trainIncomplete: incomplete,
	};
}
