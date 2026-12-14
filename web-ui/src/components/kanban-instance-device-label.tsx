import { House, MonitorSmartphone } from "lucide-react";
import { createContext, type ReactElement, type ReactNode, useContext, useEffect, useMemo, useState } from "react";

import { cn } from "@/components/ui/cn";
import {
	getCachedLocalKanbanInstanceIdentity,
	readLocalKanbanInstanceIdentity,
	subscribeLocalKanbanInstanceIdentity,
} from "@/runtime/local-kanban-instance-identity-query";
import type { RuntimeProjectSummary } from "@/runtime/types";
import {
	buildOwningKanbanInstanceDeviceByWorkspaceIdForTaskLabels,
	type OwningKanbanInstanceDevice,
} from "@/utils/same-repository-projects-across-kanban-instances";

// 跨实例统一看板的设备标注（9256f）：同一仓库在多台设备上合成一项后，卡片与列表条目要写明各自在哪台设备。
// 本机用绿色描边加浅绿底、房子图标写「本机」，远端用蓝底与设备图标写设备名（读不到时橙色并写明离线），一眼能分清。

interface KanbanInstanceDeviceLabels {
	// 需要标注设备的项目 → 所属设备。列表里有其他设备的项目时含全部项目，否则为空。
	deviceByWorkspaceId: ReadonlyMap<string, OwningKanbanInstanceDevice>;
	// 本机的显示名（例如 ws-b）。没有已配对设备的项目时不去读，读不到时为 null，只写「本机」。
	localKanbanInstanceDisplayName: string | null;
}

const KanbanInstanceDeviceLabelContext = createContext<KanbanInstanceDeviceLabels>({
	deviceByWorkspaceId: new Map(),
	localKanbanInstanceDisplayName: null,
});

export function useKanbanInstanceDeviceLabels(): KanbanInstanceDeviceLabels {
	return useContext(KanbanInstanceDeviceLabelContext);
}

export function useOwningKanbanInstanceDeviceForTaskLabel(
	workspaceId: string | null | undefined,
): OwningKanbanInstanceDevice | null {
	return useContext(KanbanInstanceDeviceLabelContext).deviceByWorkspaceId.get(workspaceId ?? "") ?? null;
}

// 卡面在整张卡上区分设备（9256f 第二轮，用户选定）：本机的卡保持常态；其他设备的卡改用虚线外框、底色略暗，
// 表示「不在这台机器上执行」。没配对过其他设备时标注映射为空，所有卡都是常态。
// 类名与常态的底色、描边互斥使用（cn 不做 tailwind-merge，同一属性的两个类谁生效取决于样式表顺序）。
export const TASK_CARD_SURFACE_TONE_CLASS_NAMES_ON_ANOTHER_KANBAN_INSTANCE = {
	// 完整卡：保留 1px 边框宽度（不改测量尺寸），只换线型、颜色与底色。
	fullCard: "border-dashed border-text-secondary/55 bg-surface-1",
	// 紧凑行与跨项目精简行：常态用 inset ring；虚线改用不占布局的 outline，向内收 1px 与 ring 同位。
	compactRow: "bg-surface-0/45 outline-1 outline-dashed -outline-offset-1 outline-text-secondary/55",
	// All projects 切换面板里悬停展开的行副本：浮在其他行之上，底色必须不透明（与本机行副本的 bg-surface-2 同理）。
	compactRowExpandedOverOtherRows: "bg-surface-1 outline-1 outline-dashed -outline-offset-1 outline-text-secondary/55",
} as const;

export function useIsTaskOwnedByAnotherKanbanInstance(workspaceId: string | null | undefined): boolean {
	return useOwningKanbanInstanceDeviceForTaskLabel(workspaceId)?.kind === "peer";
}

export function isOwningKanbanInstanceDeviceReadOnlyForCardMutations(
	device: OwningKanbanInstanceDevice | null,
): boolean {
	if (!device || device.kind !== "peer") return false;
	if (device.reachabilityStatus !== "reachable") return true;
	if (device.peerProtocolVersionCompatible === false) return true;
	return device.grantedPermissionLevel === "read" || device.grantedPermissionLevel == null;
}

export function useIsTaskOwnedByReadOnlyOrDisconnectedPeerInstance(workspaceId: string | null | undefined): boolean {
	return isOwningKanbanInstanceDeviceReadOnlyForCardMutations(useOwningKanbanInstanceDeviceForTaskLabel(workspaceId));
}

