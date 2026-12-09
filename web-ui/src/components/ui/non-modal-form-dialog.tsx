import { Children, type ComponentProps, isValidElement } from "react";
import {
	NonModalFloatingFormWindow,
	type NonModalFloatingFormWindowProps,
} from "@/components/non-modal-floating-form-window";
import { cn } from "@/components/ui/cn";
import { Dialog, DialogHeader } from "@/components/ui/dialog";

export type NonModalFormDialogProps = ComponentProps<typeof Dialog> &
	Pick<
		NonModalFloatingFormWindowProps,
		"submissionProgress" | "ownershipLabel" | "collapseControlLabel" | "verificationAnchor"
	>;

/** 填写表单保留既有正文、底栏和展开尺寸，只共用窗口交互。 */
export function NonModalFormDialog({
	children,
	contentClassName,
	submissionProgress,
	ownershipLabel,
	collapseControlLabel,
	verificationAnchor,
	...props
}: NonModalFormDialogProps) {
	const contents = Children.toArray(children);
	const header = contents.find(
		(child) => isValidElement<ComponentProps<typeof DialogHeader>>(child) && child.type === DialogHeader,
	);
	if (!isValidElement<ComponentProps<typeof DialogHeader>>(header))
		return (
			<Dialog {...props} contentClassName={contentClassName}>
				{children}
			</Dialog>
		);
	return (
		<NonModalFloatingFormWindow
			{...props}
			title={header.props.title}
			headerActions={header.props.children}
			submissionProgress={submissionProgress}
			ownershipLabel={ownershipLabel}
			collapseControlLabel={collapseControlLabel}
			verificationAnchor={verificationAnchor}
			maximumExpandedViewportHeightRatio={0.85}
			expandedWidth="90vw"
			contentClassName={cn(
				"w-[90vw]",
				!/(?:^|\s)!?max-w-/.test(contentClassName ?? "") && "max-w-lg",
				contentClassName,
			)}
		>
			{contents.filter((child) => child !== header)}
		</NonModalFloatingFormWindow>
	);
}
