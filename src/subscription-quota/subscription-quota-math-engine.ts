import type {
	SubscriptionQuotaCalibrationStatus,
	SubscriptionQuotaObserverSettings,
	SubscriptionQuotaPaceConfidence,
	SubscriptionQuotaPoolDetail,
	SubscriptionQuotaPoolProjection,
	SubscriptionQuotaProviderId,
	SubscriptionQuotaRawPoolObservation,
	SubscriptionQuotaResetCreditItem,
	SubscriptionQuotaResetCreditUrgencyTier,
	SubscriptionQuotaSourceKind,
	SubscriptionQuotaTriggerReason,
	SubscriptionQuotaVisibilityState,
	SubscriptionQuotaWindowSnapshot,
} from "../core/subscription-quota-contract";
import {
	type PersistedAlphaCalibrationState,
	type PersistedPoolHysteresisState,
	type PersistedQuotaPoolTrackerState,
	type PersistedQuotaSamplePoint,
	prunePoolSamples,
} from "./quota-control-plane-storage";

// 确定性订阅配额速率预测、在线 EWMA 耦合标定与抗噪滞回门槛引擎（零 LLM、纯函数）。

const HOUR_MS = 60 * 60_000;
const MIN_SESSION_OBSERVATION_MS = 10 * 60_000;
const IDLE_GAP_SPLIT_MS = 30 * 60_000;
const ROLLING_SHORT_WINDOW_MS = 60 * 60_000;
const ROLLING_LONG_WINDOW_MS = 24 * 60 * 60_000;
const STALE_WARNING_MS = 30 * 60_000;
const STALE_UNKNOWN_CUTOFF_MS = 2 * 60 * 60_000;
const ALPHA_MIN_SECONDARY_DELTA_PERCENT = 5;
const ALPHA_EWMA_LAMBDA = 0.25;
const ALPHA_CALIBRATED_MIN_SAMPLES = 3;
const EPSILON = 1e-6;
const URGENT_HYSTERESIS_EXIT_RATIO = 1.3;
const SINGLE_WINDOW_FALLBACK_HORIZON_HOURS = 24;
const SINGLE_WINDOW_FALLBACK_MIN_WASTE_PERCENT = 20;

export const DEFAULT_PROVIDER_ALPHA_PRIORS: Readonly<Record<SubscriptionQuotaProviderId, number>> = {
	codex: 0.12,
	claude: 0.12,
	antigravity: 0.12,
	kimi: 0.04,
};

export const VISIBILITY_STATE_SEVERITY_ORDER: Readonly<Record<SubscriptionQuotaVisibilityState, number>> = {
	unavailable: 0,
	suppressed: 1,
	surfaced: 2,
	urgent: 3,
	urgent_reset_credit: 4,
};

export const RESET_CREDIT_URGENCY_ORDER: Readonly<Record<SubscriptionQuotaResetCreditUrgencyTier, number>> = {
	normal: 0,
	warn_24h: 1,
	urgent_6h: 2,
	critical_1h: 3,
};

export function pickHigherSeverityVisibilityState(
	a: SubscriptionQuotaVisibilityState,
	b: SubscriptionQuotaVisibilityState,
): SubscriptionQuotaVisibilityState {
	return VISIBILITY_STATE_SEVERITY_ORDER[a] >= VISIBILITY_STATE_SEVERITY_ORDER[b] ? a : b;
}

export function isVisibilityStateSurfaced(state: SubscriptionQuotaVisibilityState): boolean {
	return state === "surfaced" || state === "urgent" || state === "urgent_reset_credit";
}

