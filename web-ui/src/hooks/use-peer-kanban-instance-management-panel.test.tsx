import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	deriveTopBarPeerStatusSummaryFromProjects,
	type PeerKanbanInstanceManagementPanelController,
	usePeerKanbanInstanceManagementPanel,
} from "@/hooks/use-peer-kanban-instance-management-panel";
import {
	getCachedLocalKanbanInstanceIdentity,
	invalidateLocalKanbanInstanceIdentityCache,
	readLocalKanbanInstanceIdentity,
	subscribeLocalKanbanInstanceIdentity,
	updateCachedLocalKanbanInstanceIdentity,
} from "@/runtime/local-kanban-instance-identity-query";
import type { RuntimeProjectSummary } from "@/runtime/types";

const trpcMock = vi.hoisted(() => ({
	getLocalInstanceOverview: vi.fn(),
}));

vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		peerInstanceAccess: {
			getLocalInstanceOverview: { query: trpcMock.getLocalInstanceOverview },
		},
	}),
}));

function makePeerProject(
	overrides: Partial<NonNullable<RuntimeProjectSummary["owningPeerKanbanInstance"]>> & {
		id: string;
		peerId: string;
		peerName: string;
	},
): RuntimeProjectSummary {
	return {
		id: `${overrides.peerId}~${overrides.id}`,
		name: overrides.id,
		path: `/remote/${overrides.id}`,
		availability:
			overrides.reachabilityStatus === "reachable" || !overrides.reachabilityStatus
				? { status: "available" }
				: { status: "unavailable", reason: "owning_peer_kanban_instance_unreachable" },
		taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
		inProgressTaskDetails: [],
		crossProjectTaskSwitcherEntries: [],
		owningPeerKanbanInstance: {
			persistentKanbanInstanceId: overrides.peerId,
			displayName: overrides.peerName,
			grantId: overrides.grantId ?? "grant-1",
			reachabilityStatus: overrides.reachabilityStatus ?? "reachable",
			lastSuccessfulReadAtEpochMs: overrides.lastSuccessfulReadAtEpochMs ?? 1_700_000_000_000,
			grantedPermissionLevel: overrides.grantedPermissionLevel ?? "operate",
			acceptsNewTasksFromPeerInstances: true,
			releasesTasksToPeerInstances: false,
			peerProtocolVersionCompatible: true,
			reachabilityFailureReasonCode: overrides.reachabilityFailureReasonCode ?? null,
			activeIngressEndpointId: overrides.activeIngressEndpointId ?? "primary",
			activeIngressEndpointLabel: overrides.activeIngressEndpointLabel ?? "本地转发隧道",
			activeIngressEndpointBaseUrl: overrides.activeIngressEndpointBaseUrl ?? "https://127.0.0.1:13611",
			configuredIngressEndpointCount: overrides.configuredIngressEndpointCount ?? 2,
			transportSecurityMode: overrides.transportSecurityMode ?? "tls_pinned_cert",
			activeStateTransport: overrides.activeStateTransport ?? "state_stream_ws",
		},
	} as unknown as RuntimeProjectSummary;
}

describe("usePeerKanbanInstanceManagementPanel & B6 local identity cache", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		invalidateLocalKanbanInstanceIdentityCache();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
	});

	it("单机无远端项目时顶栏摘要为 idle，不触发任何网络请求", () => {
		const summary = deriveTopBarPeerStatusSummaryFromProjects([]);
		expect(summary).toMatchObject({
			totalPeerCount: 0,
			reachablePeerCount: 0,
			overallTone: "idle",
		});
	});

	it("按 persistentKanbanInstanceId 去重聚合多项目对端，并准确归类在线/隧道断连/撤权", () => {
		const projects = [
			makePeerProject({ id: "p1", peerId: "peer11111111", peerName: "M4-mini", reachabilityStatus: "reachable" }),
			makePeerProject({ id: "p2", peerId: "peer11111111", peerName: "M4-mini", reachabilityStatus: "reachable" }),
			makePeerProject({
				id: "p3",
				peerId: "peer22222222",
				peerName: "ws-a",
				reachabilityStatus: "unreachable",
				reachabilityFailureReasonCode: "local_tunnel_port_not_listening",
			}),
		];
		const summary = deriveTopBarPeerStatusSummaryFromProjects(projects);
		expect(summary.totalPeerCount).toBe(2);
		expect(summary.reachablePeerCount).toBe(1);
		expect(summary.unreachablePeerCount).toBe(1);
		expect(summary.hasAnyLocalTunnelPortNotListening).toBe(true);
		expect(summary.overallTone).toBe("warning");
		expect(summary.peers.find((p) => p.persistentKanbanInstanceId === "peer11111111")?.projectCount).toBe(2);
	});

	it("openPeerDetails 自动切到 peers 页签并聚焦目标 peerId，关闭对话框时清空 focusTarget", () => {
		const ref: { current: PeerKanbanInstanceManagementPanelController | null } = { current: null };
		function Harness() {
			ref.current = usePeerKanbanInstanceManagementPanel([]);
			return null;
		}
		act(() => {
			root.render(<Harness />);
		});
		expect(ref.current?.isOpen).toBe(false);
		act(() => {
			ref.current?.openPeerDetails("peer22222222", {
				expandEndpoints: true,
				highlightReason: "disconnected",
			});
		});
		expect(ref.current?.isOpen).toBe(true);
		expect(ref.current?.activeTab).toBe("peers");
		expect(ref.current?.focusTarget).toEqual({
			peerId: "peer22222222",
			expandEndpoints: true,
			highlightReason: "disconnected",
		});
		act(() => {
			ref.current?.setIsOpen(false);
		});
		expect(ref.current?.focusTarget).toBeNull();
	});

	it("B6: updateCachedLocalKanbanInstanceIdentity 立即通知订阅者更新本机显示名", () => {
		const listener = vi.fn();
		const unsubscribe = subscribeLocalKanbanInstanceIdentity(listener);
		updateCachedLocalKanbanInstanceIdentity({
			persistentKanbanInstanceId: "1eii4h8coplm",
			displayName: "M2-Max 书房",
		});
		expect(getCachedLocalKanbanInstanceIdentity()?.displayName).toBe("M2-Max 书房");
		expect(listener).toHaveBeenCalledWith({
			persistentKanbanInstanceId: "1eii4h8coplm",
			displayName: "M2-Max 书房",
		});
		unsubscribe();
	});

	it("F14b: 在途旧身份读取晚于本机改名返回时，代次守卫丢弃旧值不覆写最新显示名", async () => {
		let resolveStaleRead!: (value: unknown) => void;
		trpcMock.getLocalInstanceOverview.mockReturnValueOnce(
			new Promise((resolve) => {
				resolveStaleRead = resolve;
			}),
		);
		const pendingRead = readLocalKanbanInstanceIdentity();
		// 读取尚在途，用户已经完成改名
		updateCachedLocalKanbanInstanceIdentity({
			persistentKanbanInstanceId: "1eii4h8coplm",
			displayName: "新名字 M2-Max",
		});
		// 旧请求此时返回旧名字
		resolveStaleRead({
			identity: {
				persistentKanbanInstanceId: "1eii4h8coplm",
				displayName: "旧名字 MacBook",
			},
		});
		const resolved = await pendingRead;
		expect(resolved?.displayName).toBe("新名字 M2-Max");
		expect(getCachedLocalKanbanInstanceIdentity()?.displayName).toBe("新名字 M2-Max");
	});
});
