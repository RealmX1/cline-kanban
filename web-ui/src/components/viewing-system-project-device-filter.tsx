import * as Popover from "@radix-ui/react-popover";
import { ChevronDown } from "lucide-react";
import { type ReactElement, useState } from "react";
import {
	describeOwningKanbanInstanceDevice,
	KanbanInstanceDeviceChip,
	useKanbanInstanceDeviceLabels,
} from "@/components/kanban-instance-device-label";
import { viewingSystemProjectDeviceFilterAnchorKey } from "@/components/post-deploy-verification/verification-anchor-registry";
import { cn } from "@/components/ui/cn";
import type { SameRepositoryMemberBoardReadStatus } from "@/hooks/use-same-repository-member-boards-read-from-runtime";
import { describeSameRepositoryMemberProjectAccess } from "@/hooks/use-viewing-system-entry-source";
import type { ViewingSystemModel, ViewingSystemProjectDeviceFilterOption } from "@/hooks/use-viewing-system-model";
import { resolveOwningKanbanInstanceDeviceOfProject } from "@/utils/same-repository-projects-across-kanban-instances";

// 浏览器另读整板的远端成员：读取中、失败（显示上一份）、暂不可读（显示上一份）；读到了、但本机只有只读权限
// （或协议不兼容）时标「只读」（同 9256f 的设备 chip）。
function describeMemberBoardReadStatus(
	readStatus: SameRepositoryMemberBoardReadStatus | undefined,
	isReadOnly: boolean,
): ReactElement | null {
	if (!readStatus || readStatus === "loaded") {
		return isReadOnly ? <span className="ml-1 text-text-tertiary">只读</span> : null;
	}
	const text = { loading: "读取中", failed: "读取失败，显示上一份", paused: "暂不可读，显示上一份" }[readStatus];
	return (
		<span className={cn("ml-1", readStatus === "loading" ? "text-text-tertiary" : "text-status-orange")}>{text}</span>
	);
}

// 收起时的按钮文案：完全可见的项目数 / 项目总数；有项目只隐藏了部分设备时另行标出，不让「N/N」看起来像没筛选。
function describeFilteredProjectCount(
	options: readonly ViewingSystemProjectDeviceFilterOption[],
	countVisibleMembers: (option: ViewingSystemProjectDeviceFilterOption) => number,
): string {
	const fullyVisibleCount = options.filter(
		(option) => countVisibleMembers(option) === option.memberProjects.length,
	).length;
	const partiallyVisibleCount = options.filter((option) => {
		const visibleCount = countVisibleMembers(option);
		return visibleCount > 0 && visibleCount < option.memberProjects.length;
	}).length;
	return `Projects: ${fullyVisibleCount}/${options.length}${partiallyVisibleCount > 0 ? ` · ${partiallyVisibleCount} partial` : ""}`;
}

/**
 * 统一任务视图的视图级「项目 / 设备」筛选（docs/viewing-system-scope-grouping-and-activity-window.md）：
 * 作用于所有分区，存的是排除集合（新项目、新设备默认可见）。范围内只有一个成员时不显示。
 *
 * - 范围内只有一个同源组（单项目范围，或全部项目里只有一个仓库）：直接列出各设备的 chip，点一下隐藏 / 显示。
 * - 多个组：弹层多选，合成的选项代表组内全部项目（部分排除时半选），跨设备的选项再列出各设备 chip 细到单台设备。
 * 不允许隐藏最后一个可见成员（模型里另有兜底：会把成员全部藏起来的排除集整体忽略）。
 */
