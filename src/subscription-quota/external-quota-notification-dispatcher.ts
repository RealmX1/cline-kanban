import type {
	SubscriptionQuotaNotificationChannelKind,
	SubscriptionQuotaPoolDetail,
	SubscriptionQuotaProviderId,
	SubscriptionQuotaVisibilityState,
} from "../core/subscription-quota-contract";
import type { PersistedNotificationChannelRecord } from "./quota-control-plane-storage";

// 外部聊天通道抽象适配器与零依赖 Node 22 Webhook 分发器（Discord / Slack / Generic Webhook）。
// F11 修复：
// 1. 冷却按 (channelId, providerId, accountFingerprint, poolId) 细粒度隔离，互不吞噬；
// 2. urgent_reset_credit / critical_1h 紧急重置券跃迁穿透常规冷却；
// 3. 返回通道级状态补丁与待重试标志，供服务层局部回写磁盘并保留失败/冷却跳过的出站队列。

export interface QuotaAdvisoryTransitionEvent {
	idempotencyKey: string;
	occurredAtEpochMs: number;
	providerId: SubscriptionQuotaProviderId;
	accountFingerprint: string;
	poolId: string;
	poolLabel: string;
	previousState: SubscriptionQuotaVisibilityState;
	currentState: SubscriptionQuotaVisibilityState;
	detail: SubscriptionQuotaPoolDetail;
	instanceDisplayName: string;
	isUrgentCreditOverride?: boolean;
	// R4：指定触发本次通知的具体 ResetCredit ID，确保多张临期券时展示对应券的剩余时间与紧急档位。
	focusResetCreditId?: string;
}

export interface ExternalQuotaNotificationChannelAdapter {
	readonly kind: SubscriptionQuotaNotificationChannelKind;
	formatPayload(event: QuotaAdvisoryTransitionEvent, displayNowEpochMs?: number): Record<string, unknown>;
}

const PROVIDER_DISPLAY_NAMES: Readonly<Record<SubscriptionQuotaProviderId, string>> = {
	codex: "OpenAI Codex",
	claude: "Claude Code",
	kimi: "Kimi Code",
	antigravity: "Google Antigravity",
};

function formatRemainingDuration(ms: number | null): string {
	if (ms === null || !Number.isFinite(ms)) {
		return "未知";
	}
	if (ms <= 0) {
		return "即将重置";
	}
	const totalMinutes = Math.round(ms / 60_000);
	const days = Math.floor(totalMinutes / (60 * 24));
	const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
	const minutes = totalMinutes % 60;
	if (days > 0) {
		return `${days}d ${hours}h`;
	}
	if (hours > 0) {
		return `${hours}h ${minutes}m`;
	}
	return `${minutes}m`;
}

function formatPercent(value: number | null): string {
	return value === null ? "N/A" : `${Math.round(value)}%`;
}

function selectHighlightedExpiringCredit(event: QuotaAdvisoryTransitionEvent) {
	const availableExpiring = event.detail.resetCredits.filter(
		(credit) => credit.status.toLowerCase() === "available" && credit.urgencyTier !== "normal",
	);
	if (availableExpiring.length === 0) {
		return undefined;
	}
	// R4：优先匹配事件明确指向的 focusResetCreditId；否则选择最早过期的可用券，绝不盲取列表首项。
	if (event.focusResetCreditId) {
		const exact = availableExpiring.find((credit) => credit.creditId === event.focusResetCreditId);
		if (exact) {
			return exact;
		}
	}
	return [...availableExpiring].sort(
		(a, b) =>
			(a.expiresAtEpochMs ?? Number.POSITIVE_INFINITY) - (b.expiresAtEpochMs ?? Number.POSITIVE_INFINITY) ||
			(a.remainingMs ?? Number.POSITIVE_INFINITY) - (b.remainingMs ?? Number.POSITIVE_INFINITY),
	)[0];
}

