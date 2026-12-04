import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogBody,
	AlertDialogCancel,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/ui/dialog";

// 跨实例认领里需要明确确认的操作（取消迁出、复制为独立新任务、停止对账）：确认按钮的文案就是本机用户的授权原话。
export function PeerTaskClaimConfirmDialog({
	open,
	onOpenChange,
	title,
	description,
	confirmLabel,
	destructive = false,
	onConfirm,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	description: React.ReactNode;
	confirmLabel: string;
	destructive?: boolean;
	onConfirm: (confirmLabel: string) => Promise<void>;
}): React.ReactElement {
	const [isSubmitting, setIsSubmitting] = useState(false);
	return (
		<AlertDialog open={open} onOpenChange={(next) => !isSubmitting && onOpenChange(next)}>
			<AlertDialogHeader>
				<AlertDialogTitle>{title}</AlertDialogTitle>
			</AlertDialogHeader>
			<AlertDialogBody>
				<AlertDialogDescription asChild>
					<div className="space-y-2 text-[13px] text-text-secondary">{description}</div>
				</AlertDialogDescription>
			</AlertDialogBody>
			<AlertDialogFooter>
				<AlertDialogCancel asChild>
					<Button disabled={isSubmitting}>取消</Button>
				</AlertDialogCancel>
				<AlertDialogAction asChild>
					<Button
						variant={destructive ? "danger" : "primary"}
						disabled={isSubmitting}
						onClick={(event) => {
							event.preventDefault();
							setIsSubmitting(true);
							void onConfirm(confirmLabel).finally(() => {
								setIsSubmitting(false);
								onOpenChange(false);
							});
						}}
					>
						{confirmLabel}
					</Button>
				</AlertDialogAction>
			</AlertDialogFooter>
		</AlertDialog>
	);
}
