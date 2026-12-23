import { PanelBottomClose } from "lucide-react";
import { type ReactElement, useCallback, useRef } from "react";

import { TerminalMouseWheelScrollButtons } from "@/components/detail-panels/terminal-mouse-wheel-scroll-buttons";
import { TerminalVirtualKeyCapButton } from "@/components/detail-panels/terminal-virtual-key-cap-button";
import { useSharedMobileFocusViewCollapsibleControls } from "@/hooks/use-mobile-focus-view-collapsible-controls";
import { useTerminalVirtualControlKeyDispatch } from "@/hooks/use-terminal-virtual-control-key-dispatch";
import {
	resolveHarnessSpecificControlKeyDefinition,
	TERMINAL_CONTROL_KEY_DEFINITIONS_BY_ID,
	TERMINAL_VIRTUAL_KEY_BAR_ACTION_KEY_IDS,
	TERMINAL_VIRTUAL_KEY_BAR_DIRECTIONAL_CLUSTER_ROWS,
	TERMINAL_VIRTUAL_KEY_BAR_SUBMIT_KEY_ID,
} from "@/terminal/terminal-control-key-sequences";
import { getTerminalController } from "@/terminal/terminal-controller-registry";
import { usePublishTerminalVirtualKeyBarViewportBottomInset } from "@/terminal/terminal-virtual-key-bar-viewport-bottom-inset";

/** 键帽高度。低于 44px 共享下限是刻意的，理由见 `TerminalVirtualKeyCapButton` 的注释。 */
const KEY_CAP_HEIGHT_CLASS_NAME = "h-9";
/** 整排统一总高：两个 h-9（36px）加中间 2px 间隙 = 74px，确保动作键、方向键、提交列、滚轮与收起按钮严格齐平。 */
const FULL_BAR_HEIGHT_CLASS_NAME = "h-[74px]";

// 320px 预算：内边距 12 + 动作键 ≤98 + 方向簇 88 + 提交列 36 + 滚轮 36 + 收起列 28 + 组间隙 8 = 306px ≤ 320px。
// 360px / 480px 起逐步恢复较宽键帽，保持对称倒 T 几何且绝不横向溢出。

interface TerminalVirtualKeyInputBarProps {
	taskId: string;
	agentId?: string | null;
	disabled?: boolean;
	onScrollByMouseWheelLines?: (lineDelta: number) => void;
	scrollInteractionIdentity?: string;
	terminalInputTargetIdentity?: string;
	isTerminalKeyInputInteractive?: boolean;
}

/**
 * 触屏软键盘上不存在的终端控制键的代理面板。
 *
 * 移动端读 agent TUI 时最缺的三件事各对应这里的一组键：中断/清行（Ctrl+C）、短按单次 ESC / 长按 400ms
 * 双次 ESC 进入 rewind、以及在 AskUserQuestion / rewind 列表里移动光标并确认（方向键 + Enter）。
 * 对跨 harness 差异化的单一高频动作（如 Antigravity CLI 的 Alt+M 立刻发送），按用途映射并
 * 与 Enter 成对放在提交列中，不额外增加高度与宽度。
 *
 * 布局各组严格等高（74px）：左为 2×2 动作键，中为对称倒 T 方向键簇 + 提交列，右为滚轮组与独立收起列
 * （与收起态右下角展开按钮同侧呼应）。
 */
