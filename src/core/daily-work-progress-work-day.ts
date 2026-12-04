// 今日进展的「工作日」：在请求时区的本地墙钟时间达到日界线时切日，日界线之前的活动归前一工作日。
// 运行时投影与浏览器共用本文件；不能用 epoch 直接减日界线，DST 当天本地一天不是 24 小时。

export const DAILY_WORK_PROGRESS_DEFAULT_WORK_DAY_START_MINUTE_OF_DAY = 4 * 60;
export const DAILY_WORK_PROGRESS_WORK_DAY_START_MINUTE_STEP = 30;
export const DAILY_WORK_PROGRESS_MAXIMUM_WORK_DAY_START_MINUTE_OF_DAY = 8 * 60;

export function isDailyWorkProgressWorkDayStartMinuteOfDay(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isInteger(value) &&
		value >= 0 &&
		value <= DAILY_WORK_PROGRESS_MAXIMUM_WORK_DAY_START_MINUTE_OF_DAY &&
		value % DAILY_WORK_PROGRESS_WORK_DAY_START_MINUTE_STEP === 0
	);
}

export function listDailyWorkProgressWorkDayStartMinuteOptions(): number[] {
	return Array.from(
		{
			length:
				DAILY_WORK_PROGRESS_MAXIMUM_WORK_DAY_START_MINUTE_OF_DAY / DAILY_WORK_PROGRESS_WORK_DAY_START_MINUTE_STEP +
				1,
		},
		(_, index) => index * DAILY_WORK_PROGRESS_WORK_DAY_START_MINUTE_STEP,
	);
}

export function formatDailyWorkProgressMinuteOfDay(minuteOfDay: number): string {
	return `${String(Math.floor(minuteOfDay / 60)).padStart(2, "0")}:${String(minuteOfDay % 60).padStart(2, "0")}`;
}

const wallClockFormatterByTimeZone = new Map<string, Intl.DateTimeFormat>();
function readWallClockFormatter(timeZone: string): Intl.DateTimeFormat {
	let formatter = wallClockFormatterByTimeZone.get(timeZone);
	if (!formatter) {
		formatter = new Intl.DateTimeFormat("en-CA", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		});
		if (wallClockFormatterByTimeZone.size >= 64) wallClockFormatterByTimeZone.clear();
		wallClockFormatterByTimeZone.set(timeZone, formatter);
	}
	return formatter;
}

export function shiftDailyWorkProgressCalendarDate(dateKey: string, days: number): string {
	return new Date(Date.parse(`${dateKey}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** 返回该时刻所属工作日的 YYYY-MM-DD；日界线为 0 时与本地自然日一致。 */
export function formatDailyWorkProgressWorkDate(
	epochMs: number,
	timeZone: string,
	workDayStartMinuteOfDay: number,
): string {
	let year = "";
	let month = "";
	let day = "";
	let hour = 0;
	let minute = 0;
	for (const part of readWallClockFormatter(timeZone).formatToParts(epochMs)) {
		if (part.type === "year") year = part.value;
		else if (part.type === "month") month = part.value;
		else if (part.type === "day") day = part.value;
		// 个别引擎在 h23 下仍把午夜写成 24。
		else if (part.type === "hour") hour = Number(part.value) % 24;
		else if (part.type === "minute") minute = Number(part.value);
	}
	const calendarDate = `${year}-${month}-${day}`;
	return hour * 60 + minute < workDayStartMinuteOfDay
		? shiftDailyWorkProgressCalendarDate(calendarDate, -1)
		: calendarDate;
}

/**
 * 下一次工作日变化的时刻。时区偏移与日界线都是 15 分钟的整数倍，变化只会发生在 UTC 的 15 分钟格上，
 * 所以逐格查找（最多 26 小时、104 格）。不用二分：秋令回拨时本地墙钟会重复一小时，工作日不单调，
 * 日界线落在重复的那一小时内时，二分会跳过第一次到达的日界线。
 */
export function readNextDailyWorkProgressWorkDayBoundaryEpochMs(
	nowEpochMs: number,
	timeZone: string,
	workDayStartMinuteOfDay: number,
): number {
	const quarterHourMs = 15 * 60_000;
	const current = formatDailyWorkProgressWorkDate(nowEpochMs, timeZone, workDayStartMinuteOfDay);
	const lastCandidateEpochMs = nowEpochMs + 26 * 3_600_000;
	for (
		let candidate = Math.floor(nowEpochMs / quarterHourMs) * quarterHourMs + quarterHourMs;
		candidate <= lastCandidateEpochMs;
		candidate += quarterHourMs
	)
		if (formatDailyWorkProgressWorkDate(candidate, timeZone, workDayStartMinuteOfDay) !== current) return candidate;
	return lastCandidateEpochMs;
}