function buildHumanSummaryLines(
	event: QuotaAdvisoryTransitionEvent,
	displayNowEpochMs: number = event.occurredAtEpochMs,
): {
	headline: string;
	severityLabel: string;
	fields: Array<{ name: string; value: string }>;
} {
	const providerLabel = PROVIDER_DISPLAY_NAMES[event.providerId];
	const expiringCredit = selectHighlightedExpiringCredit(event);
	const severityLabel =
		expiringCredit?.urgencyTier === "critical_1h"
			? "最终紧急 · ResetCredit 1 小时内过期"
			: event.currentState === "urgent_reset_credit"
				? "紧急 · ResetCredit 临期"
				: event.currentState === "urgent"
					? "紧急 · 顶层配额严重滞后"
					: "提醒 · 配额节拍已激活";
	const headline = `[${severityLabel}] ${providerLabel} · ${event.poolLabel}`;
	// R7：倒计时始终相对于实际发送时刻 displayNowEpochMs 计算，避免延迟重试时显示过期的冻结倒计时。
	const now = displayNowEpochMs;
	const top = event.detail.topWindow;
	const sec = event.detail.secondaryWindow;

	const fields: Array<{ name: string; value: string }> = [];
	if (top) {
		const topRemainMs = top.resetsAtEpochMs !== null ? top.resetsAtEpochMs - now : null;
		fields.push({
			name: `顶层约束（${top.label}）`,
			value: `剩余 ${formatPercent(top.remainingPercent)} · 重置倒计时 ${formatRemainingDuration(topRemainMs)}`,
		});
	}
	if (sec) {
		const secRemainMs = sec.resetsAtEpochMs !== null ? sec.resetsAtEpochMs - now : null;
		const sessProj = formatPercent(event.detail.forecasts.expectedSecondaryUsagePercentAtReset.bySessionPace);
		const rollProj = formatPercent(event.detail.forecasts.expectedSecondaryUsagePercentAtReset.byRollingPace);
		fields.push({
			name: `次级窗口（${sec.label}）`,
			value: `已用 ${formatPercent(sec.usedPercent)} · 重置 ${formatRemainingDuration(secRemainMs)} · 结束预测：会话 ${sessProj} / 滑动 ${rollProj}`,
		});
	}
	if (event.detail.gating.slackRatioRho !== null) {
		fields.push({
			name: "抗噪门槛比值 ρ",
			value: `ρ = ${event.detail.gating.slackRatioRho.toFixed(2)}（阈值 k=${event.detail.gating.kOn.toFixed(2)}，标定：${event.detail.gating.calibrationStatus}）`,
		});
	}
	if (event.detail.forecasts.expectedTopUnburnedWastePercentAtReset !== null) {
		fields.push({
			name: "预计顶层结余浪费",
			value: `${formatPercent(event.detail.forecasts.expectedTopUnburnedWastePercentAtReset)}（按近 24h 滑动速率推算）`,
		});
	}
	if (expiringCredit) {
		const liveCreditRemainMs =
			expiringCredit.expiresAtEpochMs !== null
				? Math.max(0, expiringCredit.expiresAtEpochMs - now)
				: expiringCredit.remainingMs;
		fields.push({
			name: `ResetCredit 临期（${expiringCredit.urgencyTier} · 仅人工决定）`,
			value: `剩余 ${formatRemainingDuration(liveCreditRemainMs)} 过期 · 系统绝不自动消耗`,
		});
	}
	fields.push({
		name: "来源设备",
		value: `${event.instanceDisplayName}（账户摘要 ${event.accountFingerprint.slice(0, 8)}）`,
	});

	return { headline, severityLabel, fields };
}

export const discordWebhookQuotaNotificationAdapter: ExternalQuotaNotificationChannelAdapter = {
	kind: "discord_webhook",
	formatPayload(event, displayNowEpochMs = event.occurredAtEpochMs) {
		const { headline, fields } = buildHumanSummaryLines(event, displayNowEpochMs);
		const color =
			event.currentState === "urgent_reset_credit"
				? 0xe74c3c
				: event.currentState === "urgent"
					? 0xf39c12
					: 0x3498db;
		return {
			username: "Kanban Quota Observer",
			embeds: [
				{
					title: headline,
					color,
					fields: fields.map((field) => ({ name: field.name, value: field.value, inline: false })),
					timestamp: new Date(displayNowEpochMs).toISOString(),
					footer: { text: "Quota-Blind Isolated Control Plane · Never Exposed to Working Agents" },
				},
			],
		};
	},
};