// projects 每次广播都换引用：只按影响标注的字段重算，免得每张卡跟着每次广播重渲染。上次成功读取时间只在离线时
// 显示，在线时不进签名（目录每 10 秒读一次，它每次都变）。
function deviceLabelRelevantSignature(projects: readonly RuntimeProjectSummary[]): string {
	return JSON.stringify(
		projects.map((project) => {
			const owner = project.owningPeerKanbanInstance;
			return owner
				? [
						project.id,
						owner.persistentKanbanInstanceId,
						owner.displayName,
						owner.reachabilityStatus,
						owner.reachabilityStatus === "reachable" ? null : owner.lastSuccessfulReadAtEpochMs,
						owner.grantedPermissionLevel ?? null,
						owner.peerProtocolVersionCompatible ?? null,
					]
				: [project.id];
		}),
	);
}

// 本机的显示名。只在列表里有其他设备的项目时才去读（读身份会在没有身份时生成一份，不为不用跨实例的人做这件事）；
// 同时订阅本机身份缓存更新，用户在管理面板里修改本机显示名后立即刷新徽标，无需整页刷新。
export function useLocalKanbanInstanceDisplayName(enabled: boolean, retryKey?: unknown): string | null {
	const [localKanbanInstanceDisplayName, setLocalKanbanInstanceDisplayName] = useState<string | null>(() =>
		enabled ? (getCachedLocalKanbanInstanceIdentity()?.displayName ?? null) : null,
	);
	useEffect(() => {
		if (!enabled) return;
		const cached = getCachedLocalKanbanInstanceIdentity();
		if (cached) {
			setLocalKanbanInstanceDisplayName(cached.displayName);
		}
		const unsubscribe = subscribeLocalKanbanInstanceIdentity((identity) => {
			setLocalKanbanInstanceDisplayName(identity?.displayName ?? null);
		});
		let isCurrent = true;
		if (!cached) {
			void readLocalKanbanInstanceIdentity().then((identity) => {
				if (isCurrent && identity) setLocalKanbanInstanceDisplayName(identity.displayName);
			});
		}
		return () => {
			isCurrent = false;
			unsubscribe();
		};
	}, [enabled, retryKey]);
	return enabled ? localKanbanInstanceDisplayName : null;
}

export function KanbanInstanceDeviceLabelProvider({
	projects,
	children,
}: {
	projects: readonly RuntimeProjectSummary[];
	children: ReactNode;
}): ReactElement {
	const signature = deviceLabelRelevantSignature(projects);
	// 按签名重算：projects 引用变化但内容不变时沿用上一份。
	const deviceByWorkspaceId = useMemo(
		() => buildOwningKanbanInstanceDeviceByWorkspaceIdForTaskLabels(projects),
		[signature],
	);
	const localKanbanInstanceDisplayName = useLocalKanbanInstanceDisplayName(deviceByWorkspaceId.size > 0, signature);
	const value = useMemo(
		() => ({ deviceByWorkspaceId, localKanbanInstanceDisplayName }),
		[deviceByWorkspaceId, localKanbanInstanceDisplayName],
	);
	return (
		<KanbanInstanceDeviceLabelContext.Provider value={value}>{children}</KanbanInstanceDeviceLabelContext.Provider>
	);
}

function describeUnreachablePeerStatus(device: Extract<OwningKanbanInstanceDevice, { kind: "peer" }>): string | null {
	if (device.reachabilityStatus === "reachable") return null;
	return device.reachabilityStatus === "access_denied" ? "访问被拒" : "离线";
}

export function describeOwningKanbanInstanceDevice(
	device: OwningKanbanInstanceDevice,
	localKanbanInstanceDisplayName: string | null,
): string {
	if (device.kind === "local")
		return localKanbanInstanceDisplayName ? `本机 · ${localKanbanInstanceDisplayName}` : "本机";
	const status = describeUnreachablePeerStatus(device);
	return status ? `${device.displayName} · ${status}` : device.displayName;
}

/**
 * 一枚设备徽标。本机：绿色实心描边、房子图标、文字「本机」；远端：蓝色、设备图标、设备名（读不到时橙色并标离线）。
 * 给了 onSelect 时渲染成按钮（项目列表里切到这台设备上的那个项目），否则是只读标签。
 */
