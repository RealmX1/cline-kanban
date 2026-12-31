import * as RadixAlertDialog from "@radix-ui/react-alert-dialog";
import * as RadixDialog from "@radix-ui/react-dialog";
import { Maximize2, Minimize2, X } from "lucide-react";
import {
	type ComponentPropsWithoutRef,
	createContext,
	type ElementRef,
	forwardRef,
	type ReactElement,
	type ReactNode,
	useContext,
	useRef,
	useState,
} from "react";
import { cn } from "@/components/ui/cn";
import { usePageActive, usePagePortal } from "@/hooks/use-page-activity";

/* ------------------------------------------------------------------ */
/* Dialog                                                              */
/* ------------------------------------------------------------------ */

export const DialogDescription = RadixDialog.Description;

const DialogExpansion = createContext<ReactNode>(null);
const dialogWidths = { standard: "max-w-lg", reading: "max-w-2xl", wide: "max-w-5xl" };

export function Dialog({
	size = "standard",
	expandable = false,
	trigger,
	contentLabel,
	open,
	onOpenChange,
	children,
	contentClassName,
	contentAriaDescribedBy,
	onEscapeKeyDown,
	onPointerDownOutside,
	onInteractOutside,
	onClickCapture,
	onKeyDownCapture,
	onKeyDown,
	onOpenAutoFocus,
	onCloseAutoFocus,
}: {
	size?: keyof typeof dialogWidths;
	expandable?: boolean;
	trigger?: ReactElement;
	contentLabel?: string;
	onOpenAutoFocus?: ComponentPropsWithoutRef<typeof RadixDialog.Content>["onOpenAutoFocus"];
	onCloseAutoFocus?: ComponentPropsWithoutRef<typeof RadixDialog.Content>["onCloseAutoFocus"];
	open: boolean;
	onOpenChange: (open: boolean) => void;
	children: ReactNode;
	onClickCapture?: ComponentPropsWithoutRef<typeof RadixDialog.Content>["onClickCapture"];
	onKeyDownCapture?: ComponentPropsWithoutRef<typeof RadixDialog.Content>["onKeyDownCapture"];
	onKeyDown?: ComponentPropsWithoutRef<typeof RadixDialog.Content>["onKeyDown"];
	contentClassName?: string;
	contentAriaDescribedBy?: string;
	onEscapeKeyDown?: (event: KeyboardEvent) => void;
	onPointerDownOutside?: ComponentPropsWithoutRef<typeof RadixDialog.Content>["onPointerDownOutside"];
	onInteractOutside?: ComponentPropsWithoutRef<typeof RadixDialog.Content>["onInteractOutside"];
}): React.ReactElement {
	const active = usePageActive();
	const portal = usePagePortal();
	const returnFocus = useRef<HTMLElement | null>(null);
	const [expanded, setExpanded] = useState(false);
	if (!open && expanded) setExpanded(false);
	const toggle = expandable ? (
		<button
			type="button"
			aria-label={expanded ? "还原窗口" : "最大化窗口"}
			title={expanded ? "还原窗口" : "最大化窗口"}
			onClick={() => setExpanded((value) => !value)}
			className="shrink-0 cursor-pointer rounded-md p-1 text-text-tertiary hover:bg-surface-3 hover:text-text-primary max-[769px]:hidden"
		>
			{expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
		</button>
	) : null;
	return (
		<RadixDialog.Root open={active && open} onOpenChange={onOpenChange}>
			{trigger && <RadixDialog.Trigger asChild>{trigger}</RadixDialog.Trigger>}
			<RadixDialog.Portal container={portal}>
				<RadixDialog.Overlay
					className="fixed inset-0 z-50 bg-black/60 touch-none"
					style={{ animation: "kb-overlay-show 150ms ease" }}
				/>
				<RadixDialog.Content
					aria-label={contentLabel}
					data-size={size}
					data-mobile-focus-view-idle-collapse-suspension={expandable ? "" : undefined}
					data-expanded={expandable && expanded ? "" : undefined}
					onOpenAutoFocus={(event) => {
						if (expandable && !trigger)
							returnFocus.current =
								document.activeElement instanceof HTMLElement ? document.activeElement : null;
						onOpenAutoFocus?.(event);
					}}
					onCloseAutoFocus={(event) => {
						onCloseAutoFocus?.(event);
						if (
							!event.defaultPrevented &&
							expandable &&
							!trigger &&
							returnFocus.current?.isConnected &&
							returnFocus.current !== document.body
						) {
							event.preventDefault();
							returnFocus.current.focus({ preventScroll: true });
						}
					}}
					onClickCapture={onClickCapture}
					onKeyDownCapture={onKeyDownCapture}
					onKeyDown={onKeyDown}
					aria-describedby={contentAriaDescribedBy}
					onEscapeKeyDown={onEscapeKeyDown}
					onPointerDownOutside={onPointerDownOutside}
					onInteractOutside={onInteractOutside}
					className={cn(
						"kb-dialog-content fixed left-1/2 top-1/2 z-50 max-h-[85vh] flex flex-col rounded-lg border border-[#5A6572] bg-surface-1 shadow-2xl focus:outline-none",
						// cn 只拼接类名，不能让默认宽度与旧调用方的上限参与级联竞争。
						!/(?:^|\s)!?w-/.test(contentClassName ?? "") && (size === "wide" ? "w-[94vw]" : "w-[90vw]"),
						!/(?:^|\s)!?max-w-/.test(contentClassName ?? "") && dialogWidths[size],
						contentClassName,
					)}
				>
					<DialogExpansion.Provider value={toggle}>{children}</DialogExpansion.Provider>
				</RadixDialog.Content>
			</RadixDialog.Portal>
		</RadixDialog.Root>
	);
}

export function DialogHeader({
	title,
	icon,
	children,
}: {
	title: string;
	icon?: ReactNode;
	children?: ReactNode;
}): React.ReactElement {
	return (
		<div className="flex items-center justify-between gap-2 px-2 py-2 max-md:px-3 max-md:py-3 bg-surface-2 border-b border-[#5A6572] shrink-0 rounded-t-lg">
			<RadixDialog.Title className="flex items-center gap-2 text-sm font-semibold text-text-primary">
				{icon ? <span className="text-text-secondary">{icon}</span> : null}
				{title}
			</RadixDialog.Title>
			<div className="ml-auto flex min-w-0 items-center gap-1">
				{children}
				{useContext(DialogExpansion)}
				<RadixDialog.Close
					aria-label="Close"
					className="shrink-0 p-1 rounded-md text-text-tertiary hover:text-text-primary hover:bg-surface-3 cursor-pointer max-md:min-h-11 max-md:min-w-11 max-md:flex max-md:items-center max-md:justify-center"
				>
					<X size={16} className="max-md:hidden" />
					<X size={20} className="hidden max-md:block" />
				</RadixDialog.Close>
			</div>
		</div>
	);
}

export function DialogBody({ children, className }: { children: ReactNode; className?: string }): React.ReactElement {
	return (
		<div
			className={cn("kb-dialog-body p-4 overflow-y-auto overscroll-contain flex-1 min-h-0 bg-surface-1", className)}
		>
			{children}
		</div>
	);
}

export function DialogFooter({ children, className }: { children: ReactNode; className?: string }): React.ReactElement {
	return (
		<div
			className={cn(
				"flex justify-end gap-2 px-2 py-2 max-md:px-3 max-md:py-3 max-md:gap-3 bg-surface-2 border-t border-[#5A6572] shrink-0 rounded-b-lg",
				className,
			)}
		>
			{children}
		</div>
	);
}

/* ------------------------------------------------------------------ */
/* AlertDialog (for destructive confirmations)                         */
/* ------------------------------------------------------------------ */

export function AlertDialog({
	open,
	onOpenChange,
	onCloseAutoFocus,
	children,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onCloseAutoFocus?: (event: Event) => void;
	children: ReactNode;
}): React.ReactElement {
	const active = usePageActive();
	const portal = usePagePortal();
	return (
		<RadixAlertDialog.Root open={active && open} onOpenChange={onOpenChange}>
			<RadixAlertDialog.Portal container={portal}>
				<RadixAlertDialog.Overlay
					className="fixed inset-0 z-50 bg-black/60 touch-none"
					style={{ animation: "kb-overlay-show 150ms ease" }}
				/>
				<RadixAlertDialog.Content
					onCloseAutoFocus={onCloseAutoFocus}
					className="kb-dialog-content fixed left-1/2 top-1/2 z-50 flex max-h-[85vh] w-[90vw] max-w-md flex-col rounded-lg border border-[#5A6572] bg-surface-1 shadow-2xl focus:outline-none"
				>
					{children}
				</RadixAlertDialog.Content>
			</RadixAlertDialog.Portal>
		</RadixAlertDialog.Root>
	);
}

export function AlertDialogHeader({
	children,
	className,
}: {
	children: ReactNode;
	className?: string;
}): React.ReactElement {
	return (
		<div
			className={cn(
				"px-2 py-2 max-md:px-3 max-md:py-3 bg-surface-2 border-b border-[#5A6572] shrink-0 rounded-t-lg",
				className,
			)}
		>
			{children}
		</div>
	);
}

export function AlertDialogBody({
	children,
	className,
}: {
	children: ReactNode;
	className?: string;
}): React.ReactElement {
	return (
		<div
			className={cn(
				"flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain bg-surface-1 p-4 text-[13px] text-text-secondary",
				className,
			)}
		>
			{children}
		</div>
	);
}

export function AlertDialogFooter({
	children,
	className,
}: {
	children: ReactNode;
	className?: string;
}): React.ReactElement {
	return (
		<div
			className={cn(
				"flex justify-end gap-2 px-2 py-2 max-md:px-3 max-md:py-3 max-md:gap-3 bg-surface-2 border-t border-[#5A6572] shrink-0 rounded-b-lg",
				className,
			)}
		>
			{children}
		</div>
	);
}

export const AlertDialogTitle = forwardRef<
	ElementRef<typeof RadixAlertDialog.Title>,
	ComponentPropsWithoutRef<typeof RadixAlertDialog.Title>
>(function AlertDialogTitle({ className, ...props }, ref) {
	return (
		<RadixAlertDialog.Title
			ref={ref}
			className={cn("text-sm font-semibold text-text-primary", className)}
			{...props}
		/>
	);
});

export const AlertDialogDescription = forwardRef<
	ElementRef<typeof RadixAlertDialog.Description>,
	ComponentPropsWithoutRef<typeof RadixAlertDialog.Description>
>(function AlertDialogDescription({ className, ...props }, ref) {
	return (
		<RadixAlertDialog.Description ref={ref} className={cn("text-[13px] text-text-secondary", className)} {...props} />
	);
});

export const AlertDialogAction = RadixAlertDialog.Action;
export const AlertDialogCancel = RadixAlertDialog.Cancel;