export const slackWebhookQuotaNotificationAdapter: ExternalQuotaNotificationChannelAdapter = {
	kind: "slack_webhook",
	formatPayload(event, displayNowEpochMs = event.occurredAtEpochMs) {
		const { headline, fields } = buildHumanSummaryLines(event, displayNowEpochMs);
		return {
			text: headline,
			blocks: [
				{
					type: "header",
					text: { type: "plain_text", text: headline.slice(0, 150) },
				},
				{
					type: "section",
					fields: fields.slice(0, 10).map((field) => ({
						type: "mrkdwn",
						text: `*${field.name}*\n${field.value}`,
					})),
				},
				{
					type: "context",
					elements: [
						{
							type: "mrkdwn",
							text: "Kanban Quota-Blind Control Plane · 仅面向人工与授权编排侧，绝不暴露给 Working Agent",
						},
					],
				},
			],
		};
	},
};

export const genericWebhookQuotaNotificationAdapter: ExternalQuotaNotificationChannelAdapter = {
	kind: "generic_webhook",
	formatPayload(event, displayNowEpochMs = event.occurredAtEpochMs) {
		const { headline, severityLabel } = buildHumanSummaryLines(event, displayNowEpochMs);
		return {
			eventType: "subscription_quota_advisory_transition",
			headline,
			severityLabel,
			idempotencyKey: event.idempotencyKey,
			occurredAtEpochMs: event.occurredAtEpochMs,
			providerId: event.providerId,
			accountFingerprint: event.accountFingerprint,
			poolId: event.poolId,
			poolLabel: event.poolLabel,
			previousState: event.previousState,
			currentState: event.currentState,
			instanceDisplayName: event.instanceDisplayName,
			detail: event.detail,
		};
	},
};

const ADAPTER_BY_KIND: Readonly<
	Record<SubscriptionQuotaNotificationChannelKind, ExternalQuotaNotificationChannelAdapter>
> = {
	discord_webhook: discordWebhookQuotaNotificationAdapter,
	slack_webhook: slackWebhookQuotaNotificationAdapter,
	generic_webhook: genericWebhookQuotaNotificationAdapter,
};

export function getExternalQuotaNotificationAdapter(
	kind: SubscriptionQuotaNotificationChannelKind,
): ExternalQuotaNotificationChannelAdapter {
	return ADAPTER_BY_KIND[kind];
}

export function buildQuotaTransitionIdempotencyKey(input: {
	providerId: SubscriptionQuotaProviderId;
	accountFingerprint: string;
	poolId: string;
	currentState: SubscriptionQuotaVisibilityState;
	detail: SubscriptionQuotaPoolDetail;
	creditCrossingSuffix?: string;
}): string {
	const topReset = input.detail.topWindow?.resetsAtEpochMs ?? 0;
	if (input.creditCrossingSuffix) {
		return `${input.providerId}:${input.accountFingerprint}:${input.poolId}:credit-crossing:${input.creditCrossingSuffix}`;
	}
	const expiringCredit = input.detail.resetCredits.find(
		(credit) => credit.status === "available" && credit.urgencyTier !== "normal",
	);
	const creditKey = expiringCredit
		? `credit:${expiringCredit.expiresAtEpochMs ?? 0}:${expiringCredit.urgencyTier}`
		: "no-credit";
	return `${input.providerId}:${input.accountFingerprint}:${input.poolId}:${topReset}:${input.currentState}:${creditKey}`;
}

export function buildChannelScopeCooldownKey(
	channelId: string,
	event: Pick<QuotaAdvisoryTransitionEvent, "providerId" | "accountFingerprint" | "poolId">,
): string {
	return `${channelId}:${event.providerId}:${event.accountFingerprint}:${event.poolId}`;
}

export interface ChannelDeliveryStatusPatch {
	id: string;
	expectedWebhookUrl: string;
	lastDeliveredAtEpochMs?: number | null;
	lastError: string | null;
}

export interface DispatchQuotaTransitionNotificationsResult {
	deliveredChannelIds: string[];
	skippedByIdempotencyChannelIds: string[];
	skippedByCooldownChannelIds: string[];
	failedDeliveries: Array<{ channelId: string; error: string }>;
	updatedChannels: PersistedNotificationChannelRecord[];
	channelStatusPatches: ChannelDeliveryStatusPatch[];
	newIdempotencyKeys: Record<string, number>;
	updatedChannelScopeCooldowns: Record<string, number>;
	hasRetryablePendingChannels: boolean;
}

const WEBHOOK_DELIVERY_TIMEOUT_MS = 10_000;

