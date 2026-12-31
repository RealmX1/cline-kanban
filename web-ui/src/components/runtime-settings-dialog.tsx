// Settings dialog composition for Kanban.
// Generic app settings live here, while Cline-specific provider state and
// side effects should stay in use-runtime-settings-cline-controller.ts.

import * as RadixCheckbox from "@radix-ui/react-checkbox";
import * as RadixPopover from "@radix-ui/react-popover";
import * as RadixSelect from "@radix-ui/react-select";
import * as RadixSwitch from "@radix-ui/react-switch";
import { getRuntimeAgentCatalogEntry, getRuntimeLaunchSupportedAgentCatalog } from "@runtime-agent-catalog";
import { macOSLoginSessionWarnings } from "@runtime-agent-session-pty-host-diagnostics-contract";
import { DEFAULT_OMP_AGENT_SESSION_TRANSPORT_FOR_NEW_TASKS } from "@runtime-agent-session-transport-selection";
import {
	createDefaultRuntimeIdleContextCompactionConfig,
	DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE,
	DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW,
	DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT,
	DEFAULT_CODEX_MODEL_CONTEXT_WINDOW,
	DEFAULT_IDLE_CONTEXT_COMPACTION_AWAITING_USER_REPLY_GUARD_MODE,
	DEFAULT_IDLE_CONTEXT_COMPACTION_CONSERVATIVE_MIN_CONTEXT_TOKENS,
	DEFAULT_IDLE_CONTEXT_COMPACTION_LEAD_TIME_BEFORE_EXPIRY_MINUTES,
	DEFAULT_IDLE_CONTEXT_COMPACTION_MIN_CONTEXT_TOKENS,
	DEFAULT_IDLE_CONTEXT_COMPACTION_MODE,
	DEFAULT_RUNTIME_AGENT_WORKSPACE_TRUST_POLICY,
	formatTokenCountCompact,
	MIN_CLAUDE_AUTO_COMPACT_WINDOW,
	normalizeAntigravityAutoCompactOverride,
	parsePositiveTokenCountInput,
	runtimeAgentSessionUserTurnIdleProcessRetentionDurationMinutesSchema,
	runtimeAntigravityAutoCompactOverrideSchema,
	runtimeClaudeAutoCompactWindowSchema,
	runtimeCodexAutoCompactTokenLimitSchema,
	runtimeCodexModelContextWindowSchema,
	runtimeIdleContextCompactionConfigSchema,
} from "@runtime-contract";
import { areRuntimeProjectShortcutsEqual } from "@runtime-shortcuts";
import {
	Bell,
	Bot,
	Check,
	ChevronDown,
	Circle,
	CircleDot,
	ExternalLink,
	FolderOpen,
	Gauge,
	GitCommit,
	Network,
	Palette,
	PlugZap,
	Plus,
	Settings,
	SlidersHorizontal,
	X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AgentSystemPromptButton } from "@/components/agent-system-prompt-editor";
import { getAgentVisual } from "@/components/agent-visual";
import { hostNonModalFloatingForm } from "@/components/host-non-modal-floating-form";
import { useNonModalFloatingFormWindowSession } from "@/components/non-modal-floating-form-window-host-provider";
import { NotificationIntelligenceSettingsSection } from "@/components/notification-intelligence-settings";
import { ProjectReflection } from "@/components/project-reflection";
import {
	getRuntimeShortcutIconComponent,
	getRuntimeShortcutPickerOption,
	RUNTIME_SHORTCUT_ICON_OPTIONS,
	type RuntimeShortcutIconOption,
	type RuntimeShortcutPickerIconId,
} from "@/components/shared/runtime-shortcut-icons";
import { SubscriptionQuotaSettingsSection } from "@/components/subscription-quota-settings-section";
import { TaskCardCornerLayoutSettings } from "@/components/task-card-corner-layout-settings";
import { TaskPromptComposer } from "@/components/task-prompt-composer";
import { AgentBrandIcon } from "@/components/ui/agent-brand-icon";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { NativeSelect } from "@/components/ui/native-select";
import { NonModalFormDialog as Dialog } from "@/components/ui/non-modal-form-dialog";
import { TASK_GIT_BASE_REF_PROMPT_VARIABLE, type TaskGitAction } from "@/git-actions/build-task-git-action-prompt";
import { useAgentSessionPtyHostDiagnostics } from "@/hooks/use-agent-session-pty-host-diagnostics";
import {
	FORM_PRIMARY_ACTION_SUBMIT_SHORTCUT_BUTTON_PROPS,
	useFormPrimaryActionSubmitKeyboardShortcut,
} from "@/hooks/use-form-primary-action-submit-keyboard-shortcut";
import { useNotificationIntelligenceSettingsDraft } from "@/hooks/use-notification-intelligence-settings-draft";
import { previewThemeId, readStoredThemeId, saveThemeId, THEME_GROUPS, THEMES, type ThemeId } from "@/hooks/use-theme";
import { useLayoutCustomizations } from "@/resize/layout-customizations";
import type { NotificationIntelligenceSettings } from "@/runtime/notification-intelligence-query";
import { openFileOnHost } from "@/runtime/runtime-config-query";
import type {
	RuntimeAgentId,
	RuntimeAgentSessionTransport,
	RuntimeAgentWorkspaceTrustPolicy,
	RuntimeConfigResponse,
	RuntimeIdleContextCompactionAwaitingUserReplyGuardMode,
	RuntimeIdleContextCompactionConfig,
	RuntimeIdleContextCompactionMode,
	RuntimeProjectShortcut,
} from "@/runtime/types";
import { useRuntimeConfig } from "@/runtime/use-runtime-config";
import { useWorkspaceOpenTargetPreferredApplicationIdPreference } from "@/runtime/use-user-interface-preferences-shared-across-browser-origins";
import {
	type BrowserNotificationPermission,
	getBrowserNotificationPermission,
	requestBrowserNotificationPermission,
} from "@/utils/notification-permission";
import { openRuntimeHostPathInEditorOnThisDeviceThroughRemoteSsh } from "@/utils/open-runtime-host-path-in-editor-on-this-device-through-remote-ssh";
import { normalizeOpenTargetId } from "@/utils/open-targets";
import { formatPathForDisplay } from "@/utils/path-display";
import { useUnmount, useWindowEvent } from "@/utils/react-use";
import { resolveProjectFilesystemAccessRouteForBrowser } from "@/utils/resolve-project-filesystem-access-route-for-browser";
import { describeSaveRequestError } from "@/utils/trpc-input-validation-error-message";
import { writeTextToSystemClipboardWithInsecureContextFallback } from "@/utils/write-text-to-system-clipboard-with-insecure-context-fallback";
import { VoiceUsage } from "@/voice/usage";

interface RuntimeSettingsAgentRowModel {
	id: RuntimeAgentId;
	label: string;
	binary: string;
	command: string;
	installed: boolean | null;
}

function quoteCommandPartForDisplay(part: string): string {
	if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(part)) {
		return part;
	}
	return JSON.stringify(part);
}

// 进程内运行的 agent（Cline SDK）没有可展示的命令行。其余 agent 展示 binary + baseArgs +（默认档为
// bypass 时的）放权旗标。
//
// 通道相关的子命令不能从 catalog 的 baseArgs 里读：omp 有两条通道，`acp` 子命令只属于 ACP 那条，
// 放进 baseArgs 会让 PTY 路径也去起 ACP server（所以它已被移出）。这里按**新任务默认通道**补回来，
// 免得设置页对着一个默认走 TUI 的 agent 展示 `omp acp`——那是在说谎。
function buildDisplayedAgentCommand(
	agentId: RuntimeAgentId,
	binary: string,
	newTaskDefaultsToBypassPermissions: boolean,
	newTaskAgentSessionTransport: RuntimeAgentSessionTransport,
): string {
	const catalogEntry = getRuntimeAgentCatalogEntry(agentId);
	const transportArgs = agentId === "omp" && newTaskAgentSessionTransport === "acp_stdio_subprocess" ? ["acp"] : [];
	const baseArgs = catalogEntry?.baseArgs ?? [];
	const autonomousArgs = newTaskDefaultsToBypassPermissions ? (catalogEntry?.autonomousArgs ?? []) : [];
	return [binary, ...[...transportArgs, ...baseArgs, ...autonomousArgs].map(quoteCommandPartForDisplay)].join(" ");
}

function normalizeTemplateForComparison(value: string): string {
	return value.replaceAll("\r\n", "\n").trim();
}

const GIT_PROMPT_VARIANT_OPTIONS: Array<{ value: TaskGitAction; label: string }> = [
	{ value: "commit", label: "Commit" },
	{ value: "pr", label: "Make PR" },
];

const WORKSPACE_TRUST_POLICY_OPTIONS: ReadonlyArray<{
	value: RuntimeAgentWorkspaceTrustPolicy;
	label: string;
}> = [
	{ value: "worktrees_and_registered_projects", label: "Worktrees & registered projects (Default)" },
	{ value: "allow_all", label: "Allow all directories" },
];

export type RuntimeSettingsSection = "shortcuts";

const SETTINGS_AGENT_ORDER: readonly RuntimeAgentId[] = [
	"claude",
	"codex",
	"cursor",
	"kimi",
	"omp",
	"antigravity",
	"droid",
	"kiro",
];

type SettingsNavId =
	| "general"
	| "git-prompts"
	| "notifications"
	| "voice"
	| "task-analysis"
	| "subscription-quota"
	| "agent-reliability"
	| "appearance"
	| "project";

const SETTINGS_NAV_ITEMS: ReadonlyArray<{
	id: SettingsNavId;
	label: string;
	icon: React.ReactNode;
}> = [
	{ id: "general", label: "General", icon: <SlidersHorizontal size={16} /> },
	{ id: "git-prompts", label: "Git Prompts", icon: <GitCommit size={16} /> },
	{ id: "notifications", label: "Notifications", icon: <Bell size={16} /> },
	{ id: "task-analysis", label: "AI 与播报", icon: <Bot size={16} /> },
	{ id: "voice", label: "语音用量", icon: <Gauge size={16} /> },
	{ id: "subscription-quota", label: "订阅配额", icon: <Gauge size={16} /> },
	{ id: "agent-reliability", label: "可靠性", icon: <PlugZap size={16} /> },
	{ id: "appearance", label: "Appearance", icon: <Palette size={16} /> },
	{ id: "project", label: "Project", icon: <FolderOpen size={16} /> },
];

function getShortcutIconOption(icon: string | undefined): RuntimeShortcutIconOption {
	return getRuntimeShortcutPickerOption(icon);
}

function ShortcutIconComponent({ icon, size = 14 }: { icon: string | undefined; size?: number }): React.ReactElement {
	const Component = getRuntimeShortcutIconComponent(icon);
	return <Component size={size} />;
}

function formatNotificationPermissionStatus(permission: BrowserNotificationPermission): string {
	if (permission === "default") {
		return "not requested yet";
	}
	return permission;
}

function getNextShortcutLabel(shortcuts: RuntimeProjectShortcut[], baseLabel: string): string {
	const normalizedTakenLabels = new Set(
		shortcuts.map((shortcut) => shortcut.label.trim().toLowerCase()).filter((label) => label.length > 0),
	);
	const normalizedBaseLabel = baseLabel.trim().toLowerCase();
	if (!normalizedTakenLabels.has(normalizedBaseLabel)) {
		return baseLabel;
	}

	let suffix = 2;
	while (normalizedTakenLabels.has(`${normalizedBaseLabel} ${suffix}`)) {
		suffix += 1;
	}
	return `${baseLabel} ${suffix}`;
}

function AgentRow({
	agent,
	isSelected,
	onSelect,
	disabled,
}: {
	agent: RuntimeSettingsAgentRowModel;
	isSelected: boolean;
	onSelect: () => void;
	disabled: boolean;
}): React.ReactElement {
	const installUrl = getRuntimeAgentCatalogEntry(agent.id)?.installUrl;
	const isInstalled = agent.installed === true;
	const isInstallStatusPending = agent.installed === null;
	const { Icon: AgentIcon, className: agentIconClassName } = getAgentVisual(agent.id);

	return (
		<div
			role="button"
			tabIndex={0}
			onClick={() => {
				if (isInstalled && !disabled) {
					onSelect();
				}
			}}
			onKeyDown={(event) => {
				if (event.key === "Enter" && !event.metaKey && !event.ctrlKey && isInstalled && !disabled) {
					onSelect();
				}
			}}
			className="flex items-center justify-between gap-3 py-1.5"
			style={{ cursor: isInstalled ? "pointer" : "default" }}
		>
			<div className="flex items-start gap-2 min-w-0">
				{isSelected ? (
					<CircleDot size={16} className="text-accent mt-0.5 shrink-0" />
				) : (
					<Circle
						size={16}
						className={cn("mt-0.5 shrink-0", !isInstalled ? "text-text-tertiary" : "text-text-secondary")}
					/>
				)}
				<div className="min-w-0">
					<div className="flex items-center gap-2">
						<AgentIcon size={14} className={cn("shrink-0", agentIconClassName)} />
						<span className="text-[13px] text-text-primary">{agent.label}</span>
						{isInstalled ? (
							<span className="inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium bg-status-green/10 text-status-green">
								Installed
							</span>
						) : isInstallStatusPending ? (
							<span className="inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium bg-surface-3 text-text-secondary">
								Checking...
							</span>
						) : null}
					</div>
					{agent.command ? (
						<p className="text-text-secondary font-mono text-xs mt-0.5 m-0">{agent.command}</p>
					) : null}
				</div>
			</div>
			{agent.installed === false && installUrl ? (
				<a
					href={installUrl}
					target="_blank"
					rel="noreferrer"
					onClick={(event: React.MouseEvent) => event.stopPropagation()}
					className="inline-flex items-center justify-center rounded-md font-medium duration-150 cursor-default select-none h-7 px-2 text-xs bg-surface-2 border border-border text-text-primary hover:bg-surface-3 hover:border-border-bright"
				>
					Install
				</a>
			) : agent.installed === false ? (
				<Button size="sm" disabled>
					Install
				</Button>
			) : null}
		</div>
	);
}

function InlineUtilityButton({
	text,
	onClick,
	disabled,
	monospace,
	widthCh,
}: {
	text: string;
	onClick: () => void;
	disabled?: boolean;
	monospace?: boolean;
	widthCh?: number;
}): React.ReactElement {
	return (
		<Button
			size="sm"
			disabled={disabled}
			onClick={onClick}
			className={cn(monospace && "font-mono")}
			style={{
				fontSize: 10,
				verticalAlign: "middle",
				...(typeof widthCh === "number"
					? {
							width: `${widthCh}ch`,
							justifyContent: "center",
						}
					: {}),
			}}
		>
			{text}
		</Button>
	);
}

function ShortcutIconPicker({
	value,
	onSelect,
}: {
	value: string | undefined;
	onSelect: (icon: RuntimeShortcutPickerIconId) => void;
}): React.ReactElement {
	const [open, setOpen] = useState(false);
	const selectedOption = getShortcutIconOption(value);

	return (
		<RadixPopover.Root open={open} onOpenChange={setOpen}>
			<RadixPopover.Trigger asChild>
				<button
					type="button"
					aria-label={`Shortcut icon: ${selectedOption.label}`}
					className="inline-flex items-center gap-1 h-7 px-1.5 rounded-md border border-border bg-surface-2 text-text-primary hover:bg-surface-3"
				>
					<ShortcutIconComponent icon={value} size={14} />
					<ChevronDown size={12} />
				</button>
			</RadixPopover.Trigger>
			<RadixPopover.Portal>
				<RadixPopover.Content
					side="bottom"
					align="start"
					sideOffset={4}
					className="z-50 rounded-md border border-border bg-surface-2 p-1 shadow-lg"
					style={{ animation: "kb-tooltip-show 100ms ease" }}
				>
					<div className="flex gap-0.5">
						{RUNTIME_SHORTCUT_ICON_OPTIONS.map((option) => {
							const IconComponent = getRuntimeShortcutIconComponent(option.value);
							return (
								<button
									key={option.value}
									type="button"
									aria-label={option.label}
									className={cn(
										"p-1.5 rounded hover:bg-surface-3",
										selectedOption.value === option.value && "bg-surface-3",
									)}
									onClick={() => {
										onSelect(option.value);
										setOpen(false);
									}}
								>
									<IconComponent size={14} />
								</button>
							);
						})}
					</div>
				</RadixPopover.Content>
			</RadixPopover.Portal>
		</RadixPopover.Root>
	);
}