export function ViewingSystemProjectDeviceFilter({
	model,
	className,
}: {
	model: ViewingSystemModel;
	className?: string;
}): ReactElement | null {
	const { localKanbanInstanceDisplayName } = useKanbanInstanceDeviceLabels();
	const [projectSearchText, setProjectSearchText] = useState("");
	const { projectDeviceFilterOptions: options, scopeWorkspaceIds, effectiveExcludedWorkspaceIds } = model;
	if (scopeWorkspaceIds.length <= 1) return null;
	const visibleMemberCount = scopeWorkspaceIds.filter(
		(workspaceId) => !effectiveExcludedWorkspaceIds.has(workspaceId),
	).length;
	const isExcluded = (workspaceId: string) => effectiveExcludedWorkspaceIds.has(workspaceId);
	// 排除集是视图级的一份状态，与范围平行：这里只改范围内成员，范围外（其他项目、暂不可用的设备）的排除原样保留。
	// 范围内以生效集为底稿：存量排除会把成员全部藏起来而被整体忽略时，从「全部可见」起算。
	const writeExcludedWorkspaceIdsWithinScope = (excludedWithinScope: ReadonlySet<string>) => {
		const scopeWorkspaceIdSet = new Set(scopeWorkspaceIds);
		model.setExcludedWorkspaceIds([
			...model.excludedWorkspaceIds.filter((workspaceId) => !scopeWorkspaceIdSet.has(workspaceId)),
			...excludedWithinScope,
		]);
	};
	const setMembersExcluded = (workspaceIds: readonly string[], excluded: boolean) => {
		const nextExcluded = new Set(effectiveExcludedWorkspaceIds);
		for (const workspaceId of workspaceIds) {
			if (excluded) nextExcluded.add(workspaceId);
			else nextExcluded.delete(workspaceId);
		}
		// 不允许把范围内的成员全部隐藏。
		if (scopeWorkspaceIds.every((workspaceId) => nextExcluded.has(workspaceId))) return;
		writeExcludedWorkspaceIdsWithinScope(nextExcluded);
	};
	const showAllMembersWithinScope = () => writeExcludedWorkspaceIdsWithinScope(new Set());
	const renderDeviceChips = (option: ViewingSystemProjectDeviceFilterOption) => (
		<span role="group" aria-label="显示哪些设备上的任务" className="flex min-w-0 flex-wrap items-center gap-1">
			{option.memberProjects.map((member) => {
				const isMemberExcluded = isExcluded(member.id);
				const isLastVisible = !isMemberExcluded && visibleMemberCount === 1;
				return (
					<span
						key={member.id}
						className={cn("inline-flex items-center", isMemberExcluded && "opacity-50")}
						data-viewing-system-project-device-filter-member={member.id}
						data-viewing-system-project-device-filter-member-excluded={isMemberExcluded ? "true" : undefined}
					>
						<KanbanInstanceDeviceChip
							device={resolveOwningKanbanInstanceDeviceOfProject(member)}
							localKanbanInstanceDisplayName={localKanbanInstanceDisplayName}
							size="xs"
							isActive={!isMemberExcluded}
							ariaLabel={
								isMemberExcluded
									? "显示这台设备上的任务"
									: isLastVisible
										? "至少保留一台设备上的任务"
										: "隐藏这台设备上的任务"
							}
							onSelect={() => {
								if (!isLastVisible) setMembersExcluded([member.id], !isMemberExcluded);
							}}
						/>
						{describeMemberBoardReadStatus(
							model.memberBoardReadStatusByWorkspaceId.get(member.id),
							member.owningPeerKanbanInstance !== undefined &&
								describeSameRepositoryMemberProjectAccess(member).isReadOnly,
						)}
					</span>
				);
			})}
		</span>
	);
	const singleOption = options.length === 1 ? options[0] : undefined;
	if (singleOption) {
		return (
			<div
				data-testid="viewing-system-project-device-filter"
				data-verification-anchor={viewingSystemProjectDeviceFilterAnchorKey()}
				className={cn("flex min-w-0 flex-wrap items-center gap-1.5 text-[11px] text-text-secondary", className)}
			>
				{renderDeviceChips(singleOption)}
				{effectiveExcludedWorkspaceIds.size > 0 ? (
					<button
						type="button"
						className="cursor-pointer rounded-sm px-1 py-0.5 text-text-tertiary hover:bg-surface-2 hover:text-text-primary"
						onClick={showAllMembersWithinScope}
					>
						全部显示
					</button>
				) : null}
			</div>
		);
	}
	const normalizedSearchText = projectSearchText.trim().toLocaleLowerCase();
	// 合成的选项按组内每台设备上的名字、路径与设备名搜（同一仓库在各设备上的目录名可能不同）。
	const matchingOptions = options.filter((option) =>
		option.memberProjects
			.flatMap((member) => [
				member.name,
				member.path,
				option.showsOwningDevices
					? describeOwningKanbanInstanceDevice(
							resolveOwningKanbanInstanceDeviceOfProject(member),
							localKanbanInstanceDisplayName,
						)
					: "",
			])
			.join("\n")
			.toLocaleLowerCase()
			.includes(normalizedSearchText),
	);
	const countVisibleMembers = (option: ViewingSystemProjectDeviceFilterOption) =>
		option.memberProjects.filter((member) => !isExcluded(member.id)).length;
	const hiddenOptionCount = options.filter(
		(option) => countVisibleMembers(option) < option.memberProjects.length,
	).length;
	return (
		<div
			data-testid="viewing-system-project-device-filter"
			data-verification-anchor={viewingSystemProjectDeviceFilterAnchorKey()}
			className={cn("flex min-w-0 items-center", className)}
		>
			<Popover.Root onOpenChange={() => setProjectSearchText("")}>
				<Popover.Trigger asChild>
					<button
						type="button"
						aria-label="Filter tasks by project and device"
						className="inline-flex h-6 min-w-0 cursor-pointer items-center gap-1 rounded-md border border-border-bright bg-surface-2 px-1.5 text-[11px] text-text-primary hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent"
					>
						<span className="truncate">
							{hiddenOptionCount === 0
								? "Projects: All"
								: describeFilteredProjectCount(options, countVisibleMembers)}
						</span>
						<ChevronDown size={11} aria-hidden className="shrink-0" />
					</button>
				</Popover.Trigger>
				<Popover.Portal>
					<Popover.Content
						align="start"
						sideOffset={5}
						collisionPadding={8}
						aria-label="Choose projects and devices"
						data-mobile-focus-view-idle-collapse-suspension=""
						className="z-50 flex w-72 max-w-[calc(100vw-2rem)] flex-col gap-2 rounded-lg border border-border bg-surface-2 p-2 text-xs text-text-primary"
					>
						<input
							type="search"
							aria-label="Search projects"
							placeholder="Search projects"
							value={projectSearchText}
							onChange={(event) => setProjectSearchText(event.target.value)}
							className="h-8 w-full rounded-md border border-border bg-surface-1 px-2 text-text-primary placeholder:text-text-secondary focus-visible:outline-2 focus-visible:outline-accent"
						/>
						<label className="flex cursor-pointer items-center gap-2 rounded-md px-1 py-1.5 hover:bg-surface-3">
							<input
								type="checkbox"
								checked={effectiveExcludedWorkspaceIds.size === 0}
								onChange={showAllMembersWithinScope}
								className="accent-accent"
							/>
							All projects
						</label>
						<div className="max-h-60 overflow-y-auto border-t border-border pt-1">
							{matchingOptions.map((option) => {
								const visibleCount = countVisibleMembers(option);
								const isFullyVisible = visibleCount === option.memberProjects.length;
								const isPartiallyVisible = !isFullyVisible && visibleCount > 0;
								const memberIds = option.memberProjects.map((member) => member.id);
								return (
									<div
										key={option.groupKey}
										title={option.primaryProject.path}
										className="flex min-w-0 items-start gap-2 rounded-md px-1 py-2 hover:bg-surface-3"
									>
										<input
											type="checkbox"
											aria-label={option.primaryProject.name}
											checked={isFullyVisible}
											ref={(element) => {
												if (element) element.indeterminate = isPartiallyVisible;
											}}
											aria-checked={isPartiallyVisible ? "mixed" : isFullyVisible}
											onChange={() => setMembersExcluded(memberIds, isFullyVisible)}
											className="mt-0.5 shrink-0 cursor-pointer accent-accent"
										/>
										<span className="flex min-w-0 flex-col gap-1">
											<span className="truncate">{option.primaryProject.name}</span>
											<span className="truncate text-[10px] text-text-secondary">
												{option.primaryProject.path}
											</span>
											{option.showsOwningDevices ? renderDeviceChips(option) : null}
										</span>
									</div>
								);
							})}
							{matchingOptions.length === 0 ? (
								<p className="m-0 px-1 py-2 text-text-secondary">No matching projects.</p>
							) : null}
						</div>
					</Popover.Content>
				</Popover.Portal>
			</Popover.Root>
		</div>
	);
}
