import {
	DAILY_WORK_PROGRESS_DEFAULT_WORK_DAY_START_MINUTE_OF_DAY,
	formatDailyWorkProgressWorkDate,
	isDailyWorkProgressWorkDayStartMinuteOfDay,
	readNextDailyWorkProgressWorkDayBoundaryEpochMs,
} from "@runtime-daily-work-progress-work-day";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useDailyWorkProgressTokenUsage } from "@/hooks/use-daily-work-progress-token-usage";
import { usePageActive } from "@/hooks/use-page-activity";
import { WORKSPACE_NOTICE_AUTOMATIC_EXPANSION_DURATION_MS } from "@/hooks/workspace-notice-automatic-expansion-duration";
import {
	readDailyWorkProgressStatisticsUpdateSnapshot,
	subscribeToDailyWorkProgressStatisticsUpdates,
} from "@/runtime/daily-work-progress-statistics-invalidation-events";
import {
	claimDailyWorkProgressCelebrations,
	readDailyWorkProgressSummary,
	setDailyWorkProgressWorkDayStart,
} from "@/runtime/daily-work-progress-statistics-query";
import type {
	RuntimeDailyWorkProgressAchievement,
	RuntimeDailyWorkProgressRequest,
	RuntimeDailyWorkProgressSummary,
} from "@/runtime/types";
import { LocalStorageKey, readLocalStorageItem, writeLocalStorageItem } from "@/storage/local-storage-store";

