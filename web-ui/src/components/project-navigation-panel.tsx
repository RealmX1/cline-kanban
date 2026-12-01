import * as Collapsible from "@radix-ui/react-collapsible";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
	AlertTriangle,
	ArrowDownLeft,
	ChevronDown,
	ChevronUp,
	Ellipsis,
	ExternalLink,
	Info,
	Lightbulb,
	Plus,
	X,
} from "lucide-react";
import { type MouseEvent as ReactMouseEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import {
	describeOwningKanbanInstanceDevice,
	KanbanInstanceDeviceChip,
	useKanbanInstanceDeviceLabels,
} from "@/components/kanban-instance-device-label";
import { OwningPeerKanbanInstanceBadge } from "@/components/owning-peer-kanban-instance-badge";
import { usePeerTaskClaimDialogHost } from "@/components/peer-task-claim/peer-task-claim-dialog-host";
import { PermanentProjectDataDeletionDialog } from "@/components/permanent-project-data-deletion-dialog";
import { ProjectIcon } from "@/components/project-visual-identity";
import { ProjectVisualIdentityEditorDialog } from "@/components/project-visual-identity-editor-dialog";
import {
	isProjectUnavailabilityNotShownByItsDeviceChip,
	SameRepositoryProjectMemberUnavailableMark,
} from "@/components/same-repository-project-member-unavailable-mark";
import { Button } from "@/components/ui/button";
import { ClineIcon } from "@/components/ui/cline-icon";
import { cn } from "@/components/ui/cn";
import { Kbd } from "@/components/ui/kbd";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { KANBAN_FORK_GITHUB_ISSUES_URL } from "@/config/issue-reporting-urls";
import { useIsMobile } from "@/hooks/use-is-mobile";
import type {
	RuntimeAgentId,
	RuntimeProjectPermanentDeletionPreview,
	RuntimeProjectPermanentDeletionRequest,
	RuntimeProjectPermanentDeletionResult,
	RuntimeProjectSummary,
} from "@/runtime/types";
import {
	LocalStorageKey,
	readLocalStorageItem,
	removeLocalStorageItem,
	writeLocalStorageItem,
} from "@/storage/local-storage-store";
import { formatPathForDisplay } from "@/utils/path-display";
import { isMacPlatform, modifierKeyLabel } from "@/utils/platform";
import { useUnmount, useWindowEvent } from "@/utils/react-use";
import {
	groupProjectsBySameRepositoryAcrossKanbanInstances,
	resolveOwningKanbanInstanceDeviceOfProject,
	type SameRepositoryProjectGroup,
} from "@/utils/same-repository-projects-across-kanban-instances";

const COLLAPSED_WIDTH = 48;
const SIDEBAR_COLLAPSE_THRESHOLD = 120;
const SIDEBAR_MIN_EXPANDED_WIDTH = 200;
const SIDEBAR_MAX_EXPANDED_WIDTH = 600;

interface TaskCountBadge {
	id: string;
	title: string;
	shortLabel: string;
	toneClassName: string;
	count: number;
}

export function ProjectNavigationPanel({
	desktopSidebarVisibilityButton,
	projects,
	isLoadingProjects = false,
	currentProjectId,
	permanentlyDeletingProjectId,
	activeSection,
	onActiveSectionChange,
	canShowAgentSection,
	agentSectionContent,
	selectedAgentId,
	onSelectProject,
	onGetPermanentDeletionPreview,
	onPermanentlyDeleteProjectData,
	onAddProject,
	sidebarWidth,
	setExpandedSidebarWidth,
	isCollapsed,
	isDesktopSidebarHidden = false,
	setSidebarCollapsed,
}: {
	desktopSidebarVisibilityButton?: ReactNode;
	projects: RuntimeProjectSummary[];
	isLoadingProjects?: boolean;
	currentProjectId: string | null;
	permanentlyDeletingProjectId: string | null;
	activeSection: "projects" | "agent";
	onActiveSectionChange: (section: "projects" | "agent") => void;
	canShowAgentSection: boolean;
	agentSectionContent?: ReactNode;
	selectedAgentId?: RuntimeAgentId | null;
	onSelectProject: (projectId: string) => void;
	onGetPermanentDeletionPreview: (projectId: string) => Promise<RuntimeProjectPermanentDeletionPreview | null>;
	onPermanentlyDeleteProjectData: (
		input: RuntimeProjectPermanentDeletionRequest,
	) => Promise<RuntimeProjectPermanentDeletionResult | null>;
	onAddProject: () => void;
	sidebarWidth: number;
	setExpandedSidebarWidth: (width: number) => void;
	isCollapsed: boolean;
	isDesktopSidebarHidden?: boolean;
	setSidebarCollapsed: (collapsed: boolean, persist?: boolean) => void;
}): React.ReactElement {
	const sortedProjects = [...projects].sort((a, b) => a.path.localeCompare(b.path));
	// 同一仓库在多台设备上的项目合成一项（9256f）：点这一项打开当前所在的那个（不在组内时优先本机），
	// 行内按设备列出，点设备标识打开那台设备上的项目。任务仍按各自的实例与项目归属读写。
	const { localKanbanInstanceDisplayName } = useKanbanInstanceDeviceLabels();
	const projectGroups = groupProjectsBySameRepositoryAcrossKanbanInstances(sortedProjects, {
		preferredPrimaryProjectId: currentProjectId,
	});

	const [pendingPermanentProjectDataDeletion, setPendingPermanentProjectDataDeletion] =
		useState<RuntimeProjectSummary | null>(null);
	const isPermanentProjectDataDeletionPending =
		pendingPermanentProjectDataDeletion !== null &&
		permanentlyDeletingProjectId === pendingPermanentProjectDataDeletion.id;

	const isMobile = useIsMobile();
	const [isMobileClosing, setIsMobileClosing] = useState(false);
	const [projectIdBeingVisuallyEdited, setProjectIdBeingVisuallyEdited] = useState<string | null>(null);
	const [projectVisualIdentityOpeningRequestSequence, setProjectVisualIdentityOpeningRequestSequence] = useState(0);
	const projectBeingVisuallyEdited = projects.find((project) => project.id === projectIdBeingVisuallyEdited);
	const projectVisualIdentityEditor = projectBeingVisuallyEdited ? (
		<ProjectVisualIdentityEditorDialog
			key={projectBeingVisuallyEdited.id}
			project={projectBeingVisuallyEdited}
			openingRequestSequence={projectVisualIdentityOpeningRequestSequence}
			onClose={() => setProjectIdBeingVisuallyEdited(null)}
		/>
	) : null;

	useEffect(() => {
		if (isMobile) {
			setSidebarCollapsed(true, false);
		}
		// Only auto-collapse when crossing the mobile breakpoint, not on every isCollapsed change.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [isMobile]);

	const setCollapsed = useCallback(
		(collapsed: boolean) => {
			if (isMobile && collapsed) {
				setIsMobileClosing(true);
				return;
			}
			setSidebarCollapsed(collapsed, !isMobile);
		},
		[isMobile, setSidebarCollapsed],
	);

	const handleMobileCloseAnimationEnd = useCallback(() => {
		setIsMobileClosing(false);
		setSidebarCollapsed(true, false);
	}, [setSidebarCollapsed]);

	const [isDragging, setIsDragging] = useState(false);
	const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);
	const previousBodyStyleRef = useRef<{ userSelect: string; cursor: string } | null>(null);

	const stopDrag = useCallback(() => {
		setIsDragging(false);
		const previousStyle = previousBodyStyleRef.current;
		if (previousStyle) {
			document.body.style.userSelect = previousStyle.userSelect;
			document.body.style.cursor = previousStyle.cursor;
			previousBodyStyleRef.current = null;
		}
		dragRef.current = null;
	}, []);

	useUnmount(stopDrag);

	const handleMouseMove = useCallback(
		(event: MouseEvent) => {
			if (!isDragging) {
				return;
			}
			const dragState = dragRef.current;
			if (!dragState) {
				return;
			}
			const delta = event.clientX - dragState.startX;
			const newWidth = dragState.startWidth + delta;
			if (newWidth < SIDEBAR_COLLAPSE_THRESHOLD) {
				if (!isCollapsed) {
					setCollapsed(true);
				}
				return;
			}
			if (isCollapsed) {
				setCollapsed(false);
			}
			setExpandedSidebarWidth(newWidth);
		},
		[isCollapsed, isDragging, setExpandedSidebarWidth, setCollapsed],
	);

	const handleMouseUp = useCallback(() => {
		if (!isDragging) {
			return;
		}
		stopDrag();
	}, [isDragging, stopDrag]);

	useWindowEvent("mousemove", isDragging ? handleMouseMove : null);
	useWindowEvent("mouseup", isDragging ? handleMouseUp : null);

	const startDrag = useCallback(
		(e: ReactMouseEvent) => {
			e.preventDefault();
			if (isDragging) {
				stopDrag();
			}
			dragRef.current = { startX: e.clientX, startWidth: isCollapsed ? COLLAPSED_WIDTH : sidebarWidth };
			setIsDragging(true);
			previousBodyStyleRef.current = {
				userSelect: document.body.style.userSelect,
				cursor: document.body.style.cursor,
			};
			document.body.style.userSelect = "none";
			document.body.style.cursor = "ew-resize";
		},
		[isCollapsed, isDragging, sidebarWidth, stopDrag],
	);

	if (isMobile && isCollapsed && !isMobileClosing) {
		return projectVisualIdentityEditor ?? <></>;
	}

	const collapsedWidth = COLLAPSED_WIDTH;

	if (isCollapsed) {
		const collapsedProjectNavigationPanel = (
			<aside
				className="flex flex-col items-center min-h-0 overflow-hidden bg-surface-1 relative shrink-0 py-2 gap-1.5"
				style={{
					display: !isMobile && isDesktopSidebarHidden ? "none" : undefined,
					width: collapsedWidth,
					minWidth: collapsedWidth,
					borderRight: "1px solid var(--color-divider)",
				}}
			>
				{!isMobile ? desktopSidebarVisibilityButton : null}
				{!isMobile && (
					<div
						role="separator"
						aria-orientation="vertical"
						aria-label="Resize sidebar"
						onMouseDown={startDrag}
						className="absolute top-0 right-0 bottom-0 w-1.5 cursor-ew-resize z-10"
					/>
				)}
				{projectGroups.map((group) => {
					const project = group.primaryMember;
					const isCurrent = group.members.some((member) => member.id === currentProjectId);
					// 收起态没有逐台的设备行：合成一项时任一台设备上的项目不可用都亮警示，悬停说明写明是哪台。
					const hasUnavailableMember = group.members.some(
						(member) => member.availability.status === "unavailable",
					);
					return (
						<button
							key={group.groupKey}
							type="button"
							title={`${project.name}${
								group.spansMultipleKanbanInstances
									? ` · ${group.members
											.map(
												(member) =>
													`${describeOwningKanbanInstanceDevice(
														resolveOwningKanbanInstanceDeviceOfProject(member),
														localKanbanInstanceDisplayName,
													)}${member.availability.status === "unavailable" ? "（不可用）" : ""}`,
											)
											.join("、")}`
									: project.owningPeerKanbanInstance
										? ` · ${project.owningPeerKanbanInstance.displayName}`
										: ""
							}${!group.spansMultipleKanbanInstances && hasUnavailableMember ? " — unavailable" : ""}`}
							data-same-repository-project-device-count={group.members.length}
							onClick={() => {
								if (isMobile) {
									setCollapsed(false);
								}
								onSelectProject(project.id);
							}}
							className={cn(
								"relative rounded-md text-xs font-semibold shrink-0 border-0 cursor-pointer flex items-center justify-center",
								isMobile ? "w-11 h-11" : "w-8 h-8",
								isCurrent
									? "bg-surface-3 ring-1 ring-accent"
									: "bg-surface-3 text-text-secondary hover:text-text-primary hover:bg-surface-4",
							)}
						>
							<ProjectIcon project={project} />
							{hasUnavailableMember ? (
								<AlertTriangle
									size={10}
									aria-label="Project unavailable"
									className="absolute right-0 top-0 text-status-orange"
								/>
							) : null}
							{group.spansMultipleKanbanInstances ? (
								<span
									aria-hidden
									title={`在 ${group.members.length} 台设备上`}
									className="absolute -bottom-0.5 -right-0.5 rounded-full bg-status-blue px-[3px] text-[8px] leading-[1.3] font-bold text-white"
								>
									{group.members.length}
								</span>
							) : null}
						</button>
					);
				})}
				<button
					type="button"
					title="Add project"
					onClick={onAddProject}
					disabled={permanentlyDeletingProjectId !== null}
					className={cn(
						"rounded-md text-xs shrink-0 border-0 cursor-pointer flex items-center justify-center bg-transparent text-text-tertiary hover:text-text-secondary hover:bg-surface-2 mt-auto",
						isMobile ? "w-11 h-11" : "w-8 h-8",
					)}
				>
					<Plus size={16} />
				</button>
			</aside>
		);
		return (
			<>
				{collapsedProjectNavigationPanel}
				{projectVisualIdentityEditor}
			</>
		);
	}

	const expandedProjectNavigationPanel = (
		<aside
			className={cn(
				"flex flex-col min-h-0 overflow-hidden bg-surface-1 shrink-0",
				isMobile ? "fixed inset-y-0 left-0 z-50 shadow-2xl" : "relative",
			)}
			onAnimationEnd={isMobileClosing ? handleMobileCloseAnimationEnd : undefined}
			style={
				isMobile
					? {
							width: "100vw",
							animation: isMobileClosing
								? "kb-sidebar-slide-out 200ms ease forwards"
								: "kb-sidebar-slide-in 200ms ease",
						}
					: {
							display: isDesktopSidebarHidden ? "none" : undefined,
							width: sidebarWidth,
							minWidth: SIDEBAR_MIN_EXPANDED_WIDTH,
							maxWidth: SIDEBAR_MAX_EXPANDED_WIDTH,
							borderRight: "1px solid var(--color-divider)",
						}
			}
		>
			{!isMobile && (
				<div
					role="separator"
					aria-orientation="vertical"
					aria-label="Resize sidebar"
					onMouseDown={startDrag}
					className="absolute top-0 right-0 bottom-0 w-1.5 cursor-ew-resize z-10"
				/>
			)}
			<div style={{ padding: "12px 12px 8px" }}>
				<div className="flex items-center justify-between">
					<div className="font-semibold text-base flex items-baseline gap-1.5">
						<ClineIcon size={18} className="text-text-primary shrink-0 self-center" />
						Cline <span className="text-text-secondary font-normal text-xs">v{__APP_VERSION__}</span>
					</div>
					{isMobile ? (
						<Button
							variant="ghost"
							size="sm"
							icon={<Plus size={16} className="rotate-45" />}
							onClick={() => setCollapsed(true)}
							aria-label="Close sidebar"
							className="min-w-[44px] min-h-[44px] -mr-2"
						/>
					) : (
						desktopSidebarVisibilityButton
					)}
				</div>
				<div className="mt-2 rounded-md bg-surface-2 border border-border p-1">
					<div className="grid grid-cols-2 gap-1">
						<button
							type="button"
							onClick={() => onActiveSectionChange("projects")}
							className={cn(
								"cursor-pointer rounded-sm px-2 py-1 text-xs font-medium",
								activeSection === "projects"
									? "bg-surface-4 text-text-primary border border-border"
									: "text-text-secondary hover:text-text-primary border border-transparent",
							)}
						>
							Projects
						</button>
						<button
							type="button"
							onClick={() => onActiveSectionChange("agent")}
							disabled={!canShowAgentSection}
							className={cn(
								"cursor-pointer rounded-sm px-2 py-1 text-xs font-medium",
								activeSection === "agent"
									? "bg-surface-4 text-text-primary border border-border"
									: "text-text-secondary hover:text-text-primary border border-transparent",
								!canShowAgentSection ? "cursor-not-allowed opacity-50" : null,
							)}
						>
							Kanban Agent
						</button>
					</div>
				</div>
			</div>

			{activeSection === "projects" ? (
				<>
					<div
						className="flex-1 min-h-0 overflow-y-auto overscroll-contain flex flex-col gap-1"
						style={{ padding: "4px 12px" }}
					>
						{sortedProjects.length === 0 && isLoadingProjects ? (
							<div style={{ padding: "4px 0" }}>
								{Array.from({ length: 3 }).map((_, index) => (
									<ProjectRowSkeleton key={`project-skeleton-${index}`} />
								))}
							</div>
						) : null}

						{projectGroups.map((group) => (
							<ProjectRow
								key={group.groupKey}
								project={group.primaryMember}
								sameRepositoryProjectGroup={group.spansMultipleKanbanInstances ? group : null}
								localKanbanInstanceDisplayName={localKanbanInstanceDisplayName}
								currentProjectId={currentProjectId}
								permanentlyDeletingProjectId={permanentlyDeletingProjectId}
								onSelect={(projectId) => {
									onSelectProject(projectId);
									if (isMobile) {
										setCollapsed(true);
									}
								}}
								onEditVisualIdentity={(projectId) => {
									setProjectVisualIdentityOpeningRequestSequence((sequence) => sequence + 1);
									setProjectIdBeingVisuallyEdited(projectId);
									if (isMobile) {
										setIsMobileClosing(false);
										setSidebarCollapsed(true, false);
									}
								}}
								onRequestPermanentDataDeletion={(projectId) => {
									const found = sortedProjects.find((item) => item.id === projectId);
									if (!found) {
										return;
									}
									setPendingPermanentProjectDataDeletion(found);
								}}
							/>
						))}

						{!isLoadingProjects ? (
							<button
								type="button"
								className="kb-project-row flex cursor-pointer items-center gap-1.5 rounded-md text-text-secondary hover:text-text-primary"
								style={{ padding: "6px 8px" }}
								onClick={onAddProject}
								disabled={permanentlyDeletingProjectId !== null}
							>
								<Plus size={14} className="shrink-0" />
								<span className="text-sm">Add Project</span>
							</button>
						) : null}
					</div>
					<ShortcutsCard />
					<ProjectSupportFooter />
				</>
			) : (
				<div className="flex flex-1 min-h-0 flex-col">
					{selectedAgentId && selectedAgentId !== "cline" ? <TerminalAgentHints /> : null}
					<div className="flex flex-1 min-h-0 overflow-hidden bg-surface-1 px-2 pb-2 pt-1">
						{agentSectionContent ?? (
							<div className="flex w-full items-center justify-center rounded-md border border-border bg-surface-2 px-3 text-center text-sm text-text-secondary">
								Select a project to use the agent.
							</div>
						)}
					</div>
				</div>
			)}
			<PermanentProjectDataDeletionDialog
				project={pendingPermanentProjectDataDeletion}
				isPermanentDeletionPending={isPermanentProjectDataDeletionPending}
				onGetPermanentDeletionPreview={onGetPermanentDeletionPreview}
				onPermanentlyDeleteProjectData={onPermanentlyDeleteProjectData}
				onClose={() => {
					if (!isPermanentProjectDataDeletionPending) {
						setPendingPermanentProjectDataDeletion(null);
					}
				}}
			/>
		</aside>
	);
	return (
		<>
			{expandedProjectNavigationPanel}
			{projectVisualIdentityEditor}
		</>
	);
}

const TERMINAL_AGENT_HINTS: readonly { label: string; hint: string }[] = [
	{ label: "Create tasks", hint: "Ask your agent to add tasks and start working" },
	{ label: "Break down work", hint: "Ask to decompose a complex feature into subtasks" },
	{ label: "Import issues", hint: "Pull issues into task cards via GitHub CLI or Linear MCP" },
];

function TerminalAgentHints(): React.ReactElement {
	const [isDismissed, setIsDismissed] = useState(
		() => readLocalStorageItem(LocalStorageKey.AgentTipsDismissed) === "true",
	);

	const dismiss = useCallback(() => {
		setIsDismissed(true);
		writeLocalStorageItem(LocalStorageKey.AgentTipsDismissed, "true");
	}, []);

	const restore = useCallback(() => {
		setIsDismissed(false);
		removeLocalStorageItem(LocalStorageKey.AgentTipsDismissed);
	}, []);

	if (isDismissed) {
		return (
			<div className="shrink-0 px-3 pt-1">
				<button
					type="button"
					onClick={restore}
					className="flex cursor-pointer items-center gap-1 border-none bg-transparent p-0 text-[11px] text-text-tertiary hover:text-text-secondary"
				>
					<Lightbulb size={11} />
					Show tips
				</button>
			</div>
		);
	}
	return (
		<div className="shrink-0 mx-2 mt-1 mb-1 rounded-md border border-border bg-surface-2/60 px-3 py-2">
			<div className="flex items-center justify-between mb-1.5">
				<span className="text-[11px] font-medium text-status-gold flex items-center gap-1">
					<Lightbulb size={11} />
					Tips
				</span>
				<button
					type="button"
					onClick={dismiss}
					aria-label="Dismiss tips"
					className="cursor-pointer border-none bg-transparent p-0 text-text-tertiary hover:text-text-secondary"
				>
					<X size={12} />
				</button>
			</div>
			<ul className="m-0 list-none space-y-1 pl-0">
				{TERMINAL_AGENT_HINTS.map((item) => (
					<li key={item.label} className="flex items-start gap-1.5 text-[11px] text-text-primary">
						<span className="mt-[5px] block h-1 w-1 shrink-0 rounded-full bg-text-tertiary" />
						<span>
							<span className="font-medium">{item.label}.</span> {item.hint}
						</span>
					</li>
				))}
			</ul>
		</div>
	);
}

function ProjectSupportFooter(): React.ReactElement {
	const handleAction = () => window.open(KANBAN_FORK_GITHUB_ISSUES_URL, "_blank");
	const actionLabel = "报告问题";

	return (
		<div style={{ padding: "4px 12px 12px" }}>
			<div className="flex items-start gap-2 rounded-md border border-border bg-surface-2 px-3 py-2.5">
				<Info size={14} className="mt-px shrink-0 text-text-tertiary" />
				<div className="flex flex-col gap-1.5">
					<p className="m-0 text-xs text-text-secondary">Kanban 仍在测试阶段，欢迎反馈使用体验。</p>
					<button
						type="button"
						className="m-0 flex cursor-pointer items-center gap-1 self-start border-none bg-transparent p-0 text-xs font-semibold text-text-secondary hover:text-text-primary active:text-text-tertiary disabled:cursor-default disabled:opacity-50"
						onClick={handleAction}
					>
						{actionLabel} <ExternalLink size={11} />
					</button>
				</div>
			</div>
		</div>
	);
}

const MOD = isMacPlatform ? "⌘" : modifierKeyLabel;
const ALT = isMacPlatform ? "⌥" : "Alt";

const ESSENTIAL_SHORTCUTS = [
	{ keys: [MOD, "K"], label: "Search tasks" },
	{ keys: ["C"], label: "New task" },
	{ keys: [MOD, "B"], label: "Start ready backlog tasks" },
	{ keys: [MOD, "Shift", "S"], label: "Settings" },
	{ keys: [MOD, "G"], label: "Toggle git view" },
	{ keys: [MOD, "J"], label: "Toggle terminal" },
];

const MORE_SHORTCUTS = [
	{ keys: ["Click", MOD], label: "Hold to link tasks" },
	{ keys: [MOD, "Shift", "1-9"], label: "Jump to project slot" },
	{ keys: [MOD, ALT, "1-9"], label: "Bind project to slot" },
	{ keys: [MOD, "Shift", "A"], label: "Toggle plan / act" },
	{ keys: [ALT, "Shift", "Enter"], label: "Start and open task" },
	{ keys: [MOD, "M"], label: "Expand terminal" },
	{ keys: ["Esc"], label: "Close / back" },
];

function ShortcutHint({ keys, label }: { keys: string[]; label: string }): React.ReactElement {
	return (
		<div className="flex justify-between items-center py-px">
			<span className="text-text-tertiary text-xs">{label}</span>
			<span className="inline-flex items-center gap-0.5">
				{keys.map((key, i) => (
					<Kbd key={`${key}-${i}`}>{key}</Kbd>
				))}
			</span>
		</div>
	);
}

function ShortcutsCard(): React.ReactElement {
	const [expanded, setExpanded] = useState(false);

	return (
		<div style={{ padding: "8px 12px" }}>
			<div style={{ padding: "0 8px" }}>
				<div className="flex flex-col gap-0.5">
					{ESSENTIAL_SHORTCUTS.map((s) => (
						<ShortcutHint key={s.label} keys={s.keys} label={s.label} />
					))}
				</div>
				<Collapsible.Root open={expanded} onOpenChange={setExpanded}>
					<Collapsible.Content>
						<div className="flex flex-col gap-0.5">
							{MORE_SHORTCUTS.map((s) => (
								<ShortcutHint key={s.label} keys={s.keys} label={s.label} />
							))}
						</div>
					</Collapsible.Content>
					<Collapsible.Trigger asChild>
						<button
							type="button"
							className="flex items-center gap-1 mt-1.5 text-xs text-text-tertiary hover:text-text-secondary cursor-pointer bg-transparent border-none p-0"
						>
							{expanded ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
							{expanded ? "Less" : "All shortcuts"}
						</button>
					</Collapsible.Trigger>
				</Collapsible.Root>
			</div>
		</div>
	);
}

function ProjectRowSkeleton(): React.ReactElement {
	return (
		<div
			className="flex items-center gap-1.5"
			style={{
				padding: "6px 8px",
			}}
		>
			<div className="flex-1 min-w-0">
				<div
					className="kb-skeleton"
					style={{
						height: 14,
						width: "58%",
						borderRadius: 3,
						marginBottom: 6,
					}}
				/>
				<div
					className="kb-skeleton font-mono"
					style={{
						height: 10,
						width: "86%",
						borderRadius: 3,
						marginBottom: 6,
					}}
				/>
				<div className="flex gap-1">
					<div className="kb-skeleton" style={{ height: 18, width: 30, borderRadius: 999 }} />
					<div className="kb-skeleton" style={{ height: 18, width: 30, borderRadius: 999 }} />
					<div className="kb-skeleton" style={{ height: 18, width: 30, borderRadius: 999 }} />
				</div>
			</div>
		</div>
	);
}

function buildProjectTaskCountBadges(project: RuntimeProjectSummary): TaskCountBadge[] {
	return [
		{
			id: "backlog",
			title: "Backlog",
			shortLabel: "B",
			toneClassName: "bg-text-primary/15 text-text-primary",
			count: project.taskCounts.backlog,
		},
		{
			id: "in_progress",
			title: "In Progress",
			shortLabel: "IP",
			toneClassName: "bg-accent/20 text-accent",
			count: project.taskCounts.in_progress,
		},
		{
			id: "review",
			title: "Review",
			shortLabel: "R",
			toneClassName: "bg-accent-2/20 text-accent-2",
			count: project.taskCounts.review,
		},
		{
			id: "validation",
			title: "Validation",
			shortLabel: "V",
			toneClassName: "bg-status-gold/20 text-status-gold",
			count: project.taskCounts.validation,
		},
		{
			id: "trash",
			title: "已结案",
			shortLabel: "D",
			toneClassName: "bg-status-red/20 text-status-red",
			count: project.taskCounts.trash,
		},
	].filter((item) => item.count > 0);
}

function ProjectTaskCountBadges({ project }: { project: RuntimeProjectSummary }): React.ReactElement | null {
	const taskCountBadges = buildProjectTaskCountBadges(project);
	if (taskCountBadges.length === 0) return null;
	return (
		<div className="flex flex-wrap gap-1">
			{taskCountBadges.map((badge) => (
				<span
					key={badge.id}
					className={cn(
						"inline-flex items-center gap-1 rounded-full text-[10px] px-1.5 py-px font-medium",
						badge.toneClassName,
					)}
					title={badge.title}
				>
					<span>{badge.shortLabel}</span>
					<span style={{ opacity: 0.4 }}>|</span>
					<span>{badge.count}</span>
				</span>
			))}
		</div>
	);
}

function ProjectRow({
	project,
	sameRepositoryProjectGroup,
	localKanbanInstanceDisplayName,
	currentProjectId,
	permanentlyDeletingProjectId,
	onSelect,
	onRequestPermanentDataDeletion,
	onEditVisualIdentity,
}: {
	project: RuntimeProjectSummary;
	// 同一仓库在多台设备上合成的一项；null 表示普通的单个项目。
	sameRepositoryProjectGroup: SameRepositoryProjectGroup<RuntimeProjectSummary> | null;
	localKanbanInstanceDisplayName: string | null;
	currentProjectId: string | null;
	permanentlyDeletingProjectId: string | null;
	onSelect: (id: string) => void;
	onRequestPermanentDataDeletion: (id: string) => void;
	onEditVisualIdentity: (projectId: string) => void;
}): React.ReactElement {
	const members = sameRepositoryProjectGroup?.members ?? [project];
	const isCurrent = members.some((member) => member.id === currentProjectId);
	// 项目管理动作（图标、删除项目数据）只针对本机登记的项目；合成一项时作用于其中本机的那个。
	const localMember = members.find((member) => !member.owningPeerKanbanInstance) ?? null;
	const displayPath = formatPathForDisplay(project.path);

	return (
		<div
			role="button"
			tabIndex={0}
			onClick={() => onSelect(project.id)}
			onKeyDown={(e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					onSelect(project.id);
				}
			}}
			data-testid={sameRepositoryProjectGroup ? "same-repository-project-group-row" : undefined}
			className={cn("kb-project-row cursor-pointer rounded-md", isCurrent && "kb-project-row-selected")}
			style={{
				display: "flex",
				alignItems: "center",
				gap: 6,
				padding: "6px 8px",
			}}
		>
			<div className="flex-1 min-w-0">
				<div className="flex min-w-0 items-center gap-1.5">
					<ProjectIcon project={project} />
					<div
						className={cn(
							"font-medium whitespace-nowrap overflow-hidden text-ellipsis text-sm",
							"text-text-primary",
						)}
					>
						{project.name}
					</div>
					{/* 其他已配对设备上的项目：设备徽标同时承担离线提示，不再叠一个通用的 Unavailable；设备在线、项目本身
					    读不到时徽标不会说，仍标 Unavailable。合成一项时设备徽标与不可用标记在下面逐台列出。 */}
					{sameRepositoryProjectGroup ? null : <OwningPeerKanbanInstanceBadge project={project} />}
					{!sameRepositoryProjectGroup && isProjectUnavailabilityNotShownByItsDeviceChip(project) ? (
						<span
							role="status"
							aria-label="Project unavailable"
							className={cn(
								"inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px text-[10px] font-medium",
								"bg-status-orange/20 text-status-orange",
							)}
						>
							<AlertTriangle size={10} />
							Unavailable
						</span>
					) : null}
				</div>
				<div
					className={cn(
						"font-mono text-[10px] whitespace-nowrap overflow-hidden text-ellipsis",
						"text-text-secondary",
					)}
				>
					{displayPath}
				</div>
				{sameRepositoryProjectGroup ? (
					<div className="mt-1 flex flex-col gap-1" role="list" aria-label={`${project.name} 所在的设备`}>
						{sameRepositoryProjectGroup.members.map((member) => (
							// 点这一行（设备标识或计数）打开的是这台设备上的项目，不是整行打开的那个。
							<div
								key={member.id}
								role="listitem"
								data-testid="same-repository-project-device-line"
								data-project-id={member.id}
								className="flex min-w-0 flex-wrap items-center gap-1"
								onClick={(event) => {
									event.stopPropagation();
									onSelect(member.id);
								}}
							>
								<KanbanInstanceDeviceChip
									device={resolveOwningKanbanInstanceDeviceOfProject(member)}
									localKanbanInstanceDisplayName={localKanbanInstanceDisplayName}
									isActive={member.id === currentProjectId}
									onSelect={() => onSelect(member.id)}
								/>
								<SameRepositoryProjectMemberUnavailableMark project={member} />
								<ProjectTaskCountBadges project={member} />
								{member.owningPeerKanbanInstance ? (
									<ClaimProjectToThisInstanceRowAction project={member} />
								) : null}
							</div>
						))}
					</div>
				) : buildProjectTaskCountBadges(project).length > 0 ? (
					<div className="mt-1">
						<ProjectTaskCountBadges project={project} />
					</div>
				) : null}
			</div>
			{/* 其他设备上的单个项目：唯一的行动作是「认领整个项目到本机」（所属实例没开放认领或档位不够时不显示）。 */}
			{!sameRepositoryProjectGroup && project.owningPeerKanbanInstance ? (
				<ClaimProjectToThisInstanceRowAction project={project} />
			) : null}
			{localMember ? (
				<LocalProjectRowActionsMenu
					project={localMember}
					isLocalMemberOfSameRepositoryGroup={Boolean(sameRepositoryProjectGroup)}
					localKanbanInstanceDisplayName={localKanbanInstanceDisplayName}
					isCurrent={isCurrent}
					permanentlyDeletingProjectId={permanentlyDeletingProjectId}
					onRequestPermanentDataDeletion={onRequestPermanentDataDeletion}
					onEditVisualIdentity={onEditVisualIdentity}
				/>
			) : null}
		</div>
	);
}

// 本机项目的行操作。合成一行的同源项目里，这些操作只作用于本机那一个（其他设备上的项目由各自的设备管理），
// 菜单里写明，免得行头显示的是远端路径时被当成对远端或整组的操作。
function LocalProjectRowActionsMenu({
	project,
	isLocalMemberOfSameRepositoryGroup,
	localKanbanInstanceDisplayName,
	isCurrent,
	permanentlyDeletingProjectId,
	onRequestPermanentDataDeletion,
	onEditVisualIdentity,
}: {
	project: RuntimeProjectSummary;
	isLocalMemberOfSameRepositoryGroup: boolean;
	localKanbanInstanceDisplayName: string | null;
	isCurrent: boolean;
	permanentlyDeletingProjectId: string | null;
	onRequestPermanentDataDeletion: (id: string) => void;
	onEditVisualIdentity: (projectId: string) => void;
}): React.ReactElement {
	const isPermanentlyDeletingProjectData = permanentlyDeletingProjectId === project.id;
	const hasAnyPermanentProjectDataDeletion = permanentlyDeletingProjectId !== null;
	const [isMenuOpen, setIsMenuOpen] = useState(false);
	return (
		<div className="kb-project-row-actions flex items-center" style={isMenuOpen ? { opacity: 1 } : undefined}>
			<DropdownMenu.Root open={isMenuOpen} onOpenChange={setIsMenuOpen}>
				<DropdownMenu.Trigger asChild>
					<Button
						variant="ghost"
						size="sm"
						icon={isPermanentlyDeletingProjectData ? <Spinner size={12} /> : <Ellipsis size={14} />}
						disabled={hasAnyPermanentProjectDataDeletion && !isPermanentlyDeletingProjectData}
						className={isCurrent ? "text-text-primary hover:bg-surface-4" : undefined}
						onClick={(e) => {
							e.stopPropagation();
						}}
						onKeyDown={(event) => event.stopPropagation()}
						aria-label={isLocalMemberOfSameRepositoryGroup ? "本机项目的操作" : "Project actions"}
					/>
				</DropdownMenu.Trigger>
				<DropdownMenu.Portal>
					<DropdownMenu.Content
						side="bottom"
						align="end"
						sideOffset={4}
						className="z-50 min-w-[140px] rounded-md border border-border-bright bg-surface-1 p-1 shadow-lg"
						onClick={(event) => event.stopPropagation()}
						onKeyDown={(event) => event.stopPropagation()}
						onCloseAutoFocus={(event) => event.preventDefault()}
					>
						{isLocalMemberOfSameRepositoryGroup ? (
							<DropdownMenu.Label className="px-2 py-1.5 text-xs text-text-secondary">
								只作用于本机{localKanbanInstanceDisplayName ? ` ${localKanbanInstanceDisplayName}` : ""}
								上的「{project.name}」（{project.path}）
							</DropdownMenu.Label>
						) : null}
						<DropdownMenu.Item
							className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-[13px] text-text-primary outline-none data-[highlighted]:bg-surface-3"
							onSelect={() => onEditVisualIdentity(project.id)}
						>
							编辑项目图标与颜色
						</DropdownMenu.Item>
						<DropdownMenu.Item
							className="flex items-center gap-2 rounded-sm px-2 py-1.5 text-[13px] text-status-red cursor-pointer outline-none data-[highlighted]:bg-surface-3"
							onSelect={() => onRequestPermanentDataDeletion(project.id)}
						>
							Permanently Delete Project Data
						</DropdownMenu.Item>
					</DropdownMenu.Content>
				</DropdownMenu.Portal>
			</DropdownMenu.Root>
		</div>
	);
}

function ClaimProjectToThisInstanceRowAction({
	project,
}: {
	project: RuntimeProjectSummary;
}): React.ReactElement | null {
	const dialogs = usePeerTaskClaimDialogHost();
	const owner = project.owningPeerKanbanInstance;
	if (
		!dialogs ||
		!owner ||
		owner.releasesTasksToPeerInstances === false ||
		owner.grantedPermissionLevel === "read" ||
		owner.peerProtocolVersionCompatible === false
	)
		return null;
	return (
		<div className="kb-project-row-actions flex items-center">
			<Tooltip side="right" content={`认领「${owner.displayName}」上这个项目里全部可认领的卡到本机…`}>
				<Button
					variant="ghost"
					size="sm"
					icon={<ArrowDownLeft size={14} />}
					aria-label="认领整个项目到本机"
					disabled={owner.reachabilityStatus !== "reachable"}
					onClick={(event) => {
						event.stopPropagation();
						dialogs.open({ kind: "claim_project_to_this_instance", remoteProjectId: project.id });
					}}
					onKeyDown={(event) => event.stopPropagation()}
				/>
			</Tooltip>
		</div>
	);
}