export function KanbanInstanceDeviceChip({
	device,
	localKanbanInstanceDisplayName,
	size = "sm",
	isActive = false,
	onSelect,
	ariaLabel,
	className,
}: {
	device: OwningKanbanInstanceDevice;
	localKanbanInstanceDisplayName: string | null;
	size?: "xs" | "sm";
	isActive?: boolean;
	onSelect?: () => void;
	// 按钮形态的读屏文案；缺省是「打开在…上的这个项目」（项目列表里的用法）。
	ariaLabel?: string;
	className?: string;
}): ReactElement {
	const text = describeOwningKanbanInstanceDevice(device, localKanbanInstanceDisplayName);
	const peerStatus = device.kind === "peer" ? describeUnreachablePeerStatus(device) : null;
	const lastRead =
		device.kind === "peer"
			? device.lastSuccessfulReadAtEpochMs === null
				? "尚未成功读取过"
				: `上次成功读取：${new Date(device.lastSuccessfulReadAtEpochMs).toLocaleString()}`
			: null;
	const title =
		device.kind === "local"
			? `在本机${localKanbanInstanceDisplayName ? `（${localKanbanInstanceDisplayName}）` : ""}上，由本机保存和执行`
			: peerStatus
				? `「${device.displayName}」${peerStatus}，显示的是旧数据。${lastRead}`
				: `在「${device.displayName}」上，任务与会话由它保存和执行`;
	const toneClassName =
		device.kind === "local"
			? "border border-status-green/70 bg-status-green/20 text-status-green"
			: peerStatus
				? "border border-transparent bg-status-orange/20 text-status-orange"
				: "border border-transparent bg-status-blue/20 text-status-blue";
	const iconSize = size === "xs" ? 9 : 10;
	const content = (
		<>
			{device.kind === "local" ? (
				<House size={iconSize} className="shrink-0" aria-hidden />
			) : (
				<MonitorSmartphone size={iconSize} className="shrink-0" aria-hidden />
			)}
			{device.kind === "peer" && peerStatus ? (
				<span className="inline-flex min-w-0 max-w-[9rem] items-center">
					<span className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">{device.displayName}</span>
					<span data-owning-kanban-instance-device-status="" className="shrink-0 whitespace-nowrap">
						{" · "}
						{peerStatus}
					</span>
				</span>
			) : (
				<span className="min-w-0 max-w-[9rem] overflow-hidden text-ellipsis whitespace-nowrap">{text}</span>
			)}
		</>
	);
	const sharedClassName = cn(
		"inline-flex shrink-0 items-center gap-1 rounded-full font-semibold",
		size === "xs" ? "px-1 py-0 text-[9px] leading-[1.4]" : "px-1.5 py-px text-[10px]",
		toneClassName,
		isActive && "ring-1 ring-text-primary/70",
		className,
	);
	const dataAttributes = {
		"data-owning-kanban-instance-device": device.kind,
		"data-owning-kanban-instance-device-name": device.kind === "peer" ? device.displayName : "local",
	};
	if (onSelect) {
		return (
			<button
				type="button"
				{...dataAttributes}
				title={title}
				aria-label={ariaLabel ?? `打开在${text}上的这个项目`}
				aria-pressed={isActive}
				className={cn(sharedClassName, "cursor-pointer hover:brightness-125")}
				onClick={(event) => {
					event.stopPropagation();
					onSelect();
				}}
				onKeyDown={(event) => event.stopPropagation()}
			>
				{content}
			</button>
		);
	}
	// 远端的标识带可达状态（离线时附上次成功读取时间），按 status 读出；本机的只是说明。
	if (device.kind === "peer") {
		return (
			<span
				{...dataAttributes}
				role="status"
				title={title}
				aria-label={peerStatus ? `所属设备：${text}。${lastRead}` : `所属设备：${text}`}
				className={sharedClassName}
			>
				{content}
			</span>
		);
	}
	return (
		<span {...dataAttributes} role="note" title={title} aria-label={`所属设备：${text}`} className={sharedClassName}>
			{content}
		</span>
	);
}

// 卡片与任务条目上的设备标注：只在这个项目需要标注时渲染（见 buildOwningKanbanInstanceDeviceByWorkspaceIdForTaskLabels）。
export function TaskOwningKanbanInstanceDeviceChip({
	workspaceId,
	className,
}: {
	workspaceId: string | null | undefined;
	className?: string;
}): ReactElement | null {
	const { localKanbanInstanceDisplayName } = useKanbanInstanceDeviceLabels();
	const device = useOwningKanbanInstanceDeviceForTaskLabel(workspaceId);
	if (!device) return null;
	return (
		<KanbanInstanceDeviceChip
			device={device}
			localKanbanInstanceDisplayName={localKanbanInstanceDisplayName}
			size="xs"
			className={className}
		/>
	);
}
