import * as RadixTooltip from "@radix-ui/react-tooltip";
import { createContext, isValidElement, type ReactNode, useContext, useRef } from "react";
import { cn } from "@/components/ui/cn";
import { usePagePortal } from "@/hooks/use-page-activity";
import { useTaskCardPortalWheelScrollForwarding } from "@/hooks/use-task-card-portal-wheel-scroll-forwarding";

const HasTooltipProviderContext = createContext(false);

export function TooltipProvider({ children }: { children: ReactNode }): React.ReactElement {
	return (
		<HasTooltipProviderContext.Provider value={true}>
			<RadixTooltip.Provider delayDuration={400}>{children}</RadixTooltip.Provider>
		</HasTooltipProviderContext.Provider>
	);
}

export function Tooltip({
	content,
	children,
	side,
	delayDuration,
	contentClassName,
}: {
	content: ReactNode;
	children: ReactNode;
	side?: "top" | "right" | "bottom" | "left";
	delayDuration?: number;
	contentClassName?: string;
}): React.ReactElement {
	const hasTooltipProvider = useContext(HasTooltipProviderContext);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const portal = usePagePortal();
	const forwardWheelRef = useTaskCardPortalWheelScrollForwarding<HTMLDivElement>(triggerRef);
	if (!content) {
		return <>{children}</>;
	}

	const trigger =
		isValidElement<{ disabled?: boolean }>(children) && "disabled" in children.props ? (
			<span className="inline-flex" tabIndex={children.props.disabled ? 0 : undefined}>
				{children}
			</span>
		) : (
			children
		);
	const tooltipRoot = (
		<RadixTooltip.Root delayDuration={delayDuration}>
			<RadixTooltip.Trigger ref={triggerRef} asChild>
				{trigger}
			</RadixTooltip.Trigger>
			<RadixTooltip.Portal container={portal}>
				<RadixTooltip.Content
					ref={forwardWheelRef}
					side={side}
					className={cn(
						"z-50 rounded-md border border-border bg-surface-2 px-2.5 py-1.5 text-xs text-text-primary shadow-lg",
						contentClassName,
					)}
					style={{ animation: "kb-tooltip-show 100ms ease" }}
					sideOffset={5}
				>
					{content}
				</RadixTooltip.Content>
			</RadixTooltip.Portal>
		</RadixTooltip.Root>
	);
	if (!hasTooltipProvider) {
		return <RadixTooltip.Provider delayDuration={400}>{tooltipRoot}</RadixTooltip.Provider>;
	}
	return tooltipRoot;
}