export function createInitialPoolTrackerState(nowEpochMs: number): PersistedQuotaPoolTrackerState {
	return {
		samples: [],
		alphaCalibration: null,
		hysteresis: {
			currentState: "suppressed",
			pendingTransitionTarget: null,
			pendingTransitionSinceEpochMs: null,
			pendingTransitionSampleCount: 0,
			lastEvaluatedAtEpochMs: nowEpochMs,
			lastEvaluatedSampledAtEpochMs: null,
			notifiedResetCreditTierByKey: {},
		},
	};
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function isSameResetCycle(a: number | null, b: number | null): boolean {
	if (a === null || b === null) {
		return a === b;
	}
	return Math.abs(a - b) <= 5 * 60_000;
}

export function updateAlphaCalibration(
	providerId: SubscriptionQuotaProviderId,
	previous: PersistedAlphaCalibrationState | null,
	observation: {
		sampledAtEpochMs: number;
		topWindow: SubscriptionQuotaWindowSnapshot | null;
		secondaryWindow: SubscriptionQuotaWindowSnapshot | null;
	},
): PersistedAlphaCalibrationState | null {
	const top = observation.topWindow;
	const sec = observation.secondaryWindow;
	if (!top || !sec) {
		return previous;
	}
	const prior = DEFAULT_PROVIDER_ALPHA_PRIORS[providerId];
	if (!previous) {
		return {
			alphaSec: prior,
			sampleCount: 0,
			lastTopUsedPercent: top.usedPercent,
			lastTopResetsAtEpochMs: top.resetsAtEpochMs,
			lastSecondaryUsedPercent: sec.usedPercent,
			lastSecondaryResetsAtEpochMs: sec.resetsAtEpochMs,
			updatedAtEpochMs: observation.sampledAtEpochMs,
		};
	}

	const sameTopCycle = isSameResetCycle(previous.lastTopResetsAtEpochMs, top.resetsAtEpochMs);
	const sameSecCycle = isSameResetCycle(previous.lastSecondaryResetsAtEpochMs, sec.resetsAtEpochMs);
	if (
		sameTopCycle &&
		sameSecCycle &&
		previous.lastTopUsedPercent !== null &&
		previous.lastSecondaryUsedPercent !== null
	) {
		const deltaTop = top.usedPercent - previous.lastTopUsedPercent;
		const deltaSec = sec.usedPercent - previous.lastSecondaryUsedPercent;
		if (deltaSec >= ALPHA_MIN_SECONDARY_DELTA_PERCENT && deltaTop > 0) {
			const observedAlpha = clamp(deltaTop / deltaSec, 0.01, 1.0);
			const nextAlpha =
				previous.sampleCount === 0
					? observedAlpha
					: (1 - ALPHA_EWMA_LAMBDA) * previous.alphaSec + ALPHA_EWMA_LAMBDA * observedAlpha;
			return {
				alphaSec: clamp(nextAlpha, 0.01, 1.0),
				sampleCount: previous.sampleCount + 1,
				lastTopUsedPercent: top.usedPercent,
				lastTopResetsAtEpochMs: top.resetsAtEpochMs,
				lastSecondaryUsedPercent: sec.usedPercent,
				lastSecondaryResetsAtEpochMs: sec.resetsAtEpochMs,
				updatedAtEpochMs: observation.sampledAtEpochMs,
			};
		}
		if (deltaSec >= 0 && deltaTop >= 0) {
			return previous;
		}
	}

	return {
		alphaSec: previous.alphaSec,
		sampleCount: previous.sampleCount,
		lastTopUsedPercent: top.usedPercent,
		lastTopResetsAtEpochMs: top.resetsAtEpochMs,
		lastSecondaryUsedPercent: sec.usedPercent,
		lastSecondaryResetsAtEpochMs: sec.resetsAtEpochMs,
		updatedAtEpochMs: observation.sampledAtEpochMs,
	};
}

type ShortSample = Pick<
	PersistedQuotaSamplePoint,
	"sampledAtEpochMs" | "secondaryUsedPercent" | "secondaryResetsAtEpochMs"
>;

// 对相邻读数间的匀速段积分。半衰期 30 分钟，等速段细分不影响权重。
export function recentShortPace(
	samples: readonly ShortSample[],
	now: number,
	expectedReset?: number | null,
): { percentPerHour: number; expectedUsedPercent: number; exhaustsAtEpochMs: number | null } | undefined {
	// 采集端通常已排序，仅兼容旧状态中的乱序读数。
	if (samples.some((sample, i) => i > 0 && sample.sampledAtEpochMs < (samples[i - 1]?.sampledAtEpochMs ?? 0))) {
		return recentShortPace(
			[...samples].sort((a, b) => a.sampledAtEpochMs - b.sampledAtEpochMs),
			now,
			expectedReset,
		);
	}
	const last = samples.at(-1);
	if (
		!last ||
		last.secondaryUsedPercent == null ||
		!last.secondaryResetsAtEpochMs ||
		(expectedReset !== undefined && !isSameResetCycle(last.secondaryResetsAtEpochMs, expectedReset)) ||
		last.sampledAtEpochMs > now ||
		now - last.sampledAtEpochMs > STALE_WARNING_MS ||
		last.secondaryResetsAtEpochMs <= now
	)
		return;
	const end = last.sampledAtEpochMs;
	let right = last;
	let weight = 0;
	let sum = 0;
	for (let i = samples.length - 2; i >= 0; i--) {
		const left = samples[i];
		if (!left) break;
		const duration = right.sampledAtEpochMs - left.sampledAtEpochMs;
		if (duration <= 0) continue;
		if (
			duration > IDLE_GAP_SPLIT_MS ||
			!isSameResetCycle(left.secondaryResetsAtEpochMs, last.secondaryResetsAtEpochMs) ||
			left.secondaryUsedPercent == null ||
			right.secondaryUsedPercent == null ||
			left.secondaryUsedPercent > right.secondaryUsedPercent
		)
			break;
		const age = end - left.sampledAtEpochMs;
		const w =
			2 ** (-(end - right.sampledAtEpochMs) / (30 * 60_000)) -
			2 ** (-Math.min(ROLLING_SHORT_WINDOW_MS, age) / (30 * 60_000));
		sum += (w * (right.secondaryUsedPercent - left.secondaryUsedPercent) * HOUR_MS) / duration;
		weight += w;
		right = left;
		if (age >= ROLLING_SHORT_WINDOW_MS) break;
	}
	if (end - right.sampledAtEpochMs < MIN_SESSION_OBSERVATION_MS || !weight) return;
	const percentPerHour = sum / weight;
	const expected = last.secondaryUsedPercent + (percentPerHour * (last.secondaryResetsAtEpochMs - end)) / HOUR_MS;
	return {
		percentPerHour,
		expectedUsedPercent: Math.min(100, expected),
		exhaustsAtEpochMs:
			expected > 100 + EPSILON
				? Math.round(end + ((100 - last.secondaryUsedPercent) * HOUR_MS) / percentPerHour)
				: null,
	};
}

interface ResetSafeRateSegment {
	deltaPercent: number;
	durationMs: number;
}

function collectResetSafeSegments(
	samples: readonly PersistedQuotaSamplePoint[],
	selector: (sample: PersistedQuotaSamplePoint) => { usedPercent: number | null; resetsAtEpochMs: number | null },
	windowStartEpochMs: number,
	nowEpochMs: number,
): ResetSafeRateSegment[] {
	const inWindow = samples
		.filter((sample) => sample.sampledAtEpochMs >= windowStartEpochMs && sample.sampledAtEpochMs <= nowEpochMs)
		.sort((a, b) => a.sampledAtEpochMs - b.sampledAtEpochMs);
	const segments: ResetSafeRateSegment[] = [];
	for (let i = 1; i < inWindow.length; i += 1) {
		const prevSample = inWindow[i - 1];
		const currSample = inWindow[i];
		if (!prevSample || !currSample) {
			continue;
		}
		const durationMs = currSample.sampledAtEpochMs - prevSample.sampledAtEpochMs;
		if (durationMs <= 0) {
			continue;
		}
		const prev = selector(prevSample);
		const curr = selector(currSample);
		if (prev.usedPercent === null || curr.usedPercent === null) {
			continue;
		}
		if (!isSameResetCycle(prev.resetsAtEpochMs, curr.resetsAtEpochMs)) {
			continue;
		}
		const delta = curr.usedPercent - prev.usedPercent;
		if (delta < 0) {
			continue;
		}
		segments.push({ deltaPercent: delta, durationMs });
	}
	return segments;
}

function computeRollingPercentPerHour(
	samples: readonly PersistedQuotaSamplePoint[],
	selector: (sample: PersistedQuotaSamplePoint) => { usedPercent: number | null; resetsAtEpochMs: number | null },
	horizonMs: number,
	nowEpochMs: number,
): number | null {
	const segments = collectResetSafeSegments(samples, selector, nowEpochMs - horizonMs, nowEpochMs);
	if (segments.length === 0) {
		return null;
	}
	let totalDelta = 0;
	let totalDurationMs = 0;
	for (const segment of segments) {
		totalDelta += segment.deltaPercent;
		totalDurationMs += segment.durationMs;
	}
	if (totalDurationMs <= 0) {
		return null;
	}
	return (totalDelta / totalDurationMs) * HOUR_MS;
}

function hasPositiveConsumptionBetween(prev: PersistedQuotaSamplePoint, curr: PersistedQuotaSamplePoint): boolean {
	const secMoved =
		prev.secondaryUsedPercent !== null &&
		curr.secondaryUsedPercent !== null &&
		curr.secondaryUsedPercent > prev.secondaryUsedPercent;
	const topMoved =
		prev.topUsedPercent !== null && curr.topUsedPercent !== null && curr.topUsedPercent > prev.topUsedPercent;
	return secMoved || topMoved;
}

function computeCurrentSessionPace(
	samples: readonly PersistedQuotaSamplePoint[],
	currentSecondaryResetsAt: number | null,
	currentTopResetsAt: number | null,
): {
	sessionTopPercentPerHour: number | null;
	sessionSecondaryPercentPerHour: number | null;
	confidence: SubscriptionQuotaPaceConfidence;
} {
	const ordered = [...samples].sort((a, b) => a.sampledAtEpochMs - b.sampledAtEpochMs);
	const latest = ordered[ordered.length - 1];
	if (!latest) {
		return {
			sessionTopPercentPerHour: null,
			sessionSecondaryPercentPerHour: null,
			confidence: "insufficient_window",
		};
	}

	// 1. 回溯到同一重置周期内、不含 >30m 连续空闲断层的候选区间起点。
	let contiguousStartIndex = ordered.length - 1;
	let idleRunDurationMs = 0;
	for (let i = ordered.length - 1; i > 0; i -= 1) {
		const prev = ordered[i - 1];
		const curr = ordered[i];
		if (!prev || !curr) {
			break;
		}
		const stepMs = curr.sampledAtEpochMs - prev.sampledAtEpochMs;
		if (stepMs > IDLE_GAP_SPLIT_MS) {
			break;
		}
		if (
			currentSecondaryResetsAt !== null &&
			!isSameResetCycle(prev.secondaryResetsAtEpochMs, currentSecondaryResetsAt)
		) {
			break;
		}
		if (currentTopResetsAt !== null && !isSameResetCycle(prev.topResetsAtEpochMs, currentTopResetsAt)) {
			break;
		}
		// F18：连续无任何消耗变化超过 30m 也视作空闲断层，不把空闲轮询时间摊薄进当前活跃会话速率。
		if (!hasPositiveConsumptionBetween(prev, curr)) {
			idleRunDurationMs += stepMs;
			if (idleRunDurationMs > IDLE_GAP_SPLIT_MS) {
				break;
			}
		} else {
			idleRunDurationMs = 0;
		}
		contiguousStartIndex = i - 1;
	}

	// 2. F18：跳过候选区间前导的纯零增量空闲样本，从真正首次开始消耗的前一个基线样本起算。
	let activeStartIndex = contiguousStartIndex;
	while (activeStartIndex < ordered.length - 1) {
		const curr = ordered[activeStartIndex];
		const next = ordered[activeStartIndex + 1];
		if (!curr || !next || hasPositiveConsumptionBetween(curr, next)) {
			break;
		}
		activeStartIndex += 1;
	}

	const startSample = ordered[activeStartIndex];
	if (!startSample || activeStartIndex >= ordered.length - 1) {
		// 区间内全程无增量：速率为 0，若有效观察 >=10m 则置信度正常。
		const fallbackStart = ordered[contiguousStartIndex];
		if (!fallbackStart || contiguousStartIndex >= ordered.length - 1) {
			return {
				sessionTopPercentPerHour: null,
				sessionSecondaryPercentPerHour: null,
				confidence: "insufficient_window",
			};
		}
		const elapsedMs = latest.sampledAtEpochMs - fallbackStart.sampledAtEpochMs;
		return {
			sessionTopPercentPerHour: latest.topUsedPercent !== null ? 0 : null,
			sessionSecondaryPercentPerHour: latest.secondaryUsedPercent !== null ? 0 : null,
			confidence: elapsedMs < MIN_SESSION_OBSERVATION_MS ? "low" : "normal",
		};
	}

	const elapsedMs = latest.sampledAtEpochMs - startSample.sampledAtEpochMs;
	if (elapsedMs <= 0) {
		return {
			sessionTopPercentPerHour: null,
			sessionSecondaryPercentPerHour: null,
			confidence: "insufficient_window",
		};
	}

	const confidence: SubscriptionQuotaPaceConfidence = elapsedMs < MIN_SESSION_OBSERVATION_MS ? "low" : "normal";
	const guardedDurationMs = Math.max(elapsedMs, MIN_SESSION_OBSERVATION_MS);

	const secDelta =
		latest.secondaryUsedPercent !== null && startSample.secondaryUsedPercent !== null
			? Math.max(0, latest.secondaryUsedPercent - startSample.secondaryUsedPercent)
			: null;
	const topDelta =
		latest.topUsedPercent !== null && startSample.topUsedPercent !== null
			? Math.max(0, latest.topUsedPercent - startSample.topUsedPercent)
			: null;

	return {
		sessionSecondaryPercentPerHour: secDelta !== null ? (secDelta / guardedDurationMs) * HOUR_MS : null,
		sessionTopPercentPerHour: topDelta !== null ? (topDelta / guardedDurationMs) * HOUR_MS : null,
		confidence,
	};
}

export function evaluateResetCreditUrgencyTier(
	remainingMs: number | null,
	settings: SubscriptionQuotaObserverSettings,
): SubscriptionQuotaResetCreditUrgencyTier {
	if (remainingMs === null || remainingMs <= 0) {
		return "normal";
	}
	if (remainingMs <= settings.resetCreditCriticalHours * HOUR_MS) {
		return "critical_1h";
	}
	if (remainingMs <= settings.resetCreditUrgentHours * HOUR_MS) {
		return "urgent_6h";
	}
	if (remainingMs <= settings.resetCreditWarnHours * HOUR_MS) {
		return "warn_24h";
	}
	return "normal";
}

function enrichResetCredits(
	credits: readonly SubscriptionQuotaResetCreditItem[],
	nowEpochMs: number,
	settings: SubscriptionQuotaObserverSettings,
): SubscriptionQuotaResetCreditItem[] {
	return credits.map((credit) => {
		const isAvailable = credit.status.toLowerCase() === "available";
		const remainingMs = isAvailable && credit.expiresAtEpochMs !== null ? credit.expiresAtEpochMs - nowEpochMs : null;
		const urgencyTier =
			isAvailable && remainingMs !== null && remainingMs > 0
				? evaluateResetCreditUrgencyTier(remainingMs, settings)
				: "normal";
		return {
			...credit,
			remainingMs,
			urgencyTier,
			redeemableByHumanOnly: true,
		};
	});
}

function computePairSlackRatio(input: {
	upper: SubscriptionQuotaWindowSnapshot;
	lower: SubscriptionQuotaWindowSnapshot;
	alpha: number;
	nowEpochMs: number;
}): { slackRatioRho: number; remainingSecondaryCombinedTopShare: number; remainingTopShare: number } | null {
	const remainingTopShare = clamp(input.upper.remainingPercent / 100, 0, 1);
	if (input.upper.resetsAtEpochMs === null || input.lower.windowMinutes <= 0) {
		return null;
	}
	// F19：已过期的上层窗口不参与计算，防止 tauTop=0 导出 rho=0 误报 urgent。
	if (input.upper.resetsAtEpochMs <= input.nowEpochMs) {
		return null;
	}
	const tauTopMs = input.upper.resetsAtEpochMs - input.nowEpochMs;
	const lowerDurationMs = input.lower.windowMinutes * 60_000;
	const tauLowerMs =
		input.lower.resetsAtEpochMs !== null
			? clamp(input.lower.resetsAtEpochMs - input.nowEpochMs, 0, lowerDurationMs)
			: lowerDurationMs;

	const currentScale = tauLowerMs > 0 ? Math.min(1, tauTopMs / tauLowerMs) : 0;
	const remainingLowerShare = clamp(input.lower.remainingPercent / 100, 0, 1);
	const currentLowerCapacity = currentScale * remainingLowerShare * input.alpha;
	const futureWindowCount = Math.max(0, tauTopMs - tauLowerMs) / lowerDurationMs;
	const remainingSecondaryCombinedTopShare = currentLowerCapacity + futureWindowCount * input.alpha;
	const slackRatioRho = remainingSecondaryCombinedTopShare / Math.max(remainingTopShare, EPSILON);

	return {
		slackRatioRho,
		remainingSecondaryCombinedTopShare,
		remainingTopShare,
	};
}

function computeHysteresisNextState(input: {
	previous: PersistedPoolHysteresisState;
	desiredState: SubscriptionQuotaVisibilityState;
	instantBypass: boolean;
	isDistinctNewSample: boolean;
	sampledAtEpochMs: number;
	nowEpochMs: number;
	activationHoldMs: number;
	deactivationHoldMs: number;
}): PersistedPoolHysteresisState {
	const {
		previous,
		desiredState,
		instantBypass,
		isDistinctNewSample,
		sampledAtEpochMs,
		nowEpochMs,
		activationHoldMs,
		deactivationHoldMs,
	} = input;

	const baseFields = {
		lastEvaluatedAtEpochMs: nowEpochMs,
		lastEvaluatedSampledAtEpochMs: isDistinctNewSample ? sampledAtEpochMs : previous.lastEvaluatedSampledAtEpochMs,
		notifiedResetCreditTierByKey: previous.notifiedResetCreditTierByKey,
	};

	if (desiredState === "unavailable") {
		return {
			...baseFields,
			currentState: "unavailable",
			pendingTransitionTarget: null,
			pendingTransitionSinceEpochMs: null,
			pendingTransitionSampleCount: 0,
		};
	}

	if (instantBypass) {
		return {
			...baseFields,
			currentState: desiredState,
			pendingTransitionTarget: null,
			pendingTransitionSinceEpochMs: null,
			pendingTransitionSampleCount: 0,
		};
	}

	if (previous.currentState === desiredState) {
		return {
			...baseFields,
			currentState: desiredState,
			pendingTransitionTarget: null,
			pendingTransitionSinceEpochMs: null,
			pendingTransitionSampleCount: 0,
		};
	}

	const isEscalating =
		VISIBILITY_STATE_SEVERITY_ORDER[desiredState] > VISIBILITY_STATE_SEVERITY_ORDER[previous.currentState];
	const requiredHoldMs = isEscalating ? activationHoldMs : deactivationHoldMs;
	const requiredSamplesForEscalation = 2;

	if (previous.pendingTransitionTarget === desiredState && previous.pendingTransitionSinceEpochMs !== null) {
		const elapsedMs = nowEpochMs - previous.pendingTransitionSinceEpochMs;
		// F14：同一 sampledAtEpochMs 重复评估绝不递增确认样本计数！
		const nextSampleCount = isDistinctNewSample
			? previous.pendingTransitionSampleCount + 1
			: previous.pendingTransitionSampleCount;
		const holdSatisfied =
			elapsedMs >= requiredHoldMs || (isEscalating && nextSampleCount >= requiredSamplesForEscalation);
		if (holdSatisfied) {
			return {
				...baseFields,
				currentState: desiredState,
				pendingTransitionTarget: null,
				pendingTransitionSinceEpochMs: null,
				pendingTransitionSampleCount: 0,
			};
		}
		return {
			...baseFields,
			currentState: previous.currentState,
			pendingTransitionTarget: desiredState,
			pendingTransitionSinceEpochMs: previous.pendingTransitionSinceEpochMs,
			pendingTransitionSampleCount: nextSampleCount,
		};
	}

	if (requiredHoldMs <= 0) {
		return {
			...baseFields,
			currentState: desiredState,
			pendingTransitionTarget: null,
			pendingTransitionSinceEpochMs: null,
			pendingTransitionSampleCount: 0,
		};
	}

	return {
		...baseFields,
		currentState: previous.currentState,
		pendingTransitionTarget: desiredState,
		pendingTransitionSinceEpochMs: nowEpochMs,
		pendingTransitionSampleCount: 1,
	};
}

export interface EvaluatePoolProjectionInput {
	providerId: SubscriptionQuotaProviderId;
	rawPool: SubscriptionQuotaRawPoolObservation;
	sampledAtEpochMs: number;
	sourceKind: SubscriptionQuotaSourceKind;
	samplingInstanceId: string;
	previousTrackerState: PersistedQuotaPoolTrackerState | null;
	settings: SubscriptionQuotaObserverSettings;
	nowEpochMs: number;
	projectionMode: "gated" | "diagnostics_raw";
	/**
	 * F14：true 时为纯只读查询（如 getGatedForecast / getDiagnosticsSnapshot），严格沿用已持久化的
	 * `hysteresis.currentState` 渲染投影，绝不二次推进滞回状态机。
	 */
	readOnlyProjection?: boolean;
}

export interface ResetCreditTierCrossing {
	credit: SubscriptionQuotaResetCreditItem;
	previousTier: SubscriptionQuotaResetCreditUrgencyTier;
	currentTier: SubscriptionQuotaResetCreditUrgencyTier;
}

export interface EvaluatePoolProjectionOutput {
	projection: SubscriptionQuotaPoolProjection;
	nextTrackerState: PersistedQuotaPoolTrackerState;
	previousVisibilityState: SubscriptionQuotaVisibilityState;
	resetCreditTierCrossings: ResetCreditTierCrossing[];
}

function buildResetCreditTrackingKey(credit: SubscriptionQuotaResetCreditItem): string {
	return `${credit.creditId}:${credit.expiresAtEpochMs ?? 0}`;
}

export function evaluateSubscriptionQuotaPoolProjection(
	input: EvaluatePoolProjectionInput,
): EvaluatePoolProjectionOutput {
	const {
		providerId,
		rawPool,
		sampledAtEpochMs,
		sourceKind,
		samplingInstanceId,
		settings,
		nowEpochMs,
		projectionMode,
		readOnlyProjection = false,
	} = input;
	const previousTracker = input.previousTrackerState ?? createInitialPoolTrackerState(nowEpochMs);
	const previousVisibilityState = previousTracker.hysteresis.currentState;
	// R9：优先使用池级采样时间，确保局部被动摄取（如 Claude statusline）不会重置其他未刷新池（如 fable）的陈旧度。
	const effectiveSampledAtEpochMs = rawPool.sampledAtEpochMs ?? sampledAtEpochMs;
	const stalenessMs = Math.max(0, nowEpochMs - effectiveSampledAtEpochMs);
	const isStale = stalenessMs > STALE_WARNING_MS;
	const isStaleUnknown = stalenessMs > STALE_UNKNOWN_CUTOFF_MS;
	const isTopWindowExpired =
		rawPool.topWindow?.resetsAtEpochMs != null && rawPool.topWindow.resetsAtEpochMs <= nowEpochMs;

	// F08：超过 2 小时的陈旧快照一律降级为 unavailable，严禁再用过期快照触发 ResetCredit 旁路或通知。
	const resetCredits = isStaleUnknown ? [] : enrichResetCredits(rawPool.resetCredits, nowEpochMs, settings);
	const hasResetCreditWarn =
		settings.resetCreditBypassEnabled && resetCredits.some((credit) => credit.urgencyTier === "warn_24h");
	const hasResetCreditUrgent =
		settings.resetCreditBypassEnabled &&
		resetCredits.some((credit) => credit.urgencyTier === "urgent_6h" || credit.urgencyTier === "critical_1h");

	const kOn = clamp(settings.providerKOnOverrides[providerId] ?? settings.defaultKOn, 1.5, 2.0);
	const kOff = kOn + settings.hysteresisDelta;

	// F08 + F19：无权威数据、超过 2 小时过期，或顶层重置时间已过去且无独立 ResetCredit 旁路 -> unavailable。
	if (
		rawPool.status !== "ok" ||
		isStaleUnknown ||
		((!rawPool.topWindow || isTopWindowExpired) && !hasResetCreditWarn && !hasResetCreditUrgent)
	) {
		const unavailableReason = isStaleUnknown
			? "订阅配额观测已过期超过 2 小时，等待刷新。"
			: isTopWindowExpired
				? "顶层配额窗口重置时间已过，等待新周期权威采样。"
				: (rawPool.error ?? "尚未采集到权威订阅配额数据。");
		const nextHysteresis = readOnlyProjection
			? previousTracker.hysteresis
			: computeHysteresisNextState({
					previous: previousTracker.hysteresis,
					desiredState: "unavailable",
					instantBypass: true,
					isDistinctNewSample: false,
					sampledAtEpochMs: effectiveSampledAtEpochMs,
					nowEpochMs,
					activationHoldMs: settings.activationHoldMs,
					deactivationHoldMs: settings.deactivationHoldMs,
				});
		return {
			previousVisibilityState,
			resetCreditTierCrossings: [],
			nextTrackerState: { ...previousTracker, hysteresis: nextHysteresis },
			projection: {
				poolId: rawPool.poolId,
				poolLabel: rawPool.poolLabel,
				visibilityState: "unavailable",
				unavailableReason,
				failureKind: rawPool.failureKind ?? "usage_unavailable",
			},
		};
	}

	const isDistinctNewSample =
		previousTracker.hysteresis.lastEvaluatedSampledAtEpochMs === null ||
		effectiveSampledAtEpochMs > previousTracker.hysteresis.lastEvaluatedSampledAtEpochMs;

	const nextSample: PersistedQuotaSamplePoint = {
		sampledAtEpochMs: effectiveSampledAtEpochMs,
		topUsedPercent: rawPool.topWindow?.usedPercent ?? null,
		topResetsAtEpochMs: rawPool.topWindow?.resetsAtEpochMs ?? null,
		secondaryUsedPercent: rawPool.secondaryWindow?.usedPercent ?? null,
		secondaryResetsAtEpochMs: rawPool.secondaryWindow?.resetsAtEpochMs ?? null,
	};
	const existingSamples = previousTracker.samples;
	const lastExistingSample = existingSamples[existingSamples.length - 1];
	const mergedSamples = readOnlyProjection
		? existingSamples
		: lastExistingSample && lastExistingSample.sampledAtEpochMs === nextSample.sampledAtEpochMs
			? [...existingSamples.slice(0, -1), nextSample]
			: prunePoolSamples([...existingSamples, nextSample], nowEpochMs);

	// 1. F17：在线 EWMA 耦合系数标定——不足 3 个有效观测段时，对外计算严格使用先验（prior_uncalibrated）！
	const nextAlphaCalibration = readOnlyProjection
		? previousTracker.alphaCalibration
		: updateAlphaCalibration(providerId, previousTracker.alphaCalibration, {
				sampledAtEpochMs: effectiveSampledAtEpochMs,
				topWindow: rawPool.topWindow,
				secondaryWindow: rawPool.secondaryWindow,
			});
	const alphaSampleCount = nextAlphaCalibration?.sampleCount ?? 0;
	const isAlphaCalibrated = alphaSampleCount >= ALPHA_CALIBRATED_MIN_SAMPLES;
	const effectiveAlphaSec =
		isAlphaCalibrated && nextAlphaCalibration
			? nextAlphaCalibration.alphaSec
			: DEFAULT_PROVIDER_ALPHA_PRIORS[providerId];

	// 2. 双口径消耗速率与窗口结束预期。
	const sessionPace = computeCurrentSessionPace(
		mergedSamples,
		rawPool.secondaryWindow?.resetsAtEpochMs ?? null,
		rawPool.topWindow?.resetsAtEpochMs ?? null,
	);
	const recent = recentShortPace(mergedSamples, nowEpochMs, rawPool.secondaryWindow?.resetsAtEpochMs ?? null);
	const rollingShortSec = recent?.percentPerHour ?? null;
	const rollingLongTop = computeRollingPercentPerHour(
		mergedSamples,
		(sample) => ({ usedPercent: sample.topUsedPercent, resetsAtEpochMs: sample.topResetsAtEpochMs }),
		ROLLING_LONG_WINDOW_MS,
		nowEpochMs,
	);

	const tauSecHours =
		rawPool.secondaryWindow?.resetsAtEpochMs != null
			? Math.max(0, rawPool.secondaryWindow.resetsAtEpochMs - nowEpochMs) / HOUR_MS
			: null;
	const tauTopHours =
		rawPool.topWindow?.resetsAtEpochMs != null
			? Math.max(0, rawPool.topWindow.resetsAtEpochMs - nowEpochMs) / HOUR_MS
			: null;

	const expectedSecondaryBySession =
		rawPool.secondaryWindow && sessionPace.sessionSecondaryPercentPerHour !== null && tauSecHours !== null
			? clamp(rawPool.secondaryWindow.usedPercent + sessionPace.sessionSecondaryPercentPerHour * tauSecHours, 0, 100)
			: null;
	const expectedSecondaryByRolling = recent?.expectedUsedPercent ?? null;
	const expectedTopByRolling =
		rawPool.topWindow && rollingLongTop !== null && tauTopHours !== null
			? clamp(rawPool.topWindow.usedPercent + rollingLongTop * tauTopHours, 0, 100)
			: null;
	const expectedTopUnburnedWaste = expectedTopByRolling !== null ? clamp(100 - expectedTopByRolling, 0, 100) : null;

	const estimatedMsToSecCapBySession =
		rawPool.secondaryWindow &&
		sessionPace.sessionSecondaryPercentPerHour !== null &&
		sessionPace.sessionSecondaryPercentPerHour > EPSILON
			? (rawPool.secondaryWindow.remainingPercent / sessionPace.sessionSecondaryPercentPerHour) * HOUR_MS
			: null;
	const estimatedMsToSecCapByRolling =
		rawPool.secondaryWindow && rollingShortSec !== null && rollingShortSec > EPSILON
			? (rawPool.secondaryWindow.remainingPercent / rollingShortSec) * HOUR_MS
			: null;

	// 3. F20：抗噪条件显现门槛计算（完整支持双层及三层嵌套：top<->sec、top<->intermediate、intermediate<->sec）。
	let slackRatioRho: number | null = null;
	let remainingSecondaryCombinedTopShare: number | null = null;
	let remainingTopShare: number | null =
		rawPool.topWindow !== null ? clamp(rawPool.topWindow.remainingPercent / 100, 0, 1) : null;
	let calibrationStatus: SubscriptionQuotaCalibrationStatus = "unavailable";
	const triggerReasons: SubscriptionQuotaTriggerReason[] = [];

	if (rawPool.topWindow && !isTopWindowExpired && rawPool.secondaryWindow) {
		calibrationStatus = isAlphaCalibrated ? "calibrated" : "prior_uncalibrated";
		const primaryPair = computePairSlackRatio({
			upper: rawPool.topWindow,
			lower: rawPool.secondaryWindow,
			alpha: effectiveAlphaSec,
			nowEpochMs,
		});
		if (primaryPair) {
			slackRatioRho = primaryPair.slackRatioRho;
			remainingSecondaryCombinedTopShare = primaryPair.remainingSecondaryCombinedTopShare;
			remainingTopShare = primaryPair.remainingTopShare;
		}
		for (const intermediate of rawPool.intermediateWindows) {
			if (intermediate.windowMinutes <= rawPool.secondaryWindow.windowMinutes) {
				continue;
			}
			const upperToInterAlpha =
				rawPool.topWindow.windowMinutes > 0
					? clamp(intermediate.windowMinutes / rawPool.topWindow.windowMinutes, 0.05, 1)
					: 0.25;
			const upperInterPair = computePairSlackRatio({
				upper: rawPool.topWindow,
				lower: intermediate,
				alpha: upperToInterAlpha,
				nowEpochMs,
			});
			if (upperInterPair && (slackRatioRho === null || upperInterPair.slackRatioRho < slackRatioRho)) {
				slackRatioRho = upperInterPair.slackRatioRho;
				remainingSecondaryCombinedTopShare = upperInterPair.remainingSecondaryCombinedTopShare;
				remainingTopShare = upperInterPair.remainingTopShare;
			}
			// F20 + R12：补齐中间层与次级窗口的相邻约束对；但绝不覆盖顶层真实剩余占比 remainingTopShare，
			// 确保顶层（月限/周限）剩余低于 minRemainingTopRatio（默认 5%）时仍严格抑制常规提醒！
			const interToSecAlpha = clamp(effectiveAlphaSec / upperToInterAlpha, 0.02, 1.0);
			const interSecPair = computePairSlackRatio({
				upper: intermediate,
				lower: rawPool.secondaryWindow,
				alpha: interToSecAlpha,
				nowEpochMs,
			});
			if (
				interSecPair &&
				interSecPair.remainingTopShare >= settings.minRemainingTopRatio &&
				(slackRatioRho === null || interSecPair.slackRatioRho < slackRatioRho)
			) {
				slackRatioRho = interSecPair.slackRatioRho;
				remainingSecondaryCombinedTopShare = interSecPair.remainingSecondaryCombinedTopShare;
			}
		}
	} else if (rawPool.topWindow && !isTopWindowExpired && !rawPool.secondaryWindow) {
		calibrationStatus = "single_window_fallback";
	}

	// 4. 结合滞回状态决定当前目标可见态。
	const prevState = previousTracker.hysteresis.currentState;
	const wasSurfaced = isVisibilityStateSurfaced(prevState);
	let desiredState: SubscriptionQuotaVisibilityState = "suppressed";
	let instantBypass = false;

	if (slackRatioRho !== null && remainingTopShare !== null && remainingTopShare >= settings.minRemainingTopRatio) {
		const meetsMainGate = wasSurfaced ? slackRatioRho < kOff : slackRatioRho <= kOn;
		if (meetsMainGate) {
			triggerReasons.push("top_slower_than_secondary_cap");
			const meetsUrgent =
				prevState === "urgent"
					? slackRatioRho < URGENT_HYSTERESIS_EXIT_RATIO
					: slackRatioRho <= settings.urgentSlackRatioThreshold;
			desiredState = meetsUrgent ? "urgent" : "surfaced";
		}
	} else if (
		calibrationStatus === "single_window_fallback" &&
		settings.singleWindowFallbackEnabled &&
		rawPool.topWindow &&
		tauTopHours !== null &&
		tauTopHours <= SINGLE_WINDOW_FALLBACK_HORIZON_HOURS &&
		remainingTopShare !== null &&
		remainingTopShare >= settings.minRemainingTopRatio &&
		(expectedTopUnburnedWaste === null
			? rawPool.topWindow.remainingPercent >= SINGLE_WINDOW_FALLBACK_MIN_WASTE_PERCENT
			: expectedTopUnburnedWaste >= SINGLE_WINDOW_FALLBACK_MIN_WASTE_PERCENT)
	) {
		triggerReasons.push("single_window_fallback");
		desiredState = "surfaced";
	}

	if (hasResetCreditUrgent) {
		triggerReasons.push("reset_credit_expiring");
		desiredState = "urgent_reset_credit";
		instantBypass = true;
	} else if (hasResetCreditWarn) {
		triggerReasons.push("reset_credit_expiring");
		desiredState = pickHigherSeverityVisibilityState(desiredState, "surfaced");
		instantBypass = true;
	}

	// F10 + R13：仅当 resetCreditBypassEnabled 开启时追踪逐券紧急档位跃迁并产出独立通知；
	// 关闭旁路期间保留历史 notifiedResetCreditTierByKey 不变，既不发紧急券通知，也不提前吃掉重开后的提醒。
	const prevNotifiedTiers = previousTracker.hysteresis.notifiedResetCreditTierByKey ?? {};
	const nextNotifiedTiers: Record<string, SubscriptionQuotaResetCreditUrgencyTier> = settings.resetCreditBypassEnabled
		? {}
		: { ...prevNotifiedTiers };
	const resetCreditTierCrossings: ResetCreditTierCrossing[] = [];
	if (settings.resetCreditBypassEnabled) {
		for (const credit of resetCredits) {
			if (credit.status.toLowerCase() !== "available" || credit.urgencyTier === "normal") {
				continue;
			}
			const key = buildResetCreditTrackingKey(credit);
			const prevTier = prevNotifiedTiers[key] ?? "normal";
			nextNotifiedTiers[key] =
				RESET_CREDIT_URGENCY_ORDER[credit.urgencyTier] >= RESET_CREDIT_URGENCY_ORDER[prevTier]
					? credit.urgencyTier
					: prevTier;
			if (RESET_CREDIT_URGENCY_ORDER[credit.urgencyTier] > RESET_CREDIT_URGENCY_ORDER[prevTier]) {
				resetCreditTierCrossings.push({
					credit,
					previousTier: prevTier,
					currentTier: credit.urgencyTier,
				});
			}
		}
	}

	const nextHysteresis = readOnlyProjection
		? previousTracker.hysteresis
		: {
				...computeHysteresisNextState({
					previous: previousTracker.hysteresis,
					desiredState,
					instantBypass,
					isDistinctNewSample,
					sampledAtEpochMs: effectiveSampledAtEpochMs,
					nowEpochMs,
					activationHoldMs: settings.activationHoldMs,
					deactivationHoldMs: settings.deactivationHoldMs,
				}),
				notifiedResetCreditTierByKey: nextNotifiedTiers,
			};

	const effectiveState = nextHysteresis.currentState;
	const detail: SubscriptionQuotaPoolDetail = {
		gating: {
			slackRatioRho,
			remainingSecondaryCombinedTopShare,
			remainingTopShare,
			kOn,
			kOff,
			minRemainingTopRatio: settings.minRemainingTopRatio,
			alphaSec: rawPool.secondaryWindow ? effectiveAlphaSec : null,
			alphaSampleCount,
			calibrationStatus,
			triggerReasons,
		},
		topWindow: rawPool.topWindow,
		secondaryWindow: rawPool.secondaryWindow,
		intermediateWindows: rawPool.intermediateWindows,
		paces: {
			currentSessionTopPercentPerHour: sessionPace.sessionTopPercentPerHour,
			currentSessionSecondaryPercentPerHour: sessionPace.sessionSecondaryPercentPerHour,
			sessionPaceConfidence: sessionPace.confidence,
			rollingShortSecondaryPercentPerHour: rollingShortSec,
			rollingLongTopPercentPerHour: rollingLongTop,
		},
		forecasts: {
			expectedSecondaryUsagePercentAtReset: {
				bySessionPace: expectedSecondaryBySession,
				byRollingPace: expectedSecondaryByRolling,
			},
			expectedTopUsagePercentAtResetByRollingPace: expectedTopByRolling,
			expectedTopUnburnedWastePercentAtReset: expectedTopUnburnedWaste,
			estimatedMsToSecondaryCapBySessionPace: estimatedMsToSecCapBySession,
			estimatedMsToSecondaryCapByRollingPace: estimatedMsToSecCapByRolling,
		},
		resetCredits,
		overflowBalance: rawPool.overflowBalance,
		provenance: {
			sampledAtEpochMs: effectiveSampledAtEpochMs,
			stalenessMs,
			isStale,
			sourceKind,
			samplingInstanceId,
		},
	};

	const includeDetail = projectionMode === "diagnostics_raw" || isVisibilityStateSurfaced(effectiveState);

	return {
		previousVisibilityState,
		resetCreditTierCrossings: readOnlyProjection ? [] : resetCreditTierCrossings,
		nextTrackerState: {
			samples: mergedSamples,
			alphaCalibration: nextAlphaCalibration,
			hysteresis: nextHysteresis,
		},
		projection: {
			poolId: rawPool.poolId,
			poolLabel: rawPool.poolLabel,
			visibilityState: effectiveState,
			...(includeDetail ? { detail } : {}),
			...(effectiveState === "unavailable"
				? {
						unavailableReason: rawPool.error ?? "订阅配额暂不可用。",
						failureKind: rawPool.failureKind ?? "usage_unavailable",
					}
				: {}),
		},
	};
}
