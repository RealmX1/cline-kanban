import { readFile, stat } from "node:fs/promises";
import { z } from "zod";
import { runtimeDailyWorkProgressWorkDayStartMinuteOfDaySchema } from "../core/api-contract";
import { DAILY_WORK_PROGRESS_DEFAULT_WORK_DAY_START_MINUTE_OF_DAY } from "../core/daily-work-progress-work-day";
import { lockedFileSystem } from "../fs/locked-file-system";

// 日界线是跨设备共享的用户设置，独立成文件：已确认统计 JSON 的锁覆盖整轮采集，
// 而且旧运行时重写那份文件时会丢掉它不认识的键。
const workDaySettingsSchema = z.object({
	schemaVersion: z.literal(1),
	workDayStartMinuteOfDay: runtimeDailyWorkProgressWorkDayStartMinuteOfDaySchema,
	updatedAtEpochMs: z.number(),
});

export interface DailyWorkProgressWorkDaySettingsStore {
	/** 读取当前设置；文件未变时只做一次 stat。缺失或损坏时回落默认值并给出原因。 */
	read(): Promise<{ workDayStartMinuteOfDay: number; problem: string | null }>;
	write(workDayStartMinuteOfDay: number): Promise<void>;
}

export function createDailyWorkProgressWorkDaySettingsStore(deps: {
	filePath: string;
	now?: () => number;
}): DailyWorkProgressWorkDaySettingsStore {
	const now = deps.now ?? Date.now;
	let lastSignature: string | null = null;
	let current = DAILY_WORK_PROGRESS_DEFAULT_WORK_DAY_START_MINUTE_OF_DAY;
	let problem: string | null = null;
	return {
		async read() {
			let signature = "missing";
			try {
				const info = await stat(deps.filePath);
				signature = `${info.mtimeMs}:${info.size}:${info.ino}`;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			if (signature === lastSignature) return { workDayStartMinuteOfDay: current, problem };
			if (signature === "missing") {
				current = DAILY_WORK_PROGRESS_DEFAULT_WORK_DAY_START_MINUTE_OF_DAY;
				problem = null;
			} else {
				try {
					current = workDaySettingsSchema.parse(
						JSON.parse(await readFile(deps.filePath, "utf8")),
					).workDayStartMinuteOfDay;
					problem = null;
				} catch {
					current = DAILY_WORK_PROGRESS_DEFAULT_WORK_DAY_START_MINUTE_OF_DAY;
					problem = "日界线设置无法读取，暂按默认 04:00 切日";
				}
			}
			lastSignature = signature;
			return { workDayStartMinuteOfDay: current, problem };
		},
		async write(workDayStartMinuteOfDay) {
			const value = runtimeDailyWorkProgressWorkDayStartMinuteOfDaySchema.parse(workDayStartMinuteOfDay);
			await lockedFileSystem.writeJsonFileAtomic(deps.filePath, {
				schemaVersion: 1,
				workDayStartMinuteOfDay: value,
				updatedAtEpochMs: now(),
			} satisfies z.infer<typeof workDaySettingsSchema>);
		},
	};
}