// EXPERIMENT_NODE: 60 秒合并窗口是否足以避免重复打断工作流。
const MILESTONE_CELEBRATION_COALESCING_WINDOW_MS = 60_000;
function readStoredWorkDayStartMinuteOfDay(): number {
	const stored = readLocalStorageItem(LocalStorageKey.DailyWorkProgressWorkDayStartMinuteOfDay);
	const value = stored === null ? Number.NaN : Number(stored);
	return isDailyWorkProgressWorkDayStartMinuteOfDay(value)
		? value
		: DAILY_WORK_PROGRESS_DEFAULT_WORK_DAY_START_MINUTE_OF_DAY;
}
function readBrowserCalendarContext(workDayStartMinuteOfDay: number) {
	const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	return { dateKey: formatDailyWorkProgressWorkDate(Date.now(), timeZone, workDayStartMinuteOfDay), timeZone };
}
export function useDailyWorkProgressStatistics() {
	const updates = useSyncExternalStore(
		subscribeToDailyWorkProgressStatisticsUpdates,
		readDailyWorkProgressStatisticsUpdateSnapshot,
	);
	const [workspaceId, setWorkspaceId] = useState<string | null>(
		() => readLocalStorageItem(LocalStorageKey.DailyWorkProgressSelectedWorkspace) || null,
	);
	// 本地副本只决定首屏请求哪一个工作日；运行时回显的共享设置才是真相源。
	const [workDayStartMinuteOfDay, setWorkDayStartMinuteOfDay] = useState(readStoredWorkDayStartMinuteOfDay);
	const [isSavingWorkDayStart, setIsSavingWorkDayStart] = useState(false);
	const [workDayStartError, setWorkDayStartError] = useState<string | null>(null);
	const [calendar, setCalendar] = useState(() => readBrowserCalendarContext(workDayStartMinuteOfDay));
	const [summary, setSummary] = useState<RuntimeDailyWorkProgressSummary | null>(null);
	const [error, setError] = useState<string | null>(null);
	const pageActive = usePageActive();
	const [expansionMode, setExpansionMode] = useState<"collapsed" | "manual" | "celebration">("collapsed");
	const [celebrations, setCelebrations] = useState<RuntimeDailyWorkProgressAchievement[]>([]);
	const [refreshGeneration, setRefreshGeneration] = useState(0);
	const baselineContextRef = useRef<string | null>(null);
	const baselineSuccessfullyReadRef = useRef(false);
	const previousAchievementIdsRef = useRef(new Set<string>());
	const pendingAchievementIdsRef = useRef(new Set<string>());
	const claimingAchievementIdsRef = useRef(new Set<string>());
	const celebrationContextGenerationRef = useRef(0);
	const manualExpansionChangeGenerationRef = useRef(0);
	const lastCelebrationAtRef = useRef(-Infinity);
	const requestGenerationRef = useRef(0);
	const isExpanded = expansionMode !== "collapsed";
	const refresh = useCallback(() => setRefreshGeneration((generation) => generation + 1), []);
	const selectWorkspace = useCallback((value: string | null) => {
		setWorkspaceId(value);
		writeLocalStorageItem(LocalStorageKey.DailyWorkProgressSelectedWorkspace, value ?? "");
		setCelebrations([]);
	}, []);
	useEffect(
		() => () => {
			celebrationContextGenerationRef.current += 1;
			baselineContextRef.current = null;
		},
		[],
	);
	const adoptWorkDayStart = useCallback((value: number) => {
		setWorkDayStartMinuteOfDay(value);
		// 与日界线同批更新，避免先用旧 dateKey 按新日界线读一次。
		setCalendar(readBrowserCalendarContext(value));
		writeLocalStorageItem(LocalStorageKey.DailyWorkProgressWorkDayStartMinuteOfDay, String(value));
	}, []);
	useEffect(() => {
		const adoptCalendar = () => {
			const next = readBrowserCalendarContext(workDayStartMinuteOfDay);
			setCalendar((current) =>
				current.dateKey === next.dateKey && current.timeZone === next.timeZone ? current : next,
			);
		};
		const synchronizeCalendar = () => {
			adoptCalendar();
			if (document.visibilityState === "visible") refresh();
		};
		adoptCalendar();
		window.addEventListener("focus", synchronizeCalendar);
		document.addEventListener("visibilitychange", synchronizeCalendar);
		const timer = window.setTimeout(
			synchronizeCalendar,
			readNextDailyWorkProgressWorkDayBoundaryEpochMs(Date.now(), calendar.timeZone, workDayStartMinuteOfDay) -
				Date.now() +
				100,
		);
		return () => {
			window.removeEventListener("focus", synchronizeCalendar);
			document.removeEventListener("visibilitychange", synchronizeCalendar);
			window.clearTimeout(timer);
		};
	}, [refresh, calendar.dateKey, calendar.timeZone, workDayStartMinuteOfDay]);
	useEffect(() => {
		if (expansionMode !== "celebration") return;
		const timer = window.setTimeout(
			() => setExpansionMode("collapsed"),
			WORKSPACE_NOTICE_AUTOMATIC_EXPANSION_DURATION_MS,
		);
		return () => window.clearTimeout(timer);
	}, [expansionMode]);
	useEffect(() => {
		const request: RuntimeDailyWorkProgressRequest = { workspaceId, ...calendar };
		if (!pageActive) return;
		const context = JSON.stringify([request, updates.quietGeneration, workDayStartMinuteOfDay]);
		const establishingBaseline = baselineContextRef.current !== context;
		if (establishingBaseline) {
			celebrationContextGenerationRef.current += 1;
			baselineContextRef.current = context;
			baselineSuccessfullyReadRef.current = false;
			previousAchievementIdsRef.current.clear();
			pendingAchievementIdsRef.current.clear();
			claimingAchievementIdsRef.current.clear();
			setCelebrations([]);
			setSummary(null);
		}
		const celebrationContextGeneration = celebrationContextGenerationRef.current;
		const generation = ++requestGenerationRef.current;
		let cancelled = false;
		void readDailyWorkProgressSummary(request)
			.then(async (next) => {
				if (cancelled || generation !== requestGenerationRef.current) return;
				if (
					isDailyWorkProgressWorkDayStartMinuteOfDay(next.workDayStartMinuteOfDay) &&
					next.workDayStartMinuteOfDay !== workDayStartMinuteOfDay
				) {
					// 另一设备或页面改了日界线：按新日界线重算 dateKey 后再读，静默重建基线。
					adoptWorkDayStart(next.workDayStartMinuteOfDay);
					return;
				}
				setSummary(next);
				setError(null);
				if (workspaceId !== null && !next.projects.some((project) => project.workspaceId === workspaceId)) {
					selectWorkspace(null);
					return;
				}
				if (baselineSuccessfullyReadRef.current) {
					for (const id of next.celebrationEligibleAchievementIds)
						if (!previousAchievementIdsRef.current.has(id)) pendingAchievementIdsRef.current.add(id);
				}
				previousAchievementIdsRef.current = new Set(
					next.achievements.map((achievement) => achievement.achievementId),
				);
				baselineSuccessfullyReadRef.current = true;
				if (!pageActive || document.visibilityState !== "visible" || pendingAchievementIdsRef.current.size === 0)
					return;
				const ids = [...pendingAchievementIdsRef.current].filter(
					(id) => !claimingAchievementIdsRef.current.has(id),
				);
				if (!ids.length) return;
				for (const id of ids) claimingAchievementIdsRef.current.add(id);
				const manualExpansionChangeGeneration = manualExpansionChangeGenerationRef.current;
				try {
					const claimed = await claimDailyWorkProgressCelebrations({ ...request, achievementIds: ids });
					// 已提交的领取属于当前逻辑上下文，普通统计刷新不能撤销其反馈。
					if (celebrationContextGeneration !== celebrationContextGenerationRef.current) return;
					for (const id of ids) pendingAchievementIdsRef.current.delete(id);
					if (!claimed.achievements.length) return;
					const startsNewCelebrationWindow =
						Date.now() - lastCelebrationAtRef.current >= MILESTONE_CELEBRATION_COALESCING_WINDOW_MS;
					setCelebrations((previous) =>
						startsNewCelebrationWindow
							? claimed.achievements
							: [
									...new Map(
										[...previous, ...claimed.achievements].map((achievement) => [
											achievement.achievementId,
											achievement,
										]),
									).values(),
								],
					);
					if (startsNewCelebrationWindow) {
						lastCelebrationAtRef.current = Date.now();
						if (manualExpansionChangeGeneration === manualExpansionChangeGenerationRef.current)
							setExpansionMode((mode) => (mode === "manual" ? "manual" : "celebration"));
					}
				} catch {
					/* 下次实时更新或回到前台时重试领取，统计显示不受影响。 */
				} finally {
					if (celebrationContextGeneration === celebrationContextGenerationRef.current)
						for (const id of ids) claimingAchievementIdsRef.current.delete(id);
				}
			})
			.catch(async () => {
				if (cancelled || generation !== requestGenerationRef.current) return;
				baselineSuccessfullyReadRef.current = false;
				pendingAchievementIdsRef.current.clear();
				if (workspaceId !== null) {
					try {
						const allProjects = await readDailyWorkProgressSummary({ ...request, workspaceId: null });
						if (
							!cancelled &&
							generation === requestGenerationRef.current &&
							!allProjects.projects.some((project) => project.workspaceId === workspaceId)
						) {
							selectWorkspace(null);
							return;
						}
					} catch {
						/* 保留选择与已有记录，等待连接恢复。 */
					}
				}
				setError("今日进展暂时无法读取，已有记录仍保留。");
			});
		return () => {
			cancelled = true;
		};
	}, [
		workspaceId,
		pageActive,
		calendar,
		workDayStartMinuteOfDay,
		adoptWorkDayStart,
		updates.generation,
		updates.quietGeneration,
		refreshGeneration,
		selectWorkspace,
	]);
	const changeWorkDayStart = useCallback(
		(value: number) => {
			setIsSavingWorkDayStart(true);
			setWorkDayStartError(null);
			void setDailyWorkProgressWorkDayStart({ workDayStartMinuteOfDay: value })
				.then((saved) => adoptWorkDayStart(saved.workDayStartMinuteOfDay))
				.catch(() => setWorkDayStartError("日界线未保存，仍按原设置统计。"))
				.finally(() => setIsSavingWorkDayStart(false));
		},
		[adoptWorkDayStart],
	);
	const toggleExpanded = useCallback(() => {
		manualExpansionChangeGenerationRef.current += 1;
		setExpansionMode((mode) => (mode === "collapsed" ? "manual" : "collapsed"));
		refresh();
	}, [refresh]);
	const tokenUsage = useDailyWorkProgressTokenUsage({
		request: { workspaceId, ...calendar },
		workDayStartMinuteOfDay,
		isExpanded,
		refreshGeneration,
	});
	const collapse = useCallback(() => {
		manualExpansionChangeGenerationRef.current += 1;
		setExpansionMode("collapsed");
	}, []);
	return {
		summary,
		error,
		calendar,
		workDayStartMinuteOfDay,
		changeWorkDayStart,
		isSavingWorkDayStart,
		workDayStartError,
		tokenUsage,
		workspaceId,
		selectWorkspace,
		isExpanded,
		isAutomaticallyExpanded: expansionMode === "celebration",
		celebrations,
		toggleExpanded,
		collapse,
		refresh,
	};
}
export type DailyWorkProgressStatisticsController = ReturnType<typeof useDailyWorkProgressStatistics>;
