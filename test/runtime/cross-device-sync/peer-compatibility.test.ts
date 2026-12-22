import { describe, expect, it, vi } from "vitest";
import { peerKanbanInstanceIngressHandshakeResponseSchema } from "../../../src/core/peer-kanban-instance-access-contract";
import { emptyLibrary, store } from "../../../src/task-topics/library";
import { visit } from "../../../src/task-topics/peers";

const check = vi.hoisted(() => vi.fn());
vi.mock("../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store", () => ({
	findPairedPeerKanbanInstanceRecordWithAccessToken: async () => ({ grantId: "paired" }),
	buildOutboundEndpointFromPairedPeerRecord: () => ({}),
}));
vi.mock("../../../src/peer-kanban-instance-access/peer-kanban-instance-access-local-administration", () => ({
	checkPairedPeerKanbanInstanceRecord: check,
}));
vi.mock("../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client", () => ({
	createPeerKanbanInstanceIngressTrpcClient: () => ({ taskTopicsPeer: {} }),
}));
vi.mock("../../../src/peer-kanban-instance-access/peer-kanban-instance-last-read-workspace-board-store", () => ({
	getPeerKanbanInstanceLastReadWorkspaceBoardStore: () => ({ currentPurgeGenerationOfPeer: () => 1 }),
}));
vi.mock("../../../src/peer-kanban-instance-access/peer-kanban-instance-active-endpoint-registry", () => ({
	getPeerKanbanInstanceConfigurationGeneration: () => 1,
}));

describe("话题能力和旧设备", () => {
	it("离线设备保留授权，重连时逐次检查协议、原身份、授权和能力", async () => {
		const doc = emptyLibrary();
		const peer = "bbbbbbbbbbbb";
		doc.grants = [{ instanceId: peer, issued: "issued", paired: "paired" }];
		const read = vi.fn(async () => 1);
		const snapshot = vi.spyOn(store, "read").mockResolvedValue(doc);
		const access = () => visit(doc, peer, read);
		try {
			check.mockResolvedValueOnce({ reachable: false, failureKind: "unreachable" });
			expect(await access()).toBeNull();
			const handshake = peerKanbanInstanceIngressHandshakeResponseSchema.parse({
				owningPersistentKanbanInstanceId: peer,
				owningDisplayName: "ws-b",
				owningPeerProtocolVersion: 1,
				owningKanbanRuntimeCodeVersion: "1",
				grantId: "paired",
				grantedPermissionLevel: "read",
				acceptsNewTasksFromPeerInstances: false,
				defaultAgentId: null,
				installedAgentIds: [],
			});
			const online = { reachable: true, compatibility: "compatible", handshake };
			const capable = { ...handshake, supportsTaskTopics: true };
			for (const response of [
				online,
				{ ...online, handshake: capable, compatibility: "protocol_version_mismatch" },
				{ ...online, handshake: { ...capable, grantId: "replaced" } },
				{ ...online, handshake: { ...capable, owningPersistentKanbanInstanceId: "other" } },
			]) {
				check.mockResolvedValueOnce(response);
				await expect(access()).rejects.toThrow();
			}
			expect(read).not.toHaveBeenCalled();
			check.mockResolvedValueOnce({ ...online, handshake: capable });
			expect(await access()).toBe(1);
			expect(read).toHaveBeenCalledOnce();
			expect(doc.grants).toHaveLength(1);
		} finally {
			snapshot.mockRestore();
		}
	});
});