function SettingsNav({
	items,
	activeId,
	onSelect,
}: {
	items: ReadonlyArray<{ id: SettingsNavId; label: string; icon: React.ReactNode }>;
	activeId: SettingsNavId;
	onSelect: (id: SettingsNavId) => void;
}): React.ReactElement {
	return (
		<nav className="hidden md:flex w-[180px] shrink-0 flex-col gap-0.5 border-r border-border bg-surface-1 p-3 overflow-y-auto">
			{items.map((item) => (
				<button
					key={item.id}
					type="button"
					onClick={() => onSelect(item.id)}
					aria-current={activeId === item.id ? "location" : undefined}
					className={cn(
						"flex items-center gap-2.5 text-left px-3 py-2 rounded-md text-[13px] font-medium cursor-pointer",
						activeId === item.id
							? "bg-surface-3 text-text-primary"
							: "text-text-secondary hover:text-text-primary hover:bg-surface-2",
					)}
				>
					<span className="shrink-0 opacity-80">{item.icon}</span>
					<span>{item.label}</span>
				</button>
			))}
		</nav>
	);
}

function RuntimeSettingsDialogForm({
	open,
	workspaceId,
	initialConfig = null,
	onOpenChange,
	onSaved,
	initialSection,
	onOpenPeerKanbanInstanceManagement,
}: {
	open: boolean;
	workspaceId: string | null;
	initialConfig?: RuntimeConfigResponse | null;
	onOpenChange: (open: boolean) => void;
	onSaved?: () => void;
	initialSection?: RuntimeSettingsSection | null;
	openingRequestSequence?: number;
	onOpenPeerKanbanInstanceManagement?: () => void;
}): React.ReactElement {
	const { config, isLoading, isSaving, save } = useRuntimeConfig(open, workspaceId, initialConfig);
	const floatingFormSession = useNonModalFloatingFormWindowSession();
	const sectionRequestedByOpening =
		(floatingFormSession?.revealDetail as { initialSection?: RuntimeSettingsSection | null } | undefined)
			?.initialSection ?? initialSection;
	const [isPreparingGitPromptImages, setIsPreparingGitPromptImages] = useState(false);
	const { resetLayoutCustomizations } = useLayoutCustomizations();
	const [selectedAgentId, setSelectedAgentId] = useState<RuntimeAgentId>("claude");
	const [agentAutonomousModeEnabled, setAgentAutonomousModeEnabled] = useState(true);
	const [agentSessionPtyHostEnablementPreferenceEnabled, setAgentSessionPtyHostEnablementPreferenceEnabled] =
		useState(true);
	const [
		agentSessionUserTurnIdleProcessRetentionDurationMinutesDraft,
		setAgentSessionUserTurnIdleProcessRetentionDurationMinutesDraft,
	] = useState("60");
	const [agentWorkspaceTrustPolicy, setAgentWorkspaceTrustPolicy] = useState<RuntimeAgentWorkspaceTrustPolicy>(
		DEFAULT_RUNTIME_AGENT_WORKSPACE_TRUST_POLICY,
	);
	const [antigravityAutoCompactOverrideDraft, setAntigravityAutoCompactOverrideDraft] = useState<string>(
		DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE,
	);
	const [pinAntigravityAutoCompactOverrideToConfig, setPinAntigravityAutoCompactOverrideToConfig] = useState(false);
	const [codexModelContextWindowDraft, setCodexModelContextWindowDraft] = useState<string>(
		formatTokenCountCompact(DEFAULT_CODEX_MODEL_CONTEXT_WINDOW),
	);
	const [pinCodexModelContextWindowToConfig, setPinCodexModelContextWindowToConfig] = useState(false);
	const [codexAutoCompactTokenLimitDraft, setCodexAutoCompactTokenLimitDraft] = useState<string>(
		formatTokenCountCompact(DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT),
	);
	const [pinCodexAutoCompactTokenLimitToConfig, setPinCodexAutoCompactTokenLimitToConfig] = useState(false);
	const [claudeAutoCompactWindowDraft, setClaudeAutoCompactWindowDraft] = useState<string>(
		formatTokenCountCompact(DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW),
	);
	const [pinClaudeAutoCompactWindowToConfig, setPinClaudeAutoCompactWindowToConfig] = useState(false);
	const [clearClaudeAmbientEnvToNull, setClearClaudeAmbientEnvToNull] = useState(false);
	const [idleCompactionMode, setIdleCompactionMode] = useState<RuntimeIdleContextCompactionMode>(
		DEFAULT_IDLE_CONTEXT_COMPACTION_MODE,
	);
	const [idleCompactionMinTokensDraft, setIdleCompactionMinTokensDraft] = useState<string>(
		String(DEFAULT_IDLE_CONTEXT_COMPACTION_MIN_CONTEXT_TOKENS),
	);
	const [conservativeTokens, setConservativeTokens] = useState(
		String(DEFAULT_IDLE_CONTEXT_COMPACTION_CONSERVATIVE_MIN_CONTEXT_TOKENS),
	);
	const [idleCompactionLeadMinutesDraft, setIdleCompactionLeadMinutesDraft] = useState<string>(
		String(DEFAULT_IDLE_CONTEXT_COMPACTION_LEAD_TIME_BEFORE_EXPIRY_MINUTES),
	);
	const [idleCompactionAwaitingReplyGuardMode, setIdleCompactionAwaitingReplyGuardMode] =
		useState<RuntimeIdleContextCompactionAwaitingUserReplyGuardMode>(
			DEFAULT_IDLE_CONTEXT_COMPACTION_AWAITING_USER_REPLY_GUARD_MODE,
		);
	const [idleCompactionAntigravityEnabled, setIdleCompactionAntigravityEnabled] = useState<boolean>(true);
	const [idleCompactionAntigravityMinTokensDraft, setIdleCompactionAntigravityMinTokensDraft] = useState<string>("");
	const [idleCompactionAntigravityIdleMinutesDraft, setIdleCompactionAntigravityIdleMinutesDraft] =
		useState<string>("");
	const [idleCompactionCodexEnabled, setIdleCompactionCodexEnabled] = useState<boolean>(true);
	const [idleCompactionCodexMinTokensDraft, setIdleCompactionCodexMinTokensDraft] = useState<string>("");
	const [idleCompactionCodexIdleMinutesDraft, setIdleCompactionCodexIdleMinutesDraft] = useState<string>("");
	const agentSessionPtyHostDiagnostics = useAgentSessionPtyHostDiagnostics(open, workspaceId);
	const [newTaskStartInPlanModeByDefault, setNewTaskStartInPlanModeByDefault] = useState(true);
	// omp 新任务的默认通话通道。严格是「新任务默认值」：建卡时固化到卡上，改它不追溯已有卡片。
	// 已存在的会话要换通道走详情页会话工具条上的那个开关，与本项无关。
	const [ompAgentSessionTransportForNewTasks, setOmpAgentSessionTransportForNewTasks] =
		useState<RuntimeAgentSessionTransport>(DEFAULT_OMP_AGENT_SESSION_TRANSPORT_FOR_NEW_TASKS);
	const [readyForReviewNotificationsEnabled, setReadyForReviewNotificationsEnabled] = useState(true);
	const [notificationSoundEnabled, setNotificationSoundEnabled] = useState(true);
	const [autoContinueOnConnectionDropEnabled, setAutoContinueOnConnectionDropEnabled] = useState(true);
	const [codexModelCapacityErrorAutoContinuationEnabled, setCodexModelCapacityErrorAutoContinuationEnabled] =
		useState(true);
	const [
		programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled,
		setProgrammaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled,
	] = useState(true);
	// Post-Deploy Verification break-glass 总闸：默认关闭，开启后 CLI `--force` 才能跳过 token 两步确认直接入 Done。
	const [postDeployVerificationForceCompleteEnabled, setPostDeployVerificationForceCompleteEnabled] = useState(false);
	const [initialThemeId, setInitialThemeId] = useState<ThemeId>(readStoredThemeId);
	const [draftThemeId, setDraftThemeId] = useState<ThemeId>(readStoredThemeId);
	const [notificationPermission, setNotificationPermission] = useState<BrowserNotificationPermission>("unsupported");
	const [shortcuts, setShortcuts] = useState<RuntimeProjectShortcut[]>([]);
	const [commitPromptTemplate, setCommitPromptTemplate] = useState("");
	const [openPrPromptTemplate, setOpenPrPromptTemplate] = useState("");
	const [selectedPromptVariant, setSelectedPromptVariant] = useState<TaskGitAction>("commit");
	const [copiedVariableToken, setCopiedVariableToken] = useState<string | null>(null);
	const [saveError, setSaveError] = useState<string | null>(null);
	const [pendingShortcutScrollIndex, setPendingShortcutScrollIndex] = useState<number | null>(null);
	const copiedVariableResetTimerRef = useRef<number | null>(null);
	const shortcutsSectionRef = useRef<HTMLHeadingElement | null>(null);
	const shortcutRowRefs = useRef<Array<HTMLDivElement | null>>([]);
	const bodyRef = useRef<HTMLDivElement>(null);
	const isScrollingProgrammatically = useRef(false);
	const [activeSection, setActiveSection] = useState<SettingsNavId>("general");
	const notificationSettings = useNotificationIntelligenceSettingsDraft(open);
	const [isSavingAllSettings, setIsSavingAllSettings] = useState(false);
	const controlsDisabled = isLoading || isSaving || isSavingAllSettings || config === null;
	const commitPromptTemplateDefault = config?.commitPromptTemplateDefault ?? "";
	const openPrPromptTemplateDefault = config?.openPrPromptTemplateDefault ?? "";
	const isCommitPromptAtDefault =
		normalizeTemplateForComparison(commitPromptTemplate) ===
		normalizeTemplateForComparison(commitPromptTemplateDefault);
	const isOpenPrPromptAtDefault =
		normalizeTemplateForComparison(openPrPromptTemplate) ===
		normalizeTemplateForComparison(openPrPromptTemplateDefault);
	const selectedPromptValue = selectedPromptVariant === "commit" ? commitPromptTemplate : openPrPromptTemplate;
	const selectedPromptDefaultValue =
		selectedPromptVariant === "commit" ? commitPromptTemplateDefault : openPrPromptTemplateDefault;
	const isSelectedPromptAtDefault =
		selectedPromptVariant === "commit" ? isCommitPromptAtDefault : isOpenPrPromptAtDefault;
	const selectedPromptPlaceholder =
		selectedPromptVariant === "commit" ? "Commit prompt template" : "PR prompt template";
	const bypassPermissionsCheckboxId = "runtime-settings-bypass-permissions";
	const refreshNotificationPermission = useCallback(() => {
		setNotificationPermission(getBrowserNotificationPermission());
	}, []);

	const supportedAgents = useMemo<RuntimeSettingsAgentRowModel[]>(() => {
		const agents =
			config?.agents.map((agent) => ({
				id: agent.id,
				label: agent.label,
				binary: agent.binary,
				installed: agent.installed,
			})) ??
			getRuntimeLaunchSupportedAgentCatalog().map((agent) => ({
				id: agent.id,
				label: agent.label,
				binary: agent.binary,
				installed: null,
			}));
		const orderIndexByAgentId = new Map(SETTINGS_AGENT_ORDER.map((agentId, index) => [agentId, index] as const));
		const orderedAgents = [...agents].sort((left, right) => {
			const leftOrderIndex = orderIndexByAgentId.get(left.id) ?? Number.MAX_SAFE_INTEGER;
			const rightOrderIndex = orderIndexByAgentId.get(right.id) ?? Number.MAX_SAFE_INTEGER;
			return leftOrderIndex - rightOrderIndex;
		});
		return orderedAgents.map((agent) => ({
			...agent,
			command: buildDisplayedAgentCommand(
				agent.id,
				agent.binary,
				agentAutonomousModeEnabled,
				ompAgentSessionTransportForNewTasks,
			),
		}));
	}, [agentAutonomousModeEnabled, config?.agents, ompAgentSessionTransportForNewTasks]);
	const displayedAgents = useMemo(() => supportedAgents, [supportedAgents]);
	const navItems = useMemo(() => SETTINGS_NAV_ITEMS, [selectedAgentId]);
	const configuredAgentId = config?.selectedAgentId ?? null;
	const firstInstalledAgentId = displayedAgents.find((agent) => agent.installed)?.id;
	const fallbackAgentId = firstInstalledAgentId ?? displayedAgents[0]?.id ?? "claude";
	const initialSelectedAgentId = configuredAgentId ?? fallbackAgentId;
	const initialAgentAutonomousModeEnabled = config?.agentAutonomousModeEnabled ?? true;
	const initialAgentSessionPtyHostEnablementPreferenceEnabled =
		config?.agentSessionPtyHostEnablementPreference !== "disabled";
	const initialAgentSessionUserTurnIdleProcessRetentionDurationMinutesDraft = String(
		config?.agentSessionUserTurnIdleProcessRetentionDurationMinutes ?? 60,
	);
	const initialAgentWorkspaceTrustPolicy: RuntimeAgentWorkspaceTrustPolicy =
		config?.agentWorkspaceTrustPolicy ?? DEFAULT_RUNTIME_AGENT_WORKSPACE_TRUST_POLICY;
	const ambientAntigravityAutoCompactOverrideEnvValue =
		config?.antigravityAutoCompactOverrideAmbientEnvValue?.trim() || null;
	const initialAntigravityAutoCompactOverrideDraft =
		ambientAntigravityAutoCompactOverrideEnvValue ??
		(config?.antigravityAutoCompactOverride === null
			? ""
			: (config?.antigravityAutoCompactOverride ?? DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE));
	const canonicalizeAntigravityAutoCompactDraft = (raw: string): string => {
		const trimmed = raw.trim();
		if (!trimmed) return "";
		return normalizeAntigravityAutoCompactOverride(trimmed) ?? trimmed;
	};
	const isAntigravityAutoCompactOverrideDirty =
		canonicalizeAntigravityAutoCompactDraft(antigravityAutoCompactOverrideDraft) !==
		canonicalizeAntigravityAutoCompactDraft(initialAntigravityAutoCompactOverrideDraft);
	const shouldPersistAntigravityAutoCompactOverride =
		isAntigravityAutoCompactOverrideDirty ||
		(Boolean(ambientAntigravityAutoCompactOverrideEnvValue) && pinAntigravityAutoCompactOverrideToConfig);

	const defaultCodexModelContextWindowLabel = formatTokenCountCompact(DEFAULT_CODEX_MODEL_CONTEXT_WINDOW);
	const defaultCodexAutoCompactTokenLimitLabel = formatTokenCountCompact(DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT);
	const defaultClaudeAutoCompactWindowLabel = formatTokenCountCompact(DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW);
	const canonicalizeTokenCountDraft = (raw: string, minTokens = 1): string => {
		const trimmed = raw.trim();
		if (!trimmed) return "";
		const parsed = parsePositiveTokenCountInput(trimmed, { minTokens });
		return parsed !== null ? formatTokenCountCompact(parsed) : trimmed;
	};
	const canonicalizeClaudeAutoCompactDraft = (raw: string): string => {
		const trimmed = raw.trim();
		if (!trimmed) return "";
		return canonicalizeTokenCountDraft(trimmed, MIN_CLAUDE_AUTO_COMPACT_WINDOW);
	};

	const isCodexModelContextWindowExplicitlyConfigured = Boolean(
		config?.codexModelContextWindowExplicitlyConfigured ??
			(config?.codexModelContextWindow !== undefined &&
				config.codexModelContextWindow !== DEFAULT_CODEX_MODEL_CONTEXT_WINDOW),
	);
	const ambientCodexModelContextWindowConfigValue = config?.codexModelContextWindowAmbientConfigValue ?? null;
	const isCodexWindowDeferringToHost =
		isCodexModelContextWindowExplicitlyConfigured && config?.codexModelContextWindow === null;
	const initialCodexModelContextWindowDraft = isCodexWindowDeferringToHost
		? ""
		: !isCodexModelContextWindowExplicitlyConfigured && ambientCodexModelContextWindowConfigValue !== null
			? formatTokenCountCompact(ambientCodexModelContextWindowConfigValue)
			: formatTokenCountCompact(config?.codexModelContextWindow ?? DEFAULT_CODEX_MODEL_CONTEXT_WINDOW);
	const effectiveInitialCodexModelContextWindow: number | null = isCodexWindowDeferringToHost
		? ambientCodexModelContextWindowConfigValue
		: isCodexModelContextWindowExplicitlyConfigured
			? (config?.codexModelContextWindow ?? null)
			: (ambientCodexModelContextWindowConfigValue ??
				config?.codexModelContextWindow ??
				DEFAULT_CODEX_MODEL_CONTEXT_WINDOW);
	const isCodexModelContextWindowDirty =
		canonicalizeTokenCountDraft(codexModelContextWindowDraft) !==
		canonicalizeTokenCountDraft(initialCodexModelContextWindowDraft);
	const canPinAmbientCodexModelContextWindow =
		!isCodexModelContextWindowExplicitlyConfigured && ambientCodexModelContextWindowConfigValue !== null;
	const shouldPersistCodexModelContextWindow =
		isCodexModelContextWindowDirty || (canPinAmbientCodexModelContextWindow && pinCodexModelContextWindowToConfig);

	const isCodexAutoCompactTokenLimitExplicitlyConfigured = Boolean(
		config?.codexAutoCompactTokenLimitExplicitlyConfigured ??
			(config?.codexAutoCompactTokenLimit !== undefined &&
				config.codexAutoCompactTokenLimit !== DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT),
	);
	const ambientCodexAutoCompactTokenLimitConfigValue = config?.codexAutoCompactTokenLimitAmbientConfigValue ?? null;
	const isCodexLimitDeferringToHost =
		isCodexAutoCompactTokenLimitExplicitlyConfigured && config?.codexAutoCompactTokenLimit === null;
	const isCodexDefaultAutoCompactSuppressedByWindow =
		!isCodexAutoCompactTokenLimitExplicitlyConfigured &&
		ambientCodexAutoCompactTokenLimitConfigValue === null &&
		(effectiveInitialCodexModelContextWindow === null ||
			effectiveInitialCodexModelContextWindow < DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT);
	const initialCodexAutoCompactTokenLimitDraft = isCodexLimitDeferringToHost
		? ""
		: !isCodexAutoCompactTokenLimitExplicitlyConfigured && ambientCodexAutoCompactTokenLimitConfigValue !== null
			? formatTokenCountCompact(ambientCodexAutoCompactTokenLimitConfigValue)
			: isCodexDefaultAutoCompactSuppressedByWindow
				? ""
				: formatTokenCountCompact(config?.codexAutoCompactTokenLimit ?? DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT);
	const isCodexAutoCompactTokenLimitDirty =
		canonicalizeTokenCountDraft(codexAutoCompactTokenLimitDraft) !==
		canonicalizeTokenCountDraft(initialCodexAutoCompactTokenLimitDraft);
	const draftCodexModelContextWindowNumber: number | null =
		codexModelContextWindowDraft.trim() === ""
			? ambientCodexModelContextWindowConfigValue
			: parsePositiveTokenCountInput(codexModelContextWindowDraft);
	const isCodexDefaultAutoCompactSuppressedByDraftWindow =
		!isCodexAutoCompactTokenLimitExplicitlyConfigured &&
		ambientCodexAutoCompactTokenLimitConfigValue === null &&
		!isCodexAutoCompactTokenLimitDirty &&
		(draftCodexModelContextWindowNumber === null ||
			draftCodexModelContextWindowNumber < DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT);
	const willReenableCodexDefaultAutoCompactOnSave =
		isCodexDefaultAutoCompactSuppressedByWindow &&
		!isCodexAutoCompactTokenLimitDirty &&
		isCodexModelContextWindowDirty &&
		draftCodexModelContextWindowNumber !== null &&
		draftCodexModelContextWindowNumber >= DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT;
	const canPinAmbientCodexAutoCompactTokenLimit =
		!isCodexAutoCompactTokenLimitExplicitlyConfigured && ambientCodexAutoCompactTokenLimitConfigValue !== null;
	const shouldPersistCodexAutoCompactTokenLimit =
		isCodexAutoCompactTokenLimitDirty ||
		(canPinAmbientCodexAutoCompactTokenLimit && pinCodexAutoCompactTokenLimitToConfig);

	const isClaudeAutoCompactWindowExplicitlyConfigured = Boolean(
		config?.claudeAutoCompactWindowExplicitlyConfigured ??
			(config?.claudeAutoCompactWindow !== undefined &&
				config.claudeAutoCompactWindow !== DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW),
	);
	const ambientClaudeAutoCompactWindowOverride = config?.claudeAutoCompactWindowAmbientOverride ?? null;
	const isClaudeWindowDeferringToHost =
		isClaudeAutoCompactWindowExplicitlyConfigured && config?.claudeAutoCompactWindow === null;
	const isAmbientClaudePerModelOnly = ambientClaudeAutoCompactWindowOverride?.source === "settings_json_model";
	const parsedAmbientClaudeAutoCompactTokens =
		ambientClaudeAutoCompactWindowOverride && !isAmbientClaudePerModelOnly
			? parsePositiveTokenCountInput(ambientClaudeAutoCompactWindowOverride.value, {
					minTokens: MIN_CLAUDE_AUTO_COMPACT_WINDOW,
				})
			: null;
	const canPinAmbientClaudeAutoCompactWindow =
		!isClaudeAutoCompactWindowExplicitlyConfigured && parsedAmbientClaudeAutoCompactTokens !== null;
	const canClearAmbientClaudeEnvToNull =
		!isClaudeAutoCompactWindowExplicitlyConfigured &&
		ambientClaudeAutoCompactWindowOverride?.source === "env" &&
		parsedAmbientClaudeAutoCompactTokens === null;
	const formatAmbientClaudeDraft = (raw: string): string => {
		const trimmed = raw.trim();
		if (!trimmed || trimmed.toLowerCase() === "auto") return "";
		const parsed = parsePositiveTokenCountInput(trimmed, { minTokens: MIN_CLAUDE_AUTO_COMPACT_WINDOW });
		return parsed !== null ? formatTokenCountCompact(parsed) : trimmed;
	};
	const initialClaudeAutoCompactWindowDraft = isClaudeWindowDeferringToHost
		? ""
		: !isClaudeAutoCompactWindowExplicitlyConfigured &&
				ambientClaudeAutoCompactWindowOverride &&
				!isAmbientClaudePerModelOnly
			? formatAmbientClaudeDraft(ambientClaudeAutoCompactWindowOverride.value)
			: formatTokenCountCompact(config?.claudeAutoCompactWindow ?? DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW);
	const isClaudeAutoCompactWindowDirty =
		canonicalizeClaudeAutoCompactDraft(claudeAutoCompactWindowDraft) !==
		canonicalizeClaudeAutoCompactDraft(initialClaudeAutoCompactWindowDraft);
	const shouldPersistClaudeAutoCompactWindow =
		isClaudeAutoCompactWindowDirty ||
		(canPinAmbientClaudeAutoCompactWindow && pinClaudeAutoCompactWindowToConfig) ||
		(canClearAmbientClaudeEnvToNull && clearClaudeAmbientEnvToNull);
	const initialIdleCompactionConfig: RuntimeIdleContextCompactionConfig =
		config?.idleContextCompaction ?? createDefaultRuntimeIdleContextCompactionConfig();
	const initialIdleCompactionAntigravityEnabled =
		initialIdleCompactionConfig.harnessOverrides.antigravity?.enabled ?? true;
	const initialIdleCompactionAntigravityMinTokensDraft =
		initialIdleCompactionConfig.harnessOverrides.antigravity?.minContextTokens !== undefined
			? String(initialIdleCompactionConfig.harnessOverrides.antigravity.minContextTokens)
			: "";
	const initialIdleCompactionAntigravityIdleMinutesDraft =
		initialIdleCompactionConfig.harnessOverrides.antigravity?.idleMinutesOverride != null
			? String(initialIdleCompactionConfig.harnessOverrides.antigravity.idleMinutesOverride)
			: "";
	const initialIdleCompactionCodexEnabled = initialIdleCompactionConfig.harnessOverrides.codex?.enabled ?? true;
	const initialIdleCompactionCodexMinTokensDraft =
		initialIdleCompactionConfig.harnessOverrides.codex?.minContextTokens !== undefined
			? String(initialIdleCompactionConfig.harnessOverrides.codex.minContextTokens)
			: "";
	const initialIdleCompactionCodexIdleMinutesDraft =
		initialIdleCompactionConfig.harnessOverrides.codex?.idleMinutesOverride != null
			? String(initialIdleCompactionConfig.harnessOverrides.codex.idleMinutesOverride)
			: "";
	const isIdleCompactionDirty =
		idleCompactionMode !== initialIdleCompactionConfig.mode ||
		conservativeTokens.trim() !==
			String(
				initialIdleCompactionConfig.conservativeMinContextTokens ??
					DEFAULT_IDLE_CONTEXT_COMPACTION_CONSERVATIVE_MIN_CONTEXT_TOKENS,
			) ||
		idleCompactionMinTokensDraft.trim() !== String(initialIdleCompactionConfig.defaultMinContextTokens) ||
		idleCompactionLeadMinutesDraft.trim() !== String(initialIdleCompactionConfig.leadTimeBeforeExpiryMinutes) ||
		idleCompactionAwaitingReplyGuardMode !== initialIdleCompactionConfig.awaitingUserReplyGuardMode ||
		idleCompactionAntigravityEnabled !== initialIdleCompactionAntigravityEnabled ||
		idleCompactionAntigravityMinTokensDraft.trim() !== initialIdleCompactionAntigravityMinTokensDraft ||
		idleCompactionAntigravityIdleMinutesDraft.trim() !== initialIdleCompactionAntigravityIdleMinutesDraft ||
		idleCompactionCodexEnabled !== initialIdleCompactionCodexEnabled ||
		idleCompactionCodexMinTokensDraft.trim() !== initialIdleCompactionCodexMinTokensDraft ||
		idleCompactionCodexIdleMinutesDraft.trim() !== initialIdleCompactionCodexIdleMinutesDraft;
	const initialNewTaskStartInPlanModeByDefault = config?.newTaskStartInPlanModeByDefault ?? true;
	const initialOmpAgentSessionTransportForNewTasks: RuntimeAgentSessionTransport =
		config?.ompAgentSessionTransportForNewTasks ?? DEFAULT_OMP_AGENT_SESSION_TRANSPORT_FOR_NEW_TASKS;
	const initialReadyForReviewNotificationsEnabled = config?.readyForReviewNotificationsEnabled ?? true;
	const initialNotificationSoundEnabled = config?.notificationSoundEnabled ?? true;
	const initialAutoContinueOnConnectionDropEnabled = config?.autoContinueOnConnectionDropEnabled ?? true;
	const initialCodexModelCapacityErrorAutoContinuationEnabled =
		config?.codexModelCapacityErrorAutoContinuationEnabled ?? true;
	const initialProgrammaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled =
		config?.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled ?? true;
	const initialPostDeployVerificationForceCompleteEnabled =
		config?.postDeployVerificationForceCompleteEnabled ?? false;
	const initialShortcuts = config?.shortcuts ?? [];
	const initialCommitPromptTemplate = config?.commitPromptTemplate ?? "";
	const initialOpenPrPromptTemplate = config?.openPrPromptTemplate ?? "";
	const hasUnsavedChanges = useMemo(() => {
		if (!config) {
			return false;
		}
		if (selectedAgentId !== initialSelectedAgentId) {
			return true;
		}
		if (agentSessionPtyHostEnablementPreferenceEnabled !== initialAgentSessionPtyHostEnablementPreferenceEnabled)
			return true;
		if (
			agentSessionUserTurnIdleProcessRetentionDurationMinutesDraft !==
			initialAgentSessionUserTurnIdleProcessRetentionDurationMinutesDraft
		)
			return true;
		if (agentWorkspaceTrustPolicy !== initialAgentWorkspaceTrustPolicy) {
			return true;
		}
		if (
			shouldPersistAntigravityAutoCompactOverride ||
			shouldPersistCodexModelContextWindow ||
			shouldPersistCodexAutoCompactTokenLimit ||
			shouldPersistClaudeAutoCompactWindow
		) {
			return true;
		}
		if (isIdleCompactionDirty) {
			return true;
		}
		if (agentAutonomousModeEnabled !== initialAgentAutonomousModeEnabled) {
			return true;
		}
		if (newTaskStartInPlanModeByDefault !== initialNewTaskStartInPlanModeByDefault) {
			return true;
		}
		if (ompAgentSessionTransportForNewTasks !== initialOmpAgentSessionTransportForNewTasks) {
			return true;
		}
		if (readyForReviewNotificationsEnabled !== initialReadyForReviewNotificationsEnabled) {
			return true;
		}
		if (notificationSoundEnabled !== initialNotificationSoundEnabled) {
			return true;
		}
		if (autoContinueOnConnectionDropEnabled !== initialAutoContinueOnConnectionDropEnabled) {
			return true;
		}
		if (codexModelCapacityErrorAutoContinuationEnabled !== initialCodexModelCapacityErrorAutoContinuationEnabled) {
			return true;
		}
		if (
			programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled !==
			initialProgrammaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled
		) {
			return true;
		}
		if (postDeployVerificationForceCompleteEnabled !== initialPostDeployVerificationForceCompleteEnabled) {
			return true;
		}
		if (notificationSettings.hasUnsavedChanges) return true;
		if (draftThemeId !== initialThemeId) {
			return true;
		}
		if (!areRuntimeProjectShortcutsEqual(shortcuts, initialShortcuts)) {
			return true;
		}
		if (
			normalizeTemplateForComparison(commitPromptTemplate) !==
			normalizeTemplateForComparison(initialCommitPromptTemplate)
		) {
			return true;
		}
		return (
			normalizeTemplateForComparison(openPrPromptTemplate) !==
			normalizeTemplateForComparison(initialOpenPrPromptTemplate)
		);
	}, [
		agentSessionUserTurnIdleProcessRetentionDurationMinutesDraft,
		initialAgentSessionUserTurnIdleProcessRetentionDurationMinutesDraft,
		agentWorkspaceTrustPolicy,
		initialAgentWorkspaceTrustPolicy,
		shouldPersistAntigravityAutoCompactOverride,
		shouldPersistCodexModelContextWindow,
		shouldPersistCodexAutoCompactTokenLimit,
		shouldPersistClaudeAutoCompactWindow,
		isIdleCompactionDirty,
		agentSessionPtyHostEnablementPreferenceEnabled,
		initialAgentSessionPtyHostEnablementPreferenceEnabled,
		agentAutonomousModeEnabled,
		autoContinueOnConnectionDropEnabled,
		codexModelCapacityErrorAutoContinuationEnabled,
		programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled,
		postDeployVerificationForceCompleteEnabled,
		notificationSettings.hasUnsavedChanges,
		commitPromptTemplate,
		config,
		draftThemeId,
		initialAgentAutonomousModeEnabled,
		initialAutoContinueOnConnectionDropEnabled,
		initialPostDeployVerificationForceCompleteEnabled,
		initialCommitPromptTemplate,
		initialNewTaskStartInPlanModeByDefault,
		initialOpenPrPromptTemplate,
		initialReadyForReviewNotificationsEnabled,
		initialNotificationSoundEnabled,
		initialSelectedAgentId,
		initialShortcuts,
		initialThemeId,
		openPrPromptTemplate,
		readyForReviewNotificationsEnabled,
		newTaskStartInPlanModeByDefault,
		initialOmpAgentSessionTransportForNewTasks,
		ompAgentSessionTransportForNewTasks,
		notificationSoundEnabled,
		selectedAgentId,
		shortcuts,
	]);

	useEffect(() => {
		if (!open) {
			return;
		}
		setSelectedAgentId(configuredAgentId ?? fallbackAgentId);
		setAgentAutonomousModeEnabled(config?.agentAutonomousModeEnabled ?? true);
		setAgentSessionUserTurnIdleProcessRetentionDurationMinutesDraft(
			String(config?.agentSessionUserTurnIdleProcessRetentionDurationMinutes ?? 60),
		);
		setAgentWorkspaceTrustPolicy(config?.agentWorkspaceTrustPolicy ?? DEFAULT_RUNTIME_AGENT_WORKSPACE_TRUST_POLICY);
		setAntigravityAutoCompactOverrideDraft(
			config?.antigravityAutoCompactOverrideAmbientEnvValue?.trim() ||
				(config?.antigravityAutoCompactOverride === null
					? ""
					: (config?.antigravityAutoCompactOverride ?? DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE)),
		);
		setPinAntigravityAutoCompactOverrideToConfig(false);
		setCodexModelContextWindowDraft(initialCodexModelContextWindowDraft);
		setPinCodexModelContextWindowToConfig(false);
		setCodexAutoCompactTokenLimitDraft(initialCodexAutoCompactTokenLimitDraft);
		setPinCodexAutoCompactTokenLimitToConfig(false);
		setClaudeAutoCompactWindowDraft(initialClaudeAutoCompactWindowDraft);
		setPinClaudeAutoCompactWindowToConfig(false);
		setClearClaudeAmbientEnvToNull(false);
		const loadedIdleCompaction = config?.idleContextCompaction ?? createDefaultRuntimeIdleContextCompactionConfig();
		setIdleCompactionMode(loadedIdleCompaction.mode);
		setConservativeTokens(
			String(
				loadedIdleCompaction.conservativeMinContextTokens ??
					DEFAULT_IDLE_CONTEXT_COMPACTION_CONSERVATIVE_MIN_CONTEXT_TOKENS,
			),
		);
		setIdleCompactionMinTokensDraft(String(loadedIdleCompaction.defaultMinContextTokens));
		setIdleCompactionLeadMinutesDraft(String(loadedIdleCompaction.leadTimeBeforeExpiryMinutes));
		setIdleCompactionAwaitingReplyGuardMode(loadedIdleCompaction.awaitingUserReplyGuardMode);
		setIdleCompactionAntigravityEnabled(loadedIdleCompaction.harnessOverrides.antigravity?.enabled ?? true);
		setIdleCompactionAntigravityMinTokensDraft(
			loadedIdleCompaction.harnessOverrides.antigravity?.minContextTokens !== undefined
				? String(loadedIdleCompaction.harnessOverrides.antigravity.minContextTokens)
				: "",
		);
		setIdleCompactionAntigravityIdleMinutesDraft(
			loadedIdleCompaction.harnessOverrides.antigravity?.idleMinutesOverride != null
				? String(loadedIdleCompaction.harnessOverrides.antigravity.idleMinutesOverride)
				: "",
		);
		setIdleCompactionCodexEnabled(loadedIdleCompaction.harnessOverrides.codex?.enabled ?? true);
		setIdleCompactionCodexMinTokensDraft(
			loadedIdleCompaction.harnessOverrides.codex?.minContextTokens !== undefined
				? String(loadedIdleCompaction.harnessOverrides.codex.minContextTokens)
				: "",
		);
		setIdleCompactionCodexIdleMinutesDraft(
			loadedIdleCompaction.harnessOverrides.codex?.idleMinutesOverride != null
				? String(loadedIdleCompaction.harnessOverrides.codex.idleMinutesOverride)
				: "",
		);
		setAgentSessionPtyHostEnablementPreferenceEnabled(config?.agentSessionPtyHostEnablementPreference !== "disabled");
		setNewTaskStartInPlanModeByDefault(config?.newTaskStartInPlanModeByDefault ?? true);
		setOmpAgentSessionTransportForNewTasks(
			config?.ompAgentSessionTransportForNewTasks ?? DEFAULT_OMP_AGENT_SESSION_TRANSPORT_FOR_NEW_TASKS,
		);
		setReadyForReviewNotificationsEnabled(config?.readyForReviewNotificationsEnabled ?? true);
		setNotificationSoundEnabled(config?.notificationSoundEnabled ?? true);
		setAutoContinueOnConnectionDropEnabled(config?.autoContinueOnConnectionDropEnabled ?? true);
		setCodexModelCapacityErrorAutoContinuationEnabled(config?.codexModelCapacityErrorAutoContinuationEnabled ?? true);
		setProgrammaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled(
			config?.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled ?? true,
		);
		setPostDeployVerificationForceCompleteEnabled(config?.postDeployVerificationForceCompleteEnabled ?? false);
		setShortcuts(config?.shortcuts ?? []);
		setCommitPromptTemplate(config?.commitPromptTemplate ?? "");
		setOpenPrPromptTemplate(config?.openPrPromptTemplate ?? "");
		setSaveError(null);
	}, [
		config?.agentAutonomousModeEnabled,
		config?.agentSessionPtyHostEnablementPreference,
		config?.agentSessionUserTurnIdleProcessRetentionDurationMinutes,
		config?.agentWorkspaceTrustPolicy,
		config?.antigravityAutoCompactOverride,
		config?.antigravityAutoCompactOverrideAmbientEnvValue,
		initialCodexModelContextWindowDraft,
		initialCodexAutoCompactTokenLimitDraft,
		initialClaudeAutoCompactWindowDraft,
		config?.idleContextCompaction,
		config?.autoContinueOnConnectionDropEnabled,
		config?.codexModelCapacityErrorAutoContinuationEnabled,
		config?.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled,
		config?.postDeployVerificationForceCompleteEnabled,
		config?.commitPromptTemplate,
		config?.newTaskStartInPlanModeByDefault,
		config?.ompAgentSessionTransportForNewTasks,
		config?.openPrPromptTemplate,
		config?.readyForReviewNotificationsEnabled,
		config?.notificationSoundEnabled,
		config?.selectedAgentId,
		config?.shortcuts,
		fallbackAgentId,
		open,
	]);

	useEffect(() => {
		if (!open) {
			return;
		}
		setActiveSection("general");
		isScrollingProgrammatically.current = false;
		if (bodyRef.current) bodyRef.current.scrollTop = 0;
		const persistedThemeId = readStoredThemeId();
		setInitialThemeId(persistedThemeId);
		setDraftThemeId(persistedThemeId);
	}, [open]);

	useEffect(() => {
		if (!open) {
			return;
		}
		refreshNotificationPermission();
	}, [open, refreshNotificationPermission]);
	useWindowEvent("focus", open ? refreshNotificationPermission : null);

	useEffect(() => {
		if (!open || !sectionRequestedByOpening) {
			return;
		}
		const timeout = window.setTimeout(() => {
			shortcutsSectionRef.current?.scrollIntoView({ block: "start", behavior: "smooth" });
		}, 500);
		return () => {
			window.clearTimeout(timeout);
		};
	}, [sectionRequestedByOpening, open, floatingFormSession?.revealSequence]);

	useEffect(() => {
		if (pendingShortcutScrollIndex === null) {
			return;
		}
		const frame = window.requestAnimationFrame(() => {
			const target = shortcutRowRefs.current[pendingShortcutScrollIndex] ?? null;
			if (target) {
				target.scrollIntoView({ block: "nearest", behavior: "smooth" });
				const firstInput = target.querySelector("input");
				firstInput?.focus();
				setPendingShortcutScrollIndex(null);
			}
		});
		return () => {
			window.cancelAnimationFrame(frame);
		};
	}, [pendingShortcutScrollIndex, shortcuts]);

	useUnmount(() => {
		if (copiedVariableResetTimerRef.current !== null) {
			window.clearTimeout(copiedVariableResetTimerRef.current);
			copiedVariableResetTimerRef.current = null;
		}
	});

	useEffect(() => {}, [activeSection, selectedAgentId]);

	const handleBodyScroll = useCallback(() => {
		if (isScrollingProgrammatically.current) return;
		const body = bodyRef.current;
		if (!body) return;
		if (body.scrollTop <= 0) {
			setActiveSection("general");
			return;
		}
		const headings = body.querySelectorAll<HTMLElement>("[data-settings-section]");
		const bodyRect = body.getBoundingClientRect();
		let current: SettingsNavId = "general";

		for (const heading of headings) {
			const rect = heading.getBoundingClientRect();
			if (rect.top - bodyRect.top <= 40) {
				const id = heading.getAttribute("data-settings-section");
				if (id) current = id as SettingsNavId;
			}
		}

		setActiveSection(current);
	}, []);

	const handleNavSelect = useCallback((id: SettingsNavId) => {
		const body = bodyRef.current;
		if (!body) return;
		setActiveSection(id);
		isScrollingProgrammatically.current = true;
		const target = body.querySelector(`[data-settings-section="${id}"]`);
		if (target) {
			const bodyRect = body.getBoundingClientRect();
			const targetRect = target.getBoundingClientRect();
			body.scrollTo({
				top: targetRect.top - bodyRect.top + body.scrollTop,
				behavior: "smooth",
			});
		}
		window.setTimeout(() => {
			isScrollingProgrammatically.current = false;
		}, 600);
	}, []);

	const handleCopyVariableToken = (token: string) => {
		void (async () => {
			try {
				await writeTextToSystemClipboardWithInsecureContextFallback(token);
				setCopiedVariableToken(token);
				if (copiedVariableResetTimerRef.current !== null) {
					window.clearTimeout(copiedVariableResetTimerRef.current);
				}
				copiedVariableResetTimerRef.current = window.setTimeout(() => {
					setCopiedVariableToken((current) => (current === token ? null : current));
					copiedVariableResetTimerRef.current = null;
				}, 2000);
			} catch {
				// Ignore clipboard failures.
			}
		})();
	};

	const handleSelectedPromptChange = (value: string) => {
		if (selectedPromptVariant === "commit") {
			setCommitPromptTemplate(value);
			return;
		}
		setOpenPrPromptTemplate(value);
	};

	const handleResetSelectedPrompt = () => {
		handleSelectedPromptChange(selectedPromptDefaultValue);
	};

	const persistAllSettings = async () => {
		setSaveError(null);
		if (!config) {
			setSaveError("Runtime settings are still loading. Try again in a moment.");
			return;
		}
		const idleRetentionDuration = runtimeAgentSessionUserTurnIdleProcessRetentionDurationMinutesSchema.safeParse(
			Number(agentSessionUserTurnIdleProcessRetentionDurationMinutesDraft),
		);
		if (!idleRetentionDuration.success) {
			setSaveError("会话待命保留时间：请输入正整数分钟。");
			return;
		}
		let parsedAntigravityAutoCompactOverride: string | null = null;
		if (shouldPersistAntigravityAutoCompactOverride) {
			const trimmedAntigravityAutoCompactOverride = antigravityAutoCompactOverrideDraft.trim();
			if (trimmedAntigravityAutoCompactOverride.length > 0) {
				const parsedOverride = runtimeAntigravityAutoCompactOverrideSchema.safeParse(
					trimmedAntigravityAutoCompactOverride,
				);
				if (!parsedOverride.success) {
					setSaveError(
						"Antigravity auto-compact threshold: enter a positive token count (e.g. 600000), K/M shorthand (e.g. 600K, 0.5M), percentage (e.g. 80%), or leave blank for Antigravity default.",
					);
					return;
				}
				parsedAntigravityAutoCompactOverride = parsedOverride.data;
			}
		}
		let parsedCodexModelContextWindow: number | null = null;
		if (shouldPersistCodexModelContextWindow) {
			const trimmedWindow = codexModelContextWindowDraft.trim();
			if (trimmedWindow.length > 0) {
				const parsedTokens = parsePositiveTokenCountInput(trimmedWindow);
				const parsedSchema =
					parsedTokens !== null ? runtimeCodexModelContextWindowSchema.safeParse(parsedTokens) : null;
				if (!parsedSchema?.success) {
					setSaveError(
						"Codex context window: enter a positive token count (e.g. 872000 or 872K), or leave blank to defer to ~/.codex/config.toml / Codex default.",
					);
					return;
				}
				parsedCodexModelContextWindow = parsedSchema.data;
			}
		}
		let parsedCodexAutoCompactTokenLimit: number | null = null;
		if (shouldPersistCodexAutoCompactTokenLimit) {
			const trimmedLimit = codexAutoCompactTokenLimitDraft.trim();
			if (trimmedLimit.length > 0) {
				const parsedTokens = parsePositiveTokenCountInput(trimmedLimit);
				const parsedSchema =
					parsedTokens !== null ? runtimeCodexAutoCompactTokenLimitSchema.safeParse(parsedTokens) : null;
				if (!parsedSchema?.success) {
					setSaveError(
						"Codex auto-compact threshold: enter a positive token count (e.g. 600000 or 600K), or leave blank to defer to ~/.codex/config.toml / Codex default.",
					);
					return;
				}
				parsedCodexAutoCompactTokenLimit = parsedSchema.data;
			}
		}
		const effectiveCodexWindowForPairCheck = shouldPersistCodexModelContextWindow
			? (parsedCodexModelContextWindow ?? ambientCodexModelContextWindowConfigValue)
			: effectiveInitialCodexModelContextWindow;
		const effectiveCodexLimitForPairCheck = shouldPersistCodexAutoCompactTokenLimit
			? (parsedCodexAutoCompactTokenLimit ?? ambientCodexAutoCompactTokenLimitConfigValue)
			: isCodexLimitDeferringToHost
				? ambientCodexAutoCompactTokenLimitConfigValue
				: isCodexAutoCompactTokenLimitExplicitlyConfigured
					? (config.codexAutoCompactTokenLimit ?? null)
					: ambientCodexAutoCompactTokenLimitConfigValue;
		if (
			shouldPersistCodexModelContextWindow &&
			shouldPersistCodexAutoCompactTokenLimit &&
			typeof parsedCodexModelContextWindow === "number" &&
			typeof parsedCodexAutoCompactTokenLimit === "number" &&
			parsedCodexAutoCompactTokenLimit > parsedCodexModelContextWindow
		) {
			setSaveError("Codex auto-compact threshold cannot exceed Codex context window.");
			return;
		}
		if (
			!shouldPersistCodexModelContextWindow &&
			shouldPersistCodexAutoCompactTokenLimit &&
			typeof effectiveCodexWindowForPairCheck === "number" &&
			typeof parsedCodexAutoCompactTokenLimit === "number" &&
			parsedCodexAutoCompactTokenLimit > effectiveCodexWindowForPairCheck
		) {
			setSaveError("Codex auto-compact threshold cannot exceed Codex context window.");
			return;
		}
		if (
			shouldPersistCodexModelContextWindow &&
			!shouldPersistCodexAutoCompactTokenLimit &&
			typeof parsedCodexModelContextWindow === "number" &&
			typeof effectiveCodexLimitForPairCheck === "number" &&
			effectiveCodexLimitForPairCheck > parsedCodexModelContextWindow
		) {
			setSaveError("Codex auto-compact threshold cannot exceed Codex context window.");
			return;
		}
		let parsedClaudeAutoCompactWindow: number | null = null;
		if (shouldPersistClaudeAutoCompactWindow) {
			const trimmedClaudeWindow = claudeAutoCompactWindowDraft.trim();
			if (trimmedClaudeWindow.length > 0) {
				const parsedTokens = parsePositiveTokenCountInput(trimmedClaudeWindow, {
					minTokens: MIN_CLAUDE_AUTO_COMPACT_WINDOW,
				});
				const parsedSchema =
					parsedTokens !== null ? runtimeClaudeAutoCompactWindowSchema.safeParse(parsedTokens) : null;
				if (!parsedSchema?.success) {
					setSaveError(
						"Claude auto-compact window: enter at least 100K tokens (e.g. 600000 or 600K), or leave blank for ~/.claude/settings.json / model auto.",
					);
					return;
				}
				parsedClaudeAutoCompactWindow = parsedSchema.data;
			}
		}
		const selectedAgent = displayedAgents.find((agent) => agent.id === selectedAgentId);
		if (!selectedAgent || selectedAgent.installed !== true) {
			setSaveError("Selected agent is not installed. Install it first or choose an installed agent.");
			return;
		}
		let parsedIdleContextCompaction: RuntimeIdleContextCompactionConfig | undefined;
		if (isIdleCompactionDirty) {
			const minTokensNumeric = Number(idleCompactionMinTokensDraft.trim());
			const leadMinutesNumeric = Number(idleCompactionLeadMinutesDraft.trim());
			const parseOptionalPositiveInt = (raw: string): number | undefined => {
				const trimmed = raw.trim();
				if (!trimmed) return undefined;
				return Number(trimmed);
			};
			const antigravityMinTokens = parseOptionalPositiveInt(idleCompactionAntigravityMinTokensDraft);
			const antigravityIdleMinutes = parseOptionalPositiveInt(idleCompactionAntigravityIdleMinutesDraft);
			const codexMinTokens = parseOptionalPositiveInt(idleCompactionCodexMinTokensDraft);
			const codexIdleMinutes = parseOptionalPositiveInt(idleCompactionCodexIdleMinutesDraft);
			const nextHarnessOverrides: RuntimeIdleContextCompactionConfig["harnessOverrides"] = {
				...initialIdleCompactionConfig.harnessOverrides,
				antigravity: {
					enabled: idleCompactionAntigravityEnabled,
					...(antigravityMinTokens !== undefined ? { minContextTokens: antigravityMinTokens } : {}),
					idleMinutesOverride: antigravityIdleMinutes ?? null,
				},
				codex: {
					enabled: idleCompactionCodexEnabled,
					...(codexMinTokens !== undefined ? { minContextTokens: codexMinTokens } : {}),
					idleMinutesOverride: codexIdleMinutes ?? null,
				},
			};
			const parsedIdle = runtimeIdleContextCompactionConfigSchema.safeParse({
				mode: idleCompactionMode,
				defaultMinContextTokens: minTokensNumeric,
				conservativeMinContextTokens: Number(conservativeTokens.trim()),
				leadTimeBeforeExpiryMinutes: leadMinutesNumeric,
				awaitingUserReplyGuardMode: idleCompactionAwaitingReplyGuardMode,
				harnessOverrides: nextHarnessOverrides,
			});
			if (!parsedIdle.success) {
				setSaveError(
					"Idle auto-compaction: minimum and conservative minimum context tokens must be 10,000–2,000,000, lead time 1–60 minutes, and per-harness idle override 1–720 minutes.",
				);
				return;
			}
			parsedIdleContextCompaction = parsedIdle.data;
		}
		const shouldRequestNotificationPermission =
			!initialReadyForReviewNotificationsEnabled &&
			readyForReviewNotificationsEnabled &&
			notificationPermission === "default";
		if (shouldRequestNotificationPermission) {
			const nextPermission = await requestBrowserNotificationPermission();
			setNotificationPermission(nextPermission);
		}
		// 覆写已存 key 时由 AI 与播报区弹窗确认；用户取消则一个请求都不发，窗口保持打开。
		if ((await notificationSettings.save()) === "cancelled") return;
		const saved = await save({
			...(agentSessionUserTurnIdleProcessRetentionDurationMinutesDraft !==
			initialAgentSessionUserTurnIdleProcessRetentionDurationMinutesDraft
				? {
						agentSessionUserTurnIdleProcessRetentionDurationMinutes: idleRetentionDuration.data,
					}
				: {}),
			...(agentSessionPtyHostEnablementPreferenceEnabled !== initialAgentSessionPtyHostEnablementPreferenceEnabled
				? {
						agentSessionPtyHostEnablementPreference: agentSessionPtyHostEnablementPreferenceEnabled
							? ("enabled" as const)
							: ("disabled" as const),
					}
				: {}),
			...(agentWorkspaceTrustPolicy !== initialAgentWorkspaceTrustPolicy
				? {
						agentWorkspaceTrustPolicy,
					}
				: {}),
			...(shouldPersistAntigravityAutoCompactOverride
				? {
						antigravityAutoCompactOverride: parsedAntigravityAutoCompactOverride,
					}
				: {}),
			...(shouldPersistCodexModelContextWindow
				? {
						codexModelContextWindow: parsedCodexModelContextWindow,
					}
				: {}),
			...(shouldPersistCodexAutoCompactTokenLimit
				? {
						codexAutoCompactTokenLimit: parsedCodexAutoCompactTokenLimit,
					}
				: {}),
			...(shouldPersistClaudeAutoCompactWindow
				? {
						claudeAutoCompactWindow: parsedClaudeAutoCompactWindow,
					}
				: {}),
			...(parsedIdleContextCompaction !== undefined
				? {
						idleContextCompaction: parsedIdleContextCompaction,
					}
				: {}),
			selectedAgentId,
			agentAutonomousModeEnabled,
			newTaskStartInPlanModeByDefault,
			ompAgentSessionTransportForNewTasks,
			readyForReviewNotificationsEnabled,
			notificationSoundEnabled,
			autoContinueOnConnectionDropEnabled,
			codexModelCapacityErrorAutoContinuationEnabled,
			programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled,
			postDeployVerificationForceCompleteEnabled,
			...(areRuntimeProjectShortcutsEqual(shortcuts, initialShortcuts) ? {} : { shortcuts }),
			commitPromptTemplate,
			openPrPromptTemplate,
		});
		if (!saved) {
			setSaveError("Could not save runtime settings. Check runtime logs and try again.");
			return;
		}
		if (draftThemeId !== initialThemeId) {
			saveThemeId(draftThemeId);
			setInitialThemeId(draftThemeId);
		}
		onSaved?.();
		onOpenChange(false);
	};

	const handleSave = async () => {
		if (isSavingAllSettings || notificationSettings.isAnyProviderSaving) return;
		setIsSavingAllSettings(true);
		try {
			await persistAllSettings();
		} catch (error) {
			setSaveError(
				`保存未完成，草稿已保留；部分更改可能已保存，可重试。${describeSaveRequestError(error, "请检查运行时日志")}`,
			);
		} finally {
			setIsSavingAllSettings(false);
		}
	};

	const handleRequestPermission = () => {
		void (async () => {
			const nextPermission = await requestBrowserNotificationPermission();
			setNotificationPermission(nextPermission);
		})();
	};

	const [storedOpenTargetApplicationId] = useWorkspaceOpenTargetPreferredApplicationIdPreference("vscode");
	const runtimeHostRemoteEditorAccessIdentity = config?.runtimeHostRemoteEditorAccessIdentity ?? null;
	const handleOpenFilePath = useCallback(
		(filePath: string) => {
			setSaveError(null);
			if (resolveProjectFilesystemAccessRouteForBrowser() === "remote-ssh-editor-deep-link") {
				// 从其他设备访问：在 runtime 主机上打开文件会开在别人看不到的屏幕上，改为在这台设备的编辑器里经 SSH 打开。
				if (!runtimeHostRemoteEditorAccessIdentity) {
					return;
				}
				openRuntimeHostPathInEditorOnThisDeviceThroughRemoteSsh({
					preferredOpenTargetId: normalizeOpenTargetId(storedOpenTargetApplicationId) ?? "vscode",
					runtimeHostRemoteEditorAccessIdentity,
					absolutePath: filePath,
					lineNumber: 1,
				});
				return;
			}
			void openFileOnHost(workspaceId, filePath).catch((error) => {
				const message = error instanceof Error ? error.message : String(error);
				setSaveError(`Could not open file on host: ${message}`);
			});
		},
		[runtimeHostRemoteEditorAccessIdentity, storedOpenTargetApplicationId, workspaceId],
	);

	const handleDialogOpenChange = useCallback(
		(nextOpen: boolean) => {
			if (isSavingAllSettings) return;
			if (!nextOpen) {
				const persistedThemeId = readStoredThemeId();
				if (draftThemeId !== persistedThemeId) {
					previewThemeId(persistedThemeId);
				}
				setDraftThemeId(persistedThemeId);
				setInitialThemeId(persistedThemeId);
			}
			onOpenChange(nextOpen);
		},
		[draftThemeId, onOpenChange, isSavingAllSettings],
	);

	// 单个 Provider 正在保存或等待覆写确认时，整窗 Save（含快捷键）一律禁用，避免同一档案并发写入。
	const primaryActionDisabled =
		controlsDisabled ||
		isPreparingGitPromptImages ||
		notificationSettings.isAnyProviderSaving ||
		(!hasUnsavedChanges && !saveError);
	const handlePrimaryActionKeyDown = useFormPrimaryActionSubmitKeyboardShortcut({
		onSubmit: handleSave,
		disabled: primaryActionDisabled,
	});
	const currentThemeDef = THEMES.find((t) => t.id === draftThemeId);

	return (
		<Dialog
			onKeyDown={handlePrimaryActionKeyDown}
			open={open}
			onOpenChange={handleDialogOpenChange}
			contentClassName="!max-w-[780px]"
		>
			<DialogHeader title="Settings" icon={<Settings size={16} />} />
			<div className="flex min-h-0 h-[min(760px,70dvh)] flex-auto">
				<SettingsNav items={navItems} activeId={activeSection} onSelect={handleNavSelect} />
				<div
					ref={bodyRef}
					onScroll={handleBodyScroll}
					className="px-5 pb-5 overflow-y-auto overscroll-contain flex-1 min-h-0 bg-surface-1"
				>
					{/* ---- General ---- */}
					<div data-settings-section="general" />
					<div className="sticky top-0 -mx-5 px-5 pt-4 pb-2 bg-surface-1 z-10">
						<h2 className="flex items-center gap-2 text-base font-semibold text-text-primary m-0">
							<SlidersHorizontal size={16} className="text-text-secondary" />
							General
						</h2>
					</div>
					{onOpenPeerKanbanInstanceManagement ? (
						<div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface-2 px-3 py-2.5">
							<div className="min-w-0 flex-1">
								<div className="flex items-center gap-1.5 text-xs font-semibold text-text-primary">
									<Network size={14} className="text-text-secondary" />
									<span>跨实例连接与权限管理</span>
								</div>
								<p className="mt-0.5 text-[11px] text-text-secondary">
									查看本机对端入口监听状态、已配对设备多端点与本机签发的访问授权（Grant）。
								</p>
							</div>
							<Button
								size="sm"
								variant="default"
								icon={<Network size={13} />}
								data-testid="settings-open-peer-management-button"
								onClick={(event) => {
									event.currentTarget.focus({ preventScroll: true });
									onOpenPeerKanbanInstanceManagement();
								}}
							>
								打开跨实例管理面板
							</Button>
						</div>
					) : null}
					<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
						<h6 className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary m-0 mb-1">
							Agent
						</h6>
						{displayedAgents.map((agent) => (
							<AgentRow
								key={agent.id}
								agent={agent}
								isSelected={agent.id === selectedAgentId}
								onSelect={() => setSelectedAgentId(agent.id)}
								disabled={controlsDisabled}
							/>
						))}
						<AgentSystemPromptButton workspaceId={null} agentId={selectedAgentId} />
						{config === null ? (
							<p className="text-text-secondary py-2">Checking which CLIs are installed for this project...</p>
						) : null}
						<label
							htmlFor={bypassPermissionsCheckboxId}
							className="flex items-center gap-2 text-[13px] text-text-primary mt-2 cursor-pointer"
						>
							<RadixCheckbox.Root
								id={bypassPermissionsCheckboxId}
								aria-label="Default new tasks to bypass permissions"
								checked={agentAutonomousModeEnabled}
								disabled={controlsDisabled}
								onCheckedChange={(checked) => setAgentAutonomousModeEnabled(checked === true)}
								className="flex h-4 w-4 cursor-pointer items-center justify-center rounded border border-border bg-surface-2 data-[state=checked]:bg-accent data-[state=checked]:border-accent disabled:cursor-default disabled:opacity-40"
							>
								<RadixCheckbox.Indicator>
									<Check size={12} className="text-white" />
								</RadixCheckbox.Indicator>
							</RadixCheckbox.Root>
							<span>Default new tasks to bypass permissions</span>
						</label>
						<p className="text-text-secondary text-[13px] ml-6 mt-0 mb-0">
							Sets the starting value of each new task's Agent permissions field. Every task carries its own
							tier, so changing this never affects tasks that already exist. Use at your own risk.
						</p>
						<div className="flex items-center gap-2 mt-3">
							<RadixSwitch.Root
								checked={newTaskStartInPlanModeByDefault}
								disabled={controlsDisabled}
								onCheckedChange={setNewTaskStartInPlanModeByDefault}
								className="relative h-5 w-9 rounded-full bg-surface-4 data-[state=checked]:bg-accent cursor-pointer disabled:opacity-40"
							>
								<RadixSwitch.Thumb className="block h-4 w-4 rounded-full bg-white shadow-sm transition-transform translate-x-0.5 data-[state=checked]:translate-x-[18px]" />
							</RadixSwitch.Root>
							<span className="text-[13px] text-text-primary">Start new tasks in plan mode by default</span>
						</div>
						{/* omp 有两条通话通道（终端 TUI 与 ACP）。这里定的只是**新任务**的起点，建卡时固化到卡上；
						    已存在的会话要换通道，用详情页会话工具条上的切换按钮。 */}
						<div className="flex items-center gap-2 mt-3">
							<RadixSwitch.Root
								checked={ompAgentSessionTransportForNewTasks === "acp_stdio_subprocess"}
								disabled={controlsDisabled}
								onCheckedChange={(checked) =>
									setOmpAgentSessionTransportForNewTasks(checked ? "acp_stdio_subprocess" : "pty_terminal")
								}
								className="relative h-5 w-9 rounded-full bg-surface-4 data-[state=checked]:bg-accent cursor-pointer disabled:opacity-40"
							>
								<RadixSwitch.Thumb className="block h-4 w-4 rounded-full bg-white shadow-sm transition-transform translate-x-0.5 data-[state=checked]:translate-x-[18px]" />
							</RadixSwitch.Root>
							<span className="inline-flex items-center gap-1.5 text-[13px] text-text-primary">
								<AgentBrandIcon agentId="omp" size={14} />
								<span>Start new Oh My Pi tasks over ACP</span>
							</span>
						</div>
						<p className="text-text-secondary text-[13px] ml-11 mt-0 mb-0">
							新建 Oh My Pi 任务默认使用 ACP 对话。关闭后使用终端。已有任务可在会话工具栏单独切换。
						</p>
						<div
							className="mt-4 pt-3 border-t border-border/60"
							data-verification-anchor="agent-workspace-trust-policy"
						>
							<div className="flex flex-wrap items-center gap-2">
								<label htmlFor="agent-workspace-trust-policy-select" className="text-[13px] text-text-primary">
									Workspace trust policy
								</label>
								<NativeSelect
									id="agent-workspace-trust-policy-select"
									aria-label="Workspace trust policy"
									aria-describedby="agent-workspace-trust-policy-description"
									value={agentWorkspaceTrustPolicy}
									disabled={controlsDisabled}
									onChange={(event) =>
										setAgentWorkspaceTrustPolicy(event.target.value as RuntimeAgentWorkspaceTrustPolicy)
									}
								>
									{WORKSPACE_TRUST_POLICY_OPTIONS.map((option) => (
										<option key={option.value} value={option.value}>
											{option.label}
										</option>
									))}
								</NativeSelect>
							</div>
							<p
								id="agent-workspace-trust-policy-description"
								className="text-text-secondary text-[13px] mt-1.5 mb-0"
							>
								Controls which working directories Kanban automatically trusts across agent CLIs (without
								modifying global agent config files). Default trusts Kanban task worktrees and registered
								project directories (including subdirectories). Applies to newly started or restarted sessions.
							</p>
						</div>
						<div className="mt-4 pt-3 border-t border-border/60 space-y-3">
							<div>
								<span className="text-[13px] font-medium text-text-primary">
									Context window &amp; auto-compaction
								</span>
								<p className="text-text-secondary text-[12px] mt-1 mb-0">
									Unified in-turn context window and auto-compaction thresholds for Kanban-managed sessions on
									this host (default <code className="font-mono text-xs">600K</code> auto-compact across
									Antigravity, Codex, and Claude Code, with Codex expanded to{" "}
									<code className="font-mono text-xs">{defaultCodexModelContextWindowLabel}</code>). Never
									modifies host agent config files; applies to newly started or restarted sessions.
								</p>
							</div>
							<div className="rounded-md border border-border/60 bg-surface-1/40 p-2.5">
								<div className="flex flex-wrap items-center gap-2">
									<label className="flex flex-wrap items-center gap-2 text-[13px] text-text-primary">
										<AgentBrandIcon agentId="antigravity" size={14} />
										<span>Antigravity auto-compact threshold</span>
										<input
											id="antigravity-auto-compact-override-input"
											type="text"
											aria-label="Antigravity auto-compact threshold"
											aria-describedby="antigravity-auto-compact-override-description"
											placeholder={`e.g. ${DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE} (blank = agy default)`}
											value={antigravityAutoCompactOverrideDraft}
											disabled={controlsDisabled}
											onChange={(event) => setAntigravityAutoCompactOverrideDraft(event.target.value)}
											className="w-40 rounded-md border border-border bg-surface-2 px-2 py-1 text-[13px] font-mono text-text-primary disabled:opacity-40"
										/>
									</label>
									{ambientAntigravityAutoCompactOverrideEnvValue &&
									!shouldPersistAntigravityAutoCompactOverride ? (
										<Button
											size="sm"
											variant="ghost"
											disabled={controlsDisabled}
											onClick={() => setPinAntigravityAutoCompactOverrideToConfig(true)}
										>
											Pin in config
										</Button>
									) : null}
									{canonicalizeAntigravityAutoCompactDraft(antigravityAutoCompactOverrideDraft) !==
									DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE ? (
										<Button
											size="sm"
											variant="ghost"
											disabled={controlsDisabled}
											onClick={() => {
												setAntigravityAutoCompactOverrideDraft(DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE);
												setPinAntigravityAutoCompactOverrideToConfig(false);
											}}
										>
											Reset ({DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE})
										</Button>
									) : null}
								</div>
								{ambientAntigravityAutoCompactOverrideEnvValue ? (
									<p className="text-text-secondary text-[12px] mt-1.5 mb-0">
										Currently inherited from host environment{" "}
										<code className="font-mono text-xs">
											AGY_CLI_AUTO_COMPACT_OVERRIDE={ambientAntigravityAutoCompactOverrideEnvValue}
										</code>{" "}
										(not saved in Kanban config yet).{" "}
										{pinAntigravityAutoCompactOverrideToConfig
											? "Ready to pin in Kanban config — click Save to persist."
											: "Click Pin in config, edit, or reset and save to manage this override in Kanban config."}
									</p>
								) : null}
								<p
									id="antigravity-auto-compact-override-description"
									className="text-text-secondary text-[12px] mt-1.5 mb-0"
								>
									Sets <code className="font-mono text-xs">AGY_CLI_AUTO_COMPACT_OVERRIDE</code> (default{" "}
									<code className="font-mono text-xs">{DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE}</code>).
									Accepts a token count (<code className="font-mono text-xs">600000</code>),{" "}
									<code className="font-mono text-xs">K</code>/<code className="font-mono text-xs">M</code>{" "}
									shorthand (<code className="font-mono text-xs">600K</code>,{" "}
									<code className="font-mono text-xs">0.5M</code>), or percentage (
									<code className="font-mono text-xs">80%</code>). Leave blank for Antigravity&apos;s built-in
									default.
								</p>
							</div>
							<div className="rounded-md border border-border/60 bg-surface-1/40 p-2.5 space-y-2">
								<div className="flex flex-wrap items-center gap-3">
									<div className="flex flex-wrap items-center gap-2">
										<label className="flex flex-wrap items-center gap-2 text-[13px] text-text-primary">
											<AgentBrandIcon agentId="codex" size={14} />
											<span>Codex context window</span>
											<input
												id="codex-model-context-window-input"
												type="text"
												aria-label="Codex context window"
												aria-describedby="codex-context-window-auto-compact-description"
												placeholder={`e.g. ${defaultCodexModelContextWindowLabel} (blank = config.toml)`}
												value={codexModelContextWindowDraft}
												disabled={controlsDisabled}
												onChange={(event) => setCodexModelContextWindowDraft(event.target.value)}
												className="w-36 rounded-md border border-border bg-surface-2 px-2 py-1 text-[13px] font-mono text-text-primary disabled:opacity-40"
											/>
										</label>
										{canPinAmbientCodexModelContextWindow && !shouldPersistCodexModelContextWindow ? (
											<Button
												size="sm"
												variant="ghost"
												aria-label="Pin Codex context window in config"
												disabled={controlsDisabled}
												onClick={() => setPinCodexModelContextWindowToConfig(true)}
											>
												Pin window
											</Button>
										) : null}
										{canonicalizeTokenCountDraft(codexModelContextWindowDraft) !==
										defaultCodexModelContextWindowLabel ? (
											<Button
												size="sm"
												variant="ghost"
												aria-label={`Reset Codex context window (${defaultCodexModelContextWindowLabel})`}
												disabled={controlsDisabled}
												onClick={() => {
													setCodexModelContextWindowDraft(defaultCodexModelContextWindowLabel);
													setPinCodexModelContextWindowToConfig(false);
												}}
											>
												Reset ({defaultCodexModelContextWindowLabel})
											</Button>
										) : null}
									</div>
									<div className="flex flex-wrap items-center gap-2">
										<label className="flex flex-wrap items-center gap-2 text-[13px] text-text-primary">
											<AgentBrandIcon agentId="codex" size={14} />
											<span>Codex auto-compact threshold</span>
											<input
												id="codex-auto-compact-token-limit-input"
												type="text"
												aria-label="Codex auto-compact threshold"
												aria-describedby="codex-context-window-auto-compact-description"
												placeholder={`e.g. ${defaultCodexAutoCompactTokenLimitLabel} (blank = config.toml)`}
												value={codexAutoCompactTokenLimitDraft}
												disabled={controlsDisabled}
												onChange={(event) => setCodexAutoCompactTokenLimitDraft(event.target.value)}
												className="w-36 rounded-md border border-border bg-surface-2 px-2 py-1 text-[13px] font-mono text-text-primary disabled:opacity-40"
											/>
										</label>
										{canPinAmbientCodexAutoCompactTokenLimit && !shouldPersistCodexAutoCompactTokenLimit ? (
											<Button
												size="sm"
												variant="ghost"
												aria-label="Pin Codex auto-compact threshold in config"
												disabled={controlsDisabled}
												onClick={() => setPinCodexAutoCompactTokenLimitToConfig(true)}
											>
												Pin threshold
											</Button>
										) : null}
										{canonicalizeTokenCountDraft(codexAutoCompactTokenLimitDraft) !==
										defaultCodexAutoCompactTokenLimitLabel ? (
											<Button
												size="sm"
												variant="ghost"
												aria-label={`Reset Codex auto-compact threshold (${defaultCodexAutoCompactTokenLimitLabel})`}
												disabled={controlsDisabled}
												onClick={() => {
													setCodexAutoCompactTokenLimitDraft(defaultCodexAutoCompactTokenLimitLabel);
													setPinCodexAutoCompactTokenLimitToConfig(false);
												}}
											>
												Reset ({defaultCodexAutoCompactTokenLimitLabel})
											</Button>
										) : null}
									</div>
								</div>
								{(() => {
									const deferredEntries: string[] = [];
									const inheritedEntries: string[] = [];
									if (ambientCodexModelContextWindowConfigValue !== null) {
										const item = `model_context_window=${ambientCodexModelContextWindowConfigValue}`;
										if (isCodexWindowDeferringToHost) deferredEntries.push(item);
										else inheritedEntries.push(item);
									}
									if (ambientCodexAutoCompactTokenLimitConfigValue !== null) {
										const item = `model_auto_compact_token_limit=${ambientCodexAutoCompactTokenLimitConfigValue}`;
										if (isCodexLimitDeferringToHost) deferredEntries.push(item);
										else inheritedEntries.push(item);
									}
									if (deferredEntries.length === 0 && inheritedEntries.length === 0) {
										return null;
									}
									return (
										<div className="space-y-1">
											{deferredEntries.length > 0 ? (
												<p className="text-text-secondary text-[12px] m-0">
													Deferring to host <code className="font-mono text-xs">~/.codex/config.toml</code>
													:{" "}
													{deferredEntries.map((entry, idx) => (
														<span key={entry}>
															{idx > 0 ? ", " : null}
															<code className="font-mono text-xs">{entry}</code>
														</span>
													))}
													.
												</p>
											) : null}
											{inheritedEntries.length > 0 ? (
												<p className="text-text-secondary text-[12px] m-0">
													Inherited from host{" "}
													<code className="font-mono text-xs">~/.codex/config.toml</code>:{" "}
													{inheritedEntries.map((entry, idx) => (
														<span key={entry}>
															{idx > 0 ? ", " : null}
															<code className="font-mono text-xs">{entry}</code>
														</span>
													))}{" "}
													(not saved in Kanban config yet).
													{pinCodexModelContextWindowToConfig || pinCodexAutoCompactTokenLimitToConfig
														? " Ready to pin in Kanban config — click Save to persist."
														: null}
												</p>
											) : null}
										</div>
									);
								})()}
								{isCodexDefaultAutoCompactSuppressedByDraftWindow ? (
									<p className="text-text-secondary text-[12px] m-0">
										Default{" "}
										<code className="font-mono text-xs">{defaultCodexAutoCompactTokenLimitLabel}</code>{" "}
										threshold is omitted while effective Codex context window is below{" "}
										<code className="font-mono text-xs">{defaultCodexAutoCompactTokenLimitLabel}</code> or
										using Codex model default; Codex uses its built-in threshold.
									</p>
								) : willReenableCodexDefaultAutoCompactOnSave ? (
									<p className="text-text-secondary text-[12px] m-0">
										Threshold is unpinned — saving a window ≥{" "}
										<code className="font-mono text-xs">{defaultCodexAutoCompactTokenLimitLabel}</code> will
										apply Kanban&apos;s default{" "}
										<code className="font-mono text-xs">{defaultCodexAutoCompactTokenLimitLabel}</code>{" "}
										auto-compact threshold unless you enter a custom value.
									</p>
								) : null}
								<p
									id="codex-context-window-auto-compact-description"
									className="text-text-secondary text-[12px] m-0"
								>
									Passes <code className="font-mono text-xs">-c model_context_window</code> and{" "}
									<code className="font-mono text-xs">-c model_auto_compact_token_limit</code> (defaults{" "}
									<code className="font-mono text-xs">{defaultCodexModelContextWindowLabel}</code> /{" "}
									<code className="font-mono text-xs">{defaultCodexAutoCompactTokenLimitLabel}</code>). Leave
									blank to defer to <code className="font-mono text-xs">~/.codex/config.toml</code> or Codex
									model default.
								</p>
							</div>
							<div className="rounded-md border border-border/60 bg-surface-1/40 p-2.5">
								<div className="flex flex-wrap items-center gap-2">
									<label className="flex flex-wrap items-center gap-2 text-[13px] text-text-primary">
										<AgentBrandIcon agentId="claude" size={14} />
										<span>Claude auto-compact window</span>
										<input
											id="claude-auto-compact-window-input"
											type="text"
											aria-label="Claude auto-compact window"
											aria-describedby="claude-auto-compact-window-description"
											placeholder={`e.g. ${defaultClaudeAutoCompactWindowLabel} (blank = settings/auto)`}
											value={claudeAutoCompactWindowDraft}
											disabled={controlsDisabled}
											onChange={(event) => setClaudeAutoCompactWindowDraft(event.target.value)}
											className="w-40 rounded-md border border-border bg-surface-2 px-2 py-1 text-[13px] font-mono text-text-primary disabled:opacity-40"
										/>
									</label>
									{canPinAmbientClaudeAutoCompactWindow && !shouldPersistClaudeAutoCompactWindow ? (
										<Button
											size="sm"
											variant="ghost"
											aria-label="Pin Claude auto-compact window in config"
											disabled={controlsDisabled}
											onClick={() => setPinClaudeAutoCompactWindowToConfig(true)}
										>
											Pin Claude in config
										</Button>
									) : null}
									{canClearAmbientClaudeEnvToNull && !shouldPersistClaudeAutoCompactWindow ? (
										<Button
											size="sm"
											variant="ghost"
											aria-label="Clear Claude ambient env override"
											disabled={controlsDisabled}
											onClick={() => setClearClaudeAmbientEnvToNull(true)}
										>
											Clear env (defer to settings)
										</Button>
									) : null}
									{canonicalizeClaudeAutoCompactDraft(claudeAutoCompactWindowDraft) !==
									defaultClaudeAutoCompactWindowLabel ? (
										<Button
											size="sm"
											variant="ghost"
											aria-label={`Reset Claude auto-compact window (${defaultClaudeAutoCompactWindowLabel})`}
											disabled={controlsDisabled}
											onClick={() => {
												setClaudeAutoCompactWindowDraft(defaultClaudeAutoCompactWindowLabel);
												setPinClaudeAutoCompactWindowToConfig(false);
											}}
										>
											Reset ({defaultClaudeAutoCompactWindowLabel})
										</Button>
									) : null}
								</div>
								{ambientClaudeAutoCompactWindowOverride ? (
									<p className="text-text-secondary text-[12px] mt-1.5 mb-0">
										{isClaudeWindowDeferringToHost ? "Deferring to " : "Currently inherited from "}
										{ambientClaudeAutoCompactWindowOverride.source === "env" ? (
											<code className="font-mono text-xs">
												CLAUDE_CODE_AUTO_COMPACT_WINDOW={ambientClaudeAutoCompactWindowOverride.value}
											</code>
										) : ambientClaudeAutoCompactWindowOverride.source === "settings_json_model" ? (
											<>
												host <code className="font-mono text-xs">~/.claude/settings.json</code> (
												<code className="font-mono text-xs">
													modelSettings[&quot;{ambientClaudeAutoCompactWindowOverride.modelKey}&quot;]
													.autoCompactWindow={ambientClaudeAutoCompactWindowOverride.value}
												</code>
												)
											</>
										) : (
											<>
												host <code className="font-mono text-xs">~/.claude/settings.json</code> (
												<code className="font-mono text-xs">
													autoCompactWindow={ambientClaudeAutoCompactWindowOverride.value}
												</code>
												)
											</>
										)}
										{isClaudeWindowDeferringToHost
											? "."
											: canPinAmbientClaudeAutoCompactWindow
												? pinClaudeAutoCompactWindowToConfig
													? " (not saved in Kanban config yet). Ready to pin in Kanban config — click Save to persist."
													: " (not saved in Kanban config yet). Click Pin Claude in config, edit, or reset and save to manage this override in Kanban config."
												: clearClaudeAmbientEnvToNull
													? " (not saved in Kanban config yet). Ready to clear host env and defer to settings — click Save to persist."
													: " (not saved in Kanban config yet). Enter a token count, clear env, or reset and save to manage this override in Kanban config."}
									</p>
								) : null}
								<p
									id="claude-auto-compact-window-description"
									className="text-text-secondary text-[12px] mt-1.5 mb-0"
								>
									Sets <code className="font-mono text-xs">CLAUDE_CODE_AUTO_COMPACT_WINDOW</code> (default{" "}
									<code className="font-mono text-xs">{defaultClaudeAutoCompactWindowLabel}</code>, minimum{" "}
									<code className="font-mono text-xs">100K</code>; automatically clamped to smaller model
									limits). Leave blank to defer to{" "}
									<code className="font-mono text-xs">~/.claude/settings.json</code> or model{" "}
									<code className="font-mono text-xs">auto</code>.
								</p>
							</div>
						</div>
						<div className="mt-4 pt-3 border-t border-border/60">
							<div className="flex flex-wrap items-center justify-between gap-2 mb-2">
								<span className="text-[13px] font-medium text-text-primary">
									Idle auto-compaction (before prompt cache expires)
								</span>
								<NativeSelect
									id="idle-context-compaction-mode-select"
									aria-label="Idle auto-compaction mode"
									value={idleCompactionMode}
									disabled={controlsDisabled}
									onChange={(event) =>
										setIdleCompactionMode(event.target.value as RuntimeIdleContextCompactionMode)
									}
									className="w-44"
								>
									<option value="off">Off (default)</option>
									<option value="dry_run">Dry run (no compaction; runs AI guard if enabled)</option>
									<option value="enabled">Enabled</option>
								</NativeSelect>
							</div>
							<p className="text-text-secondary text-[13px] mt-0 mb-2.5">
								Silently compacts high-context idle sessions shortly before prompt cache expiry or idle process
								reclamation. Never compacts sessions waiting for user reply, in Plan Mode, or with already cold
								caches. Antigravity requires a confirmed empty composer; Codex compacts via app-server RPC while
								preserving TUI drafts. Claude Code is always skipped because it manages Idle Compaction
								natively.
							</p>
							<p className="text-text-secondary text-[13px] mt-0 mb-2.5">
								Without verified lossless recovery in the same session, Kanban uses the higher of the configured
								minimum and the conservative minimum. Both the local checks and the AI classifier must confirm
								completion. Deterministic-only mode skips these sessions.
							</p>
							<div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 mb-2.5">
								<label className="flex flex-col gap-1 text-[12px] text-text-secondary">
									Min context tokens
									<input
										id="idle-context-compaction-min-tokens-input"
										type="number"
										min={10_000}
										max={2_000_000}
										step={10_000}
										aria-label="Idle auto-compaction minimum context tokens"
										value={idleCompactionMinTokensDraft}
										disabled={controlsDisabled}
										onChange={(event) => setIdleCompactionMinTokensDraft(event.target.value)}
										className="w-full rounded-md border border-border bg-surface-2 px-2 py-1 text-[13px] font-mono text-text-primary disabled:opacity-40"
									/>
								</label>
								<label className="flex flex-col gap-1 text-[12px] text-text-secondary">
									Conservative minimum tokens
									<input
										id="idle-context-compaction-conservative-tokens-input"
										type="number"
										min={10_000}
										max={2_000_000}
										step={10_000}
										aria-label="Idle auto-compaction conservative minimum tokens"
										value={conservativeTokens}
										disabled={controlsDisabled}
										onChange={(event) => setConservativeTokens(event.target.value)}
										className="w-full rounded-md border border-border bg-surface-2 px-2 py-1 text-[13px] font-mono text-text-primary disabled:opacity-40"
									/>
								</label>
								<label className="flex flex-col gap-1 text-[12px] text-text-secondary">
									Lead time before expiry (minutes)
									<input
										id="idle-context-compaction-lead-minutes-input"
										type="number"
										min={1}
										max={60}
										step={1}
										aria-label="Idle auto-compaction lead time minutes"
										value={idleCompactionLeadMinutesDraft}
										disabled={controlsDisabled || idleCompactionMode === "off"}
										onChange={(event) => setIdleCompactionLeadMinutesDraft(event.target.value)}
										className="w-full rounded-md border border-border bg-surface-2 px-2 py-1 text-[13px] font-mono text-text-primary disabled:opacity-40"
									/>
								</label>
							</div>
							<div className="mb-2.5">
								<label
									htmlFor="idle-context-compaction-awaiting-reply-guard-select"
									className="flex flex-col gap-1 text-[12px] text-text-secondary"
								>
									Awaiting-user-reply guard
								</label>
								<NativeSelect
									id="idle-context-compaction-awaiting-reply-guard-select"
									aria-label="Idle auto-compaction awaiting user reply guard"
									value={idleCompactionAwaitingReplyGuardMode}
									disabled={controlsDisabled || idleCompactionMode === "off"}
									onChange={(event) =>
										setIdleCompactionAwaitingReplyGuardMode(
											event.target.value as RuntimeIdleContextCompactionAwaitingUserReplyGuardMode,
										)
									}
									className="mt-1 w-full"
								>
									<option value="deterministic_and_lightweight_classifier">
										Deterministic + lightweight AI classifier (fail-closed)
									</option>
									<option value="deterministic_only">Deterministic rules only</option>
								</NativeSelect>
							</div>
							<div className="rounded-md border border-border/60 bg-surface-1 px-3 py-2 text-[12px] space-y-2">
								<div className="space-y-1.5">
									<div className="flex items-center justify-between gap-2">
										<label className="flex items-center gap-2 text-text-primary cursor-pointer">
											<input
												type="checkbox"
												checked={idleCompactionAntigravityEnabled}
												disabled={controlsDisabled || idleCompactionMode === "off"}
												onChange={(event) => setIdleCompactionAntigravityEnabled(event.target.checked)}
											/>
											<AgentBrandIcon agentId="antigravity" size={13} />
											<span>Antigravity CLI</span>
										</label>
										<span className="text-text-secondary">
											Tier 1 · silent /compact (empty composer only)
										</span>
									</div>
									<div className="grid grid-cols-2 gap-2 pl-5">
										<input
											type="number"
											min={10_000}
											max={2_000_000}
											step={10_000}
											aria-label="Antigravity idle auto-compaction minimum context tokens"
											placeholder={`Default (${idleCompactionMinTokensDraft || DEFAULT_IDLE_CONTEXT_COMPACTION_MIN_CONTEXT_TOKENS})`}
											value={idleCompactionAntigravityMinTokensDraft}
											disabled={controlsDisabled}
											onChange={(event) => setIdleCompactionAntigravityMinTokensDraft(event.target.value)}
											className="w-full rounded-md border border-border bg-surface-2 px-2 py-1 text-[12px] font-mono text-text-primary disabled:opacity-40"
										/>
										<input
											type="number"
											min={1}
											max={720}
											step={1}
											aria-label="Antigravity idle auto-compaction idle minutes override"
											placeholder="Idle min (auto)"
											value={idleCompactionAntigravityIdleMinutesDraft}
											disabled={
												controlsDisabled ||
												idleCompactionMode === "off" ||
												!idleCompactionAntigravityEnabled
											}
											onChange={(event) => setIdleCompactionAntigravityIdleMinutesDraft(event.target.value)}
											className="w-full rounded-md border border-border bg-surface-2 px-2 py-1 text-[12px] font-mono text-text-primary disabled:opacity-40"
										/>
									</div>
								</div>
								<div className="space-y-1.5 pt-1 border-t border-border/40">
									<div className="flex items-center justify-between gap-2">
										<label className="flex items-center gap-2 text-text-primary cursor-pointer">
											<input
												type="checkbox"
												checked={idleCompactionCodexEnabled}
												disabled={controlsDisabled || idleCompactionMode === "off"}
												onChange={(event) => setIdleCompactionCodexEnabled(event.target.checked)}
											/>
											<AgentBrandIcon agentId="codex" size={13} />
											<span>Codex CLI</span>
										</label>
										<span className="text-text-secondary">
											Tier 1 · thread/compact/start (preserves draft)
										</span>
									</div>
									<div className="grid grid-cols-2 gap-2 pl-5">
										<input
											type="number"
											min={10_000}
											max={2_000_000}
											step={10_000}
											aria-label="Codex idle auto-compaction minimum context tokens"
											placeholder={`Default (${idleCompactionMinTokensDraft || DEFAULT_IDLE_CONTEXT_COMPACTION_MIN_CONTEXT_TOKENS})`}
											value={idleCompactionCodexMinTokensDraft}
											disabled={controlsDisabled}
											onChange={(event) => setIdleCompactionCodexMinTokensDraft(event.target.value)}
											className="w-full rounded-md border border-border bg-surface-2 px-2 py-1 text-[12px] font-mono text-text-primary disabled:opacity-40"
										/>
										<input
											type="number"
											min={1}
											max={720}
											step={1}
											aria-label="Codex idle auto-compaction idle minutes override"
											placeholder="Idle min (auto)"
											value={idleCompactionCodexIdleMinutesDraft}
											disabled={
												controlsDisabled || idleCompactionMode === "off" || !idleCompactionCodexEnabled
											}
											onChange={(event) => setIdleCompactionCodexIdleMinutesDraft(event.target.value)}
											className="w-full rounded-md border border-border bg-surface-2 px-2 py-1 text-[12px] font-mono text-text-primary disabled:opacity-40"
										/>
									</div>
								</div>
								<div className="flex items-center justify-between gap-2 pt-1 border-t border-border/40 text-text-secondary">
									<span className="inline-flex items-center gap-1.5">
										<AgentBrandIcon agentId="claude" size={13} muted />
										<span>Claude Code</span>
									</span>
									<span>Native Idle Compaction (skipped by Kanban)</span>
								</div>
								<div className="flex items-center justify-between gap-2 text-text-secondary">
									<span className="inline-flex items-center gap-1.5">
										<AgentBrandIcon agentId="kimi" size={13} muted />
										<AgentBrandIcon agentId="omp" size={13} muted />
										<span>Kimi / OMP</span>
									</span>
									<span>Reserved (Tier 2)</span>
								</div>
							</div>
						</div>
					</div>

					<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
						<h6 className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary m-0 mb-2">
							Post-Deploy Verification
						</h6>
						<div className="flex items-center gap-2">
							<RadixSwitch.Root
								checked={postDeployVerificationForceCompleteEnabled}
								disabled={controlsDisabled}
								onCheckedChange={setPostDeployVerificationForceCompleteEnabled}
								className="relative h-5 w-9 rounded-full bg-surface-4 data-[state=checked]:bg-accent cursor-pointer disabled:opacity-40"
							>
								<RadixSwitch.Thumb className="block h-4 w-4 rounded-full bg-white shadow-sm transition-transform translate-x-0.5 data-[state=checked]:translate-x-[18px]" />
							</RadixSwitch.Root>
							<span className="text-[13px] text-text-primary">
								允许 CLI <code className="font-mono text-xs">--force</code> 强制完成 Post-Deploy Verification
							</span>
						</div>
						<p className="text-text-secondary text-[13px] mt-2 mb-0">
							仅作为 break-glass 逃生舱：开启此总闸后，CLI 传 <code className="font-mono text-xs">--force</code>{" "}
							才能跳过 token 两步确认，直接把任务结案（供脚本化 dogfood / CI 使用，操作者自担风险）。默认关闭。
						</p>
					</div>

					{/* ---- Cline ---- */}

					{/* ---- Git Prompts ---- */}
					<div data-settings-section="git-prompts" />
					<div className="sticky top-0 -mx-5 px-5 pt-4 pb-2 bg-surface-1 z-10">
						<h2 className="flex items-center gap-2 text-base font-semibold text-text-primary m-0">
							<GitCommit size={16} className="text-text-secondary" />
							Git Prompts
						</h2>
					</div>
					<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
						<p className="text-text-secondary text-[13px] mt-0 mb-2">
							Modify the prompts sent to the agent when using Commit or Make PR on tasks in Review.
						</p>
						<div className="flex items-center justify-between gap-2 mb-2">
							<NativeSelect
								value={selectedPromptVariant}
								onChange={(event) => setSelectedPromptVariant(event.target.value as TaskGitAction)}
								disabled={controlsDisabled}
								style={{ minWidth: 220 }}
							>
								{GIT_PROMPT_VARIANT_OPTIONS.map((option) => (
									<option key={option.value} value={option.value}>
										{option.label}
									</option>
								))}
							</NativeSelect>
							<Button
								variant="ghost"
								size="sm"
								onClick={handleResetSelectedPrompt}
								disabled={controlsDisabled || isSelectedPromptAtDefault}
							>
								Reset
							</Button>
						</div>
						<TaskPromptComposer
							markdown
							key={selectedPromptVariant}
							workspaceId={workspaceId}
							value={selectedPromptValue}
							onImagePreparationPendingChange={setIsPreparingGitPromptImages}
							onValueChange={handleSelectedPromptChange}
							placeholder={selectedPromptPlaceholder}
							disabled={controlsDisabled}
							textareaClassName="font-mono disabled:opacity-40"
						/>
						<p className="text-text-secondary text-[13px] mt-2 mb-0">
							Use{" "}
							<InlineUtilityButton
								text={
									copiedVariableToken === TASK_GIT_BASE_REF_PROMPT_VARIABLE.token
										? "Copied!"
										: TASK_GIT_BASE_REF_PROMPT_VARIABLE.token
								}
								monospace
								widthCh={Math.max(TASK_GIT_BASE_REF_PROMPT_VARIABLE.token.length, "Copied!".length) + 2}
								onClick={() => {
									handleCopyVariableToken(TASK_GIT_BASE_REF_PROMPT_VARIABLE.token);
								}}
								disabled={controlsDisabled}
							/>{" "}
							to reference {TASK_GIT_BASE_REF_PROMPT_VARIABLE.description}
						</p>
					</div>

					{/* ---- Notifications ---- */}
					<div data-settings-section="notifications" />
					<div className="sticky top-0 -mx-5 px-5 pt-4 pb-2 bg-surface-1 z-10">
						<h2 className="flex items-center gap-2 text-base font-semibold text-text-primary m-0">
							<Bell size={16} className="text-text-secondary" />
							Notifications
						</h2>
					</div>
					<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
						<div className="flex items-center gap-2">
							<RadixSwitch.Root
								checked={readyForReviewNotificationsEnabled}
								disabled={controlsDisabled}
								onCheckedChange={setReadyForReviewNotificationsEnabled}
								className="relative h-5 w-9 rounded-full bg-surface-4 data-[state=checked]:bg-accent cursor-pointer disabled:opacity-40"
							>
								<RadixSwitch.Thumb className="block h-4 w-4 rounded-full bg-white shadow-sm transition-transform translate-x-0.5 data-[state=checked]:translate-x-[18px]" />
							</RadixSwitch.Root>
							<span className="text-[13px] text-text-primary">Notify when a task is ready for review</span>
						</div>
						<div className="flex items-center gap-2 mt-2">
							<RadixSwitch.Root
								checked={notificationSoundEnabled}
								disabled={controlsDisabled || !readyForReviewNotificationsEnabled}
								onCheckedChange={setNotificationSoundEnabled}
								className="relative h-5 w-9 rounded-full bg-surface-4 data-[state=checked]:bg-accent cursor-pointer disabled:opacity-40"
							>
								<RadixSwitch.Thumb className="block h-4 w-4 rounded-full bg-white shadow-sm transition-transform translate-x-0.5 data-[state=checked]:translate-x-[18px]" />
							</RadixSwitch.Root>
							<span className="text-[13px] text-text-primary">Play a sound</span>
						</div>
						<div
							className="mt-2 flex flex-wrap items-center gap-2"
							data-verification-anchor="notification-sound-mode"
						>
							<label className="text-[13px] text-text-primary" htmlFor="notification-sound-mode">
								通知声音模式
							</label>
							<NativeSelect
								id="notification-sound-mode"
								value={notificationSettings.settings?.speechMode ?? ""}
								disabled={controlsDisabled || !notificationSettings.settings}
								onChange={(event) => {
									const speechMode = event.target.value as NotificationIntelligenceSettings["speechMode"];
									notificationSettings.setSettings((current) =>
										current ? { ...current, speechMode } : current,
									);
								}}
							>
								{!notificationSettings.settings && (
									<option value="">{notificationSettings.loadError ? "读取失败" : "读取中…"}</option>
								)}
								<option value="summary">AI 摘要语音</option>
								<option value="chime">仅提示音</option>
								<option value="off">静音</option>
							</NativeSelect>
						</div>
						<div className="flex items-center gap-2 mt-2">
							<p className="text-text-secondary text-[13px] m-0">
								Browser permission: {formatNotificationPermissionStatus(notificationPermission)}
							</p>
							{notificationPermission !== "granted" && notificationPermission !== "unsupported" ? (
								<InlineUtilityButton
									text="Request permission"
									onClick={handleRequestPermission}
									disabled={controlsDisabled}
								/>
							) : null}
						</div>
					</div>

					<div data-settings-section="task-analysis" />
					<NotificationIntelligenceSettingsSection draft={notificationSettings} disabled={controlsDisabled} />

					<div data-settings-section="voice" />
					<VoiceUsage />
					<div data-settings-section="subscription-quota" />
					<SubscriptionQuotaSettingsSection open={open} disabled={controlsDisabled} />

					{/* ---- 终端 agent 可靠性 ---- */}
					<div data-settings-section="agent-reliability" />
					<div className="sticky top-0 -mx-5 px-5 pt-4 pb-2 bg-surface-1 z-10">
						<h2 className="flex items-center gap-2 text-base font-semibold text-text-primary m-0">
							<PlugZap size={16} className="text-text-secondary" />
							终端 agent 可靠性
						</h2>
					</div>
					<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
						<label className="flex flex-wrap items-center gap-2 text-[13px] text-text-primary">
							会话待命保留时间
							<input
								type="number"
								min={1}
								step={1}
								aria-label="会话待命保留时间"
								aria-describedby="agent-session-user-turn-idle-retention-description"
								value={agentSessionUserTurnIdleProcessRetentionDurationMinutesDraft}
								disabled={controlsDisabled}
								onChange={(event) =>
									setAgentSessionUserTurnIdleProcessRetentionDurationMinutesDraft(event.target.value)
								}
								className="w-24 rounded-md border border-border bg-surface-2 px-2 py-1 text-text-primary disabled:opacity-40"
							/>
							分钟
						</label>
						<p
							id="agent-session-user-turn-idle-retention-description"
							className="text-text-secondary text-[13px] mt-2 mb-0"
						>
							默认为 60 分钟，适用于所有项目。会话等待你回复超过此时间后释放进程，再次打开时恢复原对话。
							保存后一分钟内按原待命起点更新期限；打开会话、切回终端、正在输入、保留未发送草稿，以及正在执行或等待后台工作的会话会延展或继续受到保护。
						</p>
					</div>
					<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
						<div className="flex items-center gap-2">
							<RadixSwitch.Root
								aria-label="默认启用会话热接管"
								checked={agentSessionPtyHostEnablementPreferenceEnabled}
								disabled={controlsDisabled}
								onCheckedChange={setAgentSessionPtyHostEnablementPreferenceEnabled}
								className="relative h-5 w-9 rounded-full bg-surface-4 data-[state=checked]:bg-accent cursor-pointer disabled:opacity-40"
							>
								<RadixSwitch.Thumb className="block h-4 w-4 rounded-full bg-white shadow-sm transition-transform translate-x-0.5 data-[state=checked]:translate-x-[18px]" />
							</RadixSwitch.Root>
							<span className="text-[13px] text-text-primary">默认启用会话热接管</span>
						</div>
						<p className="text-text-secondary text-[13px] mt-2 mb-0">
							保存后在下次 runtime 启动时生效。已托管的会话继续由原 host
							保持；机器关机后恢复偏好，不能保留断电前的进程。
						</p>
						<div
							className="text-[13px] text-text-secondary mt-2"
							aria-live="polite"
							data-verification-anchor="runtime-settings-pty-host-diagnostics"
						>
							{agentSessionPtyHostDiagnostics.isError ? (
								<p className="m-0 text-status-orange">实际托管状态暂时不可用，连接恢复后自动重查。</p>
							) : !agentSessionPtyHostDiagnostics.data ? (
								<p className="m-0">正在读取实际托管状态…</p>
							) : (
								(() => {
									const status = agentSessionPtyHostDiagnostics.data;
									const modeLabels = {
										independent_host: "独立 host 已就绪",
										in_process_pty: "已降级为进程内 PTY",
										disabled: "新会话热接管已关闭",
										unsupported: "当前启动方式不支持热接管",
										ownership_unknown: "会话归属待核对",
										runtime_offline: "runtime 离线",
									};
									const reasonLabels = {
										persistent_preference_disabled: "持久设置关闭",
										environment_override_disabled: "临时环境覆盖关闭",
										invalid_environment_override: "临时环境覆盖无效，兼容旧行为而关闭",
										runtime_port_auto_selected: "自动端口无法稳定接回会话",
										remote_host_mode: "remote-host 的 hook 身份尚不支持接管",
										unsupported_platform_win32: "Windows 不支持独立 PTY host",
										electron_desktop_shell: "Electron 壳管理会话生命周期",
									};
									return (
										<>
											<p className="m-0">当前实际模式：{modeLabels[status.newSessionHostingMode]}</p>
											{status.macOSLoginSession && (
												<p className="m-0">运行时的 macOS 会话类型为 {status.macOSLoginSession.manager}</p>
											)}
											{status.generations.map(
												({ socketPath, hostStatus }) =>
													hostStatus?.macOSLoginSession && (
														<p key={socketPath} className="m-0">
															PTY 宿主 PID {hostStatus.hostProcessId} 的 macOS 会话类型为{" "}
															{hostStatus.macOSLoginSession.manager}
														</p>
													),
											)}
											{macOSLoginSessionWarnings(status).map((warning) => (
												<p key={warning} className="mt-1 mb-0 text-status-orange">
													{warning}
												</p>
											))}
											<p className="m-0">
												启动偏好来源：
												{status.startupDecision?.enablementPreferenceSource === "environment_override"
													? "临时环境覆盖"
													: status.startupDecision?.enablementPreferenceSource === "persistent_preference"
														? "持久设置"
														: status.startupDecision
															? "默认启用"
															: "未知"}
												；环境覆盖：{status.startupDecision?.environmentOverride ?? "无"}
											</p>
											{status.startupDecision?.disabledReason && (
												<p className="m-0">原因：{reasonLabels[status.startupDecision.disabledReason]}</p>
											)}
											{(config?.agentSessionPtyHostEnablementPreference ?? null) !==
												status.startupDecision?.persistentPreference && (
												<p className="m-0 text-status-orange">已保存的偏好等待下次 runtime 启动生效。</p>
											)}
											<p className="m-0">
												活跃 PTY 会话：
												{
													status.runtimePtySessions.filter(
														(session) => session.ownership === "independent_host",
													).length
												}{" "}
												条由独立 host 托管，
												{
													status.runtimePtySessions.filter(
														(session) => session.ownership === "runtime_process",
													).length
												}{" "}
												条由当前 runtime 持有。
											</p>
											{status.recoveryProgress?.lastFailureMessage && (
												<p className="m-0 text-status-orange">
													恢复已尝试 {status.recoveryProgress.attemptsStarted}/3 次；等待 host
													响应或运行证据变化后自动重查。
												</p>
											)}
										</>
									);
								})()
							)}
						</div>
					</div>
					<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
						<div className="flex items-center gap-2">
							<RadixSwitch.Root
								checked={autoContinueOnConnectionDropEnabled}
								disabled={controlsDisabled}
								onCheckedChange={setAutoContinueOnConnectionDropEnabled}
								className="relative h-5 w-9 rounded-full bg-surface-4 data-[state=checked]:bg-accent cursor-pointer disabled:opacity-40"
							>
								<RadixSwitch.Thumb className="block h-4 w-4 rounded-full bg-white shadow-sm transition-transform translate-x-0.5 data-[state=checked]:translate-x-[18px]" />
							</RadixSwitch.Root>
							<span className="text-[13px] text-text-primary">瞬时连接错误后自动续跑终端 agent</span>
						</div>
						<p className="text-text-secondary text-[13px] mt-2 mb-0">
							当 Claude Code、Codex 等终端 agent 因网络抖动打印连接错误并停在空闲提示符时， Kanban
							会按指数退避自动注入一条续跑指令，让 agent 自查并恢复被打断的工作；agent 恢复推进后自动停止重试。
						</p>
					</div>
					<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
						<div className="flex items-center gap-2">
							<RadixSwitch.Root
								aria-label="Codex 容量不足时自动恢复"
								checked={codexModelCapacityErrorAutoContinuationEnabled}
								disabled={controlsDisabled}
								onCheckedChange={setCodexModelCapacityErrorAutoContinuationEnabled}
								className="relative h-5 w-9 rounded-full bg-surface-4 data-[state=checked]:bg-accent cursor-pointer disabled:opacity-40"
							>
								<RadixSwitch.Thumb className="block h-4 w-4 rounded-full bg-white shadow-sm transition-transform translate-x-0.5 data-[state=checked]:translate-x-[18px]" />
							</RadixSwitch.Root>
							<span className="inline-flex items-center gap-1.5 text-[13px] text-text-primary">
								<AgentBrandIcon agentId="codex" size={14} />
								<span>Codex 容量不足时自动恢复</span>
							</span>
						</div>
						<p className="text-text-secondary text-[13px] mt-2 mb-0">
							保持原模型、模式和权限等待并重试，单次故障最多 30 分钟。关闭立即停止；开启只处理后续新故障。
						</p>
					</div>
					<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
						<div className="flex items-center gap-2">
							<RadixSwitch.Root
								checked={programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled}
								disabled={controlsDisabled}
								onCheckedChange={setProgrammaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled}
								className="relative h-5 w-9 rounded-full bg-surface-4 data-[state=checked]:bg-accent cursor-pointer disabled:opacity-40"
							>
								<RadixSwitch.Thumb className="block h-4 w-4 rounded-full bg-white shadow-sm transition-transform translate-x-0.5 data-[state=checked]:translate-x-[18px]" />
							</RadixSwitch.Root>
							<span className="text-[13px] text-text-primary">
								人不在场时，自动暂存输入框内容以放行程序化投递
							</span>
						</div>
						<p className="text-text-secondary text-[13px] mt-2 mb-0">
							RVF followup 等程序化投递撞上「输入框里有你还没提交的内容」时一律让路。开启本项后，若你已经很久
							没在这个终端敲过键（视为不在场），Kanban 会先把那段内容无损存进 Prompt
							Library、清空输入框，再投递；
							关闭则任何情况下都只挂起等你处理，直到让路预算耗尽、投递诚实地报失败。
							你在场或粘贴内容无法还原时，系统不会自动暂存。发给 Claude 的程序消息和主会话交接始终保留框内草稿。
						</p>
					</div>

					{/* ---- Appearance ---- */}
					<div data-settings-section="appearance" />
					<div className="sticky top-0 -mx-5 px-5 pt-4 pb-2 bg-surface-1 z-10">
						<h2 className="flex items-center gap-2 text-base font-semibold text-text-primary m-0">
							<Palette size={16} className="text-text-secondary" />
							Appearance
						</h2>
					</div>
					<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
						<h6 className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary m-0 mb-2">
							Theme
						</h6>
						<div className="min-w-0 w-1/2 max-w-full">
							<RadixSelect.Root
								value={draftThemeId}
								onValueChange={(value) => {
									setDraftThemeId(value as ThemeId);
									previewThemeId(value as ThemeId);
								}}
								onOpenChange={(selectOpen) => {
									if (!selectOpen) {
										previewThemeId(draftThemeId);
									}
								}}
							>
								<RadixSelect.Trigger
									className="flex h-9 w-full cursor-pointer items-center justify-between rounded-md border border-border-bright bg-surface-2 px-3 text-[13px] text-text-primary outline-none hover:bg-surface-3 hover:border-border-bright focus:border-border-focus focus:outline-none"
									aria-label="Theme"
								>
									<span className="flex items-center gap-2.5">
										<span className="flex shrink-0 h-5 w-10 rounded overflow-hidden border border-border">
											<span
												className="flex-1"
												style={{ background: currentThemeDef?.surface ?? "#1F2428" }}
											/>
											<span
												className="flex-1"
												style={{ background: currentThemeDef?.accent ?? "#0084FF" }}
											/>
											<span
												className="flex-1"
												style={{ background: currentThemeDef?.accent2 ?? "#7C5CFF" }}
											/>
										</span>
										<RadixSelect.Value />
									</span>
									<RadixSelect.Icon>
										<ChevronDown size={14} className="text-text-tertiary" />
									</RadixSelect.Icon>
								</RadixSelect.Trigger>
								<RadixSelect.Portal>
									<RadixSelect.Content
										className="z-50 max-h-72 w-(--radix-select-trigger-width) overflow-auto rounded-lg border border-border bg-surface-1 p-1 shadow-xl"
										position="popper"
										sideOffset={4}
										align="start"
									>
										<RadixSelect.Viewport>
											{THEME_GROUPS.map((group) => {
												const groupThemes = THEMES.filter((t) => t.group === group.key);
												if (groupThemes.length === 0) return null;
												return (
													<RadixSelect.Group key={group.key}>
														<RadixSelect.Label className="px-2 pt-2 pb-1 text-[11px] font-medium uppercase tracking-wider text-text-tertiary">
															{group.label}
														</RadixSelect.Label>
														{groupThemes.map((theme) => (
															<RadixSelect.Item
																key={theme.id}
																value={theme.id}
																className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-[13px] text-text-secondary outline-none data-highlighted:bg-surface-3 data-highlighted:text-text-primary data-[state=checked]:text-text-primary"
																onMouseEnter={() => previewThemeId(theme.id)}
																onFocus={() => previewThemeId(theme.id)}
															>
																<span className="flex shrink-0 h-5 w-10 rounded overflow-hidden border border-border">
																	<span className="flex-1" style={{ background: theme.surface }} />
																	<span className="flex-1" style={{ background: theme.accent }} />
																	<span className="flex-1" style={{ background: theme.accent2 }} />
																</span>
																<RadixSelect.ItemText>{theme.label}</RadixSelect.ItemText>
																<RadixSelect.ItemIndicator className="ml-auto">
																	<Check size={14} className="text-accent-2" />
																</RadixSelect.ItemIndicator>
															</RadixSelect.Item>
														))}
													</RadixSelect.Group>
												);
											})}
										</RadixSelect.Viewport>
									</RadixSelect.Content>
								</RadixSelect.Portal>
							</RadixSelect.Root>
						</div>

						<h6 className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary mt-5 mb-2">
							Layout
						</h6>
						<TaskCardCornerLayoutSettings />
						<Button size="sm" onClick={resetLayoutCustomizations}>
							Reset layout
						</Button>
						<p className="text-text-secondary text-[13px] mt-2 mb-0">
							Reset sidebar, split pane, terminal, and board column (collapse and width) customizations back to
							their defaults.
						</p>
					</div>
					<div data-settings-section="project" />
					<div className="sticky top-0 -mx-5 px-5 pt-4 pb-2 bg-surface-1 z-10">
						<h2 className="flex items-center gap-2 text-base font-semibold text-text-primary m-0">
							<FolderOpen size={16} className="text-text-secondary" />
							Project
						</h2>
					</div>
					<p
						className="text-text-secondary font-mono text-xs m-0 mb-3 break-all"
						style={{ cursor: config?.projectConfigPath ? "pointer" : undefined }}
						onClick={() => {
							if (config?.projectConfigPath) {
								handleOpenFilePath(config.projectConfigPath);
							}
						}}
					>
						{config?.projectConfigPath
							? formatPathForDisplay(config.projectConfigPath)
							: "<project>/.cline/kanban/config.json"}
						{config?.projectConfigPath ? <ExternalLink size={12} className="inline ml-1.5 align-middle" /> : null}
					</p>
					<ProjectReflection workspaceId={workspaceId} />
					<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
						<div className="flex items-center justify-between mb-2">
							<h6
								ref={shortcutsSectionRef}
								className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary m-0"
							>
								Script shortcuts
							</h6>
							<Button
								variant="ghost"
								size="sm"
								icon={<Plus size={14} />}
								onClick={() => {
									setShortcuts((current) => {
										const nextLabel = getNextShortcutLabel(current, "Run");
										setPendingShortcutScrollIndex(current.length);
										return [
											...current,
											{
												label: nextLabel,
												command: "",
												icon: "play",
											},
										];
									});
								}}
								disabled={controlsDisabled}
							>
								Add
							</Button>
						</div>

						{shortcuts.map((shortcut, shortcutIndex) => (
							<div
								key={shortcutIndex}
								ref={(node) => {
									shortcutRowRefs.current[shortcutIndex] = node;
								}}
								className="grid gap-2 mb-1"
								style={{
									gridTemplateColumns: "max-content 1fr 2fr auto",
								}}
							>
								<ShortcutIconPicker
									value={shortcut.icon}
									onSelect={(icon) =>
										setShortcuts((current) =>
											current.map((item, itemIndex) =>
												itemIndex === shortcutIndex ? { ...item, icon } : item,
											),
										)
									}
								/>
								<input
									value={shortcut.label}
									onChange={(event) =>
										setShortcuts((current) =>
											current.map((item, itemIndex) =>
												itemIndex === shortcutIndex ? { ...item, label: event.target.value } : item,
											),
										)
									}
									placeholder="Label"
									className="h-7 w-full rounded-md border border-border bg-surface-2 px-2 text-xs text-text-primary placeholder:text-text-tertiary focus:border-border-focus focus:outline-none"
								/>
								<input
									value={shortcut.command}
									onChange={(event) =>
										setShortcuts((current) =>
											current.map((item, itemIndex) =>
												itemIndex === shortcutIndex ? { ...item, command: event.target.value } : item,
											),
										)
									}
									placeholder="Command"
									className="h-7 w-full rounded-md border border-border bg-surface-2 px-2 text-xs text-text-primary placeholder:text-text-tertiary focus:border-border-focus focus:outline-none"
								/>
								<Button
									variant="ghost"
									size="sm"
									icon={<X size={14} />}
									aria-label={`Remove shortcut ${shortcut.label}`}
									onClick={() =>
										setShortcuts((current) => current.filter((_, itemIndex) => itemIndex !== shortcutIndex))
									}
								/>
								<input
									value={shortcut.description ?? ""}
									onChange={(event) => {
										const description = event.target.value;
										setShortcuts((current) =>
											current.map((item, index) =>
												index === shortcutIndex ? { ...item, description } : item,
											),
										);
									}}
									aria-label={`${shortcut.label} 快捷命令用途`}
									placeholder="用途说明（可选）"
									className="col-span-2 col-start-2 h-7 w-full rounded-md border border-border bg-surface-2 px-2 text-xs text-text-primary placeholder:text-text-tertiary focus:border-border-focus focus:outline-none"
								/>
							</div>
						))}
						{shortcuts.length === 0 ? (
							<p className="text-text-secondary text-[13px]">No shortcuts configured.</p>
						) : null}
					</div>

					{saveError ? (
						<div className="flex gap-2 rounded-md border border-status-red/30 bg-status-red/5 p-3 text-[13px]">
							<span className="text-text-primary">{saveError}</span>
						</div>
					) : null}
				</div>
			</div>
			<DialogFooter>
				<Button
					size="sm"
					variant="ghost"
					className="mr-auto mt-[3px]"
					icon={<ExternalLink size={14} />}
					onClick={() => window.open("https://docs.cline.bot/kanban/overview", "_blank")}
				>
					Read the docs
				</Button>
				<Button onClick={() => handleDialogOpenChange(false)} disabled={controlsDisabled}>
					Cancel
				</Button>
				<Button
					variant="primary"
					onClick={() => void handleSave()}
					{...FORM_PRIMARY_ACTION_SUBMIT_SHORTCUT_BUTTON_PROPS}
					disabled={primaryActionDisabled}
				>
					Save
				</Button>
			</DialogFooter>
		</Dialog>
	);
}

export const RuntimeSettingsDialog = hostNonModalFloatingForm(RuntimeSettingsDialogForm, {
	formKind: "RuntimeSettingsDialog",
	openingRequestIdentity: (props) => props.openingRequestSequence,
	revealDetail: (props) => ({ initialSection: props.initialSection ?? null }),
	isOpen: (props) => props.open,
	instanceIdentity: () => "global-settings",
	ownership: (props) => ({ workspaceId: props.workspaceId }),
	withClose: (props, close) => ({
		...props,
		open: true,
		onOpenChange: (open) => {
			if (!open) close();
		},
	}),
	onClosed: (props) => props.onOpenChange(false),
});
