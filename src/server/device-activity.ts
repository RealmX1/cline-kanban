import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import {
	type InspectHostTestResourceGateActivityDeps,
	inspectHostTestResourceGateActivity,
} from "../../test/utilities/host-test-resource-concurrency-gate";
import type { RuntimeSystemLoadAndRuntimeStatusSnapshot } from "../core/api-contract";
import {
	type DeviceActivity,
	type DeviceActivityQuery,
	type FullTestActivity,
	fullTestActivitySchema,
	type TrainActivity,
	type TrainEvent,
	type TrainGateState,
	trainActivitySchema,
	trainNodeSchema,
} from "../core/device-activity-contract";
import { isTaskCardMovedOutToPeerInstance } from "../core/peer-task-claim-contract";
import { resolveRepositoryGitIdentity } from "../cross-device-sync/git-refs";
import { readTrainActivity } from "../mainline-test-train/train-activity";
import {
	listWorkspaceIndexEntries,
	loadWorkspaceBoardById,
	type RuntimeWorkspaceIndexEntry,
} from "../state/workspace-state";
import { validationPlatformKey } from "../validation-cache/shared-validation-receipt-store";

type LiveEntry = Parameters<NonNullable<InspectHostTestResourceGateActivityDeps["onLiveEntry"]>>[0];

export async function projectLiveTests(entries: LiveEntry[], projects: RuntimeWorkspaceIndexEntry[], detail: boolean) {
	const tests = new Map<string, FullTestActivity>();
	const waiting = new Map<string, TrainEvent[]>();
	const trainSlots = new Map<string, TrainGateState>();
	const paths = new Map<string, Promise<string | null>>();
	const canonical = (path: string) => {
		const cached = paths.get(path) ?? realpath(path).catch(() => null);
		paths.set(path, cached);
		return cached;
	};
	let incomplete = false;
	for (const entry of entries) {
		const { testRun: run, pool, position } = entry;
		const since = Date.parse(entry.since);
		if (!run) {
			// 新记录用 null 明确排除定向工作。旧记录缺身份时，任一池都有可能包含列车。
			if (run !== null) incomplete = true;
			continue;
		}
		if (run.suite === "train") {
			if (!trainActivitySchema.shape.runId.safeParse(run.runId).success) {
				incomplete = true;
				continue;
			}
			// 同一轮可能跨池或恰逢排队转获槽。零等待同样占槽，不能从等待事件反推。
			if (trainSlots.get(run.runId) === "active") continue;
			trainSlots.set(run.runId, position === null ? "active" : "queued");
			waiting.delete(run.runId);
			const node = trainNodeSchema.safeParse(run.stage).data;
			if (node && Number.isFinite(since)) {
				const at = position !== null ? since : Date.parse(entry.enqueuedAtIso ?? "");
				if (at >= 0 && (position !== null || at < since))
					waiting.set(run.runId, [
						{ node, state: "waiting", at },
						...(position === null ? [{ node, state: "running" as const, at: since }] : []),
					]);
			}
			continue;
		}
		const test = fullTestActivitySchema.safeParse({
			runId: run.runId,
			pool,
			suite: run.suite,
			stage: run.stage,
			since,
			position,
			task: null,
		}).data;
		if (!test) {
			incomplete = true;
			continue;
		}
		if (tests.get(test.runId)?.position === null) continue;
		let project = projects.find((p) => p.repoPath === run.projectPath);
		if (detail && !project && typeof run.projectPath === "string" && run.taskId) {
			const path = await canonical(run.projectPath);
			if (path) {
				const candidates = (
					await Promise.all(
						projects.map(async (candidate) =>
							(await canonical(candidate.repoPath)) === path ? candidate : null,
						),
					)
				).filter((candidate) => candidate !== null);
				if (candidates.length === 1) project = candidates[0];
			}
		}
		if (detail && project && run.taskId) {
			const board = await loadWorkspaceBoardById(project.workspaceId, {
				requireCompleteRead: true,
				requireExistingBoard: true,
			}).catch(() => null);
			const card = board?.columns.flatMap((column) => column.cards).find((card) => card.id === run.taskId);
			if (card && !isTaskCardMovedOutToPeerInstance(card) && card.createdAt <= Math.min(since, run.started ?? since))
				test.task = {
					workspaceId: project.workspaceId,
					taskId: card.id,
					createdAt: card.createdAt,
					title: card.title?.slice(0, 240),
				};
		}
		tests.set(test.runId, test);
	}
	const all = [...tests.values()];
	const active = all.filter((test) => test.position === null).length;
	return { tests: detail ? all : [], active, queued: all.length - active, waiting, trainSlots, incomplete };
}

// 监督可滞后于进程退出，也可能已隐藏仍持有测试资源的被接替列车。只关联在途记录。
export function projectTrainGate(trains: TrainActivity[], slots: ReadonlyMap<string, TrainGateState>) {
	const active = new Set<string>();
	for (const [id, state] of slots) if (state === "active") active.add(id);
	const count = active.size;
	const runs = trains.map((run) => {
		const gateState = run.ended === null ? slots.get(run.runId) : undefined;
		if (!gateState) return run;
		active.delete(run.runId);
		return { ...run, gateState };
	});
	return {
		trains: runs,
		trainGate: { active: count, queued: slots.size - count, unmatchedActive: active.size },
	};
}

async function trainScopes(projects: RuntimeWorkspaceIndexEntry[]) {
	const paths = new Map<string, string>();
	await Promise.all(
		projects.map(async (project) => {
			const path = join(project.repoPath, ".git");
			const info = await stat(path).catch(() => null);
			if (!info) return;
			const directory = info.isDirectory()
				? await realpath(path).catch(() => null)
				: (await resolveRepositoryGitIdentity(project.repoPath).catch(() => null))?.commonDirectory;
			if (directory && (!paths.has(directory) || info.isDirectory())) paths.set(directory, project.workspaceId);
		}),
	);
	return Array.from(paths, ([gitCommonDirectory, workspaceId]) => ({
		workspaceId,
		gitCommonDirectory,
		platformKey: validationPlatformKey(),
		baseRef: "main",
	}));
}

export async function readDeviceActivity(
	query: DeviceActivityQuery,
	resources: RuntimeSystemLoadAndRuntimeStatusSnapshot | null,
): Promise<DeviceActivity> {
	const projects = await listWorkspaceIndexEntries({ requireCompleteRead: true });
	const entries: LiveEntry[] = [];
	let malformed = false;
	const gate = inspectHostTestResourceGateActivity(process.env, {
		onLiveEntry: (entry) => entries.push(entry),
		onMalformedEntry: () => {
			malformed = true;
		},
	});
	const sampledAt = Date.now();
	const { waiting, trainSlots, ...tests } = await projectLiveTests(entries, projects, query.view === "detail");
	const trains = await readTrainActivity(await trainScopes(projects), query, waiting);
	return {
		projectCount: projects.length,
		sampledAt,
		resources,
		...tests,
		incomplete: tests.incomplete || malformed || gate.unreadablePools.length > 0,
		...trains,
		...(query.view === "history" ? {} : projectTrainGate(trains.trains, trainSlots)),
	};
}
