import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
	ALL_HOST_TEST_RESOURCE_POOLS,
	type HostTestResourcePool,
	readHostTestResourceWaitEvents,
} from "../../test/utilities/host-test-resource-concurrency-gate";
import { writeJsonAtomically } from "../validation-cache/validation-cache-io";
import { resolveMainlineTestTrainRepoStateDirectory } from "./mainline-test-train-watermark-store";

export const MAINLINE_TRAIN_TELEMETRY_SIDECAR_SCHEMA_VERSION = 1 as const;
export const DEFAULT_MAINLINE_TRAIN_LAUNCHD_LABEL = "com.realmx1.cline-kanban-mainline-test-train";

export const launchdRuntimeMetadataSchema = z.object({
	label: z.string().min(1),
	detectedUnderLaunchd: z.boolean(),
	plistPath: z.string().nullable(),
	plistSha256: z.string().nullable(),
	processType: z.string().nullable(),
	lowPriorityIo: z.boolean().nullable(),
	nice: z.number().int().nullable(),
});
export type LaunchdRuntimeMetadata = z.infer<typeof launchdRuntimeMetadataSchema>;

export const poolWaitSummarySchema = z.object({
	eventCount: z.number().int().nonnegative(),
	totalWaitedMs: z.number().nonnegative(),
	maxWaitedMs: z.number().nonnegative(),
	totalHeldMs: z.number().nonnegative(),
});
export type PoolWaitSummary = z.infer<typeof poolWaitSummarySchema>;

export const mainlineTrainRunTelemetrySidecarSchema = z.object({
	schemaVersion: z.literal(MAINLINE_TRAIN_TELEMETRY_SIDECAR_SCHEMA_VERSION),
	runId: z.string().min(1),
	baseRef: z.string().min(1),
	platformKey: z.string().min(1),
	targetCommitSha: z.string().min(1),
	targetTreeOid: z.string().min(1),
	triageStatus: z.enum(["not_needed", "pending", "completed", "failed", "skipped"]),
	trainStartedAtIso: z.string().min(1),
	trainStagesEndedAtIso: z.string().nullable(),
	failurePublishedAtIso: z.string().nullable(),
	triageStartedAtIso: z.string().nullable(),
	triageEndedAtIso: z.string().nullable(),
	launchdRuntime: launchdRuntimeMetadataSchema,
	hostGateWaitSummary: z.object({
		totalWaitedMs: z.number().nonnegative(),
		eventCount: z.number().int().nonnegative(),
		byPool: z.record(z.string(), poolWaitSummarySchema),
	}),
	updatedAtIso: z.string().min(1),
});
export type MainlineTrainRunTelemetrySidecar = z.infer<typeof mainlineTrainRunTelemetrySidecarSchema>;

export function getMainlineTrainRunTelemetrySidecarPath(repoStateDir: string, runId: string): string {
	return join(repoStateDir, "runs", `${runId.replace(/[^a-zA-Z0-9._-]/gu, "_")}.telemetry.json`);
}

/**
 * 列车进程在归因途中收到终止信号时调用：把本趟的 `pending` 改记为 `skipped`，后续触发器才能重跑补归因。
 * 留在 `pending` 会让触发器一直以为归因仍在进行，既不重跑也不派修。须同步完成，调用方随即退出进程。
 */
