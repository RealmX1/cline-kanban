import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { readControllerHealth } from "../../scripts/train-controller.mjs";
import {
	type MainlineTestTrainWarning,
	mainlineTestTrainWarningSchema,
} from "../core/mainline-test-train-warning-contract";
import { validationPlatformKey } from "../validation-cache/shared-validation-receipt-store";
import { writeJsonAtomically } from "../validation-cache/validation-cache-io";
import { resolveMainlineTestTrainRepoStateDirectory } from "./mainline-test-train-watermark-store";

const missedInspectionsMs = 3 * 5 * 60_000;
const observationSchema = mainlineTestTrainWarningSchema.extend({
	version: z.literal(1),
	producer: z.literal("planner").optional(),
	reason: mainlineTestTrainWarningSchema.shape.reason.optional(),
	pending: z.boolean(),
	nativeProbeFailures: z.number().int().positive().optional(),
	observedAtMs: z.number().int().nonnegative(),
});
type Scope = { gitCommonDirectory: string; stateRootDirectory?: string; env?: NodeJS.ProcessEnv };
type Observation = z.infer<typeof observationSchema>;

function slotKey({ baseRef, platformKey, producer }: Pick<Observation, "baseRef" | "platformKey" | "producer">) {
	return createHash("sha256")
		.update(JSON.stringify(producer ? [baseRef, platformKey, producer] : [baseRef, platformKey]))
		.digest("hex");
}

// 不依赖本机 SQLite ABI 或列车长锁，工具链损坏时仍能报障。按观察时间选最新值，迟到的旧进程不能覆盖新结论。
async function latestFiles(directory: string) {
	const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [];
		throw error;
	});
	const latest = new Map<string, number>();
	for (const name of names) {
		const match = /^([0-9a-f]{64})-(\d{1,16})\.json$/.exec(name);
		if (match?.[1] && Number(match[2]) > (latest.get(match[1]) ?? -1)) latest.set(match[1], Number(match[2]));
	}
	return latest;
}

async function readObservation(directory: string, key: string, observedAtMs: number) {
	const path = join(directory, `${key}-${observedAtMs}.json`);
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.size > 4096) throw new Error("列车告警文件异常");
		const observation = observationSchema.parse(JSON.parse(await file.readFile("utf8")));
		if (slotKey(observation) !== key || observation.observedAtMs !== observedAtMs)
			throw new Error("列车告警归属异常");
		return observation;
	} finally {
		await file.close();
	}
}

// 列车和规划器独立写入。规划器仅有权维护自己的降级记录，不可重置在途心跳或清除列车故障。
export async function writeMainlineTestTrainWarning(
	input: Scope &
		Omit<z.input<typeof observationSchema>, "version" | "sinceMs" | "observedAtMs"> & { observedAtMs?: number },
): Promise<void> {
	const directory = join(resolveMainlineTestTrainRepoStateDirectory(input), "warnings");
	const observedAtMs = input.observedAtMs ?? Date.now();
	const current = observationSchema.parse({ ...input, version: 1, observedAtMs, sinceMs: observedAtMs });
	if (current.producer === "planner" && (current.pending || (current.reason && current.reason !== "fallback")))
		throw new Error("规划器仅可报告或清除全局降级");
	const key = slotKey(current);
	const previousAt = (await latestFiles(directory)).get(key);
	if (previousAt !== undefined) {
		if (previousAt > observedAtMs) return;
		const previous = await readObservation(directory, key, previousAt).catch(() => null);
		if (
			previous &&
			previous.reason === current.reason &&
			previous.targetCommit === current.targetCommit &&
			Boolean(previous.nativeProbeFailures) === Boolean(current.nativeProbeFailures) &&
			(!current.nativeProbeFailures || observedAtMs - previous.observedAtMs < missedInspectionsMs)
		) {
			if (current.nativeProbeFailures && previous.nativeProbeFailures)
				current.nativeProbeFailures = previous.nativeProbeFailures + 1;
			current.sinceMs = previous.sinceMs;
		}
	}
	await writeJsonAtomically(join(directory, `${key}-${observedAtMs}.json`), current);
	// 仅清理本槽位更早的观察。崩溃留下的重叠记录在下次巡检收回。
	for (const name of await readdir(directory)) {
		if (!name.startsWith(`${key}-`) || !/^[a-f0-9]{64}-\d{1,16}\.json$/.test(name)) continue;
		if (Number(name.slice(65, -5)) < observedAtMs) await rm(join(directory, name), { force: true });
	}
}

