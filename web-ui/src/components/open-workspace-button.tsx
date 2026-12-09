import * as RadixPopover from "@radix-ui/react-popover";
import { Check, ChevronDown } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import type { OpenTargetId, OpenTargetOption } from "@/utils/open-targets";

function OpenTargetIcon({ option }: { option: OpenTargetOption }): React.ReactElement {
	const escapedSrc = option.iconSrc.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
	const maskImage = `url("${escapedSrc}")`;
	return (
		<span
			aria-hidden="true"
			data-open-target-icon={option.id}
			className={cn("inline-block shrink-0", option.iconClassName ?? "text-current")}
			style={{
				width: 14,
				height: 14,
				backgroundColor: "currentColor",
				maskImage,
				WebkitMaskImage: maskImage,
				maskRepeat: "no-repeat",
				WebkitMaskRepeat: "no-repeat",
				maskPosition: "center",
				WebkitMaskPosition: "center",
				maskSize: "contain",
				WebkitMaskSize: "contain",
			}}
		/>
	);
}

export function OpenWorkspaceButton({
	options,
	optionsFootnote = null,
	selectedOptionId,
	disabled,
	loading,
	onOpen,
	onSelectOption,
}: {
	options: readonly OpenTargetOption[];
	// 显示在下拉列表底部的一句说明（例如从其他设备访问时，Open 走的是 Remote-SSH）。
	optionsFootnote?: string | null;
	selectedOptionId: OpenTargetId;
	disabled: boolean;
	loading: boolean;
	onOpen: () => void;
	onSelectOption: (optionId: OpenTargetId) => void;
}): React.ReactElement {
	const [isPopoverOpen, setIsPopoverOpen] = useState(false);
	const selectedOption = options.find((option) => option.id === selectedOptionId) ?? options[0];
	if (!selectedOption) {
		return <></>;
	}

	return (
		<div className="flex">
			<Button
				fill
				size="sm"
				variant="default"
				icon={loading ? <Spinner size={12} /> : <OpenTargetIcon option={selectedOption} />}
				disabled={disabled}
				onClick={onOpen}
				aria-label={`Open in ${selectedOption.label}`}
				className="text-xs rounded-r-none kb-navbar-btn"
			>
				Open
			</Button>
			<RadixPopover.Root open={isPopoverOpen} onOpenChange={setIsPopoverOpen}>
				<RadixPopover.Trigger asChild>
					<Button
						size="sm"
						variant="default"
						icon={<ChevronDown size={12} />}
						disabled={disabled}
						aria-label="Select open target"
						className="rounded-l-none border-l-0 kb-navbar-btn"
						style={{ width: 24, paddingLeft: 0, paddingRight: 0 }}
					/>
				</RadixPopover.Trigger>
				<RadixPopover.Portal>
					<RadixPopover.Content
						className="z-50 rounded-lg border border-border bg-surface-2 p-1 shadow-xl"
						style={{ animation: "kb-tooltip-show 100ms ease" }}
						sideOffset={5}
						align="end"
					>
						<div className="min-w-[180px]">
							{options.map((option) => {
								const isActive = option.id === selectedOptionId;
								return (
									<button
										type="button"
										key={option.id}
										className={cn(
											"flex w-full items-center gap-2 px-2.5 py-1.5 text-[13px] text-text-primary rounded-md hover:bg-surface-3 text-left cursor-pointer",
											isActive && "bg-surface-3",
										)}
										onClick={() => {
											onSelectOption(option.id);
											setIsPopoverOpen(false);
										}}
									>
										<OpenTargetIcon option={option} />
										<span className="flex-1">{option.label}</span>
										{isActive ? <Check size={14} className="text-text-secondary" /> : null}
									</button>
								);
							})}
							{optionsFootnote ? (
								<p className="mt-1 max-w-[240px] border-t border-border px-2.5 pt-1.5 pb-1 text-[11px] leading-snug text-text-tertiary">
									{optionsFootnote}
								</p>
							) : null}
						</div>
					</RadixPopover.Content>
				</RadixPopover.Portal>
			</RadixPopover.Root>
		</div>
	);
}
