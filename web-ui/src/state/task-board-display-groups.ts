import { isTaskCardMovedOutToPeerInstance } from "@runtime-contract";
import type { BoardCard } from "@/types";

// 卡不显示在它的真实 Stage 里（搁置，或已迁到另一台实例的墓碑卡；统一任务视图里它们各有独立分区）：
// 批量启动、自动列流转都不算它。
export function isTaskCardDisplayedOutsideItsStage(card: BoardCard): boolean {
	return card.taskShelvingState?.isShelved === true || isTaskCardMovedOutToPeerInstance(card);
}