export function TerminalVirtualKeyInputBar({
	taskId,
	agentId = null,
	disabled,
	onScrollByMouseWheelLines,
	scrollInteractionIdentity = taskId,
	terminalInputTargetIdentity = taskId,
	isTerminalKeyInputInteractive = true,
}: TerminalVirtualKeyInputBarProps): ReactElement {
	const barElementRef = useRef<HTMLDivElement | null>(null);
	usePublishTerminalVirtualKeyBarViewportBottomInset(barElementRef);
	const controls = useSharedMobileFocusViewCollapsibleControls();
	const scrollByMouseWheelLines = useCallback(
		(lineDelta: number) => {
			if (onScrollByMouseWheelLines) onScrollByMouseWheelLines(lineDelta);
			else getTerminalController(taskId)?.scrollByMouseWheelLines?.(lineDelta);
		},
		[onScrollByMouseWheelLines, taskId],
	);

	const handlePressKey = useTerminalVirtualControlKeyDispatch({
		taskId,
		terminalInputTargetIdentity,
		isInteractive: !disabled && isTerminalKeyInputInteractive,
	});
	const pressResetKey = `${taskId}:${terminalInputTargetIdentity}:${disabled ? "1" : "0"}:${isTerminalKeyInputInteractive ? "1" : "0"}`;
	const steerImmediatelyKeyDefinition = resolveHarnessSpecificControlKeyDefinition(agentId, "steer_immediately");

	return (
		<div
			ref={barElementRef}
			className="flex shrink-0 flex-col border-t border-border bg-surface-1 px-1.5 min-[360px]:px-2 py-1.5 pb-[max(0.375rem,env(safe-area-inset-bottom))]"
			data-terminal-virtual-key-input-bar=""
		>
			<div className="flex items-center justify-between gap-0.5 min-[360px]:gap-1">
				<div className="grid shrink-0 grid-cols-2 gap-0.5" data-terminal-virtual-key-group="action">
					{TERMINAL_VIRTUAL_KEY_BAR_ACTION_KEY_IDS.map((keyId) => (
						<TerminalVirtualKeyCapButton
							key={keyId}
							keyDefinition={TERMINAL_CONTROL_KEY_DEFINITIONS_BY_ID[keyId]}
							onPressKey={handlePressKey}
							disabled={disabled}
							pressResetKey={pressResetKey}
							className={`${KEY_CAP_HEIGHT_CLASS_NAME} min-w-[38px] min-[360px]:min-w-[42px] min-[480px]:min-w-[58px] whitespace-nowrap px-0.5 min-[360px]:px-1 text-[10px] min-[360px]:text-[11px]`}
						/>
					))}
				</div>
				<div className="flex shrink-0 items-center gap-0.5 min-[360px]:gap-1">
					<div className="grid shrink-0 grid-cols-3 gap-0.5" data-terminal-virtual-key-group="directional">
						{TERMINAL_VIRTUAL_KEY_BAR_DIRECTIONAL_CLUSTER_ROWS.flatMap((clusterRow, clusterRowIndex) =>
							clusterRow.map((keyId, columnIndex) =>
								keyId === null ? (
									// 倒 T 形的空位。渲染成空 div 而不是靠 col-start 定位，网格结构一眼可读。
									<div key={`empty-${clusterRowIndex}-${columnIndex}`} aria-hidden="true" />
								) : (
									<TerminalVirtualKeyCapButton
										key={keyId}
										keyDefinition={TERMINAL_CONTROL_KEY_DEFINITIONS_BY_ID[keyId]}
										onPressKey={handlePressKey}
										disabled={disabled}
										pressResetKey={pressResetKey}
										className={`${KEY_CAP_HEIGHT_CLASS_NAME} w-7 min-[360px]:w-8 min-[480px]:w-10 text-sm`}
									/>
								),
							),
						)}
					</div>
					<div className="flex shrink-0 flex-col gap-0.5" data-terminal-virtual-key-group="submit">
						{steerImmediatelyKeyDefinition ? (
							<>
								<TerminalVirtualKeyCapButton
									keyDefinition={steerImmediatelyKeyDefinition}
									onPressKey={handlePressKey}
									disabled={disabled}
									pressResetKey={pressResetKey}
									className={`${KEY_CAP_HEIGHT_CLASS_NAME} w-9 min-[360px]:w-10 min-[480px]:w-12 px-0.5 text-[11px]`}
								/>
								<TerminalVirtualKeyCapButton
									keyDefinition={
										TERMINAL_CONTROL_KEY_DEFINITIONS_BY_ID[TERMINAL_VIRTUAL_KEY_BAR_SUBMIT_KEY_ID]
									}
									onPressKey={handlePressKey}
									disabled={disabled}
									pressResetKey={pressResetKey}
									className={`${KEY_CAP_HEIGHT_CLASS_NAME} w-9 min-[360px]:w-10 min-[480px]:w-12 px-0.5 text-[11px]`}
								/>
							</>
						) : (
							<TerminalVirtualKeyCapButton
								keyDefinition={TERMINAL_CONTROL_KEY_DEFINITIONS_BY_ID[TERMINAL_VIRTUAL_KEY_BAR_SUBMIT_KEY_ID]}
								onPressKey={handlePressKey}
								disabled={disabled}
								pressResetKey={pressResetKey}
								className={`${FULL_BAR_HEIGHT_CLASS_NAME} w-9 min-[360px]:w-10 min-[480px]:w-12 px-0.5 text-[11px]`}
							/>
						)}
					</div>
				</div>
				<div className="flex shrink-0 items-center gap-0.5 min-[360px]:gap-1">
					<TerminalMouseWheelScrollButtons
						interactionIdentity={scrollInteractionIdentity}
						onScrollByMouseWheelLines={scrollByMouseWheelLines}
					/>
					{controls?.isEnabled ? (
						<button
							type="button"
							data-terminal-virtual-key-group="collapse"
							onClick={controls.collapseLowerVirtualKeyBar}
							aria-label="收起下方按键栏"
							className={`inline-flex ${FULL_BAR_HEIGHT_CLASS_NAME} w-7 min-[360px]:w-8 min-[480px]:w-11 shrink-0 items-center justify-center rounded-md border border-border bg-surface-2/60 text-text-secondary hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent`}
						>
							<PanelBottomClose size={16} />
						</button>
					) : null}
				</div>
			</div>
		</div>
	);
}
