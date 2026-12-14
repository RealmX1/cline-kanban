import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
	KANBAN_QUOTA_CONTROL_PLANE_ROOT_ENV_NAME,
	KANBAN_QUOTA_CONTROL_PLANE_ROOT_FOR_TESTS_ENV_NAME,
} from "../core/quota-blind-environment-scrubbing";
import { getKanbanRuntimePort } from "../core/runtime-endpoint";
import {
	type SubscriptionQuotaNotificationChannelInput,
	type SubscriptionQuotaNotificationChannelRedacted,
	type SubscriptionQuotaObserverSettings,
	type SubscriptionQuotaPoolDetail,
	type SubscriptionQuotaProviderId,
	type SubscriptionQuotaRawAccountObservation,
	type SubscriptionQuotaResetCreditUrgencyTier,
	type SubscriptionQuotaVisibilityState,
	subscriptionQuotaNotificationChannelInputSchema,
	subscriptionQuotaObserverSettingsSchema,
} from "../core/subscription-quota-contract";

// L1 隔离存储根：与 ~/.cline/kanban/ 物理分离，目录 0700、文件 0600。
export function resolveSubscriptionQuotaControlPlaneRootPath(): string {
	const testOverride = process.env[KANBAN_QUOTA_CONTROL_PLANE_ROOT_FOR_TESTS_ENV_NAME]?.trim();
	if (testOverride) {
		return testOverride;
	}
	const explicitOverride = process.env[KANBAN_QUOTA_CONTROL_PLANE_ROOT_ENV_NAME]?.trim();
	if (explicitOverride) {
		return explicitOverride;
	}
	return join(homedir(), ".cline", "kanban-quota-control-plane");
}

export function ensureRestrictedDirectory(dirPath: string): void {
	mkdirSync(dirPath, { recursive: true, mode: 0o700 });
	try {
		chmodSync(dirPath, 0o700);
	} catch {
		// 某些文件系统（如只读/虚拟挂载）不支持 chmod 时保持安全创建。
	}
}

export function writeRestrictedFileAtomically(filePath: string, content: string): void {
	const dir = dirname(filePath);
	ensureRestrictedDirectory(dir);
	const tempPath = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
	try {
		writeFileSync(tempPath, content, { encoding: "utf8", mode: 0o600 });
		try {
			chmodSync(tempPath, 0o600);
		} catch {
			// ignore on filesystems without POSIX chmod
		}
		renameSync(tempPath, filePath);
	} catch (error) {
		try {
			if (existsSync(tempPath)) {
				unlinkSync(tempPath);
			}
		} catch {
			// best-effort temp cleanup
		}
		throw error;
	}
}

export function computeSubscriptionAccountFingerprint(
	providerId: SubscriptionQuotaProviderId,
	canonicalAccountIdentifier: string,
): string {
	return createHash("sha256")
		.update(`${providerId}:${canonicalAccountIdentifier.trim().toLowerCase()}`)
		.digest("hex")
		.slice(0, 24);
}

export function redactWebhookUrl(webhookUrl: string): string {
	try {
		const parsed = new URL(webhookUrl);
		const segments = parsed.pathname.split("/").filter((segment) => segment.length > 0);
		if (segments.length <= 1) {
			return `${parsed.origin}/***`;
		}
		return `${parsed.origin}/${segments[0]}/***`;
	} catch {
		return "***";
	}
}

export interface PersistedQuotaSamplePoint {
	sampledAtEpochMs: number;
	topUsedPercent: number | null;
	topResetsAtEpochMs: number | null;
	secondaryUsedPercent: number | null;
	secondaryResetsAtEpochMs: number | null;
}

export interface PersistedAlphaCalibrationState {
	alphaSec: number;
	sampleCount: number;
	lastTopUsedPercent: number | null;
	lastTopResetsAtEpochMs: number | null;
	lastSecondaryUsedPercent: number | null;
	lastSecondaryResetsAtEpochMs: number | null;
	updatedAtEpochMs: number;
}