export function markOwnPendingTriageSkippedSync(options: {
	gitCommonDirectory: string;
	runId: string;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): void {
	const filePath = getMainlineTrainRunTelemetrySidecarPath(
		resolveMainlineTestTrainRepoStateDirectory(options),
		options.runId,
	);
	try {
		const sidecar = mainlineTrainRunTelemetrySidecarSchema.parse(JSON.parse(readFileSync(filePath, "utf8")));
		if (sidecar.triageStatus !== "pending") return;
		const temporaryPath = `${filePath}.${process.pid}.tmp`;
		const updated = { ...sidecar, triageStatus: "skipped" as const, updatedAtIso: new Date().toISOString() };
		writeFileSync(temporaryPath, `${JSON.stringify(updated, null, 2)}\n`, { mode: 0o600 });
		renameSync(temporaryPath, filePath);
	} catch {
		// 尚未公布失败，或记录不可读：没有需要改记的归因状态
	}
}

export function parseLaunchdPlistRuntimeAttributes(plistXml: string): {
	plistSha256: string;
	processType: string | null;
	lowPriorityIo: boolean | null;
	nice: number | null;
} {
	const plistSha256 = createHash("sha256").update(plistXml, "utf8").digest("hex");
	const processTypeMatch = /<key>ProcessType<\/key>\s*<string>([\s\S]*?)<\/string>/u.exec(plistXml);
	const processType = processTypeMatch?.[1]?.trim() || null;

	const lowPriorityIoMatch = /<key>LowPriorityIO<\/key>\s*<(true|false)\s*\/>/u.exec(plistXml);
	const lowPriorityIo = lowPriorityIoMatch?.[1] === "true" ? true : lowPriorityIoMatch?.[1] === "false" ? false : null;

	const niceMatch = /<key>Nice<\/key>\s*<integer>(-?\d+)<\/integer>/u.exec(plistXml);
	const nice = niceMatch?.[1] !== undefined ? Number.parseInt(niceMatch[1], 10) : null;

	return {
		plistSha256,
		processType,
		lowPriorityIo,
		nice: nice !== null && Number.isFinite(nice) ? nice : null,
	};
}

export function inspectLaunchdRuntimeMetadata(options?: {
	label?: string;
	plistPath?: string;
	env?: NodeJS.ProcessEnv;
}): LaunchdRuntimeMetadata {
	const env = options?.env ?? process.env;
	const label = options?.label ?? DEFAULT_MAINLINE_TRAIN_LAUNCHD_LABEL;
	const homeDir = env.HOME?.trim() || homedir();
	const plistPath = options?.plistPath ?? join(resolve(homeDir), "Library", "LaunchAgents", `${label}.plist`);
	const detectedUnderLaunchd = Boolean(
		env.XPC_SERVICE_NAME === label ||
			env.LAUNCH_JOB_LABEL === label ||
			(env.XPC_SERVICE_NAME && env.XPC_SERVICE_NAME !== "0" && env.XPC_SERVICE_NAME.includes("mainline-test-train")),
	);
	if (!existsSync(plistPath)) {
		return {
			label,
			detectedUnderLaunchd,
			plistPath: null,
			plistSha256: null,
			processType: null,
			lowPriorityIo: null,
			nice: null,
		};
	}
	try {
		const xml = readFileSync(plistPath, "utf8");
		const parsed = parseLaunchdPlistRuntimeAttributes(xml);
		return {
			label,
			detectedUnderLaunchd,
			plistPath,
			...parsed,
		};
	} catch {
		return {
			label,
			detectedUnderLaunchd,
			plistPath,
			plistSha256: null,
			processType: null,
			lowPriorityIo: null,
			nice: null,
		};
	}
}

export function summarizeHostGateWaitEventsForWindow(options: {
	sinceEpochMs: number;
	untilEpochMs: number;
	worktreePath?: string;
	env?: NodeJS.ProcessEnv;
}): MainlineTrainRunTelemetrySidecar["hostGateWaitSummary"] {
	const events = readHostTestResourceWaitEvents({
		sinceEpochMs: options.sinceEpochMs,
		untilEpochMs: options.untilEpochMs,
		env: options.env,
	}).filter((event) => {
		if (!options.worktreePath) return true;
		return resolve(event.worktreePath) === resolve(options.worktreePath);
	});

	const byPool: Record<string, PoolWaitSummary> = {};
	for (const pool of ALL_HOST_TEST_RESOURCE_POOLS) {
		byPool[pool] = { eventCount: 0, totalWaitedMs: 0, maxWaitedMs: 0, totalHeldMs: 0 };
	}

	let totalWaitedMs = 0;
	for (const event of events) {
		const poolKey: HostTestResourcePool = event.pool;
		const bucket = byPool[poolKey] ?? { eventCount: 0, totalWaitedMs: 0, maxWaitedMs: 0, totalHeldMs: 0 };
		bucket.eventCount += 1;
		bucket.totalWaitedMs += event.waitedMs;
		bucket.maxWaitedMs = Math.max(bucket.maxWaitedMs, event.waitedMs);
		bucket.totalHeldMs += event.heldMs;
		byPool[poolKey] = bucket;
		totalWaitedMs += event.waitedMs;
	}

	return {
		totalWaitedMs,
		eventCount: events.length,
		byPool,
	};
}

export async function writeMainlineTrainRunTelemetrySidecar(options: {
	gitCommonDirectory: string;
	sidecar: MainlineTrainRunTelemetrySidecar;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): Promise<string> {
	const repoStateDir = resolveMainlineTestTrainRepoStateDirectory(options);
	const filePath = getMainlineTrainRunTelemetrySidecarPath(repoStateDir, options.sidecar.runId);
	await writeJsonAtomically(filePath, mainlineTrainRunTelemetrySidecarSchema.parse(options.sidecar));
	return filePath;
}

export async function readMainlineTrainRunTelemetrySidecar(options: {
	gitCommonDirectory: string;
	runId: string;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): Promise<MainlineTrainRunTelemetrySidecar | null> {
	const repoStateDir = resolveMainlineTestTrainRepoStateDirectory(options);
	const filePath = getMainlineTrainRunTelemetrySidecarPath(repoStateDir, options.runId);
	if (!existsSync(filePath)) return null;
	try {
		const parsed = mainlineTrainRunTelemetrySidecarSchema.safeParse(JSON.parse(await readFile(filePath, "utf8")));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}
