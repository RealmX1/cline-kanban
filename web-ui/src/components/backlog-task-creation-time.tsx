import { memo } from "react";

export const BacklogTaskCreationTime = memo(function BacklogTaskCreationTime({ createdAt }: { createdAt: number }) {
	const date = new Date(createdAt);
	if (!Number.isFinite(date.getTime())) return null;
	return (
		<p className="mt-1 text-xs text-text-secondary">
			任务创建于 <time dateTime={date.toISOString()}>{date.toLocaleString()}</time>
		</p>
	);
});
