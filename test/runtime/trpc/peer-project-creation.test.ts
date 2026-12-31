import { beforeEach, expect, it, vi } from "vitest";
import { forwardProjectCreation } from "../../../src/projects/peer-project-creation";

const { handshake, mutate, refresh, generation } = vi.hoisted(() => ({
	handshake: vi.fn(),
	mutate: vi.fn(),
	refresh: vi.fn(async () => true),
	generation: vi.fn(() => 1),
}));
vi.mock("../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store", () => ({
	findPairedPeerKanbanInstanceRecordWithAccessToken: async () => ({ grantId: "paired" }),
	buildOutboundEndpointFromPairedPeerRecord: () => ({}),
}));
vi.mock("../../../src/peer-kanban-instance-access/peer-kanban-instance-access-local-administration", () => ({
	performPeerKanbanInstanceIngressHandshakeAsAccessor: handshake,
	resolvePeerKanbanInstanceCompatibility: () => "compatible",
}));
vi.mock("../../../src/peer-kanban-instance-access/peer-kanban-instance-active-endpoint-registry", () => ({
	getPeerKanbanInstanceConfigurationGeneration: generation,
	triggerForceRecheckPeerKanbanInstance: refresh,
}));
vi.mock("../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client", () => ({
	createPeerKanbanInstanceIngressTrpcClient: () => ({ projects: { serveCreation: { mutate } } }),
}));
const owner = "abcdefghijkl";
const valid = {
	grantId: "paired",
	owningPersistentKanbanInstanceId: owner,
	grantedPermissionLevel: "act_as_user",
	supportsProjectCreation: true,
};
const submit = () =>
	forwardProjectCreation(
		owner,
		{ action: "submit", id: "c9c363e0-607d-47db-a227-cd295becaab9", initialize: false, localOnly: false },
		"a".repeat(64),
	);
beforeEach(() => {
	vi.clearAllMocks();
	handshake.mockResolvedValue(valid);
	mutate.mockResolvedValue({ kind: "registered", projectId: "demo" });
});
it.each([
	{ grantedPermissionLevel: "read" },
	{ grantedPermissionLevel: "operate" },
	{ supportsProjectCreation: undefined },
	{ owningPersistentKanbanInstanceId: "another" },
	{ grantId: "wrong" },
])("拒绝不满足权限与能力的设备 %j", async (patch) => {
	handshake.mockResolvedValueOnce({ ...valid, ...patch });
	expect(await submit()).toMatchObject({ kind: "failure" });
	expect(mutate).not.toHaveBeenCalled();
});
it("失败不回退，重试限定项目 ID 并刷新对应设备", async () => {
	mutate.mockRejectedValueOnce(new Error("offline"));
	expect(await submit()).toMatchObject({ kind: "failure" });
	expect(await submit()).toEqual({ kind: "registered", projectId: "abcdefghijkl~demo" });
	expect(refresh).toHaveBeenCalledExactlyOnceWith(owner);
});
it("握手中撤权不提交", async () => {
	generation.mockReturnValueOnce(1).mockReturnValueOnce(2);
	expect(await submit()).toMatchObject({ kind: "failure" });
	expect(mutate).not.toHaveBeenCalled();
});
