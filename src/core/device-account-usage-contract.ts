import { z } from "zod";
import {
	claudeAccountUsageMonitorStatusSchema,
	claudeAccountUsageWindowMetricSchema,
} from "./claude-account-usage-monitor-contract";
import { subscriptionQuotaProviderIdSchema } from "./subscription-quota-contract";

const time = z.number().int().nonnegative();
const fingerprint = z.string().regex(/^[a-f0-9]{24}$/);

// 对端仅能返回白名单字段。设备的告警数包括该设备曾登录过的其他账号。
const deviceUsageMonitorSchema = z.object({
	status: claudeAccountUsageMonitorStatusSchema,
	openAnomalyCount: z.number().int().nonnegative(),
	latestAnomaly: z
		.object({
			detectedAtEpochMs: time,
			isCurrentAccount: z.boolean().nullable(),
			deltas: z
				.array(
					z.object({
						kind: z.enum(["five_hour", "seven_day", "scoped_week", "extra_spend"]),
						deltaValue: z.number().finite(),
						currency: z.string().max(12).nullable(),
						exponent: z.number().int().min(0).max(12).nullable(),
					}),
				)
				.max(64),
		})
		.nullable(),
});

const usageWindow = claudeAccountUsageWindowMetricSchema.extend({ resetsAtIso: z.string().max(80).nullable() });
export const deviceAccountUsageSchema = z.object({
	providerId: subscriptionQuotaProviderIdSchema,
	accountFingerprint: fingerprint.nullable(),
	maskedEmail: z.string().max(254).nullable(),
	planTier: z.string().max(80).nullable(),
	poolLabel: z.string().max(100).optional(),
	antigravityStatus: z
		.enum(["sampling", "signed_in", "signed_out", "unknown", "cli_unavailable", "rate_limited", "unavailable"])
		.optional(),
	sampledAtEpochMs: time.nullable(),
	fiveHour: usageWindow.nullable(),
	sevenDay: usageWindow.nullable(),
	codex: z
		.object({
			status: z.enum(["disabled", "no_credentials", "unidentified", "signed_in"]),
			shortWindowMinutes: z.number().int().positive().lt(1440).nullable(),
			previousSample: z.boolean().optional(),
		})
		.optional(),
	monitor: deviceUsageMonitorSchema.optional(),
});
// 仅浏览器总览有本实例算出的预测。对端输入仍经原白名单解析。
const pace = z
	.object({
		percentPerHour: z.number().finite().nonnegative(),
		expectedUsedPercent: z.number().min(0).max(100),
		exhaustsAtEpochMs: time.nullable(),
	})
	.optional();
const overviewAccount = deviceAccountUsageSchema.extend({ shortPace: pace, weeklyPace: pace });
export type DeviceAccountUsage = z.infer<typeof overviewAccount>;
export const MAX_LOCAL_DEVICE_USAGE_ROWS = 64;
export const localDeviceUsageSchema = z.array(deviceAccountUsageSchema).max(MAX_LOCAL_DEVICE_USAGE_ROWS);
const overviewRows = z.array(overviewAccount).max(MAX_LOCAL_DEVICE_USAGE_ROWS);
export const deviceUsageOverviewSchema = z.object({
	local: overviewRows,
	peers: z.array(
		z.object({
			instanceId: z.string(),
			displayName: z.string().optional(),
			grantId: z.string(),
			status: z.enum(["available", "unsupported", "unreachable", "access_denied", "peer_reported_error"]),
			accounts: overviewRows,
		}),
	),
});
export type DeviceUsageOverview = z.infer<typeof deviceUsageOverviewSchema>;

// 每个维度可能跨过不同的重置时间，共用一次核对。仅查询最近的有限窗口。
export const peerClaudeActivityRequestSchema = z
	.object({
		accountFingerprint: fingerprint,
		windowStarts: z.array(time).min(1).max(64),
		windowEnd: time,
	})
	.refine(({ windowStarts, windowEnd }) =>
		windowStarts.every((start) => start <= windowEnd && windowEnd - start <= 2 * 60 * 60_000),
	);
export type PeerClaudeActivityRequest = z.infer<typeof peerClaudeActivityRequestSchema>;
export const peerClaudeActivityResultSchema = z.array(z.enum(["active", "idle", "unknown"])).max(64);
export type PeerClaudeActivityResult = z.infer<typeof peerClaudeActivityResultSchema>;
