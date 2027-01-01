import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CLAUDE_ACCOUNT_USAGE_MONITOR_SETTINGS } from "../../../src/core/claude-account-usage-monitor-contract";
import type { DeviceAccountUsage } from "../../../src/core/device-account-usage-contract";
import {
	checkPeerClaudeActivity,
	getDeviceUsageOverview,
	readLocalDeviceUsage,
} from "../../../src/peer-kanban-instance-access/device-account-usage";

const mocks = vi.hoisted(() => ({
	activity: vi.fn(),
	read: vi.fn(),
	observe: vi.fn(),
	generation: 0,
	onlineGeneration: 0,
	onOtherRead: null as null | (() => Promise<void>),
}));
vi.mock("../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store", () => ({
	listPairedPeerKanbanInstanceRecordsWithAccessToken: async () =>
		["online", "old", "denied", "offline", "malformed", "other", "removed"].map((id) => ({
			persistentKanbanInstanceId: id,
			grantId: id,
		})),
	buildOutboundEndpointFromPairedPeerRecord: (record: { grantId: string }) => ({ id: record.grantId }),
}));
vi.mock("../../../src/peer-kanban-instance-access/peer-kanban-instance-access-local-administration", () => ({
	checkPairedPeerKanbanInstanceRecord: async ({ grantId }: { grantId: string }) => {
		if (grantId === "offline" || grantId === "denied")
			return { reachable: false, failureKind: grantId === "denied" ? "access_denied" : "unreachable" };
		return {
			reachable: true,
			compatibility: "compatible",
			handshake: { grantId, supportsDeviceAccountUsage: grantId !== "old" },
		};
	},
}));
vi.mock("../../../src/peer-kanban-instance-access/peer-kanban-instance-last-read-workspace-board-store", () => ({
	getPeerKanbanInstanceLastReadWorkspaceBoardStore: () => ({
		currentPurgeGenerationOfPeer: (id: string) =>
			id === "removed" ? mocks.generation : id === "online" ? mocks.onlineGeneration : 0,
	}),
}));
vi.mock("../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client", () => ({
	classifyPeerKanbanInstanceIngressRequestFailure: () => ({ kind: "unreachable" }),
	createPeerKanbanInstanceIngressTrpcClient: ({
		id,
		shouldObserveAccessTokenRejection,
	}: {
		id: string;
		shouldObserveAccessTokenRejection: () => boolean;
	}) => ({
		deviceUsagePeer: {
			readLocal: {
				query: async (input?: { sampleOnDemand?: boolean }) => {
					mocks.read(id, input);
					if (id === "other" && mocks.onOtherRead) await mocks.onOtherRead();
					if (id === "removed") {
						mocks.generation++;
						mocks.observe(shouldObserveAccessTokenRejection());
					}
					if (id === "malformed") return [{ providerId: "claude" }];
					return [
						{
							providerId: "claude",
							accountFingerprint: (id === "online" ? "a" : "b").repeat(24),
							maskedEmail: null,
							planTier: null,
							sampledAtEpochMs: 1000,
							fiveHour: null,
							sevenDay: null,
							monitor: { status: "healthy", openAnomalyCount: 0, latestAnomaly: null },
							probePid: 42,
						},
						...(input?.sampleOnDemand
							? [
									{
										providerId: "antigravity",
										antigravityStatus: "signed_in",
										accountFingerprint: "c".repeat(24),
										maskedEmail: "a***@example.com",
										poolLabel: "Gemini Models",
										planTier: null,
										sampledAtEpochMs: 1000,
										fiveHour: null,
										sevenDay: { utilizationPercent: 12, isPrecise: true, resetsAtIso: null },
										stderr: "private",
									},
								]
							: []),
					];
				},
			},
			checkClaudeActivity: {
				mutate: async () => {
					mocks.activity(id);
					return ["active", "idle"];
				},
			},
		},
	}),
}));

