import { expect, it, vi } from "vitest";
import { resolvePeerKanbanInstanceIngressProcedureClassification } from "../../../src/core/peer-kanban-instance-ingress-procedure-classification";
import { queryDeviceActivity } from "../../../src/peer-kanban-instance-access/device-activity";

const mocks = vi.hoisted(() => ({ generation: 0, read: vi.fn() }));
vi.mock("../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store", () => ({
	listPairedPeerKanbanInstanceRecordsWithAccessToken: async () =>
		["old", "ok", "offline", "removed", "legacy"].map((id) => ({ persistentKanbanInstanceId: id, grantId: id })),
	buildOutboundEndpointFromPairedPeerRecord: (p: unknown) => p,
}));
vi.mock("../../../src/peer-kanban-instance-access/peer-kanban-instance-access-local-administration", () => ({
	checkPairedPeerKanbanInstanceRecord: async ({ grantId }: { grantId: string }) => ({
		reachable: grantId !== "offline",
		compatibility: "compatible",
		handshake: { grantId, supportsDeviceActivity: grantId !== "old" },
	}),
}));
vi.mock("../../../src/peer-kanban-instance-access/peer-kanban-instance-last-read-workspace-board-store", () => ({
	getPeerKanbanInstanceLastReadWorkspaceBoardStore: () => ({ currentPurgeGenerationOfPeer: () => mocks.generation }),
}));
vi.mock("../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client", () => ({
	classifyPeerKanbanInstanceIngressRequestFailure: () => ({ kind: "unreachable" }),
	createPeerKanbanInstanceIngressTrpcClient: ({ grantId }: { grantId: string }) => ({
		deviceActivityPeer: {
			readLocal: {
				query: async () => {
					mocks.read(grantId);
					if (grantId === "removed") mocks.generation++;
					return {
						sampledAt: 100,
						resources: null,
						active: 0,
						queued: 0,
						tests: [],
						incomplete: false,
						trainIncomplete: false,
						more: false,
						trains: [],
						...(grantId === "legacy"
							? {}
							: {
									trainGate: { active: 1, queued: 2, unmatchedActive: 1, privateRunIds: ["private"] },
								}),
						pid: 99,
						command: "private",
					};
				},
			},
		},
	}),
}));
it("来访端仅允许读本机，旧端与撤权独立降级，迟到响应和额外私有字段不外发", async () => {
	expect(resolvePeerKanbanInstanceIngressProcedureClassification("deviceActivityPeer.readLocal")).toMatchObject({
		minimumPermissionLevel: "read",
		scope: "peer_runtime_direct",
	});
	expect(resolvePeerKanbanInstanceIngressProcedureClassification("deviceActivity.read")).toBeFalsy();
	const query = (id: string, grant = id) => queryDeviceActivity(id, grant, { view: "summary", page: 0 });
	expect((await query("old")).status).toBe("unsupported");
	expect((await query("offline")).status).toBe("unavailable");
	expect((await query("ok", "other")).status).toBe("access_denied");
	expect(mocks.read).not.toHaveBeenCalled();
	expect(await query("removed")).toEqual({ status: "access_denied", data: null });
	const result = await query("ok");
	expect(result.status).toBe("available");
	expect(result.data).not.toHaveProperty("pid");
	expect(result.data).not.toHaveProperty("command");
	expect(result.data?.trainGate).toEqual({ active: 1, queued: 2, unmatchedActive: 1 });
	const legacy = await query("legacy");
	expect(legacy.status).toBe("available");
	expect(legacy.data?.trainGate).toBeUndefined();
});
