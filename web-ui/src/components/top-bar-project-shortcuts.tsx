import * as Popover from "@radix-ui/react-popover";
import { Check, ChevronDown, Plus } from "lucide-react";
import { MOBILE_MINIMUM_TOUCH_TARGET_CLASS_NAME } from "@/components/shared/mobile-minimum-touch-target";
import { getRuntimeShortcutIconComponent } from "@/components/shared/runtime-shortcut-icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import type { RuntimeProjectShortcut } from "@/runtime/types";

function CommandDetails({ shortcut }: { shortcut: RuntimeProjectShortcut }) {
	return (
		<span className="flex min-w-0 flex-col gap-1 text-xs">
			{shortcut.description && <span className="text-text-secondary">{shortcut.description}</span>}
			<code className="whitespace-pre-wrap break-all text-accent">{shortcut.command}</code>
		</span>
	);
}

export function TopBarProjectShortcuts({
	shortcuts = [],
	selectedLabel,
	stage,
	isMobile,
	selectedTaskId,
	isTerminalOpen,
	onRun,
	onSelect,
	onAdd,
	onCreateFirst,
}: {
	shortcuts?: RuntimeProjectShortcut[];
	selectedLabel?: string | null;
	stage?: string | null;
	isMobile: boolean;
	selectedTaskId?: string | null;
	isTerminalOpen?: boolean;
	onRun: (label: string) => void;
	onSelect?: (label: string) => void;
	onAdd: () => void;
	onCreateFirst?: () => void;
}) {
	const selected = shortcuts.find((shortcut) => shortcut.label === selectedLabel) ?? shortcuts[0];
	if (!selected) {
		return onCreateFirst && !isMobile ? (
			<Button size="sm" icon={<Plus size={14} />} onClick={onCreateFirst} className="text-xs kb-navbar-btn">
				添加快捷命令
			</Button>
		) : null;
	}

	const SelectedIcon = getRuntimeShortcutIconComponent(selected.icon);
	const target = selectedTaskId ? `任务 ${selectedTaskId} 的底部终端` : "当前项目的底部终端";
	const terminalHint = (
		<span className="flex flex-col gap-1 text-xs">
			<span>在{target}执行，输出显示在该终端。</span>
			<span className={isTerminalOpen ? "text-status-orange" : "text-text-secondary"}>
				{isTerminalOpen ? "终端已打开，" : "复用已打开的终端时，"}会先发送 Ctrl+C，可能中断原命令。
			</span>
		</span>
	);
	return (
		<div className="flex shrink-0">
			<Tooltip
				side="bottom"
				contentClassName="max-w-[min(23rem,90vw)] whitespace-normal break-words"
				content={
					<span className="flex flex-col gap-2">
						<strong>
							{selected.label}
							{stage && ` · ${stage}…`}
						</strong>
						<CommandDetails shortcut={selected} />
						{terminalHint}
					</span>
				}
			>
				<Button
					variant={isMobile ? "ghost" : "default"}
					size="sm"
					icon={stage ? <Spinner size={14} /> : <SelectedIcon size={14} />}
					onClick={() => {
						if (!stage) onRun(selected.label);
					}}
					aria-disabled={Boolean(stage)}
					aria-busy={Boolean(stage)}
					aria-label={stage ? `${selected.label} · ${stage}` : selected.label}
					className={isMobile ? MOBILE_MINIMUM_TOUCH_TARGET_CLASS_NAME : "rounded-r-none text-xs kb-navbar-btn"}
				>
					{(stage || !isMobile) && (
						<span className="max-w-36 truncate">{stage ? `${stage}…` : selected.label}</span>
					)}
				</Button>
			</Tooltip>
			{!isMobile && (
				<Popover.Root>
					<Popover.Trigger asChild>
						<Button
							size="sm"
							icon={<ChevronDown size={12} />}
							aria-label="选择快捷命令"
							disabled={Boolean(stage)}
							className="w-6 rounded-l-none border-l-0 px-0 kb-navbar-btn"
						/>
					</Popover.Trigger>
					<Popover.Portal>
						<Popover.Content
							aria-label="项目快捷命令"
							className="z-50 max-h-[var(--radix-popover-content-available-height)] w-[min(23rem,90vw)] overflow-y-auto break-words rounded-lg border border-border bg-surface-2 p-1 text-text-primary shadow-xl"
							sideOffset={5}
							align="end"
							collisionPadding={8}
						>
							<div className="border-b border-border px-2.5 py-2">
								<p className="mb-1 text-xs font-medium">选择后，点击顶栏命令按钮执行</p>
								{terminalHint}
							</div>
							{shortcuts.map((shortcut, index) => {
								const Icon = getRuntimeShortcutIconComponent(shortcut.icon);
								return (
									<Popover.Close asChild key={`${shortcut.label}:${index}`}>
										<button
											type="button"
											aria-pressed={shortcut === selected}
											className={cn(
												"flex w-full items-start gap-2 rounded-md px-2.5 py-2 text-left text-[13px] hover:bg-surface-3",
												shortcut === selected && "bg-surface-3",
											)}
											onClick={() => onSelect?.(shortcut.label)}
										>
											<Icon size={14} className="mt-0.5 shrink-0" />
											<span className="min-w-0 flex-1">
												{shortcut.label}
												<CommandDetails shortcut={shortcut} />
											</span>
											{shortcut === selected && (
												<Check size={14} className="mt-0.5 shrink-0 text-text-secondary" />
											)}
										</button>
									</Popover.Close>
								);
							})}
							<Popover.Close asChild>
								<button
									type="button"
									className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] hover:bg-surface-3"
									onClick={onAdd}
								>
									<Plus size={14} />
									添加快捷命令
								</button>
							</Popover.Close>
						</Popover.Content>
					</Popover.Portal>
				</Popover.Root>
			)}
		</div>
	);
}
