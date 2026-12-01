import { ArrowDownUp, Layers } from "lucide-react";
import type { ReactElement } from "react";
import { KanbanInstanceDeviceChip, useKanbanInstanceDeviceLabels } from "@/components/kanban-instance-device-label";
import { sameRepositoryMergedBoardViewControlsAnchorKey } from "@/components/post-deploy-verification/verification-anchor-registry";
import { useSameRepositoryMergedBoardSiblingTaskCards } from "@/components/same-repository-merged-board-sibling-task-cards";
import { cn } from "@/components/ui/cn";
import type { SameRepositoryMemberBoardReadStatus } from "@/hooks/use-same-repository-member-boards-read-from-runtime";
import type { SameRepositoryMergedBoardCardOrdering } from "@/state/same-repository-merged-board";
import type { OwningKanbanInstanceDevice } from "@/utils/same-repository-projects-across-kanban-instances";

// 同源项目合成看板的视图控件（9256f 第二轮）：列内排序切换、按设备筛选（chip 带进行中的卡数）、各设备的读取状态。
// 主看板放在置顶板上方，Focus View 放在左栏固定区；两处读同一份 Provider 值，不在合成看板里时不渲染。

export interface SameRepositoryMergedBoardViewControlsDevice {
	deviceKey: string;
	device: OwningKanbanInstanceDevice;
	workspaceId: string;
	isPrimary: boolean;
	isHidden: boolean;
	isReadOnly: boolean;
	activeTaskCardCount: number;
	// 主成员恒为 "loaded"（来自状态流）。
	readStatus: SameRepositoryMemberBoardReadStatus;
}

export interface SameRepositoryMergedBoardViewControlsModel {
	repositoryGroupKey: string;
	cardOrdering: SameRepositoryMergedBoardCardOrdering;
	onCardOrderingChange: (cardOrdering: SameRepositoryMergedBoardCardOrdering) => void;
	devices: readonly SameRepositoryMergedBoardViewControlsDevice[];
	onToggleDeviceVisibility: (deviceKey: string) => void;
	onShowAllDevices: () => void;
	hiddenTaskCardCount: number;
}

const CARD_ORDERING_LABELS: Record<SameRepositoryMergedBoardCardOrdering, { text: string; title: string }> = {
	interleaved_by_recent_update: {
		text: "按更新混排",
		title: "各设备的卡按最近更新时间交错排列；每台设备内部的先后不变。同列拖动只调整与同设备卡的相对位置。",
	},
	segmented_by_device_local_first: {
		text: "按设备分段",
		title: "本机的卡排在前，其他设备的卡依次在后，每段保持那台设备自己的顺序。",
	},
};

function describeMemberReadStatus(device: SameRepositoryMergedBoardViewControlsDevice): string | null {
	if (device.isPrimary) return null;
	switch (device.readStatus) {
		case "loading":
			return "读取中";
		case "failed":
			return "读取失败，显示上一份";
		case "paused":
			return "暂不可读，显示上一份";
		case "loaded":
			return device.isReadOnly ? "只读" : null;
	}
}

export function SameRepositoryMergedBoardViewControls({ className }: { className?: string }): ReactElement | null {
	const context = useSameRepositoryMergedBoardSiblingTaskCards();
	const { localKanbanInstanceDisplayName } = useKanbanInstanceDeviceLabels();
	const model = context?.viewControls;
	if (!model) return null;
	const nextOrdering: SameRepositoryMergedBoardCardOrdering =
		model.cardOrdering === "interleaved_by_recent_update"
			? "segmented_by_device_local_first"
			: "interleaved_by_recent_update";
	const visibleDeviceCount = model.devices.filter((device) => !device.isHidden).length;
	return (
		<div
			data-testid="same-repository-merged-board-view-controls"
			data-verification-anchor={sameRepositoryMergedBoardViewControlsAnchorKey()}
			className={cn("flex min-w-0 flex-wrap items-center gap-1.5 px-2 text-[11px] text-text-secondary", className)}
		>
			<span className="inline-flex items-center gap-1" title="这个仓库在多台设备上都有项目，卡合在同一组列里">
				<Layers size={12} aria-hidden />
				多设备
			</span>
			<button
				type="button"
				className="inline-flex cursor-pointer items-center gap-1 rounded-sm px-1 py-0.5 hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent"
				title={`${CARD_ORDERING_LABELS[model.cardOrdering].title}\n点击切换为「${CARD_ORDERING_LABELS[nextOrdering].text}」`}
				aria-label={`列内排序：${CARD_ORDERING_LABELS[model.cardOrdering].text}，点击切换为${CARD_ORDERING_LABELS[nextOrdering].text}`}
				onClick={() => model.onCardOrderingChange(nextOrdering)}
			>
				<ArrowDownUp size={12} aria-hidden />
				{CARD_ORDERING_LABELS[model.cardOrdering].text}
			</button>
			<div role="group" aria-label="显示哪些设备的卡" className="flex min-w-0 flex-wrap items-center gap-1">
				{model.devices.map((device) => {
					const status = describeMemberReadStatus(device);
					const isLastVisible = !device.isHidden && visibleDeviceCount === 1;
					return (
						<span
							key={device.deviceKey}
							className={cn("inline-flex items-center gap-0.5", device.isHidden && "opacity-50")}
							data-same-repository-merged-board-device={device.deviceKey}
							data-same-repository-merged-board-device-hidden={device.isHidden ? "true" : undefined}
						>
							<KanbanInstanceDeviceChip
								device={device.device}
								localKanbanInstanceDisplayName={localKanbanInstanceDisplayName}
								isActive={!device.isHidden}
								ariaLabel={
									device.isHidden
										? "显示这台设备的卡"
										: isLastVisible
											? "至少保留一台设备的卡"
											: "隐藏这台设备的卡"
								}
								onSelect={() => {
									if (!isLastVisible) model.onToggleDeviceVisibility(device.deviceKey);
								}}
							/>
							<span className="tabular-nums" title="这台设备上未结案的卡（不含 Done、搁置与已迁出）">
								{device.activeTaskCardCount}
							</span>
							{status ? (
								<span
									className={cn(
										device.readStatus === "failed" || device.readStatus === "paused"
											? "text-status-orange"
											: "text-text-tertiary",
									)}
								>
									{status}
								</span>
							) : null}
						</span>
					);
				})}
			</div>
			{model.hiddenTaskCardCount > 0 ? (
				<button
					type="button"
					className="cursor-pointer rounded-sm px-1 py-0.5 text-text-tertiary hover:bg-surface-2 hover:text-text-primary"
					onClick={model.onShowAllDevices}
				>
					已隐藏 {model.hiddenTaskCardCount} 张 · 全部显示
				</button>
			) : null}
		</div>
	);
}