async function readLatestObservation(directory: string, key: string, observedAt: number) {
	try {
		return await readObservation(directory, key, observedAt);
	} catch (error) {
		// 枚举后旧记录可能已被更新替换。只对该槽位重新定位一次。
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		const latest = (await latestFiles(directory)).get(key);
		if (latest === undefined || latest <= observedAt) throw error;
		return readObservation(directory, key, latest);
	}
}

// 预检失败时 SQLite 尚不可用。次数和时间只从对应平台最新的本机原件读取，不从对端告警推断。
export async function readNativeProbeFailure(
	scope: Scope & { baseRef: string; platformKey: string },
	now = Date.now(),
) {
	const directory = join(resolveMainlineTestTrainRepoStateDirectory(scope), "warnings");
	const key = slotKey(scope);
	const at = (await latestFiles(directory)).get(key);
	if (at === undefined) return null;
	const record = await readLatestObservation(directory, key, at);
	return record.reason === "environment_blocked" &&
		record.nativeProbeFailures &&
		now - record.observedAtMs < missedInspectionsMs
		? { attempts: record.nativeProbeFailures, since: record.sinceMs, at: record.observedAtMs }
		: null;
}

// 恢复时只清除本平台已核实的原生探针警告，不覆盖期间出现的其他失败。旧平台停止巡检后告警自然过期。
export async function recordNativeProbe(scope: Scope & { baseRef: string; platformKey: string }, compatible: boolean) {
	if (!compatible) {
		await writeMainlineTestTrainWarning({
			...scope,
			reason: "environment_blocked",
			pending: true,
			nativeProbeFailures: 1,
		});
		return;
	}
	const previous = await readNativeProbeFailure(scope);
	if (previous)
		await rm(
			join(resolveMainlineTestTrainRepoStateDirectory(scope), "warnings", `${slotKey(scope)}-${previous.at}.json`),
			{ force: true },
		);
}

export async function readMainlineTestTrainWarnings(
	scope: Scope,
	nowMs = Date.now(),
	previous: readonly MainlineTestTrainWarning[] = [],
): Promise<MainlineTestTrainWarning[]> {
	const directory = join(resolveMainlineTestTrainRepoStateDirectory(scope), "warnings");
	const warnings = new Map<string, MainlineTestTrainWarning>();
	const slots = await latestFiles(directory);
	for (const [key, observedAt] of slots) {
		const slot = await readLatestObservation(directory, key, observedAt).catch(() => null);
		let warning: MainlineTestTrainWarning | undefined;
		if (!slot) {
			// 单槽损坏不阻断其他平台；热读保留该槽上次有效告警，冷读跳过无效证据。
			warning = previous.find(
				(item) => slotKey({ ...item, producer: item.reason === "fallback" ? "planner" : undefined }) === key,
			);
		} else {
			if (slot.nativeProbeFailures && nowMs - slot.observedAtMs >= missedInspectionsMs) continue;
			const deadline = Math.max(slot.observedAtMs, slot.nextRetryAtMs ?? 0) + missedInspectionsMs;
			if (slot.reason) warning = mainlineTestTrainWarningSchema.parse(slot);
			else if (slot.pending && nowMs >= deadline) {
				warning = mainlineTestTrainWarningSchema.parse({ ...slot, reason: "stalled", sinceMs: deadline });
			}
		}
		// 同一平台上已有更具体的列车故障时，优先展示原因，避免重复提示。
		if (warning && (warning.reason !== "fallback" || !warnings.has(slotKey(warning))))
			warnings.set(slotKey(warning), warning);
	}
	// 引导层故障时列车自身可能连告警模块都无法加载。这里只投影可用性，不改验证结论和处置资格。
	const controller = scope.stateRootDirectory ? null : readControllerHealth(scope.gitCommonDirectory);
	if (controller && controller.pendingSinceMs !== null) {
		const first = controller.firstObservedLocalTip;
		const last = controller.lastObservedLocalTip;
		const warning: MainlineTestTrainWarning = {
			baseRef: "main",
			platformKey: controller.platformKey ?? validationPlatformKey(),
			sinceMs: controller.pendingSinceMs,
			reason: controller.status === "unavailable" ? "environment_blocked" : "stalled",
			severity: first && last && first !== last ? "error" : "warning",
		};
		const key = slotKey(warning);
		const existing = warnings.get(key);
		if (!existing || existing.reason === "fallback" || existing.reason === "environment_blocked")
			warnings.set(key, warning);
	}
	return [...warnings.values()]
		.sort(
			(a, b) =>
				a.sinceMs - b.sinceMs || a.baseRef.localeCompare(b.baseRef) || a.platformKey.localeCompare(b.platformKey),
		)
		.slice(-32);
}