export async function dispatchQuotaTransitionNotifications(input: {
	event: QuotaAdvisoryTransitionEvent;
	channels: readonly PersistedNotificationChannelRecord[];
	deliveredIdempotencyKeys: Readonly<Record<string, number>>;
	lastDeliveredAtByChannelScopeKey?: Readonly<Record<string, number>>;
	nowEpochMs: number;
	bypassCooldownAndIdempotency?: boolean;
	fetchImpl?: typeof fetch;
}): Promise<DispatchQuotaTransitionNotificationsResult> {
	const fetchFn = input.fetchImpl ?? fetch;
	const deliveredChannelIds: string[] = [];
	const skippedByIdempotencyChannelIds: string[] = [];
	const skippedByCooldownChannelIds: string[] = [];
	const failedDeliveries: Array<{ channelId: string; error: string }> = [];
	const updatedChannels: PersistedNotificationChannelRecord[] = [];
	const channelStatusPatches: ChannelDeliveryStatusPatch[] = [];
	const newIdempotencyKeys: Record<string, number> = {};
	const updatedChannelScopeCooldowns: Record<string, number> = {};
	const scopeCooldownMap = input.lastDeliveredAtByChannelScopeKey ?? {};

	for (const channel of input.channels) {
		if (!channel.enabled) {
			updatedChannels.push(channel);
			continue;
		}
		const perChannelIdempotencyKey = `${channel.id}:${input.event.idempotencyKey}`;
		if (
			!input.bypassCooldownAndIdempotency &&
			Object.hasOwn(input.deliveredIdempotencyKeys, perChannelIdempotencyKey)
		) {
			skippedByIdempotencyChannelIds.push(channel.id);
			updatedChannels.push(channel);
			continue;
		}
		// F11：按 (channelId, providerId, accountFingerprint, poolId) 细粒度冷却；
		// 紧急 ResetCredit（urgent_6h / critical_1h）穿透常规冷却，绝不被普通提醒吞掉！
		const scopeKey = buildChannelScopeCooldownKey(channel.id, input.event);
		const lastDeliveredForScope = scopeCooldownMap[scopeKey] ?? null;
		const cooldownBypassed =
			input.bypassCooldownAndIdempotency === true || input.event.isUrgentCreditOverride === true;
		if (
			!cooldownBypassed &&
			lastDeliveredForScope !== null &&
			input.nowEpochMs - lastDeliveredForScope < channel.cooldownMs
		) {
			skippedByCooldownChannelIds.push(channel.id);
			updatedChannels.push(channel);
			continue;
		}

		const adapter = getExternalQuotaNotificationAdapter(channel.kind);
		const payload = adapter.formatPayload(input.event, input.nowEpochMs);
		try {
			const response = await fetchFn(channel.webhookUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json; charset=utf-8" },
				body: JSON.stringify(payload),
				signal: AbortSignal.timeout(WEBHOOK_DELIVERY_TIMEOUT_MS),
			});
			if (!response.ok) {
				const errText = `HTTP ${response.status}`;
				failedDeliveries.push({ channelId: channel.id, error: errText });
				updatedChannels.push({ ...channel, lastError: errText });
				channelStatusPatches.push({
					id: channel.id,
					expectedWebhookUrl: channel.webhookUrl,
					lastError: errText,
				});
				continue;
			}
			deliveredChannelIds.push(channel.id);
			newIdempotencyKeys[perChannelIdempotencyKey] = input.nowEpochMs;
			updatedChannelScopeCooldowns[scopeKey] = input.nowEpochMs;
			updatedChannels.push({
				...channel,
				lastDeliveredAtEpochMs: input.nowEpochMs,
				lastError: null,
			});
			channelStatusPatches.push({
				id: channel.id,
				expectedWebhookUrl: channel.webhookUrl,
				lastDeliveredAtEpochMs: input.nowEpochMs,
				lastError: null,
			});
		} catch (error) {
			const errText = error instanceof Error ? error.message : String(error);
			failedDeliveries.push({ channelId: channel.id, error: errText });
			updatedChannels.push({ ...channel, lastError: errText });
			channelStatusPatches.push({
				id: channel.id,
				expectedWebhookUrl: channel.webhookUrl,
				lastError: errText,
			});
		}
	}

	return {
		deliveredChannelIds,
		skippedByIdempotencyChannelIds,
		skippedByCooldownChannelIds,
		failedDeliveries,
		updatedChannels,
		channelStatusPatches,
		newIdempotencyKeys,
		updatedChannelScopeCooldowns,
		hasRetryablePendingChannels: failedDeliveries.length > 0 || skippedByCooldownChannelIds.length > 0,
	};
}
