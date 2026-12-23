import * as Popover from "@radix-ui/react-popover";
import { TASK_CREATION_SOURCES, type TaskCreationSource } from "@runtime-task-creation-origin-contract";
import { ChevronDown } from "lucide-react";
import type { ReactElement } from "react";
import { viewingSystemCreationFilterAnchorKey } from "@/components/post-deploy-verification/verification-anchor-registry";
import { Spinner } from "@/components/ui/spinner";
import type { ViewingSystemModel } from "@/hooks/use-viewing-system-model";

const LABELS: Record<TaskCreationSource, string> = {
	manual: "手动创建",
	task_agent: "任务内 Agent",
	standalone_agent: "独立会话 Agent",
	sidebar_agent: "侧边栏 Agent",
	system: "系统组件",
	browser_automation: "浏览器自动化",
	unknown: "来源不明",
};

export function ViewingSystemCreationFilter({ model }: { model: ViewingSystemModel }): ReactElement {
	const {
		creationFilter,
		setCreationFilter,
		creationFilterLoading,
		creationFilterDisconnected,
		creationFilterFailed,
	} = model;
	const all = creationFilter === "all";
	const selected = all ? TASK_CREATION_SOURCES : creationFilter;
	const single = selected.length === 1 ? selected[0] : undefined;
	const summary = all ? "全部" : single ? LABELS[single] : `${selected.length}/${TASK_CREATION_SOURCES.length}`;
	const warning = creationFilterFailed || creationFilterDisconnected;
	return (
		<Popover.Root>
			<Popover.Trigger asChild>
				<button
					type="button"
					data-testid="viewing-system-creation-filter"
					data-verification-anchor={viewingSystemCreationFilterAnchorKey()}
					aria-label={`创建来源 · ${summary}${warning ? "，部分来源暂不可读" : ""}`}
					className="inline-flex h-6 min-w-0 cursor-pointer items-center gap-1 rounded-md border border-border-bright bg-surface-2 px-1.5 text-[11px] text-text-primary hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent"
				>
					{creationFilterLoading && <Spinner size={11} />}
					<span className="truncate">来源 · {summary}</span>
					{warning && (
						<span aria-hidden className="text-status-orange">
							⚠
						</span>
					)}
					<ChevronDown size={11} aria-hidden className="shrink-0" />
				</button>
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Content
					align="start"
					sideOffset={5}
					collisionPadding={8}
					aria-label="选择创建来源"
					data-mobile-focus-view-idle-collapse-suspension=""
					className="z-50 flex max-h-[var(--radix-popover-content-available-height)] w-60 max-w-[calc(100vw-2rem)] flex-col gap-1 overflow-y-auto rounded-lg border border-border bg-surface-2 p-2 text-xs text-text-primary"
				>
					<label className="flex cursor-pointer items-center gap-2 rounded-md px-1 py-1.5 hover:bg-surface-3">
						<input
							type="checkbox"
							checked={all}
							onChange={() => setCreationFilter("all")}
							className="accent-accent"
						/>
						全部来源
					</label>
					<div className="border-t border-border pt-1">
						{TASK_CREATION_SOURCES.map((source) => {
							const checked = selected.includes(source);
							const only = checked && selected.length === 1;
							const label = LABELS[source];
							return (
								<div key={source} className="flex items-center rounded-md px-1 hover:bg-surface-3">
									<label className="flex flex-1 cursor-pointer items-center gap-2 py-2 has-disabled:cursor-default">
										<input
											type="checkbox"
											className="accent-accent"
											checked={checked}
											disabled={only}
											onChange={() =>
												setCreationFilter(
													checked ? selected.filter((value) => value !== source) : [...selected, source],
												)
											}
										/>
										{label}
									</label>
									<button
										type="button"
										aria-label={`仅显示${label}`}
										disabled={only}
										onClick={() => setCreationFilter([source])}
										className="cursor-pointer rounded px-1.5 py-1 text-[11px] text-text-secondary hover:bg-surface-1 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-default disabled:opacity-50"
									>
										仅此
									</button>
								</div>
							);
						})}
					</div>
					{creationFilterLoading && (
						<span role="status" className="text-text-secondary">
							正在读取创建来源…
						</span>
					)}
					{creationFilterDisconnected && (
						<span role="status" className="text-status-orange">
							连接中断，恢复后自动读取来源。
						</span>
					)}
					{creationFilterFailed && (
						<button
							type="button"
							onClick={model.retryCreationFilter}
							className="self-start cursor-pointer text-left text-status-orange hover:underline"
						>
							部分来源读取失败，请检查连接和设备版本 · 重试
						</button>
					)}
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}