export interface PersistedPoolHysteresisState {
	currentState: SubscriptionQuotaVisibilityState;
	pendingTransitionTarget: SubscriptionQuotaVisibilityState | null;
	pendingTransitionSinceEpochMs: number | null;
	pendingTransitionSampleCount: number;
	lastEvaluatedAtEpochMs: number;
	// F14：记录上次驱动滞回计数的样本时间戳，避免同一采样重复评估突破 2 次确认门槛。
	lastEvaluatedSampledAtEpochMs: number | null;
	// F10：逐券记录已触发过的最高 ResetCredit 紧急档位（warn_24h -> urgent_6h -> critical_1h），避免 1h 档漏发。
	notifiedResetCreditTierByKey: Record<string, SubscriptionQuotaResetCreditUrgencyTier>;
}

export interface PersistedQuotaPoolTrackerState {
	samples: PersistedQuotaSamplePoint[];
	alphaCalibration: PersistedAlphaCalibrationState | null;
	hysteresis: PersistedPoolHysteresisState;
}

export interface PersistedNotificationChannelRecord {
	id: string;
	name: string;
	kind: SubscriptionQuotaNotificationChannelInput["kind"];
	enabled: boolean;
	webhookUrl: string;
	cooldownMs: number;
	lastDeliveredAtEpochMs: number | null;
	lastError: string | null;
}

export interface PersistedPendingQuotaNotificationEvent {
	idempotencyKey: string;
	occurredAtEpochMs: number;
	enqueuedAtEpochMs: number;
	attemptCount: number;
	providerId: SubscriptionQuotaProviderId;
	accountFingerprint: string;
	poolId: string;
	poolLabel: string;
	previousState: SubscriptionQuotaVisibilityState;
	currentState: SubscriptionQuotaVisibilityState;
	detail: SubscriptionQuotaPoolDetail;
	instanceDisplayName: string;
	isUrgentCreditOverride: boolean;
	// R4：记录触发本次事件的具体 ResetCredit ID，避免多张券同时临期时通知文案指向错误条目。
	focusResetCreditId?: string;
}

export interface PersistedQuotaControlPlaneState {
	schemaVersion: 1;
	observationsByAccountKey: Record<string, SubscriptionQuotaRawAccountObservation>;
	poolTrackersByPoolKey: Record<string, PersistedQuotaPoolTrackerState>;
	deliveredNotificationIdempotencyKeys: Record<string, number>;
	// F11：按 (channelId, providerId, accountFingerprint, poolId) 细粒度计冷却，互不压制。
	lastDeliveredAtByChannelScopeKey: Record<string, number>;
	// F11：持久化待发重试队列（HTTP 失败或冷却跳过时保留，冷却到期/下次周期自动补发）。
	pendingNotificationOutbox: PersistedPendingQuotaNotificationEvent[];
}

const MAX_SAMPLES_PER_POOL = 720;
const MAX_DELIVERED_NOTIFICATION_KEYS = 500;
const DELIVERED_NOTIFICATION_KEY_TTL_MS = 14 * 24 * 60 * 60_000;
const MAX_PENDING_OUTBOX_EVENTS = 64;
const PENDING_OUTBOX_TTL_MS = 24 * 60 * 60_000;
const MAX_OUTBOX_ATTEMPTS = 8;

export function createEmptyPersistedQuotaControlPlaneState(): PersistedQuotaControlPlaneState {
	return {
		schemaVersion: 1,
		observationsByAccountKey: {},
		poolTrackersByPoolKey: {},
		deliveredNotificationIdempotencyKeys: {},
		lastDeliveredAtByChannelScopeKey: {},
		pendingNotificationOutbox: [],
	};
}

export function buildQuotaAccountKey(providerId: SubscriptionQuotaProviderId, accountFingerprint: string): string {
	return `${providerId}:${accountFingerprint}`;
}

