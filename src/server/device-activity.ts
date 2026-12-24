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
	type TrainEvent,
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
			if (run === undefined && (pool === "heavy-test" || pool === "medium-test")) incomplete = true;
			continue;
		}
		if (run.suite === "train") {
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
	return { tests: detail ? all : [], active, queued: all.length - active, waiting, incomplete };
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
	const gate = inspectHostTestResourceGateActivity(process.env, { onLiveEntry: (entry) => entries.push(entry) });
	const { waiting, ...tests } = await projectLiveTests(entries, projects, query.view === "detail");
	const trains = await readTrainActivity(await trainScopes(projects), query, waiting);
	return {
		projectCount: projects.length,
		sampledAt: Date.now(),
		resources,
		...tests,
		incomplete: tests.incomplete || gate.unreadablePools.length > 0,
		...trains,
	};
}