describe("设备用量的单跳读取", () => {
	it("混合版本、离线、撤权和无效响应各自隔离，不发送多余字段", async () => {
		const local = readLocalDeviceUsage(
			{
				getSnapshot: () => ({
					settings: DEFAULT_CLAUDE_ACCOUNT_USAGE_MONITOR_SETTINGS,
					status: "auth_required",
					latestReading: null,
					lastSampleClassification: null,
					lastPollAttemptAtEpochMs: null,
					lastSuccessfulPollAtEpochMs: null,
					nextScheduledPollAtEpochMs: null,
					backoffUntilEpochMs: null,
					lastErrorMessage: "private",
					probePid: null,
					openAnomalyCount: 0,
					latestOpenAnomaly: null,
					updatedAtEpochMs: 1,
				}),
				listHistory: () => ({ samples: [], anomalies: [] }),
			},
			() => {
				throw new Error("private");
			},
			() => ({
				providerId: "codex",
				accountFingerprint: null,
				maskedEmail: null,
				planTier: null,
				sampledAtEpochMs: null,
				fiveHour: null,
				sevenDay: null,
				codex: { status: "no_credentials", shortWindowMinutes: null },
			}),
		);
		const result = await getDeviceUsageOverview(async () => local);
		expect(result.local[0]?.monitor?.status).toBe("auth_required");
		expect(result.local.map((row) => row.providerId)).toEqual(["claude", "codex"]);
		expect(result.peers.map((row) => row.status)).toEqual([
			"available",
			"unsupported",
			"access_denied",
			"unreachable",
			"peer_reported_error",
			"available",
			"access_denied",
		]);
		expect(result.peers.filter((row) => row.status !== "available").every((row) => row.accounts.length === 0)).toBe(
			true,
		);
		expect(JSON.stringify(result)).not.toMatch(/private|probePid/);
		expect(result.peers[0]?.accounts[1]).toMatchObject({
			providerId: "antigravity",
			poolLabel: "Gemini Models",
			fiveHour: null,
			sevenDay: { utilizationPercent: 12 },
		});
		expect(mocks.read.mock.calls.map(([id]) => id)).not.toContain("old");
		expect(mocks.observe).toHaveBeenCalledWith(false);
	});
	it("只向同号设备发起核对，逐窗口合并证据", async () => {
		mocks.read.mockClear();
		const result = await checkPeerClaudeActivity({
			accountFingerprint: "a".repeat(24),
			windowStarts: [0, 100],
			windowEnd: 1000,
		});
		expect(mocks.activity.mock.calls).toEqual([["online"]]);
		expect(mocks.read.mock.calls.every(([, input]) => input === undefined)).toBe(true);
		expect(result).toEqual(["active", "unknown"]);
	});

	it("等待慢对端或慢本机期间撤权均不返回已撤权对端，超时取消不抹除快对端已返回的 Claude 活动证据", async () => {
		let currentLocal: DeviceAccountUsage[] = [
			{
				providerId: "antigravity",
				antigravityStatus: "unknown",
				accountFingerprint: "a".repeat(24),
				maskedEmail: "a***@example.com",
				planTier: null,
				sampledAtEpochMs: null,
				fiveHour: null,
				sevenDay: null,
			},
		];
		const switchedLocal: DeviceAccountUsage[] = [
			{
				providerId: "antigravity",
				antigravityStatus: "unknown",
				accountFingerprint: "b".repeat(24),
				maskedEmail: "b***@example.com",
				planTier: null,
				sampledAtEpochMs: null,
				fiveHour: null,
				sevenDay: null,
			},
		];
		try {
			// 被动模式：等慢对端 other 期间，快对端 online 被撤权且本机切到账号 b。
			mocks.onOtherRead = async () => {
				await Promise.resolve();
				mocks.onlineGeneration++;
				currentLocal = switchedLocal;
			};
			const passiveResult = await getDeviceUsageOverview(async () => currentLocal, false);
			expect(passiveResult.peers.find((peer) => peer.instanceId === "online")).toMatchObject({
				status: "access_denied",
				accounts: [],
			});
			expect(passiveResult.local[0]?.accountFingerprint).toBe("b".repeat(24));

			// 按需模式：对端快速返回后、等待慢本机期间解除 online 配对，且经 reconcileLocalAfterPeers 同步最新本机状态。
			mocks.onOtherRead = null;
			const onDemandResult = await getDeviceUsageOverview(
				async () => {
					await new Promise((resolve) => setTimeout(resolve, 20));
					mocks.onlineGeneration++;
					return [
						{
							providerId: "antigravity",
							antigravityStatus: "sampling",
							accountFingerprint: "a".repeat(24),
							maskedEmail: "a***@example.com",
							planTier: null,
							sampledAtEpochMs: null,
							fiveHour: null,
							sevenDay: null,
						},
					];
				},
				true,
				async () => switchedLocal,
			);
			expect(onDemandResult.peers.find((peer) => peer.instanceId === "online")).toMatchObject({
				status: "access_denied",
				accounts: [],
			});
			expect(onDemandResult.local[0]?.accountFingerprint).toBe("b".repeat(24));

			// Claude 活动核对：快对端 online 返回 active 后，慢对端触发总超时 signal 中止，绝不能抹除 online 已拿到的 active 证据。
			const controller = new AbortController();
			mocks.onOtherRead = async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
				controller.abort();
				throw new Error("aborted");
			};
			const activityResult = await checkPeerClaudeActivity(
				{ accountFingerprint: "a".repeat(24), windowStarts: [0, 100], windowEnd: 1000 },
				controller.signal,
			);
			expect(activityResult).toEqual(["active", "unknown"]);
		} finally {
			mocks.onOtherRead = null;
		}
	});
});