export function buildQuotaPoolKey(
	providerId: SubscriptionQuotaProviderId,
	accountFingerprint: string,
	poolId: string,
): string {
	return `${providerId}:${accountFingerprint}:${poolId}`;
}

export function prunePoolSamples(
	samples: readonly PersistedQuotaSamplePoint[],
	nowEpochMs: number,
	maxRetentionMs = 72 * 60 * 60_000,
): PersistedQuotaSamplePoint[] {
	const cutoff = nowEpochMs - maxRetentionMs;
	const retained = samples.filter((sample) => sample.sampledAtEpochMs >= cutoff);
	if (retained.length <= MAX_SAMPLES_PER_POOL) {
		return retained;
	}
	return retained.slice(retained.length - MAX_SAMPLES_PER_POOL);
}

export function pruneDeliveredNotificationKeys(
	keys: Record<string, number>,
	nowEpochMs: number,
): Record<string, number> {
	const cutoff = nowEpochMs - DELIVERED_NOTIFICATION_KEY_TTL_MS;
	const entries = Object.entries(keys)
		.filter(([, ts]) => Number.isFinite(ts) && ts >= cutoff)
		.sort((a, b) => b[1] - a[1])
		.slice(0, MAX_DELIVERED_NOTIFICATION_KEYS);
	return Object.fromEntries(entries);
}

export function prunePendingOutboxEvents(
	events: readonly PersistedPendingQuotaNotificationEvent[],
	nowEpochMs: number,
): PersistedPendingQuotaNotificationEvent[] {
	const cutoff = nowEpochMs - PENDING_OUTBOX_TTL_MS;
	return events
		.filter((event) => event.enqueuedAtEpochMs >= cutoff && event.attemptCount < MAX_OUTBOX_ATTEMPTS)
		.slice(-MAX_PENDING_OUTBOX_EVENTS);
}

export class SubscriptionQuotaControlPlaneStorage {
	readonly rootDir: string;

	constructor(rootDir: string = resolveSubscriptionQuotaControlPlaneRootPath()) {
		this.rootDir = rootDir;
	}

	private settingsFilePath(): string {
		return join(this.rootDir, "settings.json");
	}

	private channelsFilePath(): string {
		return join(this.rootDir, "notification-channels.json");
	}

	private stateFilePath(): string {
		return join(this.rootDir, "state.json");
	}

	// F16：按运行端口隔离能力令牌文件，避免同用户并行运行的生产实例与 dev:full 实例相互覆盖/误删。
	observerTokenFilePath(port?: number): string {
		const effectivePort = port ?? getKanbanRuntimePort();
		return join(this.rootDir, `observer-capability-token-port-${effectivePort}`);
	}

	readSettings(): SubscriptionQuotaObserverSettings {
		const path = this.settingsFilePath();
		if (!existsSync(path)) {
			return subscriptionQuotaObserverSettingsSchema.parse({});
		}
		try {
			const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
			const parsed = subscriptionQuotaObserverSettingsSchema.safeParse(raw);
			return parsed.success ? parsed.data : subscriptionQuotaObserverSettingsSchema.parse({});
		} catch {
			return subscriptionQuotaObserverSettingsSchema.parse({});
		}
	}

	writeSettings(settings: SubscriptionQuotaObserverSettings): SubscriptionQuotaObserverSettings {
		const validated = subscriptionQuotaObserverSettingsSchema.parse(settings);
		writeRestrictedFileAtomically(this.settingsFilePath(), JSON.stringify(validated, null, 2));
		return validated;
	}

