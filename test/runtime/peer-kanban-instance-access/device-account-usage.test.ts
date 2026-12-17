import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CLAUDE_ACCOUNT_USAGE_MONITOR_SETTINGS } from "../../../src/core/claude-account-usage-monitor-contract";
import {
	checkPeerClaudeActivity,
	getDeviceUsageOverview,
} from "../../../src/peer-kanban-instance-access/device-account-usage";

const mocks = vi.hoisted(() => ({ activity: vi.fn(), read: vi.fn(), observe: vi.fn(), generation: 0 }));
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
		currentPurgeGenerationOfPeer: (id: string) => (id === "removed" ? mocks.generation : 0),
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
				query: async () => {
					mocks.read(id);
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
		const result = await getDeviceUsageOverview(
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
		expect(mocks.read).not.toHaveBeenCalledWith("old");
		expect(mocks.observe).toHaveBeenCalledWith(false);
	});
	it("只向同号设备发起核对，逐窗口合并证据", async () => {
		const result = await checkPeerClaudeActivity({
			accountFingerprint: "a".repeat(24),
			windowStarts: [0, 100],
			windowEnd: 1000,
		});
		expect(mocks.activity.mock.calls).toEqual([["online"]]);
		expect(result).toEqual(["active", "unknown"]);
	});
});
