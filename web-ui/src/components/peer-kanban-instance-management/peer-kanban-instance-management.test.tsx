import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IssuedGrantsAndAccessLogPanel } from "@/components/peer-kanban-instance-management/issued-grants-and-access-log-panel";
import { LocalKanbanInstancePanel } from "@/components/peer-kanban-instance-management/local-kanban-instance-panel";
import { PairedPeersManagementPanel as PairedPanel } from "@/components/peer-kanban-instance-management/paired-peers-management-panel";
import { PeerPairingWizardDialog } from "@/components/peer-kanban-instance-management/peer-pairing-wizard-dialog";
import { TopBarPeerKanbanInstanceStatusControl } from "@/components/peer-kanban-instance-management/top-bar-peer-kanban-instance-status-control";
import { UnavailableProjectRuntimeState } from "@/components/unavailable-project-runtime-state";
import { usePeerKanbanInstanceAdminData } from "@/hooks/use-peer-kanban-instance-admin-data";
import {
	type PeerKanbanInstanceManagementPanelController,
	usePeerKanbanInstanceManagementPanel,
} from "@/hooks/use-peer-kanban-instance-management-panel";
import type { RuntimeProjectSummary } from "@/runtime/types";
import { notifySubscriptionQuotaForecastInvalidated } from "@/stores/subscription-quota-forecast-store";
import type {
	IssuedPeerAccessGrantSummary,
	LocalInstancePeerAccessOverview,
	PairedPeerLiveStatus,
	PeerIngressAccessLogEntry,
} from "@/utils/peer-kanban-instance-access-presentation";
import { resolveDeviceUsageAccounts } from "./antigravity-usage-details";
import { useDeviceUsage } from "./device-account-usage";
import { DevicePaceIndicator } from "./device-pace-indicator";
import { PeerKanbanInstanceManagementDialog } from "./peer-kanban-instance-management-dialog";
import { windowReading } from "./usage-window";

const adminQueryMocks = vi.hoisted(() => ({
	fetchLocalInstancePeerAccessOverview: vi.fn(),
	setLocalInstanceDisplayName: vi.fn(),
	updateLocalInstancePeerAccessSettings: vi.fn(),
	rotateLocalSelfSignedIngressTlsCertificate: vi.fn(),
	fetchPairedPeersWithLiveStatus: vi.fn(),
	setPairedPeerDisplayName: vi.fn(),
	recheckPairedPeer: vi.fn(),
	checkPairedPeer: vi.fn(),
	probePairedPeerEndpoints: vi.fn(),
	updatePairedPeerEndpoints: vi.fn(),
	pairWithOwningPeerInstance: vi.fn(),
	removePairedPeer: vi.fn(),
	fetchIssuedPeerAccessGrants: vi.fn(),
	fetchIssuedPeerAccessGrantsWithMetadata: vi.fn(),
	issuePeerAccessGrant: vi.fn(),
	setIssuedPeerAccessGrantPermissionLevel: vi.fn(),
	revokeIssuedPeerAccessGrant: vi.fn(),
	fetchPeerIngressAccessLog: vi.fn(),
}));

const clipboardFallbackMock = vi.hoisted(() => ({
	writeTextToSystemClipboardWithInsecureContextFallback: vi.fn().mockResolvedValue(undefined),
}));

import type { DeviceAccountUsage, DeviceUsageOverview } from "@/runtime/types";

const usageQuery = vi.hoisted(() => vi.fn<(sampleOnDemand?: boolean) => Promise<DeviceUsageOverview>>());
vi.mock("@/runtime/device-account-usage-query", () => ({ readDeviceUsageOverview: usageQuery }));
function PairedPeersManagementPanel({
	lastRefreshedAt,
	...props
}: Omit<ComponentProps<typeof PairedPanel>, "usage"> & { lastRefreshedAt?: number }) {
	const usage = useDeviceUsage(true, props.peers, lastRefreshedAt ?? null);
	return (
		<>
			<PairedPanel {...props} usage={usage} />
			{usage.dialog}
		</>
	);
}
function usageOverview(): DeviceUsageOverview {
	const account: DeviceAccountUsage = {
		providerId: "claude",
		accountFingerprint: "a".repeat(24),
		maskedEmail: "d***@example.com",
		planTier: "Max",
		sampledAtEpochMs: 1700000001000,
		fiveHour: { utilizationPercent: 32, isPrecise: false, resetsAtIso: null },
		sevenDay: { utilizationPercent: 61, isPrecise: false, resetsAtIso: null },
		monitor: {
			status: "healthy",
			openAnomalyCount: 2,
			latestAnomaly: {
				detectedAtEpochMs: 1700000000000,
				isCurrentAccount: true,
				deltas: [{ kind: "five_hour", deltaValue: 4, currency: null, exponent: null }],
			},
		},
	};
	return {
		local: [account],
		peers: [
			{ instanceId: "peer22222222", grantId: "remote-grant-1", status: "available", accounts: [{ ...account }] },
		],
	};
}
vi.mock("@/runtime/peer-kanban-instance-admin-query", () => adminQueryMocks);
vi.mock("@/utils/write-text-to-system-clipboard-with-insecure-context-fallback", () => clipboardFallbackMock);
vi.mock("@/runtime/peer-kanban-instance-last-read-board-query", () => ({
	fetchLastReadPeerKanbanInstanceWorkspaceBoard: vi.fn().mockResolvedValue(null),
}));

function encodeBase64UrlUtf8(input: string): string {
	const bytes = new TextEncoder().encode(input);
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

function makeOverview(overrides: Partial<LocalInstancePeerAccessOverview> = {}): LocalInstancePeerAccessOverview {
	return {
		identity: {
			persistentKanbanInstanceId: "local1111111",
			displayName: "M2-Max MBP",
			createdAtEpochMs: 1_700_000_000_000,
		},
		settings: {
			acceptsNewTasksFromPeerInstances: false,
			releasesTasksToPeerInstances: false,
			acceptsPeerFileTransfers: false,
			ingressListener: { host: "127.0.0.1", port: 3611, tls: { mode: "self_signed" } },
		},
		peerProtocolVersion: 1,
		kanbanRuntimeCodeVersion: "0.1.68",
		activeIngressListenerInThisRuntimeProcess: { host: "127.0.0.1", port: 3611, tls: { mode: "self_signed" } },
		activeIngressTlsCertificateSha256Fingerprint: "aa".repeat(32),
		configuredIngressTlsCertificateSha256Fingerprint: "aa".repeat(32),
		ingressListenerLastFailure: null,
		activeIncomingConnections: {
			stateStreamCount: 1,
			terminalCount: 2,
			materialStreamCount: 3,
			byGrantId: {
				"grant-1": { stateStreamCount: 1, terminalCount: 2, materialStreamCount: 3 },
			},
		},
		runtimeMainHost: "127.0.0.1",
		runtimeMainPort: 3484,
		storageDirectoryPath: "/Users/test/.cline/kanban/peer-kanban-instance-access",
		isUsingDefaultHomeStorageRoot: true,
		warnings: [],
		...overrides,
	};
}

function makePeerLiveStatus(overrides: Partial<PairedPeerLiveStatus> = {}): PairedPeerLiveStatus {
	return {
		peer: {
			persistentKanbanInstanceId: "peer22222222",
			displayName: "客厅 Mac mini",
			ingressBaseUrl: "http://100.96.53.77:3611",
			ingressEndpoints: [
				{
					id: "primary",
					label: "Tailscale 直连",
					baseUrl: "http://100.96.53.77:3611",
					kind: "tailnet_direct",
				},
			],
			activeIngressEndpointId: "primary",
			endpointSelectionMode: "auto_failover",
			tlsCertificateSha256Fingerprint: null,
			grantId: "remote-grant-1",
			addedAtEpochMs: 1_700_000_000_000,
		},
		reachabilityStatus: "reachable",
		reachabilityFailureReasonCode: null,
		reachabilityMessage: null,
		lastSuccessfulReadAtEpochMs: 1_700_000_001_000,
		activeIngressEndpointId: "primary",
		activeIngressEndpointLabel: "Tailscale 直连",
		activeIngressEndpointBaseUrl: "http://100.96.53.77:3611",
		transportSecurityMode: "plaintext_http",
		activeStateTransport: "state_stream_ws",
		grantedPermissionLevel: "read",
		acceptsNewTasksFromPeerInstances: true,
		releasesTasksToPeerInstances: false,
		peerProtocolVersionCompatible: true,
		lastObservedRoundTripLatencyMs: 24,
		lastObservedOwningDisplayName: "M4-mini-Official",
		...overrides,
	};
}

function makeGrant(overrides: Partial<IssuedPeerAccessGrantSummary> = {}): IssuedPeerAccessGrantSummary {
	return {
		grantId: "grant-1",
		accessorDisplayNameDeclaredAtIssue: "ws-a 办公机",
		boundAccessorPersistentKanbanInstanceId: "peer22222222",
		boundAccessorDisplayName: "ws-a",
		permissionLevel: "read",
		issuedAtEpochMs: 1_700_000_000_000,
		revokedAtEpochMs: null,
		...overrides,
	};
}

function setNativeInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
	const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
	const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
	descriptor?.set?.call(input, value);
	input.dispatchEvent(new Event("input", { bubbles: true }));
	input.dispatchEvent(new Event("change", { bubbles: true }));
}