	readNotificationChannels(): PersistedNotificationChannelRecord[] {
		const path = this.channelsFilePath();
		if (!existsSync(path)) {
			return [];
		}
		try {
			const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
			if (!Array.isArray(raw)) {
				return [];
			}
			const records: PersistedNotificationChannelRecord[] = [];
			for (const entry of raw) {
				if (typeof entry !== "object" || entry === null) {
					continue;
				}
				const record = entry as Record<string, unknown>;
				const parsedInput = subscriptionQuotaNotificationChannelInputSchema.safeParse({
					id: record.id,
					name: record.name,
					kind: record.kind,
					enabled: record.enabled,
					webhookUrl: record.webhookUrl,
					cooldownMs: record.cooldownMs,
				});
				if (!parsedInput.success || !parsedInput.data.id) {
					continue;
				}
				records.push({
					id: parsedInput.data.id,
					name: parsedInput.data.name,
					kind: parsedInput.data.kind,
					enabled: parsedInput.data.enabled,
					webhookUrl: parsedInput.data.webhookUrl,
					cooldownMs: parsedInput.data.cooldownMs,
					lastDeliveredAtEpochMs:
						typeof record.lastDeliveredAtEpochMs === "number" && Number.isFinite(record.lastDeliveredAtEpochMs)
							? record.lastDeliveredAtEpochMs
							: null,
					lastError: typeof record.lastError === "string" ? record.lastError : null,
				});
			}
			return records;
		} catch {
			return [];
		}
	}

	writeNotificationChannels(channels: readonly PersistedNotificationChannelRecord[]): void {
		writeRestrictedFileAtomically(this.channelsFilePath(), JSON.stringify(channels, null, 2));
	}

	/**
	 * F15：重读最新磁盘通道列表，仅对仍然存在且 webhookUrl 未发生变更的通道做局部状态回写，
	 * 绝不复活请求期间被用户删除的通道，也不覆盖新修改的 URL 或启停开关。
	 */
	applyNotificationChannelDeliveryStatusPatches(
		patches: ReadonlyArray<{
			id: string;
			expectedWebhookUrl: string;
			lastDeliveredAtEpochMs?: number | null;
			lastError: string | null;
		}>,
	): void {
		if (patches.length === 0) {
			return;
		}
		const patchById = new Map(patches.map((patch) => [patch.id, patch]));
		const latest = this.readNotificationChannels();
		let modified = false;
		const merged = latest.map((channel) => {
			const patch = patchById.get(channel.id);
			if (!patch || channel.webhookUrl !== patch.expectedWebhookUrl) {
				return channel;
			}
			modified = true;
			return {
				...channel,
				lastDeliveredAtEpochMs:
					patch.lastDeliveredAtEpochMs !== undefined
						? patch.lastDeliveredAtEpochMs
						: channel.lastDeliveredAtEpochMs,
				lastError: patch.lastError,
			};
		});
		if (modified) {
			this.writeNotificationChannels(merged);
		}
	}

	listRedactedNotificationChannels(): SubscriptionQuotaNotificationChannelRedacted[] {
		return this.readNotificationChannels().map((channel) => ({
			id: channel.id,
			name: channel.name,
			kind: channel.kind,
			enabled: channel.enabled,
			redactedWebhookUrl: redactWebhookUrl(channel.webhookUrl),
			cooldownMs: channel.cooldownMs,
			lastDeliveredAtEpochMs: channel.lastDeliveredAtEpochMs,
			lastError: channel.lastError,
		}));
	}

	upsertNotificationChannel(
		input: SubscriptionQuotaNotificationChannelInput,
	): SubscriptionQuotaNotificationChannelRedacted {
		const validated = subscriptionQuotaNotificationChannelInputSchema.parse(input);
		const existing = this.readNotificationChannels();
		const id = validated.id?.trim() || `ch-${randomBytes(6).toString("hex")}`;
		const prev = existing.find((entry) => entry.id === id);
		const updatedRecord: PersistedNotificationChannelRecord = {
			id,
			name: validated.name,
			kind: validated.kind,
			enabled: validated.enabled,
			webhookUrl: validated.webhookUrl,
			cooldownMs: validated.cooldownMs,
			lastDeliveredAtEpochMs: prev?.lastDeliveredAtEpochMs ?? null,
			lastError: prev?.lastError ?? null,
		};
		const next = [...existing.filter((entry) => entry.id !== id), updatedRecord];
		this.writeNotificationChannels(next);
		return {
			id: updatedRecord.id,
			name: updatedRecord.name,
			kind: updatedRecord.kind,
			enabled: updatedRecord.enabled,
			redactedWebhookUrl: redactWebhookUrl(updatedRecord.webhookUrl),
			cooldownMs: updatedRecord.cooldownMs,
			lastDeliveredAtEpochMs: updatedRecord.lastDeliveredAtEpochMs,
			lastError: updatedRecord.lastError,
		};
	}

