// 「刻意吞掉、但不能吞得无影无踪」的失败：按调用点计数，限速后在 stderr 留一行，由运行时 stderr 镜像落盘。
//
// 背景：src/ 里有数百处空 catch / 静默 `.catch(() => {})`。多数是合理的 best-effort（失败不影响主路径），
// 但其中一部分恰好吞掉了事后排查必需的证据——例如卡片字段落盘失败、stall 扫描整轮失败。日志里没有
// `stall-detected` 本应说明「没卡住」，扫描本身失败时却同样一行都没有，两者无法区分。
//
// 只替换高价值的吞错点，不追求清理全部空 catch。语义不变：调用方照样吞掉，这里只负责留痕。
// 限速：同一调用点第一次必写，之后每分钟至多一行（带这一分钟内的累计次数），防止高频路径刷屏。

const SUPPRESSED_FAILURE_REPORT_INTERVAL_MS = 60_000;

interface SuppressedFailureSiteState {
	totalCount: number;
	countSinceLastReport: number;
	lastReportedAtEpochMs: number | null;
}

const suppressedFailureStateBySite = new Map<string, SuppressedFailureSiteState>();

export function getSuppressedFailureCountsForThisProcess(): ReadonlyMap<string, number> {
	return new Map([...suppressedFailureStateBySite].map(([site, state]) => [site, state.totalCount]));
}

function describeSuppressedFailureError(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return JSON.stringify(message.length > 500 ? `${message.slice(0, 500)}…` : message);
}

export function reportSuppressedFailure(
	site: string,
	error: unknown,
	context: Readonly<Record<string, string | number | null | undefined>> = {},
	nowEpochMs: number = Date.now(),
): void {
	const state = suppressedFailureStateBySite.get(site) ?? {
		totalCount: 0,
		countSinceLastReport: 0,
		lastReportedAtEpochMs: null,
	};
	state.totalCount += 1;
	state.countSinceLastReport += 1;
	suppressedFailureStateBySite.set(site, state);
	if (
		state.lastReportedAtEpochMs !== null &&
		nowEpochMs - state.lastReportedAtEpochMs < SUPPRESSED_FAILURE_REPORT_INTERVAL_MS
	) {
		return;
	}
	const contextText = Object.entries(context)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => `${key}=${value}`)
		.join(" ");
	try {
		process.stderr.write(
			`[warn] [suppressed-failure] site=${site} countSinceLastReport=${state.countSinceLastReport} totalCountThisProcess=${state.totalCount}${contextText ? ` ${contextText}` : ""} error=${describeSuppressedFailureError(error)}\n`,
		);
	} catch {
		// 连 stderr 都写不了时只能放弃。
	}
	state.lastReportedAtEpochMs = nowEpochMs;
	state.countSinceLastReport = 0;
}
