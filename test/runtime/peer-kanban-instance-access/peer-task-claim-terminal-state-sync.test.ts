import type { TRPCClient } from "@trpc/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PeerTaskClaimRecord } from "../../../src/core/peer-task-claim-local-contract";
import * as peers from "../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store";
import {
	bumpPeerKanbanInstanceConfigurationGeneration,
	setRuntimeActiveIngressEndpointIdForPeer,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-active-endpoint-registry";
import {
	classifyPeerKanbanInstanceIngressRequestFailure,
	createPeerKanbanInstanceIngressTrpcClient,
	PeerKanbanInstanceIngressAccessTokenRejectedError,
	PeerKanbanInstanceIngressRejectedRequestError,
	PeerKanbanInstanceProtocolVersionMismatchError,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";
import { PeerKanbanInstanceTlsCertificateMismatchError } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-tls-transport";
import * as store from "../../../src/peer-kanban-instance-access/peer-task-claim/peer-task-claim-record-store";
import {
	createPeerTaskClaimTerminalStateSync,
	terminalSyncRetryDelayMs,
} from "../../../src/peer-kanban-instance-access/peer-task-claim/peer-task-claim-terminal-state-sync";
import type { RuntimeAppRouter } from "../../../src/trpc/app-router";

const peerId = "aaaaaaaaaaaa";
const records = new Map<string, PeerTaskClaimRecord>();
vi.mock("../../../src/peer-kanban-instance-access/peer-task-claim/peer-task-claim-record-store", () => ({
	readPeerTaskClaimRecord: async (id: string) => records.get(id) ?? null,
	mutatePeerTaskClaimRecord: async (
		id: string,
		change: (current: PeerTaskClaimRecord | null) => { next: PeerTaskClaimRecord | null; result: unknown },
	) => {
		const { next, result } = change(records.get(id) ?? null);
		if (next) records.set(id, next);
		return result;
	},
}));

function pending(claimId = "first") {
	const record = {
		claimId,
		phase: "active",
		sourcePeerInstance: { persistentKanbanInstanceId: peerId },
		sourceTask: { workspaceId: "source", taskId: "aa001", taskIncarnationCreatedAtEpochMs: 1 },
		reservedTargetTaskId: "bb001",
		target: { workspaceId: "target" },
		targetTaskIncarnationCreatedAtEpochMs: 2,
		terminalStateSync: {
			state: "pending",
			terminalKind: "done",
			observedAtEpochMs: 3,
			closureOutcome: null,
			closureReason: null,
			closedAtEpochMs: null,
			lastAttemptAtEpochMs: null,
			syncedAtEpochMs: null,
			message: null,
		},
	} as PeerTaskClaimRecord;
	records.set(claimId, record);
	return record;
}

function setup(mode: "auto_failover" | "manual" = "auto_failover") {
	const paired: peers.NormalizedPairedPeerKanbanInstanceRecordWithAccessToken = {
		persistentKanbanInstanceId: peerId,
		displayName: "A",
		ingressBaseUrl: "http://127.0.0.1:9",
		grantId: "grant",
		accessToken: "t".repeat(43),
		addedAtEpochMs: 1,
		tlsCertificateSha256Fingerprint: null,
		endpointSelectionMode: mode,
		activeIngressEndpointId: "primary",
		ingressEndpoints: [
			{ id: "primary", label: "主", baseUrl: "http://127.0.0.1:9", kind: "direct_network" },
			{ id: "backup", label: "备", baseUrl: "http://127.0.0.1:10", kind: "direct_network" },
		],
	};
	const findPeer = vi.spyOn(peers, "findPairedPeerKanbanInstanceRecordWithAccessToken").mockResolvedValue(paired);
	const preview = vi.fn(async () => ({ terminalStateSyncSupported: true }));
	const mutate = vi.fn(async () => ({ outcome: "synced" }));
	const endpoints: (string | null | undefined)[] = [];
	const service = createPeerTaskClaimTerminalStateSync({
		now: Date.now,
		warn: vi.fn(),
		createPeerClient: (endpoint) => {
			endpoints.push(endpoint.endpointId);
			return {
				taskPeerRelease: { preview: { query: preview }, syncClaimedTaskTerminalState: { mutate } },
			} as unknown as TRPCClient<RuntimeAppRouter>;
		},
	});
	return { service, paired, findPeer, preview, mutate, endpoints };
}

describe("已入队终态的独立重试", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		records.clear();
		setRuntimeActiveIngressEndpointIdForPeer(peerId, null);
	});

	it("每轮下浮不超过 10%，累计失败不截断，真实计时器按未抖动的基数翻倍", async () => {
		const { service, preview, mutate } = setup("manual");
		const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
		expect(terminalSyncRetryDelayMs(10000)).toBe(1_710_000);
		preview.mockRejectedValue(new Error("offline"));
		await service.send(pending());
		for (const [i, minutes] of [1, 2, 4, 8, 16, 30, 30, 30, 30, 30, 30].entries()) {
			await vi.advanceTimersByTimeAsync(minutes * 57_000 - 1);
			expect(preview).toHaveBeenCalledTimes(i + 1);
			await vi.advanceTimersByTimeAsync(1);
			expect(preview).toHaveBeenCalledTimes(i + 2);
		}
		random.mockRestore();
		expect(mutate).not.toHaveBeenCalled();
		service.close();
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each([
		["auto_failover", "backup"],
		["manual", "primary"],
	] as const)("无页面时按 %s 的当前生效端点补发，不自行切换", async (mode, expected) => {
		const { service, preview, mutate, endpoints } = setup(mode);
		preview.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
		const record = pending();
		await service.send(record);
		await vi.advanceTimersToNextTimerAsync();
		expect(endpoints).toEqual(["primary", "primary"]);
		expect(records.get(record.claimId)?.terminalStateSync?.state).toBe("pending");
		setRuntimeActiveIngressEndpointIdForPeer(peerId, "backup");
		await vi.advanceTimersToNextTimerAsync();
		expect(endpoints).toEqual(["primary", "primary", expected]);
		expect(mutate).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("提前唤醒与手动追补共用在途请求，成功后撤销原定时器", async () => {
		const { service, preview, mutate } = setup();
		preview.mockRejectedValueOnce(new Error("offline"));
		const record = pending();
		await service.send(record);
		expect(vi.getTimerCount()).toBe(1);
		const early = service.send(record);
		expect(service.send(record, true)).toBe(early);
		expect((await early).outcome).toBe("synced");
		expect(mutate).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each([
		new PeerKanbanInstanceIngressAccessTokenRejectedError(),
		Object.assign(new Error("permission denied"), { data: { code: "FORBIDDEN" } }),
		new PeerKanbanInstanceIngressRejectedRequestError(403, "forbidden"),
		new PeerKanbanInstanceProtocolVersionMismatchError(),
		new PeerKanbanInstanceTlsCertificateMismatchError("expected", "actual"),
	])("撤权、拒绝或不兼容不当作断网反复发送 %s", async (error) => {
		const { service, preview, mutate } = setup();
		preview.mockRejectedValueOnce(error);
		const record = pending();
		expect((await service.send(record)).outcome).toBe("rejected");
		expect(records.get(record.claimId)?.terminalStateSync?.state).toBe("stopped");
		expect(mutate).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each([
		[403, "Forbidden"],
		[404, ""],
		[403, '{"detail":"Forbidden"}'],
		[404, '{"message":"Not Found"}'],
		[501, "Not Implemented"],
	] as const)("终态出站保留非标准错误体的 HTTP %i 拒绝", async (status, body) => {
		setup();
		const fetchMock = vi.fn(async () => new Response(body, { status }));
		vi.stubGlobal("fetch", fetchMock);
		const service = createPeerTaskClaimTerminalStateSync({ now: Date.now, warn: vi.fn() });
		expect((await service.send(pending())).outcome).toBe("rejected");
		await vi.advanceTimersByTimeAsync(60_000);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it.each([408, 429])("非 JSON 的 HTTP %i 仍可重试，普通认领不改变原有分类", async (status) => {
		const { paired } = setup();
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("retry later", { status })),
		);
		const service = createPeerTaskClaimTerminalStateSync({ now: Date.now, warn: vi.fn() });
		expect((await service.send(pending())).outcome).toBe("deferred_unreachable");
		service.close();
		const ordinary = createPeerKanbanInstanceIngressTrpcClient(
			peers.buildOutboundEndpointFromPairedPeerRecord(paired),
		);
		const failure = await ordinary.taskPeerRelease.preview
			.query({ taskIds: ["abc"], prerequisiteHaveCommits: [] })
			.catch((error: unknown) => classifyPeerKanbanInstanceIngressRequestFailure(error));
		expect(failure).toMatchObject({ kind: "unreachable" });
	});

	it("读取配对期间改配置不会用旧令牌发请求", async () => {
		const { service, findPeer, paired, preview } = setup();
		findPeer.mockImplementationOnce(async (id) => {
			bumpPeerKanbanInstanceConfigurationGeneration(id);
			return paired;
		});
		const record = pending();
		expect((await service.send(record)).outcome).toBe("deferred_unreachable");
		expect(preview).not.toHaveBeenCalled();
		await vi.advanceTimersToNextTimerAsync();
		expect(records.get(record.claimId)?.terminalStateSync?.state).toBe("synced");
	});

	it("手动追补已停止的记录后，下一轮本机读取短暂失败仍继续重试", async () => {
		const { service, preview } = setup();
		const record = pending();
		if (!record.terminalStateSync) throw new Error("缺少终态");
		record.terminalStateSync.state = "stopped";
		preview.mockRejectedValueOnce(new Error("offline"));
		await service.send(record, true);
		vi.spyOn(store, "readPeerTaskClaimRecord").mockRejectedValueOnce(new Error("EIO"));
		await vi.advanceTimersToNextTimerAsync();
		expect(records.get(record.claimId)?.terminalStateSync?.state).toBe("pending");
		await vi.advanceTimersToNextTimerAsync();
		expect(records.get(record.claimId)?.terminalStateSync?.state).toBe("synced");
	});

	it("永久删除取代等待中的 Done，并清除旧计时器", async () => {
		const { service, preview, mutate } = setup();
		const record = pending();
		preview.mockRejectedValueOnce(new Error("offline"));
		await service.send(record);
		expect(vi.getTimerCount()).toBe(1);
		const deleted = pending();
		if (!deleted.terminalStateSync) throw new Error("缺少终态");
		deleted.terminalStateSync.terminalKind = "permanently_deleted";
		await service.send(deleted);
		expect(mutate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ terminalKind: "permanently_deleted" }));
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each(["not_found", "rejected"])("A 返回 %s 时停止，不因重复唤醒而重发，手动可重查", async (outcome) => {
		const { service, mutate } = setup();
		mutate.mockResolvedValueOnce({ outcome });
		const record = pending();
		expect((await service.send(record)).outcome).toBe(outcome);
		await service.send(record);
		expect(mutate).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
		expect((await service.send(record, true)).outcome).toBe("synced");
	});

	it("未配对只在本地复查，旧版来源未声明能力不写入", async () => {
		const { service, findPeer, preview, mutate } = setup();
		findPeer.mockResolvedValueOnce(null);
		const record = pending();
		await service.send(record);
		expect(preview).not.toHaveBeenCalled();
		preview.mockResolvedValueOnce({ terminalStateSyncSupported: false });
		await vi.advanceTimersToNextTimerAsync();
		expect(mutate).not.toHaveBeenCalled();
		expect(records.get(record.claimId)?.terminalStateSync?.state).toBe("unsupported_by_source");
		expect(vi.getTimerCount()).toBe(0);
	});

	it("短暂的 503 可恢复；迟到的业务拒绝不能覆盖另一进程的成功", async () => {
		const { service, mutate } = setup();
		const record = pending();
		mutate.mockRejectedValueOnce(new PeerKanbanInstanceIngressRejectedRequestError(503, "temporary"));
		await service.send(record);
		mutate.mockImplementationOnce(async () => {
			const latest = records.get(record.claimId);
			if (!latest?.terminalStateSync) throw new Error("缺少终态");
			records.set(record.claimId, {
				...latest,
				terminalStateSync: { ...latest.terminalStateSync, state: "synced" },
			});
			return { outcome: "not_found" };
		});
		await vi.advanceTimersToNextTimerAsync();
		expect(records.get(record.claimId)?.terminalStateSync?.state).toBe("synced");
		expect(vi.getTimerCount()).toBe(0);
	});

	it("计时器重读已失效的认领，关闭后迟到的失败不重排", async () => {
		const { service, mutate } = setup();
		mutate.mockRejectedValueOnce(new Error("offline"));
		const record = pending();
		await service.send(record);
		records.set(record.claimId, { ...record, phase: "discarded" });
		await vi.advanceTimersToNextTimerAsync();
		expect(mutate).toHaveBeenCalledTimes(1);
		mutate.mockImplementationOnce(async () => {
			service.close();
			throw new Error("late failure");
		});
		await service.send(pending("second"));
		expect(mutate).toHaveBeenCalledTimes(2);
		expect(vi.getTimerCount()).toBe(0);
	});
});