	deleteNotificationChannel(channelId: string): boolean {
		const existing = this.readNotificationChannels();
		const filtered = existing.filter((entry) => entry.id !== channelId);
		if (filtered.length === existing.length) {
			return false;
		}
		this.writeNotificationChannels(filtered);
		return true;
	}

	readState(): PersistedQuotaControlPlaneState {
		const path = this.stateFilePath();
		if (!existsSync(path)) {
			return createEmptyPersistedQuotaControlPlaneState();
		}
		try {
			const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
			if (typeof raw !== "object" || raw === null) {
				return createEmptyPersistedQuotaControlPlaneState();
			}
			const record = raw as Partial<PersistedQuotaControlPlaneState>;
			const normalizedTrackers: Record<string, PersistedQuotaPoolTrackerState> = {};
			if (record.poolTrackersByPoolKey && typeof record.poolTrackersByPoolKey === "object") {
				for (const [key, tracker] of Object.entries(record.poolTrackersByPoolKey)) {
					if (!tracker || typeof tracker !== "object") {
						continue;
					}
					normalizedTrackers[key] = {
						samples: Array.isArray(tracker.samples) ? tracker.samples : [],
						alphaCalibration: tracker.alphaCalibration ?? null,
						hysteresis: {
							currentState: tracker.hysteresis?.currentState ?? "suppressed",
							pendingTransitionTarget: tracker.hysteresis?.pendingTransitionTarget ?? null,
							pendingTransitionSinceEpochMs: tracker.hysteresis?.pendingTransitionSinceEpochMs ?? null,
							pendingTransitionSampleCount: tracker.hysteresis?.pendingTransitionSampleCount ?? 0,
							lastEvaluatedAtEpochMs: tracker.hysteresis?.lastEvaluatedAtEpochMs ?? 0,
							lastEvaluatedSampledAtEpochMs: tracker.hysteresis?.lastEvaluatedSampledAtEpochMs ?? null,
							notifiedResetCreditTierByKey:
								tracker.hysteresis?.notifiedResetCreditTierByKey &&
								typeof tracker.hysteresis.notifiedResetCreditTierByKey === "object"
									? tracker.hysteresis.notifiedResetCreditTierByKey
									: {},
						},
					};
				}
			}
			return {
				schemaVersion: 1,
				observationsByAccountKey:
					record.observationsByAccountKey && typeof record.observationsByAccountKey === "object"
						? record.observationsByAccountKey
						: {},
				poolTrackersByPoolKey: normalizedTrackers,
				deliveredNotificationIdempotencyKeys:
					record.deliveredNotificationIdempotencyKeys &&
					typeof record.deliveredNotificationIdempotencyKeys === "object"
						? record.deliveredNotificationIdempotencyKeys
						: {},
				lastDeliveredAtByChannelScopeKey:
					record.lastDeliveredAtByChannelScopeKey && typeof record.lastDeliveredAtByChannelScopeKey === "object"
						? record.lastDeliveredAtByChannelScopeKey
						: {},
				pendingNotificationOutbox: Array.isArray(record.pendingNotificationOutbox)
					? record.pendingNotificationOutbox
					: [],
			};
		} catch {
			return createEmptyPersistedQuotaControlPlaneState();
		}
	}

	writeState(state: PersistedQuotaControlPlaneState): void {
		writeRestrictedFileAtomically(this.stateFilePath(), JSON.stringify(state, null, 2));
	}
}