function setNativeSelectValue(select: HTMLSelectElement, value: string): void {
	const descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
	descriptor?.set?.call(select, value);
	select.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("83e8f 跨实例连接状态、配对与 Grant 管理 Web UI 组件", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		vi.clearAllMocks();
		usageQuery.mockResolvedValue(usageOverview());
		adminQueryMocks.fetchLocalInstancePeerAccessOverview.mockResolvedValue(makeOverview());
		adminQueryMocks.fetchPairedPeersWithLiveStatus.mockResolvedValue([makePeerLiveStatus()]);
		adminQueryMocks.fetchIssuedPeerAccessGrants.mockResolvedValue([makeGrant()]);
		adminQueryMocks.fetchIssuedPeerAccessGrantsWithMetadata.mockResolvedValue({
			grants: [makeGrant()],
			latestAccessAtEpochMsByGrantId: { "grant-1": 1_700_000_005_000 },
		});
		adminQueryMocks.fetchPeerIngressAccessLog.mockResolvedValue([] satisfies PeerIngressAccessLogEntry[]);
		clipboardFallbackMock.writeTextToSystemClipboardWithInsecureContextFallback.mockResolvedValue(undefined);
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

	it("顶栏状态指示器收起态零请求、不触发本机身份读取；展开 Popover 后按需加载并可打开管理台", async () => {
		const controllerRef: { current: PeerKanbanInstanceManagementPanelController | null } = { current: null };
		function Harness() {
			const controller = usePeerKanbanInstanceManagementPanel([]);
			controllerRef.current = controller;
			return (
				<>
					<TopBarPeerKanbanInstanceStatusControl controller={controller} isMobile={false} />
					<PeerKanbanInstanceManagementDialog controller={controller} />
				</>
			);
		}

		await act(async () => {
			root.render(<Harness />);
		});

		expect(usageQuery).not.toHaveBeenCalled();
		expect(adminQueryMocks.fetchLocalInstancePeerAccessOverview).not.toHaveBeenCalled();
		const trigger = container.querySelector(
			'[data-testid="top-bar-peer-instance-status-trigger"]',
		) as HTMLButtonElement | null;
		expect(trigger).not.toBeNull();
		expect(trigger?.textContent).not.toContain("互联");

		await act(async () => {
			trigger?.click();
		});
		expect(adminQueryMocks.fetchLocalInstancePeerAccessOverview).toHaveBeenCalledTimes(1);

		expect(document.body.textContent).toContain("5h 32%");
		expect(document.body.textContent).toContain("周 61%");
		expect(document.body.textContent).toContain("2 台共用");
		expect(document.body.textContent).not.toContain("a".repeat(24));
		const openButton = document.body.querySelector(
			'[data-testid="peer-management-tab-peers"]',
		) as HTMLButtonElement | null;
		expect(openButton).not.toBeNull();
		expect(controllerRef.current?.activeTab).toBe("overview");
		const view = document.querySelector('[aria-label="跨实例互联状态"]');
		await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="最大化窗口"]')?.click());
		expect(document.querySelector('[role="dialog"][data-expanded]')).toBeTruthy();
		await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="还原窗口"]')?.click());
		expect(document.querySelector('[aria-label="跨实例互联状态"]')).toBe(view);
		expect(usageQuery).toHaveBeenCalledTimes(1);
		await act(async () => {
			openButton?.click();
		});
		expect(controllerRef.current?.isOpen).toBe(true);
		expect(controllerRef.current?.activeTab).toBe("peers");
		expect(usageQuery).toHaveBeenCalledTimes(1);
		expect(adminQueryMocks.fetchLocalInstancePeerAccessOverview).toHaveBeenCalledTimes(1);
	});

	it("满额读数过期或已重置后不显示耗尽告警", () => {
		const account = usageOverview().local[0]!;
		const now = Date.now();
		account.sampledAtEpochMs = now;
		account.fiveHour = {
			utilizationPercent: 100,
			isPrecise: true,
			resetsAtIso: new Date(now + 3600000).toISOString(),
		};
		expect(windowReading(account, false, now).warning).toBe("额度已耗尽");
		expect(windowReading(account, false, now + 1900000).warning).toBeNull();
		expect(windowReading(account, false, now + 3600000).warning).toBeNull();
	});
	it("节拍器被动读数，切页不采样，点击定位且主动读数仅由管理窗接管", async () => {
		vi.useFakeTimers();
		try {
			const data = usageOverview();
			const local = data.local[0]!;
			const remote = data.peers[0]!;
			remote.displayName = "客厅 Mac mini";
			remote.accounts = [
				{
					...local,
					fiveHour: {
						utilizationPercent: 45,
						isPrecise: false,
						resetsAtIso: new Date(Date.now() - 1).toISOString(),
					},
					sevenDay: {
						utilizationPercent: 40,
						isPrecise: false,
						resetsAtIso: new Date(Date.now() + 604801000).toISOString(),
					},
				},
			];
			local.sampledAtEpochMs = Date.now();
			local.fiveHour = {
				utilizationPercent: 30,
				isPrecise: false,
				resetsAtIso: new Date(Date.now() + 10800000).toISOString(),
			};
			local.shortPace = { expectedUsedPercent: 72, percentPerHour: 14, exhaustsAtEpochMs: null };
			data.local = [
				local,
				{ ...local, providerId: "antigravity", poolLabel: "Gemini" },
				{ ...local, providerId: "antigravity", poolLabel: "Claude Models" },
				{ ...local, providerId: "antigravity", poolLabel: "Other" },
			];
			usageQuery.mockResolvedValue(data);
			function Harness() {
				const controller = usePeerKanbanInstanceManagementPanel([]);
				return (
					<>
						<DevicePaceIndicator controller={controller} isMobile />
						<PeerKanbanInstanceManagementDialog controller={controller} />
					</>
				);
			}
			await act(async () => root.render(<Harness />));
			const trigger = () =>
				container.querySelector<HTMLButtonElement>('[data-verification-anchor="device-pace-indicator"]')!;
			expect(usageQuery).toHaveBeenCalledWith(false);
			expect(trigger().getAttribute("aria-label")).toContain(
				"额度余 70%，时间余 60%，距重置 3h00m 预计期末已用 72%",
			);
			expect(trigger().querySelectorAll("[data-pace-forecast]")).toHaveLength(3);
			expect(trigger().querySelectorAll('[data-pace-window="week"]')).toHaveLength(3);
			await act(async () => vi.advanceTimersByTimeAsync(6000));
			expect(trigger().getAttribute("aria-label")).toContain("Other");
			await act(async () => vi.advanceTimersByTimeAsync(6000));
			expect(trigger().getAttribute("aria-label")).toContain("客厅 Mac mini");
			expect(trigger().getAttribute("aria-label")).toContain("周，");
			expect(trigger().getAttribute("aria-label")).toContain("已重置 · 待采样");
			expect(trigger().getAttribute("aria-label")).toContain("时间余 100%");
			expect(usageQuery).toHaveBeenCalledTimes(1);
			await act(async () => trigger().click());
			expect(usageQuery).toHaveBeenLastCalledWith(true);
			expect(document.activeElement?.getAttribute("data-usage-device")).toBe("peer22222222");
		} finally {
			vi.useRealTimers();
		}
	});
	it.each(["状态总览", "管理页"])(
		"%s 按设备、模型组展示 Antigravity，共用只按设备计数且不增加监测入口",
		async (surface) => {
			const data = usageOverview();
			const gemini: DeviceAccountUsage = {
				providerId: "antigravity",
				antigravityStatus: "signed_in",
				poolLabel: "Gemini Models",
				accountFingerprint: "c".repeat(24),
				maskedEmail: "a***@example.com",
				planTier: null,
				sampledAtEpochMs: 1700000001000,
				fiveHour: null,
				sevenDay: { utilizationPercent: 27.5, isPrecise: true, resetsAtIso: "2026-12-21T00:00:00.000Z" },
			};
			const group = {
				...gemini,
				poolLabel: "Claude and GPT models",
				fiveHour: { utilizationPercent: 41, isPrecise: true, resetsAtIso: "2026-12-16T10:00:00.000Z" },
				sevenDay: null,
			};
			// 不同供应商即使指纹相同，也不能借用对端模型组读数或增加共用计数。
			data.local.push(gemini, group, {
				providerId: "codex",
				accountFingerprint: gemini.accountFingerprint,
				maskedEmail: null,
				planTier: null,
				sampledAtEpochMs: null,
				fiveHour: null,
				sevenDay: null,
				codex: { status: "signed_in", shortWindowMinutes: 180 },
			});
			data.peers[0]?.accounts.push({ ...gemini }, { ...group });
			usageQuery.mockResolvedValue(data);
			function Harness() {
				const controller = usePeerKanbanInstanceManagementPanel([]);
				return (
					<>
						<TopBarPeerKanbanInstanceStatusControl controller={controller} isMobile />
						<PeerKanbanInstanceManagementDialog controller={controller} />
					</>
				);
			}
			const management = (lastRefreshedAt: number) => (
				<PairedPeersManagementPanel
					peers={[makePeerLiveStatus()]}
					grants={[]}
					focusTarget={null}
					lastRefreshedAt={lastRefreshedAt}
					onRefreshAll={vi.fn()}
					onOpenPairingWizard={vi.fn()}
					onNavigateToGrantsTab={vi.fn()}
				/>
			);
			if (surface === "状态总览") {
				await act(async () => root.render(<Harness />));
				await act(async () =>
					container
						.querySelector<HTMLButtonElement>('[data-testid="top-bar-peer-instance-status-trigger"]')
						?.click(),
				);
			} else {
				await act(async () => root.render(management(1)));
			}
			const text = document.body.textContent ?? "";
			const agyIcons = [...document.body.querySelectorAll('[data-agent-brand-icon="antigravity"]')];
			expect(agyIcons).toHaveLength(4);
			for (const icon of agyIcons) {
				expect(icon.getAttribute("aria-label")).toBe("Antigravity");
				expect(icon.closest("strong")?.classList.contains("w-full")).toBe(false);
			}
			for (const icon of agyIcons) {
				const line = icon.closest("[data-provider]")!;
				expect(line.querySelectorAll("[data-window]")).toHaveLength(2);
				expect(line.textContent).toContain("a***@example.com");
				expect(line.textContent).toContain("已登录");
				const geminiLine = line.textContent?.includes("Gemini Models");
				expect(line.querySelector('[data-window="short"]')?.textContent).toContain(
					geminiLine ? "5h 暂无" : "5h 41.0%",
				);
				expect(line.querySelector('[data-window="week"]')?.textContent).toContain(
					geminiLine ? "周 27.5%" : "周 暂无",
				);
			}
			expect(text.match(/2 台共用/gu)).toHaveLength(6);
			expect(text).toContain("周 暂无3h 暂无");
			expect(text).not.toContain("读数来自");
			expect(text).not.toMatch(/3 台共用|cccccccccccccccccccccccc/u);
			expect(document.body.querySelector('[data-provider="antigravity"] time')).toBeNull();
			await act(async () => {
				for (const btn of document.querySelectorAll<HTMLButtonElement>(
					'[data-provider="antigravity"] [data-window] button',
				))
					btn.click();
			});
			expect(document.body.querySelectorAll('time[datetime="2026-12-21T00:00:00.000Z"]')).toHaveLength(2);
			expect(document.body.querySelectorAll('time[datetime="2026-12-16T10:00:00.000Z"]')).toHaveLength(2);
			expect(document.body.querySelector('[aria-label*="Antigravity"][aria-label*="异常监测"]')).toBeNull();
			if (surface === "管理页") {
				const switched = usageOverview();
				switched.local.push(gemini, group);
				switched.peers[0]?.accounts.push({
					...gemini,
					accountFingerprint: "a".repeat(24),
					maskedEmail: "b***@example.com",
				});
				usageQuery.mockResolvedValue(switched);
				await act(async () => root.render(management(2)));
				expect(container.textContent).toContain("b***@example.com");
				expect(container.textContent?.match(/2 台共用/gu)).toHaveLength(2);
			}
		},
	);

	it.each(["顶栏节拍器", "状态总览", "管理页"])(
		"%s 中非主轮询本机无本地窗口时借读同号对端 Antigravity 全部模型组，保留本机状态与来源提示",
		async (surface) => {
			const now = Date.now();
			const fingerprint = "d".repeat(24);
			const data = usageOverview();
			const localPlaceholder: DeviceAccountUsage = {
				providerId: "antigravity",
				antigravityStatus: "unknown",
				accountFingerprint: fingerprint,
				maskedEmail: "a***@example.com",
				planTier: null,
				sampledAtEpochMs: null,
				fiveHour: null,
				sevenDay: null,
			};
			const peerGemini: DeviceAccountUsage = {
				providerId: "antigravity",
				antigravityStatus: "signed_in",
				poolLabel: "Gemini Models",
				accountFingerprint: fingerprint,
				maskedEmail: "a***@example.com",
				planTier: null,
				sampledAtEpochMs: now - 30_000,
				fiveHour: null,
				sevenDay: {
					utilizationPercent: 27.5,
					isPrecise: true,
					resetsAtIso: new Date(now + 4 * 86_400_000).toISOString(),
				},
				weeklyPace: { expectedUsedPercent: 54, percentPerHour: 0.4, exhaustsAtEpochMs: null },
			};
			const peerClaudeGroup: DeviceAccountUsage = {
				...peerGemini,
				poolLabel: "Claude and GPT models",
				fiveHour: {
					utilizationPercent: 41,
					isPrecise: true,
					resetsAtIso: new Date(now + 3 * 3_600_000).toISOString(),
				},
				sevenDay: null,
				shortPace: { expectedUsedPercent: 78, percentPerHour: 12, exhaustsAtEpochMs: null },
				weeklyPace: undefined,
			};
			data.local.push(localPlaceholder);
			data.peers[0]!.displayName = "客厅 Mac mini";
			data.peers[0]!.accounts.push(peerGemini, peerClaudeGroup);
			usageQuery.mockResolvedValue(data);

			function TopBarHarness() {
				const controller = usePeerKanbanInstanceManagementPanel([]);
				return (
					<>
						<DevicePaceIndicator controller={controller} isMobile={false} />
						<PeerKanbanInstanceManagementDialog controller={controller} />
					</>
				);
			}
			function OverviewHarness() {
				const controller = usePeerKanbanInstanceManagementPanel([]);
				return (
					<>
						<TopBarPeerKanbanInstanceStatusControl controller={controller} isMobile={false} />
						<PeerKanbanInstanceManagementDialog controller={controller} />
					</>
				);
			}

			if (surface === "顶栏节拍器") {
				await act(async () => root.render(<TopBarHarness />));
				const trigger = container.querySelector<HTMLButtonElement>(
					'[data-verification-anchor="device-pace-indicator"]',
				)!;
				expect(usageQuery).toHaveBeenCalledWith(false);
				const label = trigger.getAttribute("aria-label") ?? "";
				expect(label).toContain("查看本机设备用量");
				expect(label).toContain("Gemini Models");
				expect(label).toContain("Claude and GPT models");
				expect(label).toContain("预计期末已用 54%");
				expect(label).toContain("预计期末已用 78%");
				expect(label).toContain("读数来自客厅 Mac mini");
				expect(trigger.querySelectorAll("[data-pace-forecast]")).toHaveLength(2);
				return;
			}

			if (surface === "状态总览") {
				await act(async () => root.render(<OverviewHarness />));
				await act(async () =>
					container
						.querySelector<HTMLButtonElement>('[data-testid="top-bar-peer-instance-status-trigger"]')
						?.click(),
				);
			} else {
				await act(async () =>
					root.render(
						<PairedPeersManagementPanel
							peers={[makePeerLiveStatus()]}
							grants={[]}
							focusTarget={null}
							lastRefreshedAt={1}
							onRefreshAll={vi.fn()}
							onOpenPairingWizard={vi.fn()}
							onNavigateToGrantsTab={vi.fn()}
						/>,
					),
				);
			}

			const agyLines = [...document.body.querySelectorAll('[data-provider="antigravity"]')];
			expect(agyLines).toHaveLength(4);
			const borrowedLines = agyLines.filter((line) => line.textContent?.includes("读数来自客厅 Mac mini"));
			expect(borrowedLines).toHaveLength(2);
			for (const line of borrowedLines) {
				expect(line.textContent).toContain("登录状态未知");
				expect(line.textContent).toContain("a***@example.com");
				expect(line.textContent).toContain("2 台共用 · 与客厅 Mac mini共享账号用量");
			}
			expect(borrowedLines[0]?.textContent).toContain("Gemini Models");
			expect(borrowedLines[0]?.querySelector('[data-window="week"]')?.textContent).toContain("周 27.5%");
			expect(borrowedLines[1]?.textContent).toContain("Claude and GPT models");
			expect(borrowedLines[1]?.querySelector('[data-window="short"]')?.textContent).toContain("5h 41.0%");
			const peerLines = agyLines.filter((line) => !line.textContent?.includes("读数来自"));
			expect(peerLines).toHaveLength(2);
			for (const line of peerLines) {
				expect(line.textContent).toContain("已登录");
			}
			expect(document.body.textContent).not.toContain("3 台共用");
		},
	);

	it("Antigravity 借读在错误态、离线/撤权、跨供应商、本地已有新鲜窗口或更旧对端时不生效，跳过已重置窗口并择优最新有效对端", () => {
		const now = Date.parse("2026-12-20T00:00:00Z");
		const fp = "e".repeat(24);
		const makeAgy = (overrides: Partial<DeviceAccountUsage> = {}): DeviceAccountUsage => ({
			providerId: "antigravity",
			antigravityStatus: "unknown",
			accountFingerprint: fp,
			maskedEmail: "a***@example.com",
			planTier: null,
			sampledAtEpochMs: null,
			fiveHour: null,
			sevenDay: null,
			...overrides,
		});
		const olderPeerRows = [
			makeAgy({
				antigravityStatus: "signed_in",
				poolLabel: "Gemini Old",
				sampledAtEpochMs: now - 120_000,
				sevenDay: { utilizationPercent: 10, isPrecise: true, resetsAtIso: new Date(now + 3_600_000).toISOString() },
			}),
		];
		const newerPeerRows = [
			makeAgy({
				antigravityStatus: "signed_in",
				poolLabel: "Gemini Fresh",
				sampledAtEpochMs: now - 30_000,
				sevenDay: { utilizationPercent: 25, isPrecise: true, resetsAtIso: new Date(now + 3_600_000).toISOString() },
				weeklyPace: { expectedUsedPercent: 60, percentPerHour: 0.5, exhaustsAtEpochMs: null },
			}),
			makeAgy({
				antigravityStatus: "signed_in",
				poolLabel: "Claude Fresh",
				sampledAtEpochMs: now - 30_000,
				fiveHour: { utilizationPercent: 50, isPrecise: true, resetsAtIso: new Date(now + 3_600_000).toISOString() },
			}),
		];
		const expiredNewerPeerRows = [
			makeAgy({
				antigravityStatus: "signed_in",
				poolLabel: "Expired Only",
				sampledAtEpochMs: now - 5_000,
				fiveHour: { utilizationPercent: 90, isPrecise: true, resetsAtIso: new Date(now - 1_000).toISOString() },
			}),
		];

		// 多同号对端竞争：跳过唯一窗口已重置的较新对端，选剩余有效对端中 sampledAtEpochMs 最新的一台并保留本机 sampling 状态。
		const multiPeer = new Map([
			["local", { name: "本机", accounts: [makeAgy({ antigravityStatus: "sampling", maskedEmail: null })] }],
			["peer-old", { name: "旧节点", accounts: olderPeerRows }],
			["peer-expired", { name: "已重置节点", accounts: expiredNewerPeerRows }],
			["peer-new", { name: "ws-a", accounts: newerPeerRows }],
		]);
		const resolved = resolveDeviceUsageAccounts("local", multiPeer, now);
		expect(resolved).toHaveLength(2);
		expect(resolved.map((item) => item.account.poolLabel)).toEqual(["Gemini Fresh", "Claude Fresh"]);
		expect(resolved.every((item) => item.sourceName === "ws-a")).toBe(true);
		expect(resolved.every((item) => item.account.antigravityStatus === "sampling")).toBe(true);
		expect(resolved.every((item) => item.account.maskedEmail === "a***@example.com")).toBe(true);

		// 错误态绝不借读。
		for (const status of ["signed_out", "cli_unavailable", "rate_limited", "unavailable"] as const) {
			const errorMap = new Map([
				["local", { name: "本机", accounts: [makeAgy({ antigravityStatus: status })] }],
				["peer-new", { name: "ws-a", accounts: newerPeerRows }],
			]);
			const res = resolveDeviceUsageAccounts("local", errorMap, now);
			expect(res).toHaveLength(1);
			expect(res[0]?.sourceName).toBeUndefined();
			expect(res[0]?.account.antigravityStatus).toBe(status);
		}

		// 本机已有任一未过期有效窗口时绝不借读、不覆盖（即使对端更新且带预测或缺少部分窗口）。
		const localHasActiveWindow = new Map([
			[
				"local",
				{
					name: "本机",
					accounts: [
						makeAgy({
							antigravityStatus: "signed_in",
							poolLabel: "Local Only",
							sampledAtEpochMs: now - 5 * 60_000,
							sevenDay: {
								utilizationPercent: 50,
								isPrecise: true,
								resetsAtIso: new Date(now + 3_600_000).toISOString(),
							},
						}),
					],
				},
			],
			["peer-new", { name: "ws-a", accounts: newerPeerRows }],
		]);
		const preservedLocal = resolveDeviceUsageAccounts("local", localHasActiveWindow, now);
		expect(preservedLocal).toHaveLength(1);
		expect(preservedLocal[0]?.sourceName).toBeUndefined();
		expect(preservedLocal[0]?.account.sevenDay?.utilizationPercent).toBe(50);

		// 本机唯一窗口已重置过期且对端有更新的未过期活跃窗口时，整套借读对端有效读数。
		const localExpiredWindow = new Map([
			[
				"local",
				{
					name: "本机",
					accounts: [
						makeAgy({
							antigravityStatus: "signed_in",
							poolLabel: "Local Expired",
							sampledAtEpochMs: now - 90_000,
							fiveHour: {
								utilizationPercent: 80,
								isPrecise: true,
								resetsAtIso: new Date(now - 1_000).toISOString(),
							},
						}),
					],
				},
			],
			["peer-new", { name: "ws-a", accounts: newerPeerRows }],
		]);
		expect(resolveDeviceUsageAccounts("local", localExpiredWindow, now).map((r) => r.sourceName)).toEqual([
			"ws-a",
			"ws-a",
		]);

		// 本机空组但 sampledAtEpochMs 更新于对端时，不倒退借读旧数据；对端严格更新时才借读。
		const localNewerEmpty = new Map([
			[
				"local",
				{ name: "本机", accounts: [makeAgy({ antigravityStatus: "signed_in", sampledAtEpochMs: now - 10_000 })] },
			],
			["peer-new", { name: "ws-a", accounts: newerPeerRows }],
		]);
		expect(resolveDeviceUsageAccounts("local", localNewerEmpty, now)[0]?.sourceName).toBeUndefined();
		const localOlderEmpty = new Map([
			[
				"local",
				{ name: "本机", accounts: [makeAgy({ antigravityStatus: "signed_in", sampledAtEpochMs: now - 90_000 })] },
			],
			["peer-new", { name: "ws-a", accounts: newerPeerRows }],
		]);
		expect(resolveDeviceUsageAccounts("local", localOlderEmpty, now).map((r) => r.sourceName)).toEqual([
			"ws-a",
			"ws-a",
		]);

		// 对端离线/撤权（accounts=[]）或跨供应商同指纹时不借读。
		const revokedOrCrossProvider = new Map([
			["local", { name: "本机", accounts: [makeAgy()] }],
			["peer-revoked", { name: "已撤权", accounts: [] }],
			[
				"peer-codex",
				{
					name: "仅 Codex",
					accounts: [
						{
							providerId: "codex" as const,
							accountFingerprint: fp,
							maskedEmail: null,
							planTier: "pro",
							sampledAtEpochMs: now,
							fiveHour: { utilizationPercent: 30, isPrecise: false, resetsAtIso: null },
							sevenDay: null,
							codex: { status: "signed_in" as const, shortWindowMinutes: 300 },
						},
					],
				},
			],
		]);
		expect(resolveDeviceUsageAccounts("local", revokedOrCrossProvider, now)[0]?.sourceName).toBeUndefined();
	});

	it("顶栏被动读打开弹窗按需采样再关闭弹窗的真实切换链路：采样期暂借读、错误态不翻案", async () => {
		const now = Date.now();
		const fp = "f".repeat(24);
		const peerGroup: DeviceAccountUsage = {
			providerId: "antigravity",
			antigravityStatus: "signed_in",
			poolLabel: "Gemini Models",
			accountFingerprint: fp,
			maskedEmail: "a***@example.com",
			planTier: null,
			sampledAtEpochMs: now - 20_000,
			fiveHour: null,
			sevenDay: {
				utilizationPercent: 33,
				isPrecise: true,
				resetsAtIso: new Date(now + 4 * 86_400_000).toISOString(),
			},
			weeklyPace: { expectedUsedPercent: 62, percentPerHour: 0.4, exhaustsAtEpochMs: null },
		};
		const makeOverview = (localAgy: DeviceAccountUsage): DeviceUsageOverview => {
			const base = usageOverview();
			base.local.push(localAgy);
			base.peers[0]!.displayName = "客厅 Mac mini";
			base.peers[0]!.accounts.push(peerGroup);
			return base;
		};
		let phase: "cold" | "sampling" | "signed_out" = "cold";
		usageQuery.mockImplementation(async (sampleOnDemand?: boolean) => {
			if (!sampleOnDemand) {
				return makeOverview(
					phase === "signed_out"
						? {
								providerId: "antigravity",
								antigravityStatus: "signed_out",
								accountFingerprint: null,
								maskedEmail: null,
								planTier: null,
								sampledAtEpochMs: null,
								fiveHour: null,
								sevenDay: null,
							}
						: {
								providerId: "antigravity",
								antigravityStatus: "unknown",
								accountFingerprint: fp,
								maskedEmail: "a***@example.com",
								planTier: null,
								sampledAtEpochMs: null,
								fiveHour: null,
								sevenDay: null,
							},
				);
			}
			if (phase === "cold") {
				phase = "sampling";
				return makeOverview({
					providerId: "antigravity",
					antigravityStatus: "sampling",
					accountFingerprint: fp,
					maskedEmail: "a***@example.com",
					planTier: null,
					sampledAtEpochMs: null,
					fiveHour: null,
					sevenDay: null,
				});
			}
			phase = "signed_out";
			return makeOverview({
				providerId: "antigravity",
				antigravityStatus: "signed_out",
				accountFingerprint: null,
				maskedEmail: null,
				planTier: null,
				sampledAtEpochMs: null,
				fiveHour: null,
				sevenDay: null,
			});
		});

		const controllerRef: { current: PeerKanbanInstanceManagementPanelController | null } = { current: null };
		function Harness() {
			const controller = usePeerKanbanInstanceManagementPanel([]);
			controllerRef.current = controller;
			return (
				<>
					<DevicePaceIndicator controller={controller} isMobile={false} />
					<PeerKanbanInstanceManagementDialog controller={controller} />
				</>
			);
		}
		await act(async () => root.render(<Harness />));
		const trigger = () =>
			container.querySelector<HTMLButtonElement>('[data-verification-anchor="device-pace-indicator"]')!;
		expect(trigger().getAttribute("aria-label")).toContain("读数来自客厅 Mac mini");

		// 点击顶栏打开弹窗触发按需采样：先进入 sampling 态（保留本机正在采样并暂借读客厅 Mac mini）。
		await act(async () => trigger().click());
		expect(document.body.textContent).toContain("正在采样");
		expect(document.body.textContent).toContain("读数来自客厅 Mac mini");

		// 再次按需刷新落入 signed_out：弹窗立刻撤销借读并显示未登录。
		await act(async () => notifySubscriptionQuotaForecastInvalidated());
		const localCardLines = [
			...document.body.querySelectorAll('[data-usage-device="local"] [data-provider="antigravity"]'),
		];
		expect(localCardLines).toHaveLength(1);
		expect(localCardLines[0]?.textContent).toContain("未登录");
		expect(localCardLines[0]?.textContent).not.toContain("读数来自");

		// 关闭弹窗切回顶栏被动读：继续保持无身份错误态，绝不翻案借读。
		await act(async () => controllerRef.current?.setIsOpen(false));
		expect(trigger().getAttribute("aria-label")).not.toContain("读数来自客厅 Mac mini");
	});

	it("慢采样期间保留 Claude，自动补读同名 Antigravity 模型组，结束后恢复常规轮询", async () => {
		vi.useFakeTimers();
		const errors = vi.spyOn(console, "error");
		try {
			const data = usageOverview();
			const account: DeviceAccountUsage = {
				providerId: "antigravity",
				antigravityStatus: "sampling",
				maskedEmail: null,
				planTier: null,
				accountFingerprint: null,
				sampledAtEpochMs: null,
				fiveHour: null,
				sevenDay: null,
			};
			data.local.push(account);
			const ready = usageOverview();
			ready.local.push(
				...[12, 34].map((utilizationPercent) => ({
					...account,
					antigravityStatus: "signed_in" as const,
					poolLabel: "Gemini",
					fiveHour: { utilizationPercent, isPrecise: false, resetsAtIso: null },
				})),
			);
			usageQuery.mockResolvedValueOnce(data).mockResolvedValue(ready);
			await act(async () =>
				root.render(
					<PairedPeersManagementPanel
						peers={[]}
						grants={[]}
						focusTarget={null}
						onRefreshAll={vi.fn()}
						onOpenPairingWizard={vi.fn()}
						onNavigateToGrantsTab={vi.fn()}
					/>,
				),
			);
			expect(container.textContent).toContain("正在采样");
			expect(container.textContent).toContain("5h 32%");
			await act(async () => vi.advanceTimersByTimeAsync(2100).then(() => {}));
			expect(container.textContent).toContain("5h 12%");
			expect(container.textContent).toContain("5h 34%");
			expect(errors.mock.calls.flat().join(" ")).not.toContain("same key");
			await act(async () => vi.advanceTimersByTimeAsync(2500).then(() => {}));
			expect(usageQuery).toHaveBeenCalledTimes(2);
		} finally {
			errors.mockRestore();
			vi.useRealTimers();
		}
	});

	it.each(["状态总览", "管理页"])("%s 展示本机和对端 Codex 独立读数、实际窗口、采样和共用标记", async (surface) => {
		const data = usageOverview();
		const codex: DeviceAccountUsage = {
			providerId: "codex",
			accountFingerprint: "c".repeat(24),
			maskedEmail: null,
			planTier: "pro",
			sampledAtEpochMs: 1700000001000,
			fiveHour: { utilizationPercent: 18, isPrecise: false, resetsAtIso: "2026-12-17T06:00:00.000Z" },
			sevenDay: null,
			codex: { status: "signed_in", shortWindowMinutes: 180 },
		};
		data.local.push(codex);
		for (const peer of data.peers) {
			peer.accounts = [
				{
					...codex,
					fiveHour: null,
					sevenDay: { utilizationPercent: 61, isPrecise: false, resetsAtIso: "2026-12-21T06:00:00.000Z" },
				},
			];
		}
		usageQuery.mockResolvedValue(data);
		function Harness() {
			const controller = usePeerKanbanInstanceManagementPanel([]);
			return (
				<>
					<TopBarPeerKanbanInstanceStatusControl controller={controller} isMobile={false} />
					<PeerKanbanInstanceManagementDialog controller={controller} />
				</>
			);
		}
		const render = (time: number) => (
			<PairedPeersManagementPanel
				peers={[makePeerLiveStatus()]}
				lastRefreshedAt={time}
				grants={[]}
				focusTarget={null}
				onRefreshAll={vi.fn()}
				onOpenPairingWizard={vi.fn()}
				onNavigateToGrantsTab={vi.fn()}
			/>
		);
		if (surface === "状态总览") {
			await act(async () => root.render(<Harness />));
			await act(async () =>
				container.querySelector<HTMLButtonElement>('[data-testid="top-bar-peer-instance-status-trigger"]')?.click(),
			);
		} else {
			await act(async () => root.render(render(1)));
		}
		const text = document.body.textContent ?? "";
		expect(document.body.querySelectorAll('[data-agent-brand-icon="codex"]')).toHaveLength(2);
		expect(text.match(/2 台共用/g)).toHaveLength(2);
		expect(text.match(/已登录/g)).toHaveLength(2);
		expect(text).toContain("3h 18%");
		expect(text).toContain("周 暂无");
		expect(text).toContain("3h 暂无");
		expect(text).toContain("周 61%");
		expect(text).not.toContain("c".repeat(24));
		expect(text).not.toContain("3h 重置");
		expect(document.querySelector('[data-provider="codex"] time')).toBeNull();
		await act(async () => {
			for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-provider="codex"] [data-window] button'))
				btn.click();
		});
		expect(document.body.textContent).toContain("3h 重置");
		expect(document.body.textContent).toContain("周 重置");
		expect(document.querySelectorAll('time[datetime="2023-11-14T22:13:21.000Z"]')).toHaveLength(2);
		expect(document.querySelector('[aria-label*="Codex 异常监测"]')).toBeNull();
		expect(document.querySelector('[aria-label*="Claude 异常监测"]')).toBeTruthy();
		usageQuery.mockResolvedValue({
			...data,
			local: [
				{
					...codex,
					planTier: null,
					fiveHour: null,
					sampledAtEpochMs: null,
					codex: { status: "signed_in", shortWindowMinutes: null },
				},
			],
		});
		await act(async () => notifySubscriptionQuotaForecastInvalidated());
		expect(document.body.textContent).toContain("读数来自客厅 Mac mini");
		expect(document.body.textContent?.match(/pro/g)).toHaveLength(2);
		expect(document.body.textContent?.match(/周 61%/g)).toHaveLength(2);
		expect(document.body.textContent).not.toContain("3h 18%");
		if (surface === "管理页") {
			usageQuery.mockResolvedValue({ ...data, local: [{ ...codex, accountFingerprint: "a".repeat(24) }] });
			await act(async () => root.render(render(2)));
			expect(container.textContent).not.toContain("台共用");
			expect(container.textContent).not.toContain("读数来自");
			usageQuery.mockResolvedValue({
				...data,
				peers: data.peers.map((peer) => ({ ...peer, status: "access_denied" })),
			});
			await act(async () => root.render(render(3)));
			expect(container.textContent?.match(/无权访问/g)).toHaveLength(1);
			expect(container.textContent).not.toContain("周重置");
			expect(container.textContent).not.toContain("台共用");
		}
	});

	it("手机快捷入口打开对端只读详情，总览保持挂载", async () => {
		function Harness() {
			const controller = usePeerKanbanInstanceManagementPanel([]);
			return (
				<>
					<TopBarPeerKanbanInstanceStatusControl controller={controller} isMobile />
					<PeerKanbanInstanceManagementDialog controller={controller} />
				</>
			);
		}
		await act(async () => root.render(<Harness />));
		await act(async () =>
			container.querySelector<HTMLButtonElement>('[data-testid="top-bar-peer-instance-status-trigger"]')?.click(),
		);
		const button = document.body.querySelector<HTMLButtonElement>('[aria-label^="查看客厅 Mac mini Claude"]');
		expect(
			button?.querySelector(
				'[data-agent-brand-icon="claude"] [data-testid="claude-account-usage-monitor-anomaly-badge"]',
			)?.textContent,
		).toBe("2");
		await act(async () => button?.click());
		expect(document.body.querySelector('[aria-label="跨实例互联状态"]')).toBeTruthy();
		expect(document.body.textContent).toContain("客厅 Mac mini · Claude 异常监测（只读）");
		expect(document.body.textContent).toContain("未确认 2 条");
		expect(document.body.textContent).toContain("5 小时 +4 个百分点");
		expect(document.body.textContent).not.toContain("立即检测");
		expect(document.body.textContent).not.toContain("确认已阅");
	});

	it("未配对时仍可查看本机，其他账号和失效授权不沿用同号标识", async () => {
		const render = (peers: PairedPeerLiveStatus[]) => (
			<PairedPeersManagementPanel
				peers={peers}
				grants={[]}
				focusTarget={null}
				onRefreshAll={vi.fn()}
				onOpenPairingWizard={vi.fn()}
				onNavigateToGrantsTab={vi.fn()}
			/>
		);
		await act(async () => root.render(render([])));
		expect(container.textContent).toContain("5h 32%");
		expect(container.textContent).not.toContain("台共用");
		await act(async () => root.render(render([makePeerLiveStatus()])));
		expect(container.textContent).toContain("与客厅 Mac mini共享账号用量");
		const different = usageOverview();
		for (const peer of different.peers)
			for (const account of peer.accounts) account.accountFingerprint = "b".repeat(24);
		usageQuery.mockResolvedValue(different);
		await act(async () => root.render(render([makePeerLiveStatus({ reachabilityStatus: "access_denied" })])));
		expect(container.textContent).toContain("无权访问");
		expect(container.textContent).not.toContain("台共用");
		await act(async () => root.render(render([makePeerLiveStatus()])));
		expect(container.textContent).not.toContain("台共用");
	});

	it("实时用量优先于缓存离线状态，刷新在途时保留已打开的详情", async () => {
		const render = (time: number) => (
			<PairedPeersManagementPanel
				lastRefreshedAt={time}
				peers={[makePeerLiveStatus({ reachabilityStatus: "unreachable" })]}
				grants={[]}
				focusTarget={null}
				onRefreshAll={vi.fn()}
				onOpenPairingWizard={vi.fn()}
				onNavigateToGrantsTab={vi.fn()}
			/>
		);
		await act(async () => root.render(render(1)));
		await act(async () =>
			container.querySelector<HTMLButtonElement>('[aria-label^="查看客厅 Mac mini Claude"]')?.click(),
		);
		expect(document.body.textContent).toContain("5 小时 +4 个百分点");
		let finish: (value: DeviceUsageOverview) => void = () => {};
		usageQuery.mockReturnValueOnce(
			new Promise((resolve) => {
				finish = resolve;
			}),
		);
		await act(async () => root.render(render(2)));
		expect(document.body.textContent).toContain("5 小时 +4 个百分点");
		await act(async () => finish({ local: [], peers: [] }));
		expect(document.body.textContent).toContain("设备用量暂不可用");
	});

	it("首次打开后立即关闭，在途管理读取不能提前解锁下次打开的用量查询", async () => {
		let complete: () => void = () => {};
		adminQueryMocks.fetchPairedPeersWithLiveStatus.mockReturnValueOnce(
			new Promise((resolve) => {
				complete = () => resolve([makePeerLiveStatus()]);
			}),
		);
		function Harness({ open }: { open: boolean }) {
			const data = usePeerKanbanInstanceAdminData({ enabled: open, includeAccessLog: false });
			return <span>{String(data.hasRefreshedSinceOpen)}</span>;
		}
		await act(async () => root.render(<Harness open />));
		await act(async () => root.render(<Harness open={false} />));
		await act(async () => complete());
		expect(container.textContent).toBe("false");
		await act(async () => root.render(<Harness open />));
		expect(container.textContent).toBe("true");
	});

	it("本机面板区分本机监听失败诊断与对端活跃来访统计（含 6b908 二进制材料流）", async () => {
		const overview = makeOverview({
			activeIngressListenerInThisRuntimeProcess: null,
			ingressListenerLastFailure: {
				message: "listen EADDRINUSE: address already in use 127.0.0.1:3611",
				occurredAtEpochMs: 1_700_000_005_000,
				nextRetryAtEpochMs: 1_700_000_015_000,
			},
		});

		await act(async () => {
			root.render(
				<LocalKanbanInstancePanel overview={overview} onOverviewUpdated={vi.fn()} onOpenPairingWizard={vi.fn()} />,
			);
		});

		const failureAlert = container.querySelector('[data-testid="ingress-listener-failure-alert"]');
		expect(failureAlert?.textContent).toContain("EADDRINUSE");
		const incomingSummary = container.querySelector('[data-testid="active-incoming-connections-summary"]');
		expect(incomingSummary?.textContent).toContain("状态流 WS");
		expect(incomingSummary?.textContent).toContain("任务终端");
		expect(incomingSummary?.textContent).toContain("二进制材料流");
		expect(incomingSummary?.textContent).toContain("3");
	});

	it("Peers 面板展示远端自报名只读提示（3b），明文对端改为 https:// 时自动露出固定 TLS 指纹输入框（3d）", async () => {
		const peerStatus = makePeerLiveStatus();
		adminQueryMocks.updatePairedPeerEndpoints.mockResolvedValue({ peer: peerStatus.peer, handshake: null });
		const refreshAll = vi.fn().mockResolvedValue(undefined);

		await act(async () => {
			root.render(
				<PairedPeersManagementPanel
					peers={[peerStatus]}
					grants={[]}
					focusTarget={null}
					onRefreshAll={refreshAll}
					onOpenPairingWizard={vi.fn()}
					onNavigateToGrantsTab={vi.fn()}
				/>,
			);
		});

		const selfNameHint = container.querySelector('[data-testid="peer-remote-self-name-hint-peer22222222"]');
		expect(selfNameHint?.textContent).toContain("M4-mini-Official");

		// 展开端点与 TLS 编辑器
		const editBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("端点与 TLS"),
		);
		expect(editBtn).toBeDefined();
		await act(async () => {
			editBtn?.click();
		});

		// 明文 HTTP 初始不展示指纹输入框
		expect(container.querySelector('[data-testid="peer-tls-fingerprint-section-peer22222222"]')).toBeNull();

		// 将端点改为 https://，自动露出固定 TLS 指纹输入框（Decision 3d）
		const urlInput = container.querySelector('input[aria-label="端点 1 地址"]') as HTMLInputElement | null;
		expect(urlInput).not.toBeNull();
		await act(async () => {
			if (urlInput) setNativeInputValue(urlInput, "https://100.96.53.77:3611");
		});

		const tlsSection = container.querySelector('[data-testid="peer-tls-fingerprint-section-peer22222222"]');
		expect(tlsSection).not.toBeNull();
		expect(tlsSection?.textContent).toContain("明文 → Pinned TLS 原地升级");

		const fpInput = container.querySelector(
			'input[aria-label="固定 TLS 证书 SHA-256 指纹"]',
		) as HTMLInputElement | null;
		const fingerprint = "cd".repeat(32);
		await act(async () => {
			if (fpInput) setNativeInputValue(fpInput, fingerprint);
		});

		const saveBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("保存端点配置"),
		);
		await act(async () => {
			saveBtn?.click();
		});

		expect(adminQueryMocks.updatePairedPeerEndpoints).toHaveBeenCalledWith(
			expect.objectContaining({
				instance: "peer22222222",
				tlsCertificateSha256Fingerprint: fingerprint,
			}),
		);
	});

	it("Grants 面板：升级至 act_as_user 强制二次确认与风险勾选，撤销展示活跃材料流数并显示警告横幅", async () => {
		const grant = makeGrant();
		const overview = makeOverview();
		adminQueryMocks.setIssuedPeerAccessGrantPermissionLevel.mockResolvedValue({
			...grant,
			permissionLevel: "act_as_user",
		});
		adminQueryMocks.revokeIssuedPeerAccessGrant.mockResolvedValue({
			grant: { ...grant, revokedAtEpochMs: Date.now() },
			warnings: ["有 1 个任务已迁到对方、但对方还没确认激活。"],
		});
		const refreshAll = vi.fn().mockResolvedValue(undefined);

		await act(async () => {
			root.render(
				<IssuedGrantsAndAccessLogPanel
					overview={overview}
					grants={[grant]}
					latestAccessAtEpochMsByGrantId={{ "grant-1": 1_700_000_005_000 }}
					peers={[]}
					accessLogEntries={[]}
					isAccessLogLoading={false}
					accessLogErrorMessage={null}
					accessLogGrantIdFilter={null}
					onChangeAccessLogGrantIdFilter={vi.fn()}
					onRefreshAccessLog={vi.fn().mockResolvedValue(undefined)}
					onOverviewUpdated={vi.fn()}
					onRefreshAll={refreshAll}
					onOpenPairingWizard={vi.fn()}
				/>,
			);
		});

		// F8: 即使当前 accessLogEntries 被筛选为空，Grant 卡片仍经 latestAccessAtEpochMsByGrantId 展示最近来访时间
		expect(container.textContent).not.toContain("最近来访：暂无记录");

		// 实例级开关在独立顶部卡片中
		expect(container.querySelector('[data-testid="instance-level-peer-policy-switches"]')?.textContent).toContain(
			"本机实例全局策略",
		);
		// 活跃连接统计含材料流
		expect(container.querySelector('[data-testid="grant-active-connections-grant-1"]')?.textContent).toContain(
			"材料流 3",
		);

		// 尝试升至 act_as_user：未勾选风险确认前按钮禁用且不调用 API
		const select = container.querySelector(
			'select[aria-label="调整 ws-a 办公机 的权限档位"]',
		) as HTMLSelectElement | null;
		expect(select).not.toBeNull();
		await act(async () => {
			if (select) setNativeSelectValue(select, "act_as_user");
		});
		expect(adminQueryMocks.setIssuedPeerAccessGrantPermissionLevel).not.toHaveBeenCalled();

		const confirmUpgradeBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("确认升级为视同本人"),
		) as HTMLButtonElement | undefined;
		expect(confirmUpgradeBtn?.disabled).toBe(true);

		const ackCheckbox = Array.from(document.body.querySelectorAll('input[type="checkbox"]')).find((el) =>
			el.parentElement?.textContent?.includes("我确认信任该设备"),
		) as HTMLInputElement | undefined;
		await act(async () => {
			ackCheckbox?.click();
		});
		expect(confirmUpgradeBtn?.disabled).toBe(false);

		await act(async () => {
			confirmUpgradeBtn?.click();
		});
		expect(adminQueryMocks.setIssuedPeerAccessGrantPermissionLevel).toHaveBeenCalledWith({
			grantId: "grant-1",
			permissionLevel: "act_as_user",
		});

		// 点击撤销授权 → 弹出二次确认（含活跃材料流计数）→ 确认后展示 warnings 横幅
		const revokeBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("撤销授权"),
		);
		await act(async () => {
			revokeBtn?.click();
		});
		expect(document.body.textContent).toContain("二进制材料流 3");

		const confirmRevokeBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("确认即时撤销"),
		);
		await act(async () => {
			confirmRevokeBtn?.click();
		});
		expect(adminQueryMocks.revokeIssuedPeerAccessGrant).toHaveBeenCalledWith("grant-1");
		expect(container.querySelector('[data-testid="grant-revoke-warnings-banner"]')?.textContent).toContain(
			"有 1 个任务已迁到对方",
		);
	});

	it("配对向导来访方流程：本地非敏感预览、内置指纹前置拦截 http:// 明文降级、成功后可快捷添加备用端点", async () => {
		const pinnedFp = "ef".repeat(32);
		const pairingCode = encodeBase64UrlUtf8(
			JSON.stringify({
				pairingCodeVersion: 1,
				owningPersistentKanbanInstanceId: "peer99999999",
				owningDisplayName: "ws-a 主力机",
				grantId: "grant-wsa-1",
				accessToken: "z".repeat(48),
				tlsCertificateSha256Fingerprint: pinnedFp,
			}),
		);
		const pairedPeerSummary = {
			persistentKanbanInstanceId: "peer99999999",
			displayName: "ws-a 主力机",
			ingressBaseUrl: "https://127.0.0.1:13611",
			ingressEndpoints: [
				{
					id: "primary",
					label: "本地转发隧道",
					baseUrl: "https://127.0.0.1:13611",
					kind: "local_tunnel" as const,
				},
			],
			activeIngressEndpointId: "primary",
			endpointSelectionMode: "auto_failover" as const,
			tlsCertificateSha256Fingerprint: pinnedFp,
			grantId: "grant-wsa-1",
			addedAtEpochMs: Date.now(),
		};
		adminQueryMocks.pairWithOwningPeerInstance.mockResolvedValue({
			peer: pairedPeerSummary,
			handshake: {
				owningPersistentKanbanInstanceId: "peer99999999",
				owningDisplayName: "ws-a 主力机",
				owningPeerProtocolVersion: 1,
				owningKanbanRuntimeCodeVersion: "0.1.68",
				grantId: "grant-wsa-1",
				grantedPermissionLevel: "operate",
				acceptsNewTasksFromPeerInstances: true,
				releasesTasksToPeerInstances: false,
			},
		});
		adminQueryMocks.updatePairedPeerEndpoints.mockResolvedValue({
			peer: {
				...pairedPeerSummary,
				ingressEndpoints: [
					...pairedPeerSummary.ingressEndpoints,
					{
						id: "tailnet",
						label: "Tailscale 直连",
						baseUrl: "https://100.96.53.77:3611",
						kind: "tailnet_direct" as const,
					},
				],
			},
			handshake: null,
		});

		await act(async () => {
			root.render(
				<PeerPairingWizardDialog
					open
					initialRole="pair"
					localOverview={makeOverview()}
					onOpenChange={vi.fn()}
					onOverviewUpdated={vi.fn()}
					onCompleted={vi.fn().mockResolvedValue(undefined)}
				/>,
			);
		});

		const textarea = document.body.querySelector('textarea[aria-label="一次性配对码"]') as HTMLTextAreaElement | null;
		expect(textarea).not.toBeNull();
		await act(async () => {
			if (textarea) setNativeInputValue(textarea, pairingCode);
		});
		expect(document.body.querySelector('[data-testid="pairing-code-local-preview"]')?.textContent).toContain(
			"ws-a 主力机",
		);

		const nextBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("下一步：填写入口地址"),
		);
		await act(async () => {
			nextBtn?.click();
		});

		// 填 http:// 时被前置拦截
		const urlInput = document.body.querySelector('input[aria-label="主入口地址"]') as HTMLInputElement | null;
		await act(async () => {
			if (urlInput) setNativeInputValue(urlInput, "http://127.0.0.1:13611");
		});
		expect(document.body.querySelector('[data-testid="pairing-wizard-https-required-warning"]')).not.toBeNull();

		// 改为 https://127.0.0.1:13611 并提交
		await act(async () => {
			if (urlInput) setNativeInputValue(urlInput, "https://127.0.0.1:13611");
		});
		const submitBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("握手并完成配对"),
		);
		await act(async () => {
			submitBtn?.click();
		});
		expect(adminQueryMocks.pairWithOwningPeerInstance).toHaveBeenCalledWith(
			expect.objectContaining({
				ingressBaseUrl: "https://127.0.0.1:13611",
				endpointKind: "local_tunnel",
			}),
		);

		// Step 3 成功页支持直接补录备用端点
		const openBackupBtn = document.body.querySelector(
			'[data-testid="pairing-wizard-open-backup-endpoint-button"]',
		) as HTMLButtonElement | null;
		expect(openBackupBtn).not.toBeNull();
		await act(async () => {
			openBackupBtn?.click();
		});
		const backupUrlInput = document.body.querySelector('input[aria-label="备用端点地址"]') as HTMLInputElement | null;
		await act(async () => {
			if (backupUrlInput) setNativeInputValue(backupUrlInput, "https://100.96.53.77:3611");
		});
		const addBackupBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("握手校验并添加备用端点"),
		);
		await act(async () => {
			addBackupBtn?.click();
		});
		expect(adminQueryMocks.updatePairedPeerEndpoints).toHaveBeenCalledWith(
			expect.objectContaining({
				instance: "peer99999999",
				ingressEndpoints: expect.arrayContaining([
					expect.objectContaining({ baseUrl: "https://100.96.53.77:3611", kind: "tailnet_direct" }),
				]),
			}),
		);
	});

	it("项目不可用说明页：撤权态按钮文案为「重新配对 / 管理连接」，点击直达目标设备", async () => {
		const onOpenPeerManagement = vi.fn();
		const revokedPeerProject = {
			id: "peer22222222~proj-1",
			name: "proj-1",
			path: "/remote/proj-1",
			availability: { status: "unavailable", reason: "owning_peer_kanban_instance_access_denied" },
			taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
			inProgressTaskDetails: [],
			crossProjectTaskSwitcherEntries: [],
			owningPeerKanbanInstance: {
				persistentKanbanInstanceId: "peer22222222",
				displayName: "M4-mini",
				grantId: "grant-x",
				reachabilityStatus: "access_denied",
				lastSuccessfulReadAtEpochMs: null,
				grantedPermissionLevel: null,
				acceptsNewTasksFromPeerInstances: null,
				releasesTasksToPeerInstances: null,
				peerProtocolVersionCompatible: null,
				reachabilityFailureReasonCode: "access_token_rejected",
			},
		} as unknown as RuntimeProjectSummary;

		await act(async () => {
			root.render(
				<UnavailableProjectRuntimeState
					project={revokedPeerProject}
					onRecheck={vi.fn()}
					onOpenPeerKanbanInstanceManagement={onOpenPeerManagement}
				/>,
			);
		});

		const btn = container.querySelector(
			'[data-testid="unavailable-peer-project-open-management-button"]',
		) as HTMLButtonElement | null;
		expect(btn?.textContent).toContain("重新配对 / 管理连接");
		await act(async () => {
			btn?.click();
		});
		expect(onOpenPeerManagement).toHaveBeenCalledWith("peer22222222", {
			expandEndpoints: false,
			highlightReason: "access_denied",
		});
	});

	it("F3 & F5 & F9: 横幅展开的端点编辑器可正常收起；未改首选时省略 activeIngressEndpointId；清空指纹露出降级勾选，明文加 pin 阻断保存", async () => {
		const pinnedFp = "aa".repeat(32);
		const pinnedPeer = makePeerLiveStatus({
			peer: {
				...makePeerLiveStatus().peer,
				ingressBaseUrl: "https://127.0.0.1:13611",
				ingressEndpoints: [
					{ id: "primary", label: "主隧道", baseUrl: "https://127.0.0.1:13611", kind: "local_tunnel" },
					{ id: "backup", label: "Tailscale", baseUrl: "https://100.96.53.77:3611", kind: "tailnet_direct" },
				],
				activeIngressEndpointId: "primary",
				tlsCertificateSha256Fingerprint: pinnedFp,
			},
			activeIngressEndpointId: "backup",
			transportSecurityMode: "tls_pinned_cert",
		});
		adminQueryMocks.updatePairedPeerEndpoints.mockResolvedValue({ peer: pinnedPeer.peer, handshake: null });

		const focusTarget = { peerId: "peer22222222", expandEndpoints: true, highlightReason: "disconnected" as const };
		await act(async () => {
			root.render(
				<PairedPeersManagementPanel
					peers={[pinnedPeer]}
					grants={[]}
					focusTarget={focusTarget}
					onRefreshAll={vi.fn().mockResolvedValue(undefined)}
					onOpenPairingWizard={vi.fn()}
					onNavigateToGrantsTab={vi.fn()}
				/>,
			);
		});

		// F3: focusTarget.expandEndpoints 初始已展开编辑器，点击「收起编辑」应能正常关闭而不被 useEffect 重新弹开
		expect(container.querySelector('[data-testid="peer-tls-fingerprint-section-peer22222222"]')).not.toBeNull();
		const collapseBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("收起编辑"),
		);
		expect(collapseBtn).toBeDefined();
		await act(async () => {
			collapseBtn?.click();
		});
		expect(container.querySelector('[data-testid="peer-tls-fingerprint-section-peer22222222"]')).toBeNull();

		// 重新展开，检验 F5（未改首选无线电按钮时保存省略 activeIngressEndpointId）和 F9（清空指纹露出降级勾选）
		const expandBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("端点与 TLS"),
		);
		await act(async () => {
			expandBtn?.click();
		});

		const saveBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("保存端点配置"),
		);
		await act(async () => {
			saveBtn?.click();
		});
		const savedPayload = adminQueryMocks.updatePairedPeerEndpoints.mock.calls.at(-1)?.[0] as Record<string, unknown>;
		expect(savedPayload).toBeDefined();
		expect("activeIngressEndpointId" in savedPayload).toBe(false);

		// 重新展开并清空固定指纹输入框 → 必须立刻露出降级确认勾选框（F9）
		const expandBtn2 = Array.from(container.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("端点与 TLS"),
		);
		await act(async () => {
			expandBtn2?.click();
		});
		const fpInput = container.querySelector(
			'input[aria-label="固定 TLS 证书 SHA-256 指纹"]',
		) as HTMLInputElement | null;
		await act(async () => {
			if (fpInput) setNativeInputValue(fpInput, "");
		});
		expect(container.textContent).toContain("我已知晓：该对端原本已固定端到端 TLS 证书指纹");

		// 切到未固定明文 + HTTPS 混合场景：填了新指纹但仍有 http:// 端点时给出清晰阻断提示，不调 API（F9）
		const mixedUnpinnedPeer = makePeerLiveStatus({
			peer: {
				...makePeerLiveStatus().peer,
				ingressEndpoints: [
					{ id: "p1", label: "HTTPS 端点", baseUrl: "https://100.96.53.77:3611", kind: "tailnet_direct" },
					{ id: "p2", label: "HTTP 端点", baseUrl: "http://192.168.1.2:3611", kind: "direct_network" },
				],
				activeIngressEndpointId: "p1",
				tlsCertificateSha256Fingerprint: null,
			},
		});
		adminQueryMocks.updatePairedPeerEndpoints.mockClear();
		await act(async () => {
			root.render(
				<PairedPeersManagementPanel
					peers={[mixedUnpinnedPeer]}
					grants={[]}
					focusTarget={{ peerId: "peer22222222", expandEndpoints: true }}
					onRefreshAll={vi.fn().mockResolvedValue(undefined)}
					onOpenPairingWizard={vi.fn()}
					onNavigateToGrantsTab={vi.fn()}
				/>,
			);
		});
		const mixedFpInput = container.querySelector(
			'input[aria-label="固定 TLS 证书 SHA-256 指纹"]',
		) as HTMLInputElement | null;
		await act(async () => {
			if (mixedFpInput) setNativeInputValue(mixedFpInput, "bb".repeat(32));
		});
		const saveMixedBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("保存端点配置"),
		);
		await act(async () => {
			saveMixedBtn?.click();
		});
		expect(adminQueryMocks.updatePairedPeerEndpoints).not.toHaveBeenCalled();
		expect(container.textContent).toContain("启用固定端到端 TLS 指纹时，所有候选端点都必须使用 https:// 地址");
	});

	it("F6 & F15: 本机面板只改端口时省略 tls 以保留并发 TLS 配置；复制走安全降级工具", async () => {
		const overview = makeOverview();
		adminQueryMocks.updateLocalInstancePeerAccessSettings.mockResolvedValue(overview);
		await act(async () => {
			root.render(
				<LocalKanbanInstancePanel overview={overview} onOverviewUpdated={vi.fn()} onOpenPairingWizard={vi.fn()} />,
			);
		});

		// F15: 点击复制实例 ID 走 writeTextToSystemClipboardWithInsecureContextFallback
		const copyIdBtn = container.querySelector('button[aria-label="复制本机持久实例 ID"]') as HTMLButtonElement | null;
		expect(copyIdBtn).not.toBeNull();
		await act(async () => {
			copyIdBtn?.click();
		});
		expect(clipboardFallbackMock.writeTextToSystemClipboardWithInsecureContextFallback).toHaveBeenCalledWith(
			"local1111111",
		);

		// F6: 仅修改端口不改 TLS 模式 → patch.ingressListener 省略 tls 字段
		const portInput = container.querySelector('input[type="number"]') as HTMLInputElement | null;
		expect(portInput).not.toBeNull();
		await act(async () => {
			if (portInput) setNativeInputValue(portInput, "3622");
		});
		const saveBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("保存入口配置"),
		);
		expect(saveBtn).toBeDefined();
		await act(async () => {
			saveBtn?.click();
		});
		expect(adminQueryMocks.updateLocalInstancePeerAccessSettings).toHaveBeenCalledWith({
			ingressListener: { host: "127.0.0.1", port: 3622 },
		});
	});

	it("F6 & F7 & F13: 配对向导保留 custom_files TLS、重复配对显示覆盖提示、签发在途锁定角色切换", async () => {
		// F6: 向导签发方 Step 1 在 custom_files 监听失败时改端口，省略 tls 不覆写自定义证书
		const customFilesOverview = makeOverview({
			settings: {
				acceptsNewTasksFromPeerInstances: false,
				releasesTasksToPeerInstances: false,
				acceptsPeerFileTransfers: false,
				ingressListener: {
					host: "127.0.0.1",
					port: 3611,
					tls: { mode: "custom_files", certFilePath: "/etc/ssl/c.crt", keyFilePath: "/etc/ssl/c.key" },
				},
			},
			activeIngressListenerInThisRuntimeProcess: null,
		});
		adminQueryMocks.updateLocalInstancePeerAccessSettings.mockResolvedValue(
			makeOverview({
				...customFilesOverview,
				activeIngressListenerInThisRuntimeProcess: customFilesOverview.settings.ingressListener,
			}),
		);
		await act(async () => {
			root.render(
				<PeerPairingWizardDialog
					open
					initialRole="issue"
					localOverview={customFilesOverview}
					existingPeers={[makePeerLiveStatus()]}
					onOpenChange={vi.fn()}
					onOverviewUpdated={vi.fn()}
					onCompleted={vi.fn().mockResolvedValue(undefined)}
				/>,
			);
		});
		const inlinePortInput = document.body.querySelector('input[type="number"]') as HTMLInputElement | null;
		await act(async () => {
			if (inlinePortInput) setNativeInputValue(inlinePortInput, "3699");
		});
		const enableBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("立即开启入口并继续"),
		);
		expect(enableBtn).toBeDefined();
		await act(async () => {
			enableBtn?.click();
		});
		expect(adminQueryMocks.updateLocalInstancePeerAccessSettings).toHaveBeenCalledWith({
			ingressListener: { host: "127.0.0.1", port: 3699 },
		});

		// F13: 切换到「连接其他设备（来访方）」并粘贴已配对 peer22222222 的配对码 → 显示覆盖替换提醒
		const pairRoleBtn = document.body.querySelector(
			'[data-testid="pairing-wizard-role-pair"]',
		) as HTMLButtonElement | null;
		expect(pairRoleBtn).not.toBeNull();
		await act(async () => {
			pairRoleBtn?.click();
		});
		const dupCode = encodeBase64UrlUtf8(
			JSON.stringify({
				pairingCodeVersion: 1,
				owningPersistentKanbanInstanceId: "peer22222222",
				owningDisplayName: "客厅 Mac mini",
				grantId: "grant-new-2",
				accessToken: "y".repeat(48),
			}),
		);
		const textarea = document.body.querySelector('textarea[aria-label="一次性配对码"]') as HTMLTextAreaElement | null;
		await act(async () => {
			if (textarea) setNativeInputValue(textarea, dupCode);
		});
		expect(
			document.body.querySelector('[data-testid="pairing-wizard-replace-existing-peer-warning"]')?.textContent,
		).toContain("客厅 Mac mini");

		// F7: 切回签发方，在 issuePeerAccessGrant 在途期间禁用角色切换按钮
		let resolveIssue!: (value: unknown) => void;
		adminQueryMocks.issuePeerAccessGrant.mockReturnValue(
			new Promise((resolve) => {
				resolveIssue = resolve;
			}),
		);
		await act(async () => {
			root.render(
				<PeerPairingWizardDialog
					open={false}
					initialRole="issue"
					localOverview={makeOverview()}
					existingPeers={[]}
					onOpenChange={vi.fn()}
					onOverviewUpdated={vi.fn()}
					onCompleted={vi.fn().mockResolvedValue(undefined)}
				/>,
			);
		});
		await act(async () => {
			root.render(
				<PeerPairingWizardDialog
					open
					initialRole="issue"
					localOverview={makeOverview()}
					existingPeers={[]}
					onOpenChange={vi.fn()}
					onOverviewUpdated={vi.fn()}
					onCompleted={vi.fn().mockResolvedValue(undefined)}
				/>,
			);
		});
		const step1NextBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("下一步：命名与定权"),
		);
		await act(async () => {
			step1NextBtn?.click();
		});
		const nameInput = document.body.querySelector('input[aria-label="来访设备备注名"]') as HTMLInputElement | null;
		expect(nameInput).not.toBeNull();
		await act(async () => {
			if (nameInput) setNativeInputValue(nameInput, "新设备");
		});
		const generateBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("签发一次性配对码"),
		);
		expect(generateBtn).toBeDefined();
		await act(async () => {
			generateBtn?.click();
		});
		const pairRoleBtnWhileIssuing = document.body.querySelector(
			'[data-testid="pairing-wizard-role-pair"]',
		) as HTMLButtonElement | null;
		expect(pairRoleBtnWhileIssuing).not.toBeNull();
		expect(pairRoleBtnWhileIssuing?.disabled).toBe(true);
		await act(async () => {
			resolveIssue({
				grant: makeGrant(),
				pairingCode: "dummy-code",
				tlsCertificateSha256Fingerprint: null,
			});
		});
	});

	it("F12: 切换日志筛选只局部拉取 accessLog，不重载 overview/peers/grants，再次打开面板不重复拉取日志", async () => {
		function HookHarness({
			enabled,
			includeAccessLog,
			grantFilter,
		}: {
			enabled: boolean;
			includeAccessLog: boolean;
			grantFilter: string | null;
		}) {
			usePeerKanbanInstanceAdminData({
				enabled,
				includeAccessLog,
				accessLogGrantIdFilter: grantFilter,
			});
			return null;
		}

		// 1. 首次在 Grants 页签打开（enabled=true, includeAccessLog=true）：各接口恰好拉取 1 次
		await act(async () => {
			root.render(<HookHarness enabled includeAccessLog grantFilter={null} />);
		});
		expect(adminQueryMocks.fetchLocalInstancePeerAccessOverview).toHaveBeenCalledTimes(1);
		expect(adminQueryMocks.fetchPairedPeersWithLiveStatus).toHaveBeenCalledTimes(1);
		expect(adminQueryMocks.fetchIssuedPeerAccessGrantsWithMetadata).toHaveBeenCalledTimes(1);
		expect(adminQueryMocks.fetchPeerIngressAccessLog).toHaveBeenCalledTimes(1);

		// 2. 切换 grant 筛选：只多拉 1 次 accessLog，overview/peers/grants 次数保持为 1
		await act(async () => {
			root.render(<HookHarness enabled includeAccessLog grantFilter="grant-1" />);
		});
		expect(adminQueryMocks.fetchLocalInstancePeerAccessOverview).toHaveBeenCalledTimes(1);
		expect(adminQueryMocks.fetchPairedPeersWithLiveStatus).toHaveBeenCalledTimes(1);
		expect(adminQueryMocks.fetchIssuedPeerAccessGrantsWithMetadata).toHaveBeenCalledTimes(1);
		expect(adminQueryMocks.fetchPeerIngressAccessLog).toHaveBeenCalledTimes(2);

		// 3. 关闭后再次打开面板：accessLog 只再拉 1 次（总计 3 次，非重复 4 次）
		await act(async () => {
			root.render(<HookHarness enabled={false} includeAccessLog grantFilter="grant-1" />);
		});
		await act(async () => {
			root.render(<HookHarness enabled includeAccessLog grantFilter="grant-1" />);
		});
		expect(adminQueryMocks.fetchLocalInstancePeerAccessOverview).toHaveBeenCalledTimes(2);
		expect(adminQueryMocks.fetchPeerIngressAccessLog).toHaveBeenCalledTimes(3);

		// 4. FR6: 再次打开且整页刷新尚在途期间切换筛选，仅对新筛选发 1 次日志请求，刷新收尾不再补发第二次
		let resolvePendingOverview!: (value: LocalInstancePeerAccessOverview) => void;
		adminQueryMocks.fetchLocalInstancePeerAccessOverview.mockReturnValueOnce(
			new Promise<LocalInstancePeerAccessOverview>((resolve) => {
				resolvePendingOverview = resolve;
			}),
		);
		await act(async () => {
			root.render(<HookHarness enabled={false} includeAccessLog grantFilter={null} />);
		});
		await act(async () => {
			root.render(<HookHarness enabled includeAccessLog grantFilter={null} />);
		});
		await act(async () => {
			root.render(<HookHarness enabled includeAccessLog grantFilter="grant-2" />);
		});
		expect(adminQueryMocks.fetchPeerIngressAccessLog).toHaveBeenCalledTimes(4);
		await act(async () => {
			resolvePendingOverview(makeOverview());
		});
		expect(adminQueryMocks.fetchPeerIngressAccessLog).toHaveBeenCalledTimes(4);
	});

	it("FR3 & FR5: 开启入口在途取消向导重开不锁死按钮；顶栏弹窗空列表打开后收到新设备推流立即展示", async () => {
		// FR3: 开启入口请求在途期间取消关闭向导，重开后按钮与角色切换恢复可用
		let resolveEnable!: (value: LocalInstancePeerAccessOverview) => void;
		adminQueryMocks.updateLocalInstancePeerAccessSettings.mockReturnValueOnce(
			new Promise<LocalInstancePeerAccessOverview>((resolve) => {
				resolveEnable = resolve;
			}),
		);
		const closedOverview = makeOverview({
			settings: {
				acceptsNewTasksFromPeerInstances: false,
				releasesTasksToPeerInstances: false,
				acceptsPeerFileTransfers: false,
				ingressListener: null,
			},
			activeIngressListenerInThisRuntimeProcess: null,
		});
		const onOpenChange = vi.fn();
		await act(async () => {
			root.render(
				<PeerPairingWizardDialog
					open
					initialRole="issue"
					localOverview={closedOverview}
					onOpenChange={onOpenChange}
					onOverviewUpdated={vi.fn()}
					onCompleted={vi.fn().mockResolvedValue(undefined)}
				/>,
			);
		});
		const enableBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
			btn.textContent?.includes("立即开启入口并继续"),
		);
		await act(async () => {
			enableBtn?.click();
		});
		const cancelBtn = Array.from(document.body.querySelectorAll("button")).find(
			(btn) => btn.textContent?.trim() === "取消",
		);
		await act(async () => {
			cancelBtn?.click();
		});
		expect(onOpenChange).toHaveBeenCalledWith(false);
		await act(async () => {
			root.render(
				<PeerPairingWizardDialog
					open={false}
					initialRole="issue"
					localOverview={closedOverview}
					onOpenChange={onOpenChange}
					onOverviewUpdated={vi.fn()}
					onCompleted={vi.fn().mockResolvedValue(undefined)}
				/>,
			);
		});
		await act(async () => {
			root.render(
				<PeerPairingWizardDialog
					open
					initialRole="issue"
					localOverview={closedOverview}
					onOpenChange={onOpenChange}
					onOverviewUpdated={vi.fn()}
					onCompleted={vi.fn().mockResolvedValue(undefined)}
				/>,
			);
		});
		const rolePairAfterReopen = document.body.querySelector(
			'[data-testid="pairing-wizard-role-pair"]',
		) as HTMLButtonElement | null;
		expect(rolePairAfterReopen?.disabled).toBe(false);
		await act(async () => {
			resolveEnable(makeOverview());
		});

		// FR5: 顶栏弹窗初始拉到空列表（lastRefreshedAtEpochMs !== null），随后 projects 推流新增对端设备，弹窗立即展示该设备
		adminQueryMocks.fetchPairedPeersWithLiveStatus.mockResolvedValueOnce([]);
		function PopoverHarness({ projects }: { projects: RuntimeProjectSummary[] }) {
			const controller = usePeerKanbanInstanceManagementPanel(projects);
			return (
				<>
					<TopBarPeerKanbanInstanceStatusControl controller={controller} isMobile={false} />
					<PeerKanbanInstanceManagementDialog controller={controller} />
				</>
			);
		}
		await act(async () => {
			root.render(<PopoverHarness projects={[]} />);
		});
		const trigger = container.querySelector(
			'[data-testid="top-bar-peer-instance-status-trigger"]',
		) as HTMLButtonElement | null;
		await act(async () => {
			trigger?.click();
		});
		expect(document.body.textContent).toContain("尚未配对其他设备");

		const newlyStreamedProject = {
			id: "peer77777777~proj-new",
			name: "proj-new",
			path: "/remote/proj-new",
			availability: { status: "available" },
			taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
			inProgressTaskDetails: [],
			crossProjectTaskSwitcherEntries: [],
			owningPeerKanbanInstance: {
				persistentKanbanInstanceId: "peer77777777",
				displayName: "新配对的 M4 Studio",
				grantId: "grant-new-77",
				reachabilityStatus: "reachable",
				lastSuccessfulReadAtEpochMs: Date.now(),
				grantedPermissionLevel: "operate",
				acceptsNewTasksFromPeerInstances: true,
				releasesTasksToPeerInstances: false,
				peerProtocolVersionCompatible: true,
				reachabilityFailureReasonCode: null,
				activeIngressEndpointId: "primary",
				activeIngressEndpointLabel: "Tailscale 直连",
				activeIngressEndpointBaseUrl: "https://100.96.53.88:3611",
				transportSecurityMode: "tls_pinned_cert",
				activeStateTransport: "state_stream_ws",
			},
		} as unknown as RuntimeProjectSummary;
		await act(async () => {
			root.render(<PopoverHarness projects={[newlyStreamedProject]} />);
		});
		expect(document.body.textContent).toContain("新配对的 M4 Studio");
	});
});
