// Persists Kanban-owned runtime preferences on disk.
// This module should store Kanban settings such as selected agents,
// shortcuts, and prompt templates, not SDK-owned Cline secrets or OAuth data.
import { readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { getRuntimeAgentCatalogEntry, isRuntimeAgentLaunchSupported } from "../core/agent-catalog";
import {
	createDefaultRuntimeIdleContextCompactionConfig,
	DEFAULT_AGENT_SESSION_USER_TURN_IDLE_PROCESS_RETENTION_DURATION_MINUTES,
	DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE,
	DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW,
	DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT,
	DEFAULT_CODEX_MODEL_CONTEXT_WINDOW,
	DEFAULT_RUNTIME_AGENT_WORKSPACE_TRUST_POLICY,
	type RuntimeAgentId,
	type RuntimeAgentSessionPtyHostEnablementPreference,
	type RuntimeAgentSessionTransport,
	type RuntimeAgentWorkspaceTrustPolicy,
	type RuntimeIdleContextCompactionConfig,
	type RuntimeProjectShortcut,
	type RuntimeUserInterfacePreferenceDictionaryEntriesMigratedFromBrowserLocalStorage,
	type RuntimeUserInterfacePreferencesSharedAcrossBrowserOrigins,
	runtimeAgentIdSchema,
	runtimeAgentSessionPtyHostEnablementPreferenceSchema,
	runtimeAgentSessionTransportSchema,
	runtimeAgentSessionUserTurnIdleProcessRetentionDurationMinutesSchema,
	runtimeAgentWorkspaceTrustPolicySchema,
	runtimeAntigravityAutoCompactOverrideSchema,
	runtimeClaudeAutoCompactWindowSchema,
	runtimeCodexAutoCompactTokenLimitSchema,
	runtimeCodexModelContextWindowSchema,
	runtimeIdleContextCompactionConfigSchema,
} from "../core/api-contract";
import { type LockRequest, lockedFileSystem } from "../fs/locked-file-system";
import { detectInstalledCommands } from "../terminal/agent-registry";
import { readAmbientCodexContextWindowAutoCompactConfigSync } from "../terminal/codex-context-window-auto-compact-config";
import { areRuntimeProjectShortcutsEqual } from "./shortcut-utils";
import {
	areUserInterfacePreferencesSharedAcrossBrowserOriginsEqual,
	hasNoUserInterfacePreferenceSharedAcrossBrowserOriginsSet,
	mergeUserInterfacePreferencesSharedAcrossBrowserOriginsUpdate,
	normalizeUserInterfacePreferencesSharedAcrossBrowserOrigins,
} from "./user-interface-preferences-shared-across-browser-origins";

export { DEFAULT_RUNTIME_AGENT_WORKSPACE_TRUST_POLICY };

interface RuntimeGlobalConfigFileShape {
	selectedAgentId?: RuntimeAgentId;
	selectedShortcutLabel?: string;
	agentAutonomousModeEnabled?: boolean;
	agentSessionPtyHostEnablementPreference?: RuntimeAgentSessionPtyHostEnablementPreference;
	agentSessionUserTurnIdleProcessRetentionDurationMinutes?: number;
	agentWorkspaceTrustPolicy?: RuntimeAgentWorkspaceTrustPolicy;
	antigravityAutoCompactOverride?: string | null;
	codexModelContextWindow?: number | null;
	codexAutoCompactTokenLimit?: number | null;
	claudeAutoCompactWindow?: number | null;
	idleContextCompaction?: RuntimeIdleContextCompactionConfig;
	newTaskStartInPlanModeByDefault?: boolean;
	ompAgentSessionTransportForNewTasks?: RuntimeAgentSessionTransport;
	readyForReviewNotificationsEnabled?: boolean;
	notificationSoundEnabled?: boolean;
	autoContinueOnConnectionDropEnabled?: boolean;
	codexModelCapacityErrorAutoContinuationEnabled?: boolean;
	programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled?: boolean;
	postDeployVerificationForceCompleteEnabled?: boolean;
	// Legacy 键（Post-Deploy Verification 全量重命名前叫 guidedVerificationForceCompleteEnabled）。
	// 仅用于读时兼容:旧 config.json 里若只有这个键,回退读它;下一次写入只落新键,旧键随原子覆盖自然消失。
	guidedVerificationForceCompleteEnabled?: boolean;
	commitPromptTemplate?: string;
	openPrPromptTemplate?: string;
	// 原先躺在浏览器 localStorage 里的界面偏好。localStorage 是 per-origin 的，换端口即换一份；
	// 落到这里之后它们跟着用户走。一条都没设时整个键不落盘。
	userInterfacePreferencesSharedAcrossBrowserOrigins?: RuntimeUserInterfacePreferencesSharedAcrossBrowserOrigins;
}

interface RuntimeProjectConfigFileShape {
	shortcuts?: RuntimeProjectShortcut[];
}

export interface RuntimeConfigState {
	globalConfigPath: string;
	projectConfigPath: string | null;
	selectedAgentId: RuntimeAgentId;
	selectedShortcutLabel: string | null;
	agentAutonomousModeEnabled: boolean;
	agentSessionPtyHostEnablementPreference?: RuntimeAgentSessionPtyHostEnablementPreference;
	agentSessionUserTurnIdleProcessRetentionDurationMinutes?: number;
	agentWorkspaceTrustPolicy?: RuntimeAgentWorkspaceTrustPolicy;
	antigravityAutoCompactOverride?: string | null;
	antigravityAutoCompactOverrideExplicitlyConfigured?: boolean;
	codexModelContextWindow?: number | null;
	codexModelContextWindowExplicitlyConfigured?: boolean;
	codexAutoCompactTokenLimit?: number | null;
	codexAutoCompactTokenLimitExplicitlyConfigured?: boolean;
	claudeAutoCompactWindow?: number | null;
	claudeAutoCompactWindowExplicitlyConfigured?: boolean;
	idleContextCompaction?: RuntimeIdleContextCompactionConfig;
	newTaskStartInPlanModeByDefault: boolean;
	ompAgentSessionTransportForNewTasks: RuntimeAgentSessionTransport;
	readyForReviewNotificationsEnabled: boolean;
	notificationSoundEnabled: boolean;
	autoContinueOnConnectionDropEnabled: boolean;
	codexModelCapacityErrorAutoContinuationEnabled?: boolean;
	programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled: boolean;
	postDeployVerificationForceCompleteEnabled: boolean;
	shortcuts: RuntimeProjectShortcut[];
	commitPromptTemplate: string;
	openPrPromptTemplate: string;
	commitPromptTemplateDefault: string;
	openPrPromptTemplateDefault: string;
	userInterfacePreferencesSharedAcrossBrowserOrigins: RuntimeUserInterfacePreferencesSharedAcrossBrowserOrigins;
}

export interface RuntimeConfigUpdateInput {
	selectedAgentId?: RuntimeAgentId;
	selectedShortcutLabel?: string | null;
	agentAutonomousModeEnabled?: boolean;
	agentSessionPtyHostEnablementPreference?: RuntimeAgentSessionPtyHostEnablementPreference;
	agentSessionUserTurnIdleProcessRetentionDurationMinutes?: number;
	agentWorkspaceTrustPolicy?: RuntimeAgentWorkspaceTrustPolicy;
	antigravityAutoCompactOverride?: string | null;
	codexModelContextWindow?: number | null;
	codexAutoCompactTokenLimit?: number | null;
	claudeAutoCompactWindow?: number | null;
	idleContextCompaction?: RuntimeIdleContextCompactionConfig;
	newTaskStartInPlanModeByDefault?: boolean;
	ompAgentSessionTransportForNewTasks?: RuntimeAgentSessionTransport;
	readyForReviewNotificationsEnabled?: boolean;
	notificationSoundEnabled?: boolean;
	autoContinueOnConnectionDropEnabled?: boolean;
	codexModelCapacityErrorAutoContinuationEnabled?: boolean;
	programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled?: boolean;
	postDeployVerificationForceCompleteEnabled?: boolean;
	shortcuts?: RuntimeProjectShortcut[];
	commitPromptTemplate?: string;
	openPrPromptTemplate?: string;
	// 逐字段可选：缺席 = 不动、null = 清回「服务端无值」、有值 = 设定；两个字典按整份替换（删除靠它表达）。
	userInterfacePreferencesSharedAcrossBrowserOrigins?: Partial<RuntimeUserInterfacePreferencesSharedAcrossBrowserOrigins>;
	// 迁移采纳意图：字典条目在锁内逐键并入（服务端已有的键胜出），与上面那条整份替换路径互不干扰。
	userInterfacePreferenceDictionaryEntriesMigratedFromBrowserLocalStorage?: RuntimeUserInterfacePreferenceDictionaryEntriesMigratedFromBrowserLocalStorage;
}

const RUNTIME_HOME_PARENT_DIR = ".cline";
const RUNTIME_HOME_DIR = "kanban";
const CONFIG_FILENAME = "config.json";
const PROJECT_CONFIG_PARENT_DIR = ".cline";
const PROJECT_CONFIG_DIR = "kanban";
const PROJECT_CONFIG_FILENAME = "config.json";
const DEFAULT_AGENT_ID: RuntimeAgentId = "codex";
const AUTO_SELECT_AGENT_PRIORITY: readonly RuntimeAgentId[] = [
	"claude",
	"codex",
	"cursor",
	"droid",
	"kiro",
	"kimi",
	"omp",
	"antigravity",
];
const DEFAULT_AGENT_AUTONOMOUS_MODE_ENABLED = true;
const DEFAULT_NEW_TASK_START_IN_PLAN_MODE_BY_DEFAULT = true;
// omp 新任务默认走 TUI（PTY）而不是 ACP：ACP 通道尚有一批未收口的缺口（历史纯内存、无 stall 兜底、
// mcpServers 恒空、provider 错误伪装成正常回答），TUI 与 Claude Code / Codex / Kimi 同构、可直接用。
// 这只是**新任务默认值**——建卡时固化到卡上，改它不追溯已有卡片（见 runtimeBoardCardSchema 的
// ompAgentSessionTransport）。活会话当刻在用哪条通道读 summary.sessionTransport，与本值无关。
const DEFAULT_OMP_AGENT_SESSION_TRANSPORT_FOR_NEW_TASKS: RuntimeAgentSessionTransport = "pty_terminal";
const DEFAULT_READY_FOR_REVIEW_NOTIFICATIONS_ENABLED = true;
const DEFAULT_NOTIFICATION_SOUND_ENABLED = true;
const DEFAULT_AUTO_CONTINUE_ON_CONNECTION_DROP_ENABLED = true;
const DEFAULT_CODEX_MODEL_CAPACITY_ERROR_AUTO_CONTINUATION_ENABLED = true;
// 程序化投递撞上「人类输入框里有未提交内容」时的争用策略开关（计划里的 auto / never_preempt 两档）。
// true（默认，auto）：人**不在场**时先把那段未提交内容无损暂存进 Prompt Library 再放行投递；人在场时
// 仍只挂起可见、绝不动框。false（never_preempt）：任何情况下都只挂起，等人自己让路或预算耗尽诚实失败。
const DEFAULT_PROGRAMMATIC_DELIVERY_MAY_AUTO_STASH_ABSENT_HUMAN_INPUT_BOX_ENABLED = true;
// 部署后验证的「强制完成」是绕过安全确认的逃生阀，默认关闭；CLI 传 --force 且此开关开启才生效。
const DEFAULT_POST_DEPLOY_VERIFICATION_FORCE_COMPLETE_ENABLED = false;
const DEFAULT_COMMIT_PROMPT_TEMPLATE = `You are in a worktree on a detached HEAD. When you are finished with the task, commit the working changes onto {{base_ref}}.

- Do not run destructive commands: git reset --hard, git clean -fdx, git worktree remove, rm/mv on repository paths.
- Do not edit files outside git workflows unless required for conflict resolution.
- Preserve any pre-existing user uncommitted changes in the base worktree.

Steps:
1. In the current task worktree, stage and create a commit for the pending task changes.
2. Find where {{base_ref}} is checked out:
   - Run: git worktree list --porcelain
   - If branch {{base_ref}} is checked out in path P, use that P.
   - If not checked out anywhere, use current worktree as P by checking out {{base_ref}} there.
3. In P, verify current branch is {{base_ref}}.
4. If P has uncommitted changes, stash them: git -C P stash push -u -m "kanban-pre-cherry-pick"
5. Cherry-pick the task commit into P. If this fails because .git/index.lock exists, wait briefly for any active git process to finish. If the lock remains and no git process is active, treat the lock as stale, remove it, and retry.
6. If cherry-pick conflicts, resolve carefully, preserving both the intended task changes and existing user edits.
7. If step 4 created a new stash entry, restore that stash with: git -C P stash pop <stash-ref>
8. If stash pop conflicts, resolve them while preserving pre-existing user edits.
9. Report:
   - Final commit hash
   - Final commit message
   - Whether stash was used
   - Whether conflicts were resolved
   - Any remaining manual follow-up needed`;
const DEFAULT_OPEN_PR_PROMPT_TEMPLATE = `You are in a worktree on a detached HEAD. When you are finished with the task, open a pull request against {{base_ref}}.

- Do not run destructive commands: git reset --hard, git clean -fdx, git worktree remove, rm/mv on repository paths.
- Do not modify the base worktree.
- Keep all PR preparation in the current task worktree.

Steps:
1. Ensure all intended changes are committed in the current task worktree.
2. If currently on detached HEAD, create a branch at the current commit in this worktree.
3. Push the branch to origin and set upstream.
4. Create a pull request with base {{base_ref}} and head as the pushed branch (use gh CLI if available).
5. If a pull request already exists for the same head and base, return that existing PR URL instead of creating a duplicate.
6. If PR creation is blocked, explain exactly why and provide the exact commands to complete it manually.
7. Report:
   - PR title: PR URL
   - Base branch
   - Head branch
   - Any follow-up needed`;

export function pickBestInstalledAgentIdFromDetected(detectedCommands: readonly string[]): RuntimeAgentId | null {
	const detected = new Set(detectedCommands);
	for (const agentId of AUTO_SELECT_AGENT_PRIORITY) {
		const catalogEntry = getRuntimeAgentCatalogEntry(agentId);
		const binary = catalogEntry?.binary ?? agentId;
		if (detected.has(binary) || detected.has(agentId)) {
			return agentId;
		}
	}
	return null;
}

function getRuntimeHomePath(): string {
	return join(homedir(), RUNTIME_HOME_PARENT_DIR, RUNTIME_HOME_DIR);
}

// 以 runtimeAgentIdSchema 为唯一真源做校验，而不是手写 OR 链——手写链在新增 agent 时
// 不会编译报错，漏改会让持久化的 agent 选择静默回落到 DEFAULT_AGENT_ID。
function normalizeAgentId(agentId: RuntimeAgentId | string | null | undefined): RuntimeAgentId {
	const parsed = runtimeAgentIdSchema.safeParse(agentId);
	if (parsed.success && isRuntimeAgentLaunchSupported(parsed.data)) {
		return parsed.data;
	}
	return pickBestInstalledAgentId() ?? DEFAULT_AGENT_ID;
}

// 以 runtimeAgentSessionTransportSchema 为唯一真源做校验，与 normalizeAgentId 同理：
// 手写字面量比较在新增 transport 取值时不会编译报错，漏改会让持久化的选择静默回落。
function normalizeAgentSessionTransport(
	transport: RuntimeAgentSessionTransport | string | null | undefined,
	fallback: RuntimeAgentSessionTransport,
): RuntimeAgentSessionTransport {
	const parsed = runtimeAgentSessionTransportSchema.safeParse(transport);
	return parsed.success ? parsed.data : fallback;
}

function normalizeAgentWorkspaceTrustPolicy(
	policy: RuntimeAgentWorkspaceTrustPolicy | string | null | undefined,
	fallback: RuntimeAgentWorkspaceTrustPolicy = DEFAULT_RUNTIME_AGENT_WORKSPACE_TRUST_POLICY,
): RuntimeAgentWorkspaceTrustPolicy {
	const parsed = runtimeAgentWorkspaceTrustPolicySchema.safeParse(policy);
	return parsed.success ? parsed.data : fallback;
}

function pickBestInstalledAgentId(): RuntimeAgentId | null {
	return pickBestInstalledAgentIdFromDetected(detectInstalledCommands());
}

function normalizeShortcut(shortcut: RuntimeProjectShortcut): RuntimeProjectShortcut | null {
	if (!shortcut || typeof shortcut !== "object") {
		return null;
	}

	const label = typeof shortcut.label === "string" ? shortcut.label.trim() : "";
	const command = typeof shortcut.command === "string" ? shortcut.command.trim() : "";
	const description = typeof shortcut.description === "string" ? shortcut.description.trim() : "";
	const icon = typeof shortcut.icon === "string" ? shortcut.icon.trim() : "";

	if (!label || !command) {
		return null;
	}

	return {
		label,
		command,
		...(description ? { description } : {}),
		icon: icon || undefined,
	};
}

function normalizeShortcuts(shortcuts: RuntimeProjectShortcut[] | null | undefined): RuntimeProjectShortcut[] {
	if (!Array.isArray(shortcuts)) {
		return [];
	}
	const normalized: RuntimeProjectShortcut[] = [];
	for (const shortcut of shortcuts) {
		const parsed = normalizeShortcut(shortcut);
		if (parsed) {
			normalized.push(parsed);
		}
	}
	return normalized;
}

function normalizePromptTemplate(value: unknown, fallback: string): string {
	if (typeof value !== "string") {
		return fallback;
	}
	const normalized = value.trim();
	return normalized.length > 0 ? value : fallback;
}

function normalizeBoolean(value: unknown, fallback: boolean): boolean {
	if (typeof value === "boolean") {
		return value;
	}
	return fallback;
}

function normalizeShortcutLabel(value: unknown): string | null {
	if (typeof value !== "string") {
		return null;
	}
	const normalized = value.trim();
	return normalized.length > 0 ? normalized : null;
}

function hasOwnKey<T extends object>(value: T | null, key: keyof T): boolean {
	if (!value) {
		return false;
	}
	return Object.hasOwn(value, key);
}

export function getRuntimeGlobalConfigPath(): string {
	return join(getRuntimeHomePath(), CONFIG_FILENAME);
}

// 诊断读取不能触发首次 agent 自动选择或创建配置文件。
export async function readAgentSessionPtyHostPersistentPreferenceWithoutWritingConfig(): Promise<
	RuntimeAgentSessionPtyHostEnablementPreference | undefined
> {
	return (await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(getRuntimeGlobalConfigPath()))
		?.agentSessionPtyHostEnablementPreference;
}

// 只读解析全局默认 Agent（不触发首次落盘创建 config.json），供跨实例握手与状态流对外通告。
// 当命令探测失败（传入 detectedCommands === null）且 config.json 未显式指定可启动的 selectedAgentId 时，
// 返回 null（未知），不回退二次扫描 PATH 或硬编码默认 Agent。
export async function readEffectiveGlobalSelectedAgentIdWithoutWritingConfig(
	detectedCommands?: readonly string[] | null,
): Promise<RuntimeAgentId | null> {
	const globalConfig = await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(getRuntimeGlobalConfigPath());
	const parsed = runtimeAgentIdSchema.safeParse(globalConfig?.selectedAgentId);
	if (parsed.success && isRuntimeAgentLaunchSupported(parsed.data)) {
		return parsed.data;
	}
	if (detectedCommands === null) {
		return null;
	}
	return (
		(detectedCommands ? pickBestInstalledAgentIdFromDetected(detectedCommands) : pickBestInstalledAgentId()) ??
		DEFAULT_AGENT_ID
	);
}

function resolveAgentSessionUserTurnIdleProcessRetentionDurationMinutes(value: unknown): number {
	return runtimeAgentSessionUserTurnIdleProcessRetentionDurationMinutesSchema.parse(
		value === undefined ? DEFAULT_AGENT_SESSION_USER_TURN_IDLE_PROCESS_RETENTION_DURATION_MINUTES : value,
	);
}

export async function readAgentSessionUserTurnIdleProcessRetentionDurationMinutes(): Promise<number> {
	const config = await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(getRuntimeGlobalConfigPath());
	return resolveAgentSessionUserTurnIdleProcessRetentionDurationMinutes(
		config?.agentSessionUserTurnIdleProcessRetentionDurationMinutes,
	);
}

export interface ResolvedAntigravityAutoCompactOverrideSetting {
	value: string | null;
	explicitlyConfigured: boolean;
}

export interface ResolvedCodexContextWindowAutoCompactSetting {
	modelContextWindow: {
		value: number | null;
		explicitlyConfigured: boolean;
	};
	autoCompactTokenLimit: {
		value: number | null;
		explicitlyConfigured: boolean;
	};
}

export interface ResolvedClaudeAutoCompactWindowSetting {
	value: number | null;
	explicitlyConfigured: boolean;
}

function parseAntigravityAutoCompactOverride(value: unknown): string | null {
	return runtimeAntigravityAutoCompactOverrideSchema.nullable().parse(value);
}

function parseCodexModelContextWindow(value: unknown): number | null {
	return runtimeCodexModelContextWindowSchema.nullable().parse(value);
}

function parseCodexAutoCompactTokenLimit(value: unknown): number | null {
	return runtimeCodexAutoCompactTokenLimitSchema.nullable().parse(value);
}

function parseClaudeAutoCompactWindow(value: unknown): number | null {
	return runtimeClaudeAutoCompactWindowSchema.nullable().parse(value);
}

function assertValidExplicitCodexContextWindowAndAutoCompactLimit(input: {
	modelContextWindow: number | null;
	modelContextWindowExplicitlyConfigured: boolean;
	autoCompactTokenLimit: number | null;
	autoCompactTokenLimitExplicitlyConfigured: boolean;
}): void {
	if (!input.autoCompactTokenLimitExplicitlyConfigured || typeof input.autoCompactTokenLimit !== "number") {
		return;
	}
	const effectiveModelContextWindow = input.modelContextWindowExplicitlyConfigured
		? input.modelContextWindow
		: (readAmbientCodexContextWindowAutoCompactConfigSync().modelContextWindow ?? DEFAULT_CODEX_MODEL_CONTEXT_WINDOW);
	if (typeof effectiveModelContextWindow === "number" && input.autoCompactTokenLimit > effectiveModelContextWindow) {
		throw new Error("Codex auto-compact token limit cannot exceed Codex context window.");
	}
}

function normalizeIdleContextCompactionConfig(value: unknown): RuntimeIdleContextCompactionConfig {
	if (value === undefined || value === null) {
		return createDefaultRuntimeIdleContextCompactionConfig();
	}
	return runtimeIdleContextCompactionConfigSchema.parse(value);
}

function areIdleContextCompactionConfigsEqual(
	left: RuntimeIdleContextCompactionConfig | undefined,
	right: RuntimeIdleContextCompactionConfig | undefined,
): boolean {
	const normalizedLeft = normalizeIdleContextCompactionConfig(left);
	const normalizedRight = normalizeIdleContextCompactionConfig(right);
	if (
		normalizedLeft.mode !== normalizedRight.mode ||
		normalizedLeft.defaultMinContextTokens !== normalizedRight.defaultMinContextTokens ||
		normalizedLeft.conservativeMinContextTokens !== normalizedRight.conservativeMinContextTokens ||
		normalizedLeft.leadTimeBeforeExpiryMinutes !== normalizedRight.leadTimeBeforeExpiryMinutes ||
		normalizedLeft.awaitingUserReplyGuardMode !== normalizedRight.awaitingUserReplyGuardMode
	) {
		return false;
	}
	const leftKeys = Object.keys(normalizedLeft.harnessOverrides).sort();
	const rightKeys = Object.keys(normalizedRight.harnessOverrides).sort();
	if (leftKeys.length !== rightKeys.length) {
		return false;
	}
	for (let index = 0; index < leftKeys.length; index += 1) {
		const key = leftKeys[index] as RuntimeAgentId;
		if (key !== rightKeys[index]) {
			return false;
		}
		const leftOverride = normalizedLeft.harnessOverrides[key];
		const rightOverride = normalizedRight.harnessOverrides[key];
		if (
			leftOverride?.enabled !== rightOverride?.enabled ||
			leftOverride?.minContextTokens !== rightOverride?.minContextTokens ||
			(leftOverride?.idleMinutesOverride ?? null) !== (rightOverride?.idleMinutesOverride ?? null)
		) {
			return false;
		}
	}
	return true;
}

function isDefaultIdleContextCompactionConfig(config: RuntimeIdleContextCompactionConfig): boolean {
	return areIdleContextCompactionConfigsEqual(config, createDefaultRuntimeIdleContextCompactionConfig());
}

export async function readIdleContextCompactionConfig(): Promise<RuntimeIdleContextCompactionConfig> {
	const config = await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(getRuntimeGlobalConfigPath());
	return normalizeIdleContextCompactionConfig(config?.idleContextCompaction);
}

export async function readAntigravityAutoCompactOverrideSetting(): Promise<ResolvedAntigravityAutoCompactOverrideSetting> {
	const config = await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(getRuntimeGlobalConfigPath());
	const explicitlyConfigured = hasOwnKey(config, "antigravityAutoCompactOverride");
	return {
		value: explicitlyConfigured
			? parseAntigravityAutoCompactOverride(config?.antigravityAutoCompactOverride)
			: DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE,
		explicitlyConfigured,
	};
}

export async function readCodexContextWindowAutoCompactSetting(): Promise<ResolvedCodexContextWindowAutoCompactSetting> {
	const config = await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(getRuntimeGlobalConfigPath());
	const modelContextWindowExplicitlyConfigured = hasOwnKey(config, "codexModelContextWindow");
	const autoCompactTokenLimitExplicitlyConfigured = hasOwnKey(config, "codexAutoCompactTokenLimit");
	return {
		modelContextWindow: {
			value: modelContextWindowExplicitlyConfigured
				? parseCodexModelContextWindow(config?.codexModelContextWindow)
				: DEFAULT_CODEX_MODEL_CONTEXT_WINDOW,
			explicitlyConfigured: modelContextWindowExplicitlyConfigured,
		},
		autoCompactTokenLimit: {
			value: autoCompactTokenLimitExplicitlyConfigured
				? parseCodexAutoCompactTokenLimit(config?.codexAutoCompactTokenLimit)
				: DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT,
			explicitlyConfigured: autoCompactTokenLimitExplicitlyConfigured,
		},
	};
}

export async function readClaudeAutoCompactWindowSetting(): Promise<ResolvedClaudeAutoCompactWindowSetting> {
	const config = await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(getRuntimeGlobalConfigPath());
	const explicitlyConfigured = hasOwnKey(config, "claudeAutoCompactWindow");
	return {
		value: explicitlyConfigured
			? parseClaudeAutoCompactWindow(config?.claudeAutoCompactWindow)
			: DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW,
		explicitlyConfigured,
	};
}

export async function readAgentWorkspaceTrustPolicy(): Promise<RuntimeAgentWorkspaceTrustPolicy> {
	const config = await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(getRuntimeGlobalConfigPath());
	return normalizeAgentWorkspaceTrustPolicy(config?.agentWorkspaceTrustPolicy);
}

export function getRuntimeProjectConfigPath(cwd: string): string {
	return join(resolve(cwd), PROJECT_CONFIG_PARENT_DIR, PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILENAME);
}

interface RuntimeConfigPaths {
	globalConfigPath: string;
	projectConfigPath: string | null;
}

function normalizePathForComparison(path: string): string {
	const normalized = resolve(path).replaceAll("\\", "/");
	return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function resolveRuntimeConfigPaths(cwd: string | null): RuntimeConfigPaths {
	const globalConfigPath = getRuntimeGlobalConfigPath();
	if (cwd === null) {
		return {
			globalConfigPath,
			projectConfigPath: null,
		};
	}

	const normalizedCwd = normalizePathForComparison(cwd);
	const normalizedHome = normalizePathForComparison(homedir());
	if (normalizedCwd === normalizedHome) {
		return {
			globalConfigPath,
			projectConfigPath: null,
		};
	}

	return {
		globalConfigPath,
		projectConfigPath: getRuntimeProjectConfigPath(cwd),
	};
}

function getRuntimeConfigLockRequests(cwd: string | null): LockRequest[] {
	const paths = resolveRuntimeConfigPaths(cwd);
	const requests: LockRequest[] = [
		{
			path: paths.globalConfigPath,
			type: "file",
		},
	];
	if (paths.projectConfigPath) {
		requests.push({
			path: paths.projectConfigPath,
			type: "file",
		});
	}
	return requests;
}

function toRuntimeConfigState({
	globalConfigPath,
	projectConfigPath,
	globalConfig,
	projectConfig,
}: {
	globalConfigPath: string;
	projectConfigPath: string | null;
	globalConfig: RuntimeGlobalConfigFileShape | null;
	projectConfig: RuntimeProjectConfigFileShape | null;
}): RuntimeConfigState {
	const antigravityAutoCompactOverrideExplicitlyConfigured = hasOwnKey(globalConfig, "antigravityAutoCompactOverride");
	const antigravityAutoCompactOverride = antigravityAutoCompactOverrideExplicitlyConfigured
		? parseAntigravityAutoCompactOverride(globalConfig?.antigravityAutoCompactOverride)
		: DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE;
	const codexModelContextWindowExplicitlyConfigured = hasOwnKey(globalConfig, "codexModelContextWindow");
	const codexModelContextWindow = codexModelContextWindowExplicitlyConfigured
		? parseCodexModelContextWindow(globalConfig?.codexModelContextWindow)
		: DEFAULT_CODEX_MODEL_CONTEXT_WINDOW;
	const codexAutoCompactTokenLimitExplicitlyConfigured = hasOwnKey(globalConfig, "codexAutoCompactTokenLimit");
	const codexAutoCompactTokenLimit = codexAutoCompactTokenLimitExplicitlyConfigured
		? parseCodexAutoCompactTokenLimit(globalConfig?.codexAutoCompactTokenLimit)
		: DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT;
	const claudeAutoCompactWindowExplicitlyConfigured = hasOwnKey(globalConfig, "claudeAutoCompactWindow");
	const claudeAutoCompactWindow = claudeAutoCompactWindowExplicitlyConfigured
		? parseClaudeAutoCompactWindow(globalConfig?.claudeAutoCompactWindow)
		: DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW;
	return {
		globalConfigPath,
		projectConfigPath,
		agentSessionUserTurnIdleProcessRetentionDurationMinutes:
			resolveAgentSessionUserTurnIdleProcessRetentionDurationMinutes(
				globalConfig?.agentSessionUserTurnIdleProcessRetentionDurationMinutes,
			),
		agentSessionPtyHostEnablementPreference: globalConfig?.agentSessionPtyHostEnablementPreference,
		agentWorkspaceTrustPolicy: normalizeAgentWorkspaceTrustPolicy(globalConfig?.agentWorkspaceTrustPolicy),
		antigravityAutoCompactOverride,
		antigravityAutoCompactOverrideExplicitlyConfigured,
		codexModelContextWindow,
		codexModelContextWindowExplicitlyConfigured,
		codexAutoCompactTokenLimit,
		codexAutoCompactTokenLimitExplicitlyConfigured,
		claudeAutoCompactWindow,
		claudeAutoCompactWindowExplicitlyConfigured,
		idleContextCompaction: normalizeIdleContextCompactionConfig(globalConfig?.idleContextCompaction),
		selectedAgentId: normalizeAgentId(globalConfig?.selectedAgentId),
		selectedShortcutLabel: normalizeShortcutLabel(globalConfig?.selectedShortcutLabel),
		agentAutonomousModeEnabled: normalizeBoolean(
			globalConfig?.agentAutonomousModeEnabled,
			DEFAULT_AGENT_AUTONOMOUS_MODE_ENABLED,
		),
		newTaskStartInPlanModeByDefault: normalizeBoolean(
			globalConfig?.newTaskStartInPlanModeByDefault,
			DEFAULT_NEW_TASK_START_IN_PLAN_MODE_BY_DEFAULT,
		),
		ompAgentSessionTransportForNewTasks: normalizeAgentSessionTransport(
			globalConfig?.ompAgentSessionTransportForNewTasks,
			DEFAULT_OMP_AGENT_SESSION_TRANSPORT_FOR_NEW_TASKS,
		),
		readyForReviewNotificationsEnabled: normalizeBoolean(
			globalConfig?.readyForReviewNotificationsEnabled,
			DEFAULT_READY_FOR_REVIEW_NOTIFICATIONS_ENABLED,
		),
		notificationSoundEnabled: normalizeBoolean(
			globalConfig?.notificationSoundEnabled,
			DEFAULT_NOTIFICATION_SOUND_ENABLED,
		),
		autoContinueOnConnectionDropEnabled: normalizeBoolean(
			globalConfig?.autoContinueOnConnectionDropEnabled,
			DEFAULT_AUTO_CONTINUE_ON_CONNECTION_DROP_ENABLED,
		),
		codexModelCapacityErrorAutoContinuationEnabled: normalizeBoolean(
			globalConfig?.codexModelCapacityErrorAutoContinuationEnabled,
			DEFAULT_CODEX_MODEL_CAPACITY_ERROR_AUTO_CONTINUATION_ENABLED,
		),
		programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled: normalizeBoolean(
			globalConfig?.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled,
			DEFAULT_PROGRAMMATIC_DELIVERY_MAY_AUTO_STASH_ABSENT_HUMAN_INPUT_BOX_ENABLED,
		),
		postDeployVerificationForceCompleteEnabled: normalizeBoolean(
			globalConfig?.postDeployVerificationForceCompleteEnabled ??
				globalConfig?.guidedVerificationForceCompleteEnabled,
			DEFAULT_POST_DEPLOY_VERIFICATION_FORCE_COMPLETE_ENABLED,
		),
		shortcuts: normalizeShortcuts(projectConfig?.shortcuts),
		commitPromptTemplate: normalizePromptTemplate(globalConfig?.commitPromptTemplate, DEFAULT_COMMIT_PROMPT_TEMPLATE),
		openPrPromptTemplate: normalizePromptTemplate(
			globalConfig?.openPrPromptTemplate,
			DEFAULT_OPEN_PR_PROMPT_TEMPLATE,
		),
		commitPromptTemplateDefault: DEFAULT_COMMIT_PROMPT_TEMPLATE,
		openPrPromptTemplateDefault: DEFAULT_OPEN_PR_PROMPT_TEMPLATE,
		userInterfacePreferencesSharedAcrossBrowserOrigins: normalizeUserInterfacePreferencesSharedAcrossBrowserOrigins(
			globalConfig?.userInterfacePreferencesSharedAcrossBrowserOrigins,
		),
	};
}

async function readRuntimeConfigFile<T>(configPath: string, scope: "global" | "project" = "global"): Promise<T | null> {
	try {
		const raw = await readFile(configPath, "utf8");
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			throw new Error("配置必须为 JSON 对象");
		}
		if (scope === "global") {
			if ("agentSessionUserTurnIdleProcessRetentionDurationMinutes" in parsed) {
				resolveAgentSessionUserTurnIdleProcessRetentionDurationMinutes(
					parsed.agentSessionUserTurnIdleProcessRetentionDurationMinutes,
				);
			}
			if ("agentSessionPtyHostEnablementPreference" in parsed) {
				runtimeAgentSessionPtyHostEnablementPreferenceSchema.parse(parsed.agentSessionPtyHostEnablementPreference);
			}
			if ("antigravityAutoCompactOverride" in parsed) {
				parseAntigravityAutoCompactOverride(parsed.antigravityAutoCompactOverride);
			}
			const parsedCodexModelContextWindow =
				"codexModelContextWindow" in parsed ? parseCodexModelContextWindow(parsed.codexModelContextWindow) : null;
			const parsedCodexAutoCompactTokenLimit =
				"codexAutoCompactTokenLimit" in parsed
					? parseCodexAutoCompactTokenLimit(parsed.codexAutoCompactTokenLimit)
					: null;
			assertValidExplicitCodexContextWindowAndAutoCompactLimit({
				modelContextWindow: parsedCodexModelContextWindow,
				modelContextWindowExplicitlyConfigured: "codexModelContextWindow" in parsed,
				autoCompactTokenLimit: parsedCodexAutoCompactTokenLimit,
				autoCompactTokenLimitExplicitlyConfigured: "codexAutoCompactTokenLimit" in parsed,
			});
			if ("claudeAutoCompactWindow" in parsed) {
				parseClaudeAutoCompactWindow(parsed.claudeAutoCompactWindow);
			}
			if ("idleContextCompaction" in parsed) {
				normalizeIdleContextCompactionConfig(parsed.idleContextCompaction);
			}
		}
		return parsed as T;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new Error(
			`无法读取运行时配置 ${configPath}，已保留原文件：${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
}

async function writeRuntimeGlobalConfigFile(
	configPath: string,
	config: {
		selectedAgentId?: RuntimeAgentId;
		selectedShortcutLabel?: string | null;
		agentAutonomousModeEnabled?: boolean;
		agentSessionPtyHostEnablementPreference?: RuntimeAgentSessionPtyHostEnablementPreference;
		agentSessionUserTurnIdleProcessRetentionDurationMinutes?: number;
		agentWorkspaceTrustPolicy?: RuntimeAgentWorkspaceTrustPolicy;
		antigravityAutoCompactOverride?: string | null;
		codexModelContextWindow?: number | null;
		codexAutoCompactTokenLimit?: number | null;
		claudeAutoCompactWindow?: number | null;
		idleContextCompaction?: RuntimeIdleContextCompactionConfig;
		newTaskStartInPlanModeByDefault?: boolean;
		ompAgentSessionTransportForNewTasks?: RuntimeAgentSessionTransport;
		readyForReviewNotificationsEnabled?: boolean;
		notificationSoundEnabled?: boolean;
		autoContinueOnConnectionDropEnabled?: boolean;
		codexModelCapacityErrorAutoContinuationEnabled?: boolean;
		programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled?: boolean;
		postDeployVerificationForceCompleteEnabled?: boolean;
		commitPromptTemplate?: string;
		openPrPromptTemplate?: string;
		userInterfacePreferencesSharedAcrossBrowserOrigins?: RuntimeUserInterfacePreferencesSharedAcrossBrowserOrigins;
	},
): Promise<void> {
	const existing = await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(configPath);
	const agentSessionUserTurnIdleProcessRetentionDurationMinutes =
		resolveAgentSessionUserTurnIdleProcessRetentionDurationMinutes(
			config.agentSessionUserTurnIdleProcessRetentionDurationMinutes ??
				existing?.agentSessionUserTurnIdleProcessRetentionDurationMinutes,
		);
	const selectedAgentId = config.selectedAgentId === undefined ? undefined : normalizeAgentId(config.selectedAgentId);
	const existingSelectedAgentId = hasOwnKey(existing, "selectedAgentId")
		? normalizeAgentId(existing?.selectedAgentId)
		: undefined;
	const selectedShortcutLabel =
		config.selectedShortcutLabel === undefined ? undefined : normalizeShortcutLabel(config.selectedShortcutLabel);
	const existingSelectedShortcutLabel = hasOwnKey(existing, "selectedShortcutLabel")
		? normalizeShortcutLabel(existing?.selectedShortcutLabel)
		: undefined;
	const agentAutonomousModeEnabled =
		config.agentAutonomousModeEnabled === undefined
			? DEFAULT_AGENT_AUTONOMOUS_MODE_ENABLED
			: normalizeBoolean(config.agentAutonomousModeEnabled, DEFAULT_AGENT_AUTONOMOUS_MODE_ENABLED);
	const newTaskStartInPlanModeByDefault =
		config.newTaskStartInPlanModeByDefault === undefined
			? DEFAULT_NEW_TASK_START_IN_PLAN_MODE_BY_DEFAULT
			: normalizeBoolean(config.newTaskStartInPlanModeByDefault, DEFAULT_NEW_TASK_START_IN_PLAN_MODE_BY_DEFAULT);
	const ompAgentSessionTransportForNewTasks =
		config.ompAgentSessionTransportForNewTasks === undefined
			? DEFAULT_OMP_AGENT_SESSION_TRANSPORT_FOR_NEW_TASKS
			: normalizeAgentSessionTransport(
					config.ompAgentSessionTransportForNewTasks,
					DEFAULT_OMP_AGENT_SESSION_TRANSPORT_FOR_NEW_TASKS,
				);
	const readyForReviewNotificationsEnabled =
		config.readyForReviewNotificationsEnabled === undefined
			? DEFAULT_READY_FOR_REVIEW_NOTIFICATIONS_ENABLED
			: normalizeBoolean(config.readyForReviewNotificationsEnabled, DEFAULT_READY_FOR_REVIEW_NOTIFICATIONS_ENABLED);
	const notificationSoundEnabled =
		config.notificationSoundEnabled === undefined
			? DEFAULT_NOTIFICATION_SOUND_ENABLED
			: normalizeBoolean(config.notificationSoundEnabled, DEFAULT_NOTIFICATION_SOUND_ENABLED);
	const autoContinueOnConnectionDropEnabled =
		config.autoContinueOnConnectionDropEnabled === undefined
			? DEFAULT_AUTO_CONTINUE_ON_CONNECTION_DROP_ENABLED
			: normalizeBoolean(
					config.autoContinueOnConnectionDropEnabled,
					DEFAULT_AUTO_CONTINUE_ON_CONNECTION_DROP_ENABLED,
				);
	const codexModelCapacityErrorAutoContinuationEnabled =
		config.codexModelCapacityErrorAutoContinuationEnabled === undefined
			? DEFAULT_CODEX_MODEL_CAPACITY_ERROR_AUTO_CONTINUATION_ENABLED
			: normalizeBoolean(
					config.codexModelCapacityErrorAutoContinuationEnabled,
					DEFAULT_CODEX_MODEL_CAPACITY_ERROR_AUTO_CONTINUATION_ENABLED,
				);
	const programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled =
		config.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled === undefined
			? DEFAULT_PROGRAMMATIC_DELIVERY_MAY_AUTO_STASH_ABSENT_HUMAN_INPUT_BOX_ENABLED
			: normalizeBoolean(
					config.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled,
					DEFAULT_PROGRAMMATIC_DELIVERY_MAY_AUTO_STASH_ABSENT_HUMAN_INPUT_BOX_ENABLED,
				);
	const postDeployVerificationForceCompleteEnabled =
		config.postDeployVerificationForceCompleteEnabled === undefined
			? DEFAULT_POST_DEPLOY_VERIFICATION_FORCE_COMPLETE_ENABLED
			: normalizeBoolean(
					config.postDeployVerificationForceCompleteEnabled,
					DEFAULT_POST_DEPLOY_VERIFICATION_FORCE_COMPLETE_ENABLED,
				);
	const commitPromptTemplate =
		config.commitPromptTemplate === undefined
			? DEFAULT_COMMIT_PROMPT_TEMPLATE
			: normalizePromptTemplate(config.commitPromptTemplate, DEFAULT_COMMIT_PROMPT_TEMPLATE);
	const openPrPromptTemplate =
		config.openPrPromptTemplate === undefined
			? DEFAULT_OPEN_PR_PROMPT_TEMPLATE
			: normalizePromptTemplate(config.openPrPromptTemplate, DEFAULT_OPEN_PR_PROMPT_TEMPLATE);

	const payload: RuntimeGlobalConfigFileShape = {
		agentSessionUserTurnIdleProcessRetentionDurationMinutes,
	};
	const agentSessionPtyHostEnablementPreference =
		config.agentSessionPtyHostEnablementPreference ?? existing?.agentSessionPtyHostEnablementPreference;
	if (agentSessionPtyHostEnablementPreference !== undefined) {
		payload.agentSessionPtyHostEnablementPreference = runtimeAgentSessionPtyHostEnablementPreferenceSchema.parse(
			agentSessionPtyHostEnablementPreference,
		);
	}
	const agentWorkspaceTrustPolicy = normalizeAgentWorkspaceTrustPolicy(
		config.agentWorkspaceTrustPolicy ?? existing?.agentWorkspaceTrustPolicy,
	);
	if (
		hasOwnKey(existing, "agentWorkspaceTrustPolicy") ||
		agentWorkspaceTrustPolicy !== DEFAULT_RUNTIME_AGENT_WORKSPACE_TRUST_POLICY
	) {
		payload.agentWorkspaceTrustPolicy = agentWorkspaceTrustPolicy;
	}
	if (config.antigravityAutoCompactOverride !== undefined) {
		payload.antigravityAutoCompactOverride = parseAntigravityAutoCompactOverride(
			config.antigravityAutoCompactOverride,
		);
	} else if (hasOwnKey(existing, "antigravityAutoCompactOverride")) {
		payload.antigravityAutoCompactOverride = parseAntigravityAutoCompactOverride(
			existing?.antigravityAutoCompactOverride,
		);
	}
	const persistedCodexModelContextWindowExplicit =
		config.codexModelContextWindow !== undefined || hasOwnKey(existing, "codexModelContextWindow");
	const persistedCodexModelContextWindow =
		config.codexModelContextWindow !== undefined
			? parseCodexModelContextWindow(config.codexModelContextWindow)
			: hasOwnKey(existing, "codexModelContextWindow")
				? parseCodexModelContextWindow(existing?.codexModelContextWindow)
				: null;
	if (persistedCodexModelContextWindowExplicit) {
		payload.codexModelContextWindow = persistedCodexModelContextWindow;
	}
	const persistedCodexAutoCompactTokenLimitExplicit =
		config.codexAutoCompactTokenLimit !== undefined || hasOwnKey(existing, "codexAutoCompactTokenLimit");
	const persistedCodexAutoCompactTokenLimit =
		config.codexAutoCompactTokenLimit !== undefined
			? parseCodexAutoCompactTokenLimit(config.codexAutoCompactTokenLimit)
			: hasOwnKey(existing, "codexAutoCompactTokenLimit")
				? parseCodexAutoCompactTokenLimit(existing?.codexAutoCompactTokenLimit)
				: null;
	if (persistedCodexAutoCompactTokenLimitExplicit) {
		payload.codexAutoCompactTokenLimit = persistedCodexAutoCompactTokenLimit;
	}
	assertValidExplicitCodexContextWindowAndAutoCompactLimit({
		modelContextWindow: persistedCodexModelContextWindow,
		modelContextWindowExplicitlyConfigured: persistedCodexModelContextWindowExplicit,
		autoCompactTokenLimit: persistedCodexAutoCompactTokenLimit,
		autoCompactTokenLimitExplicitlyConfigured: persistedCodexAutoCompactTokenLimitExplicit,
	});
	if (config.claudeAutoCompactWindow !== undefined) {
		payload.claudeAutoCompactWindow = parseClaudeAutoCompactWindow(config.claudeAutoCompactWindow);
	} else if (hasOwnKey(existing, "claudeAutoCompactWindow")) {
		payload.claudeAutoCompactWindow = parseClaudeAutoCompactWindow(existing?.claudeAutoCompactWindow);
	}
	const idleContextCompaction = normalizeIdleContextCompactionConfig(
		config.idleContextCompaction ?? existing?.idleContextCompaction,
	);
	if (hasOwnKey(existing, "idleContextCompaction") || !isDefaultIdleContextCompactionConfig(idleContextCompaction)) {
		payload.idleContextCompaction = idleContextCompaction;
	}
	if (selectedAgentId !== undefined) {
		payload.selectedAgentId = selectedAgentId;
	} else if (existingSelectedAgentId !== undefined) {
		payload.selectedAgentId = existingSelectedAgentId;
	}
	if (selectedShortcutLabel !== undefined) {
		if (selectedShortcutLabel) {
			payload.selectedShortcutLabel = selectedShortcutLabel;
		}
	} else if (existingSelectedShortcutLabel) {
		payload.selectedShortcutLabel = existingSelectedShortcutLabel;
	}
	if (
		hasOwnKey(existing, "agentAutonomousModeEnabled") ||
		agentAutonomousModeEnabled !== DEFAULT_AGENT_AUTONOMOUS_MODE_ENABLED
	) {
		payload.agentAutonomousModeEnabled = agentAutonomousModeEnabled;
	}
	if (
		hasOwnKey(existing, "newTaskStartInPlanModeByDefault") ||
		newTaskStartInPlanModeByDefault !== DEFAULT_NEW_TASK_START_IN_PLAN_MODE_BY_DEFAULT
	) {
		payload.newTaskStartInPlanModeByDefault = newTaskStartInPlanModeByDefault;
	}
	if (
		hasOwnKey(existing, "ompAgentSessionTransportForNewTasks") ||
		ompAgentSessionTransportForNewTasks !== DEFAULT_OMP_AGENT_SESSION_TRANSPORT_FOR_NEW_TASKS
	) {
		payload.ompAgentSessionTransportForNewTasks = ompAgentSessionTransportForNewTasks;
	}
	if (
		hasOwnKey(existing, "readyForReviewNotificationsEnabled") ||
		readyForReviewNotificationsEnabled !== DEFAULT_READY_FOR_REVIEW_NOTIFICATIONS_ENABLED
	) {
		payload.readyForReviewNotificationsEnabled = readyForReviewNotificationsEnabled;
	}
	if (
		hasOwnKey(existing, "notificationSoundEnabled") ||
		notificationSoundEnabled !== DEFAULT_NOTIFICATION_SOUND_ENABLED
	) {
		payload.notificationSoundEnabled = notificationSoundEnabled;
	}
	if (
		hasOwnKey(existing, "autoContinueOnConnectionDropEnabled") ||
		autoContinueOnConnectionDropEnabled !== DEFAULT_AUTO_CONTINUE_ON_CONNECTION_DROP_ENABLED
	) {
		payload.autoContinueOnConnectionDropEnabled = autoContinueOnConnectionDropEnabled;
	}
	if (
		hasOwnKey(existing, "codexModelCapacityErrorAutoContinuationEnabled") ||
		codexModelCapacityErrorAutoContinuationEnabled !== DEFAULT_CODEX_MODEL_CAPACITY_ERROR_AUTO_CONTINUATION_ENABLED
	) {
		payload.codexModelCapacityErrorAutoContinuationEnabled = codexModelCapacityErrorAutoContinuationEnabled;
	}
	if (
		hasOwnKey(existing, "programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled") ||
		programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled !==
			DEFAULT_PROGRAMMATIC_DELIVERY_MAY_AUTO_STASH_ABSENT_HUMAN_INPUT_BOX_ENABLED
	) {
		payload.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled =
			programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled;
	}
	if (
		hasOwnKey(existing, "postDeployVerificationForceCompleteEnabled") ||
		postDeployVerificationForceCompleteEnabled !== DEFAULT_POST_DEPLOY_VERIFICATION_FORCE_COMPLETE_ENABLED
	) {
		payload.postDeployVerificationForceCompleteEnabled = postDeployVerificationForceCompleteEnabled;
	}
	if (hasOwnKey(existing, "commitPromptTemplate") || commitPromptTemplate !== DEFAULT_COMMIT_PROMPT_TEMPLATE) {
		payload.commitPromptTemplate = commitPromptTemplate;
	}
	if (hasOwnKey(existing, "openPrPromptTemplate") || openPrPromptTemplate !== DEFAULT_OPEN_PR_PROMPT_TEMPLATE) {
		payload.openPrPromptTemplate = openPrPromptTemplate;
	}
	// 与上面那些标量字段刻意不同：调用方**没传**这一组时保留磁盘上已有的那份，而不是回落成「一条都没有」。
	// 这些偏好没有「默认值」可回落——回落等于把用户攒下的选择删干净，而漏传恰恰是最容易发生的调用错误。
	const userInterfacePreferencesSharedAcrossBrowserOrigins =
		config.userInterfacePreferencesSharedAcrossBrowserOrigins ??
		normalizeUserInterfacePreferencesSharedAcrossBrowserOrigins(
			existing?.userInterfacePreferencesSharedAcrossBrowserOrigins,
		);
	if (!hasNoUserInterfacePreferenceSharedAcrossBrowserOriginsSet(userInterfacePreferencesSharedAcrossBrowserOrigins)) {
		payload.userInterfacePreferencesSharedAcrossBrowserOrigins = userInterfacePreferencesSharedAcrossBrowserOrigins;
	}

	await lockedFileSystem.writeJsonFileAtomic(configPath, payload, {
		lock: null,
	});
}

async function writeRuntimeProjectConfigFile(
	configPath: string | null,
	config: { shortcuts: RuntimeProjectShortcut[] },
): Promise<void> {
	const normalizedShortcuts = normalizeShortcuts(config.shortcuts);
	if (!configPath) {
		if (normalizedShortcuts.length > 0) {
			throw new Error("Cannot save project shortcuts without a selected project.");
		}
		return;
	}
	if (normalizedShortcuts.length === 0) {
		await rm(configPath, { force: true });
		try {
			await rm(dirname(configPath));
		} catch {
			// Ignore missing or non-empty project config directories.
		}
		return;
	}
	await lockedFileSystem.writeJsonFileAtomic(
		configPath,
		{
			shortcuts: normalizedShortcuts,
		} satisfies RuntimeProjectConfigFileShape,
		{
			lock: null,
		},
	);
}

interface RuntimeConfigFiles {
	globalConfigPath: string;
	projectConfigPath: string | null;
	globalConfig: RuntimeGlobalConfigFileShape | null;
	projectConfig: RuntimeProjectConfigFileShape | null;
}

async function readRuntimeConfigFiles(cwd: string | null): Promise<RuntimeConfigFiles> {
	const { globalConfigPath, projectConfigPath } = resolveRuntimeConfigPaths(cwd);
	return {
		globalConfigPath,
		projectConfigPath,
		globalConfig: await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(globalConfigPath, "global"),
		projectConfig: projectConfigPath
			? await readRuntimeConfigFile<RuntimeProjectConfigFileShape>(projectConfigPath, "project")
			: null,
	};
}

async function loadRuntimeConfigLocked(cwd: string | null): Promise<RuntimeConfigState> {
	const configFiles = await readRuntimeConfigFiles(cwd);
	if (configFiles.globalConfig === null) {
		const autoSelectedAgentId = pickBestInstalledAgentId();
		if (autoSelectedAgentId) {
			await writeRuntimeGlobalConfigFile(configFiles.globalConfigPath, {
				selectedAgentId: autoSelectedAgentId,
			});
			configFiles.globalConfig = {
				selectedAgentId: autoSelectedAgentId,
			};
		}
	}
	return toRuntimeConfigState(configFiles);
}

function createRuntimeConfigStateFromValues(input: {
	globalConfigPath: string;
	projectConfigPath: string | null;
	selectedAgentId: RuntimeAgentId;
	selectedShortcutLabel: string | null;
	agentAutonomousModeEnabled: boolean;
	agentSessionPtyHostEnablementPreference?: RuntimeAgentSessionPtyHostEnablementPreference;
	agentSessionUserTurnIdleProcessRetentionDurationMinutes?: number;
	agentWorkspaceTrustPolicy?: RuntimeAgentWorkspaceTrustPolicy;
	antigravityAutoCompactOverride?: string | null;
	antigravityAutoCompactOverrideExplicitlyConfigured?: boolean;
	codexModelContextWindow?: number | null;
	codexModelContextWindowExplicitlyConfigured?: boolean;
	codexAutoCompactTokenLimit?: number | null;
	codexAutoCompactTokenLimitExplicitlyConfigured?: boolean;
	claudeAutoCompactWindow?: number | null;
	claudeAutoCompactWindowExplicitlyConfigured?: boolean;
	idleContextCompaction?: RuntimeIdleContextCompactionConfig;
	newTaskStartInPlanModeByDefault: boolean;
	ompAgentSessionTransportForNewTasks: RuntimeAgentSessionTransport;
	readyForReviewNotificationsEnabled: boolean;
	notificationSoundEnabled: boolean;
	autoContinueOnConnectionDropEnabled: boolean;
	codexModelCapacityErrorAutoContinuationEnabled?: boolean;
	programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled: boolean;
	postDeployVerificationForceCompleteEnabled: boolean;
	shortcuts: RuntimeProjectShortcut[];
	commitPromptTemplate: string;
	openPrPromptTemplate: string;
	userInterfacePreferencesSharedAcrossBrowserOrigins: RuntimeUserInterfacePreferencesSharedAcrossBrowserOrigins;
}): RuntimeConfigState {
	return {
		agentSessionUserTurnIdleProcessRetentionDurationMinutes:
			resolveAgentSessionUserTurnIdleProcessRetentionDurationMinutes(
				input.agentSessionUserTurnIdleProcessRetentionDurationMinutes,
			),
		agentSessionPtyHostEnablementPreference: input.agentSessionPtyHostEnablementPreference,
		agentWorkspaceTrustPolicy: normalizeAgentWorkspaceTrustPolicy(input.agentWorkspaceTrustPolicy),
		antigravityAutoCompactOverride:
			input.antigravityAutoCompactOverride === undefined
				? DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE
				: parseAntigravityAutoCompactOverride(input.antigravityAutoCompactOverride),
		antigravityAutoCompactOverrideExplicitlyConfigured: Boolean(
			input.antigravityAutoCompactOverrideExplicitlyConfigured,
		),
		codexModelContextWindow:
			input.codexModelContextWindow === undefined
				? DEFAULT_CODEX_MODEL_CONTEXT_WINDOW
				: parseCodexModelContextWindow(input.codexModelContextWindow),
		codexModelContextWindowExplicitlyConfigured: Boolean(input.codexModelContextWindowExplicitlyConfigured),
		codexAutoCompactTokenLimit:
			input.codexAutoCompactTokenLimit === undefined
				? DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT
				: parseCodexAutoCompactTokenLimit(input.codexAutoCompactTokenLimit),
		codexAutoCompactTokenLimitExplicitlyConfigured: Boolean(input.codexAutoCompactTokenLimitExplicitlyConfigured),
		claudeAutoCompactWindow:
			input.claudeAutoCompactWindow === undefined
				? DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW
				: parseClaudeAutoCompactWindow(input.claudeAutoCompactWindow),
		claudeAutoCompactWindowExplicitlyConfigured: Boolean(input.claudeAutoCompactWindowExplicitlyConfigured),
		idleContextCompaction: normalizeIdleContextCompactionConfig(input.idleContextCompaction),
		globalConfigPath: input.globalConfigPath,
		projectConfigPath: input.projectConfigPath,
		selectedAgentId: normalizeAgentId(input.selectedAgentId),
		selectedShortcutLabel: normalizeShortcutLabel(input.selectedShortcutLabel),
		agentAutonomousModeEnabled: normalizeBoolean(
			input.agentAutonomousModeEnabled,
			DEFAULT_AGENT_AUTONOMOUS_MODE_ENABLED,
		),
		newTaskStartInPlanModeByDefault: normalizeBoolean(
			input.newTaskStartInPlanModeByDefault,
			DEFAULT_NEW_TASK_START_IN_PLAN_MODE_BY_DEFAULT,
		),
		ompAgentSessionTransportForNewTasks: normalizeAgentSessionTransport(
			input.ompAgentSessionTransportForNewTasks,
			DEFAULT_OMP_AGENT_SESSION_TRANSPORT_FOR_NEW_TASKS,
		),
		readyForReviewNotificationsEnabled: normalizeBoolean(
			input.readyForReviewNotificationsEnabled,
			DEFAULT_READY_FOR_REVIEW_NOTIFICATIONS_ENABLED,
		),
		notificationSoundEnabled: normalizeBoolean(input.notificationSoundEnabled, DEFAULT_NOTIFICATION_SOUND_ENABLED),
		autoContinueOnConnectionDropEnabled: normalizeBoolean(
			input.autoContinueOnConnectionDropEnabled,
			DEFAULT_AUTO_CONTINUE_ON_CONNECTION_DROP_ENABLED,
		),
		codexModelCapacityErrorAutoContinuationEnabled: normalizeBoolean(
			input.codexModelCapacityErrorAutoContinuationEnabled,
			DEFAULT_CODEX_MODEL_CAPACITY_ERROR_AUTO_CONTINUATION_ENABLED,
		),
		programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled: normalizeBoolean(
			input.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled,
			DEFAULT_PROGRAMMATIC_DELIVERY_MAY_AUTO_STASH_ABSENT_HUMAN_INPUT_BOX_ENABLED,
		),
		postDeployVerificationForceCompleteEnabled: normalizeBoolean(
			input.postDeployVerificationForceCompleteEnabled,
			DEFAULT_POST_DEPLOY_VERIFICATION_FORCE_COMPLETE_ENABLED,
		),
		shortcuts: normalizeShortcuts(input.shortcuts),
		commitPromptTemplate: normalizePromptTemplate(input.commitPromptTemplate, DEFAULT_COMMIT_PROMPT_TEMPLATE),
		openPrPromptTemplate: normalizePromptTemplate(input.openPrPromptTemplate, DEFAULT_OPEN_PR_PROMPT_TEMPLATE),
		commitPromptTemplateDefault: DEFAULT_COMMIT_PROMPT_TEMPLATE,
		openPrPromptTemplateDefault: DEFAULT_OPEN_PR_PROMPT_TEMPLATE,
		userInterfacePreferencesSharedAcrossBrowserOrigins: normalizeUserInterfacePreferencesSharedAcrossBrowserOrigins(
			input.userInterfacePreferencesSharedAcrossBrowserOrigins,
		),
	};
}

export function toGlobalRuntimeConfigState(current: RuntimeConfigState): RuntimeConfigState {
	return createRuntimeConfigStateFromValues({
		globalConfigPath: current.globalConfigPath,
		projectConfigPath: null,
		selectedAgentId: current.selectedAgentId,
		selectedShortcutLabel: current.selectedShortcutLabel,
		agentAutonomousModeEnabled: current.agentAutonomousModeEnabled,
		agentSessionUserTurnIdleProcessRetentionDurationMinutes:
			current.agentSessionUserTurnIdleProcessRetentionDurationMinutes,
		agentSessionPtyHostEnablementPreference: current.agentSessionPtyHostEnablementPreference,
		agentWorkspaceTrustPolicy: current.agentWorkspaceTrustPolicy,
		antigravityAutoCompactOverride: current.antigravityAutoCompactOverride,
		antigravityAutoCompactOverrideExplicitlyConfigured: current.antigravityAutoCompactOverrideExplicitlyConfigured,
		codexModelContextWindow: current.codexModelContextWindow,
		codexModelContextWindowExplicitlyConfigured: current.codexModelContextWindowExplicitlyConfigured,
		codexAutoCompactTokenLimit: current.codexAutoCompactTokenLimit,
		codexAutoCompactTokenLimitExplicitlyConfigured: current.codexAutoCompactTokenLimitExplicitlyConfigured,
		claudeAutoCompactWindow: current.claudeAutoCompactWindow,
		claudeAutoCompactWindowExplicitlyConfigured: current.claudeAutoCompactWindowExplicitlyConfigured,
		idleContextCompaction: current.idleContextCompaction,
		newTaskStartInPlanModeByDefault: current.newTaskStartInPlanModeByDefault,
		ompAgentSessionTransportForNewTasks: current.ompAgentSessionTransportForNewTasks,
		readyForReviewNotificationsEnabled: current.readyForReviewNotificationsEnabled,
		notificationSoundEnabled: current.notificationSoundEnabled,
		autoContinueOnConnectionDropEnabled: current.autoContinueOnConnectionDropEnabled,
		codexModelCapacityErrorAutoContinuationEnabled: current.codexModelCapacityErrorAutoContinuationEnabled,
		programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled:
			current.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled,
		postDeployVerificationForceCompleteEnabled: current.postDeployVerificationForceCompleteEnabled,
		shortcuts: [],
		commitPromptTemplate: current.commitPromptTemplate,
		openPrPromptTemplate: current.openPrPromptTemplate,
		userInterfacePreferencesSharedAcrossBrowserOrigins: current.userInterfacePreferencesSharedAcrossBrowserOrigins,
	});
}

export async function loadRuntimeConfig(cwd: string): Promise<RuntimeConfigState> {
	const configFiles = await readRuntimeConfigFiles(cwd);
	if (configFiles.globalConfig !== null) {
		return toRuntimeConfigState(configFiles);
	}
	return await lockedFileSystem.withLocks(
		getRuntimeConfigLockRequests(cwd),
		async () => await loadRuntimeConfigLocked(cwd),
	);
}

export async function loadGlobalRuntimeConfig(): Promise<RuntimeConfigState> {
	const configFiles = await readRuntimeConfigFiles(null);
	if (configFiles.globalConfig !== null) {
		return toRuntimeConfigState(configFiles);
	}
	return await lockedFileSystem.withLocks(
		getRuntimeConfigLockRequests(null),
		async () => await loadRuntimeConfigLocked(null),
	);
}

export async function saveRuntimeConfig(
	cwd: string,
	config: {
		selectedAgentId: RuntimeAgentId;
		selectedShortcutLabel: string | null;
		agentAutonomousModeEnabled: boolean;
		agentSessionPtyHostEnablementPreference?: RuntimeAgentSessionPtyHostEnablementPreference;
		agentSessionUserTurnIdleProcessRetentionDurationMinutes?: number;
		agentWorkspaceTrustPolicy?: RuntimeAgentWorkspaceTrustPolicy;
		antigravityAutoCompactOverride?: string | null;
		antigravityAutoCompactOverrideExplicitlyConfigured?: boolean;
		codexModelContextWindow?: number | null;
		codexModelContextWindowExplicitlyConfigured?: boolean;
		codexAutoCompactTokenLimit?: number | null;
		codexAutoCompactTokenLimitExplicitlyConfigured?: boolean;
		claudeAutoCompactWindow?: number | null;
		claudeAutoCompactWindowExplicitlyConfigured?: boolean;
		idleContextCompaction?: RuntimeIdleContextCompactionConfig;
		newTaskStartInPlanModeByDefault: boolean;
		ompAgentSessionTransportForNewTasks: RuntimeAgentSessionTransport;
		readyForReviewNotificationsEnabled: boolean;
		notificationSoundEnabled: boolean;
		autoContinueOnConnectionDropEnabled: boolean;
		codexModelCapacityErrorAutoContinuationEnabled?: boolean;
		programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled: boolean;
		postDeployVerificationForceCompleteEnabled: boolean;
		shortcuts: RuntimeProjectShortcut[];
		commitPromptTemplate: string;
		openPrPromptTemplate: string;
		/** 省略时沿用磁盘上已有的那份——返回的 state 必须与实际落盘内容一致，不能报「一条都没有」。 */
		userInterfacePreferencesSharedAcrossBrowserOrigins?: RuntimeUserInterfacePreferencesSharedAcrossBrowserOrigins;
	},
): Promise<RuntimeConfigState> {
	const { globalConfigPath, projectConfigPath } = resolveRuntimeConfigPaths(cwd);
	return await lockedFileSystem.withLocks(getRuntimeConfigLockRequests(cwd), async () => {
		const existingGlobalConfig = await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(globalConfigPath);
		const agentSessionUserTurnIdleProcessRetentionDurationMinutes =
			resolveAgentSessionUserTurnIdleProcessRetentionDurationMinutes(
				config.agentSessionUserTurnIdleProcessRetentionDurationMinutes ??
					existingGlobalConfig?.agentSessionUserTurnIdleProcessRetentionDurationMinutes,
			);
		const agentSessionPtyHostEnablementPreference =
			config.agentSessionPtyHostEnablementPreference ??
			existingGlobalConfig?.agentSessionPtyHostEnablementPreference;
		const agentWorkspaceTrustPolicy = normalizeAgentWorkspaceTrustPolicy(
			config.agentWorkspaceTrustPolicy ?? existingGlobalConfig?.agentWorkspaceTrustPolicy,
		);
		const idleContextCompaction = normalizeIdleContextCompactionConfig(
			config.idleContextCompaction ?? existingGlobalConfig?.idleContextCompaction,
		);
		// 若调用方将未显式配置的 loadRuntimeConfig() 快照原样回传（value 仍为默认且 explicitlyConfigured=false），
		// 不得顺手把默认值固化到磁盘并压制宿主环境变量或宿主配置文件；若调用方改了值或显式传入，则正常落盘。
		const callerExplicitlySuppliedAntigravityAutoCompactOverride =
			config.antigravityAutoCompactOverride !== undefined &&
			!(
				config.antigravityAutoCompactOverrideExplicitlyConfigured === false &&
				config.antigravityAutoCompactOverride === DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE
			);
		const antigravityAutoCompactOverrideExplicitlyConfigured =
			callerExplicitlySuppliedAntigravityAutoCompactOverride ||
			hasOwnKey(existingGlobalConfig, "antigravityAutoCompactOverride");
		const antigravityAutoCompactOverrideToPersist = callerExplicitlySuppliedAntigravityAutoCompactOverride
			? parseAntigravityAutoCompactOverride(config.antigravityAutoCompactOverride)
			: hasOwnKey(existingGlobalConfig, "antigravityAutoCompactOverride")
				? parseAntigravityAutoCompactOverride(existingGlobalConfig?.antigravityAutoCompactOverride)
				: undefined;
		const callerExplicitlySuppliedCodexModelContextWindow =
			config.codexModelContextWindow !== undefined &&
			!(
				config.codexModelContextWindowExplicitlyConfigured === false &&
				config.codexModelContextWindow === DEFAULT_CODEX_MODEL_CONTEXT_WINDOW
			);
		const codexModelContextWindowExplicitlyConfigured =
			callerExplicitlySuppliedCodexModelContextWindow || hasOwnKey(existingGlobalConfig, "codexModelContextWindow");
		const codexModelContextWindowToPersist = callerExplicitlySuppliedCodexModelContextWindow
			? parseCodexModelContextWindow(config.codexModelContextWindow)
			: hasOwnKey(existingGlobalConfig, "codexModelContextWindow")
				? parseCodexModelContextWindow(existingGlobalConfig?.codexModelContextWindow)
				: undefined;
		const callerExplicitlySuppliedCodexAutoCompactTokenLimit =
			config.codexAutoCompactTokenLimit !== undefined &&
			!(
				config.codexAutoCompactTokenLimitExplicitlyConfigured === false &&
				config.codexAutoCompactTokenLimit === DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT
			);
		const codexAutoCompactTokenLimitExplicitlyConfigured =
			callerExplicitlySuppliedCodexAutoCompactTokenLimit ||
			hasOwnKey(existingGlobalConfig, "codexAutoCompactTokenLimit");
		const codexAutoCompactTokenLimitToPersist = callerExplicitlySuppliedCodexAutoCompactTokenLimit
			? parseCodexAutoCompactTokenLimit(config.codexAutoCompactTokenLimit)
			: hasOwnKey(existingGlobalConfig, "codexAutoCompactTokenLimit")
				? parseCodexAutoCompactTokenLimit(existingGlobalConfig?.codexAutoCompactTokenLimit)
				: undefined;
		assertValidExplicitCodexContextWindowAndAutoCompactLimit({
			modelContextWindow: codexModelContextWindowToPersist ?? null,
			modelContextWindowExplicitlyConfigured: codexModelContextWindowExplicitlyConfigured,
			autoCompactTokenLimit: codexAutoCompactTokenLimitToPersist ?? null,
			autoCompactTokenLimitExplicitlyConfigured: codexAutoCompactTokenLimitExplicitlyConfigured,
		});
		const callerExplicitlySuppliedClaudeAutoCompactWindow =
			config.claudeAutoCompactWindow !== undefined &&
			!(
				config.claudeAutoCompactWindowExplicitlyConfigured === false &&
				config.claudeAutoCompactWindow === DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW
			);
		const claudeAutoCompactWindowExplicitlyConfigured =
			callerExplicitlySuppliedClaudeAutoCompactWindow || hasOwnKey(existingGlobalConfig, "claudeAutoCompactWindow");
		const claudeAutoCompactWindowToPersist = callerExplicitlySuppliedClaudeAutoCompactWindow
			? parseClaudeAutoCompactWindow(config.claudeAutoCompactWindow)
			: hasOwnKey(existingGlobalConfig, "claudeAutoCompactWindow")
				? parseClaudeAutoCompactWindow(existingGlobalConfig?.claudeAutoCompactWindow)
				: undefined;
		const userInterfacePreferencesSharedAcrossBrowserOrigins =
			config.userInterfacePreferencesSharedAcrossBrowserOrigins ??
			normalizeUserInterfacePreferencesSharedAcrossBrowserOrigins(
				(await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(globalConfigPath))
					?.userInterfacePreferencesSharedAcrossBrowserOrigins,
			);
		await writeRuntimeGlobalConfigFile(globalConfigPath, {
			selectedAgentId: config.selectedAgentId,
			selectedShortcutLabel: config.selectedShortcutLabel,
			agentAutonomousModeEnabled: config.agentAutonomousModeEnabled,
			agentSessionUserTurnIdleProcessRetentionDurationMinutes,
			agentSessionPtyHostEnablementPreference,
			agentWorkspaceTrustPolicy,
			antigravityAutoCompactOverride: antigravityAutoCompactOverrideToPersist,
			codexModelContextWindow: codexModelContextWindowToPersist,
			codexAutoCompactTokenLimit: codexAutoCompactTokenLimitToPersist,
			claudeAutoCompactWindow: claudeAutoCompactWindowToPersist,
			idleContextCompaction,
			newTaskStartInPlanModeByDefault: config.newTaskStartInPlanModeByDefault,
			ompAgentSessionTransportForNewTasks: config.ompAgentSessionTransportForNewTasks,
			readyForReviewNotificationsEnabled: config.readyForReviewNotificationsEnabled,
			notificationSoundEnabled: config.notificationSoundEnabled,
			autoContinueOnConnectionDropEnabled: config.autoContinueOnConnectionDropEnabled,
			codexModelCapacityErrorAutoContinuationEnabled: config.codexModelCapacityErrorAutoContinuationEnabled,
			programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled:
				config.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled,
			postDeployVerificationForceCompleteEnabled: config.postDeployVerificationForceCompleteEnabled,
			commitPromptTemplate: config.commitPromptTemplate,
			openPrPromptTemplate: config.openPrPromptTemplate,
			userInterfacePreferencesSharedAcrossBrowserOrigins,
		});
		await writeRuntimeProjectConfigFile(projectConfigPath, { shortcuts: config.shortcuts });
		return createRuntimeConfigStateFromValues({
			globalConfigPath,
			projectConfigPath,
			selectedAgentId: config.selectedAgentId,
			selectedShortcutLabel: config.selectedShortcutLabel,
			agentAutonomousModeEnabled: config.agentAutonomousModeEnabled,
			agentSessionUserTurnIdleProcessRetentionDurationMinutes,
			agentSessionPtyHostEnablementPreference,
			agentWorkspaceTrustPolicy,
			antigravityAutoCompactOverride: antigravityAutoCompactOverrideToPersist,
			antigravityAutoCompactOverrideExplicitlyConfigured,
			codexModelContextWindow: codexModelContextWindowToPersist,
			codexModelContextWindowExplicitlyConfigured,
			codexAutoCompactTokenLimit: codexAutoCompactTokenLimitToPersist,
			codexAutoCompactTokenLimitExplicitlyConfigured,
			claudeAutoCompactWindow: claudeAutoCompactWindowToPersist,
			claudeAutoCompactWindowExplicitlyConfigured,
			idleContextCompaction,
			newTaskStartInPlanModeByDefault: config.newTaskStartInPlanModeByDefault,
			ompAgentSessionTransportForNewTasks: config.ompAgentSessionTransportForNewTasks,
			readyForReviewNotificationsEnabled: config.readyForReviewNotificationsEnabled,
			notificationSoundEnabled: config.notificationSoundEnabled,
			autoContinueOnConnectionDropEnabled: config.autoContinueOnConnectionDropEnabled,
			codexModelCapacityErrorAutoContinuationEnabled: config.codexModelCapacityErrorAutoContinuationEnabled,
			programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled:
				config.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled,
			postDeployVerificationForceCompleteEnabled: config.postDeployVerificationForceCompleteEnabled,
			shortcuts: config.shortcuts,
			commitPromptTemplate: config.commitPromptTemplate,
			openPrPromptTemplate: config.openPrPromptTemplate,
			userInterfacePreferencesSharedAcrossBrowserOrigins,
		});
	});
}

export async function updateRuntimeConfig(cwd: string, updates: RuntimeConfigUpdateInput): Promise<RuntimeConfigState> {
	const { globalConfigPath, projectConfigPath } = resolveRuntimeConfigPaths(cwd);
	return await lockedFileSystem.withLocks(getRuntimeConfigLockRequests(cwd), async () => {
		const current = await loadRuntimeConfigLocked(cwd);
		if (projectConfigPath === null && normalizeShortcuts(updates.shortcuts).length > 0) {
			throw new Error("Cannot save project shortcuts without a selected project.");
		}
		const currentAntigravityAutoCompactOverride =
			current.antigravityAutoCompactOverride === undefined
				? DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE
				: current.antigravityAutoCompactOverride;
		const nextAntigravityAutoCompactOverride =
			updates.antigravityAutoCompactOverride === undefined
				? currentAntigravityAutoCompactOverride
				: parseAntigravityAutoCompactOverride(updates.antigravityAutoCompactOverride);
		const nextAntigravityAutoCompactOverrideExplicitlyConfigured =
			updates.antigravityAutoCompactOverride !== undefined ||
			Boolean(current.antigravityAutoCompactOverrideExplicitlyConfigured);
		const currentCodexModelContextWindow =
			current.codexModelContextWindow === undefined
				? DEFAULT_CODEX_MODEL_CONTEXT_WINDOW
				: current.codexModelContextWindow;
		const nextCodexModelContextWindow =
			updates.codexModelContextWindow === undefined
				? currentCodexModelContextWindow
				: parseCodexModelContextWindow(updates.codexModelContextWindow);
		const nextCodexModelContextWindowExplicitlyConfigured =
			updates.codexModelContextWindow !== undefined || Boolean(current.codexModelContextWindowExplicitlyConfigured);
		const currentCodexAutoCompactTokenLimit =
			current.codexAutoCompactTokenLimit === undefined
				? DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT
				: current.codexAutoCompactTokenLimit;
		const nextCodexAutoCompactTokenLimit =
			updates.codexAutoCompactTokenLimit === undefined
				? currentCodexAutoCompactTokenLimit
				: parseCodexAutoCompactTokenLimit(updates.codexAutoCompactTokenLimit);
		const nextCodexAutoCompactTokenLimitExplicitlyConfigured =
			updates.codexAutoCompactTokenLimit !== undefined ||
			Boolean(current.codexAutoCompactTokenLimitExplicitlyConfigured);
		assertValidExplicitCodexContextWindowAndAutoCompactLimit({
			modelContextWindow: nextCodexModelContextWindow,
			modelContextWindowExplicitlyConfigured: nextCodexModelContextWindowExplicitlyConfigured,
			autoCompactTokenLimit: nextCodexAutoCompactTokenLimit,
			autoCompactTokenLimitExplicitlyConfigured: nextCodexAutoCompactTokenLimitExplicitlyConfigured,
		});
		const currentClaudeAutoCompactWindow =
			current.claudeAutoCompactWindow === undefined
				? DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW
				: current.claudeAutoCompactWindow;
		const nextClaudeAutoCompactWindow =
			updates.claudeAutoCompactWindow === undefined
				? currentClaudeAutoCompactWindow
				: parseClaudeAutoCompactWindow(updates.claudeAutoCompactWindow);
		const nextClaudeAutoCompactWindowExplicitlyConfigured =
			updates.claudeAutoCompactWindow !== undefined || Boolean(current.claudeAutoCompactWindowExplicitlyConfigured);
		const nextConfig = {
			selectedAgentId: updates.selectedAgentId ?? current.selectedAgentId,
			selectedShortcutLabel:
				updates.selectedShortcutLabel === undefined ? current.selectedShortcutLabel : updates.selectedShortcutLabel,
			agentAutonomousModeEnabled: updates.agentAutonomousModeEnabled ?? current.agentAutonomousModeEnabled,
			agentSessionUserTurnIdleProcessRetentionDurationMinutes:
				resolveAgentSessionUserTurnIdleProcessRetentionDurationMinutes(
					updates.agentSessionUserTurnIdleProcessRetentionDurationMinutes ??
						current.agentSessionUserTurnIdleProcessRetentionDurationMinutes,
				),
			agentSessionPtyHostEnablementPreference:
				updates.agentSessionPtyHostEnablementPreference ?? current.agentSessionPtyHostEnablementPreference,
			agentWorkspaceTrustPolicy: normalizeAgentWorkspaceTrustPolicy(
				updates.agentWorkspaceTrustPolicy ?? current.agentWorkspaceTrustPolicy,
			),
			antigravityAutoCompactOverride: nextAntigravityAutoCompactOverride,
			antigravityAutoCompactOverrideExplicitlyConfigured: nextAntigravityAutoCompactOverrideExplicitlyConfigured,
			codexModelContextWindow: nextCodexModelContextWindow,
			codexModelContextWindowExplicitlyConfigured: nextCodexModelContextWindowExplicitlyConfigured,
			codexAutoCompactTokenLimit: nextCodexAutoCompactTokenLimit,
			codexAutoCompactTokenLimitExplicitlyConfigured: nextCodexAutoCompactTokenLimitExplicitlyConfigured,
			claudeAutoCompactWindow: nextClaudeAutoCompactWindow,
			claudeAutoCompactWindowExplicitlyConfigured: nextClaudeAutoCompactWindowExplicitlyConfigured,
			idleContextCompaction: normalizeIdleContextCompactionConfig(
				updates.idleContextCompaction ?? current.idleContextCompaction,
			),
			newTaskStartInPlanModeByDefault:
				updates.newTaskStartInPlanModeByDefault ?? current.newTaskStartInPlanModeByDefault,
			ompAgentSessionTransportForNewTasks:
				updates.ompAgentSessionTransportForNewTasks ?? current.ompAgentSessionTransportForNewTasks,
			readyForReviewNotificationsEnabled:
				updates.readyForReviewNotificationsEnabled ?? current.readyForReviewNotificationsEnabled,
			notificationSoundEnabled: updates.notificationSoundEnabled ?? current.notificationSoundEnabled,
			autoContinueOnConnectionDropEnabled:
				updates.autoContinueOnConnectionDropEnabled ?? current.autoContinueOnConnectionDropEnabled,
			codexModelCapacityErrorAutoContinuationEnabled:
				updates.codexModelCapacityErrorAutoContinuationEnabled ??
				current.codexModelCapacityErrorAutoContinuationEnabled,
			programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled:
				updates.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled ??
				current.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled,
			postDeployVerificationForceCompleteEnabled:
				updates.postDeployVerificationForceCompleteEnabled ?? current.postDeployVerificationForceCompleteEnabled,
			shortcuts: projectConfigPath ? (updates.shortcuts ?? current.shortcuts) : current.shortcuts,
			commitPromptTemplate: updates.commitPromptTemplate ?? current.commitPromptTemplate,
			openPrPromptTemplate: updates.openPrPromptTemplate ?? current.openPrPromptTemplate,
			userInterfacePreferencesSharedAcrossBrowserOrigins:
				mergeUserInterfacePreferencesSharedAcrossBrowserOriginsUpdate(
					current.userInterfacePreferencesSharedAcrossBrowserOrigins,
					updates.userInterfacePreferencesSharedAcrossBrowserOrigins,
					updates.userInterfacePreferenceDictionaryEntriesMigratedFromBrowserLocalStorage,
				),
		};

		const hasChanges =
			nextConfig.selectedAgentId !== current.selectedAgentId ||
			nextConfig.selectedShortcutLabel !== current.selectedShortcutLabel ||
			nextConfig.agentAutonomousModeEnabled !== current.agentAutonomousModeEnabled ||
			nextConfig.agentSessionUserTurnIdleProcessRetentionDurationMinutes !==
				current.agentSessionUserTurnIdleProcessRetentionDurationMinutes ||
			nextConfig.agentSessionPtyHostEnablementPreference !== current.agentSessionPtyHostEnablementPreference ||
			nextConfig.agentWorkspaceTrustPolicy !==
				normalizeAgentWorkspaceTrustPolicy(current.agentWorkspaceTrustPolicy) ||
			nextConfig.antigravityAutoCompactOverride !== currentAntigravityAutoCompactOverride ||
			nextConfig.antigravityAutoCompactOverrideExplicitlyConfigured !==
				Boolean(current.antigravityAutoCompactOverrideExplicitlyConfigured) ||
			nextConfig.codexModelContextWindow !== currentCodexModelContextWindow ||
			nextConfig.codexModelContextWindowExplicitlyConfigured !==
				Boolean(current.codexModelContextWindowExplicitlyConfigured) ||
			nextConfig.codexAutoCompactTokenLimit !== currentCodexAutoCompactTokenLimit ||
			nextConfig.codexAutoCompactTokenLimitExplicitlyConfigured !==
				Boolean(current.codexAutoCompactTokenLimitExplicitlyConfigured) ||
			nextConfig.claudeAutoCompactWindow !== currentClaudeAutoCompactWindow ||
			nextConfig.claudeAutoCompactWindowExplicitlyConfigured !==
				Boolean(current.claudeAutoCompactWindowExplicitlyConfigured) ||
			!areIdleContextCompactionConfigsEqual(nextConfig.idleContextCompaction, current.idleContextCompaction) ||
			nextConfig.newTaskStartInPlanModeByDefault !== current.newTaskStartInPlanModeByDefault ||
			nextConfig.ompAgentSessionTransportForNewTasks !== current.ompAgentSessionTransportForNewTasks ||
			nextConfig.readyForReviewNotificationsEnabled !== current.readyForReviewNotificationsEnabled ||
			nextConfig.notificationSoundEnabled !== current.notificationSoundEnabled ||
			nextConfig.autoContinueOnConnectionDropEnabled !== current.autoContinueOnConnectionDropEnabled ||
			nextConfig.codexModelCapacityErrorAutoContinuationEnabled !==
				current.codexModelCapacityErrorAutoContinuationEnabled ||
			nextConfig.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled !==
				current.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled ||
			nextConfig.postDeployVerificationForceCompleteEnabled !== current.postDeployVerificationForceCompleteEnabled ||
			nextConfig.commitPromptTemplate !== current.commitPromptTemplate ||
			nextConfig.openPrPromptTemplate !== current.openPrPromptTemplate ||
			!areRuntimeProjectShortcutsEqual(nextConfig.shortcuts, current.shortcuts) ||
			!areUserInterfacePreferencesSharedAcrossBrowserOriginsEqual(
				nextConfig.userInterfacePreferencesSharedAcrossBrowserOrigins,
				current.userInterfacePreferencesSharedAcrossBrowserOrigins,
			);

		if (!hasChanges) {
			return current;
		}

		await writeRuntimeGlobalConfigFile(globalConfigPath, {
			selectedAgentId: nextConfig.selectedAgentId,
			selectedShortcutLabel: nextConfig.selectedShortcutLabel,
			agentAutonomousModeEnabled: nextConfig.agentAutonomousModeEnabled,
			agentSessionUserTurnIdleProcessRetentionDurationMinutes:
				nextConfig.agentSessionUserTurnIdleProcessRetentionDurationMinutes,
			agentSessionPtyHostEnablementPreference: nextConfig.agentSessionPtyHostEnablementPreference,
			agentWorkspaceTrustPolicy: nextConfig.agentWorkspaceTrustPolicy,
			antigravityAutoCompactOverride: nextConfig.antigravityAutoCompactOverrideExplicitlyConfigured
				? nextConfig.antigravityAutoCompactOverride
				: undefined,
			codexModelContextWindow: nextConfig.codexModelContextWindowExplicitlyConfigured
				? nextConfig.codexModelContextWindow
				: undefined,
			codexAutoCompactTokenLimit: nextConfig.codexAutoCompactTokenLimitExplicitlyConfigured
				? nextConfig.codexAutoCompactTokenLimit
				: undefined,
			claudeAutoCompactWindow: nextConfig.claudeAutoCompactWindowExplicitlyConfigured
				? nextConfig.claudeAutoCompactWindow
				: undefined,
			idleContextCompaction: nextConfig.idleContextCompaction,
			newTaskStartInPlanModeByDefault: nextConfig.newTaskStartInPlanModeByDefault,
			ompAgentSessionTransportForNewTasks: nextConfig.ompAgentSessionTransportForNewTasks,
			readyForReviewNotificationsEnabled: nextConfig.readyForReviewNotificationsEnabled,
			notificationSoundEnabled: nextConfig.notificationSoundEnabled,
			autoContinueOnConnectionDropEnabled: nextConfig.autoContinueOnConnectionDropEnabled,
			codexModelCapacityErrorAutoContinuationEnabled: nextConfig.codexModelCapacityErrorAutoContinuationEnabled,
			programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled:
				nextConfig.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled,
			postDeployVerificationForceCompleteEnabled: nextConfig.postDeployVerificationForceCompleteEnabled,
			commitPromptTemplate: nextConfig.commitPromptTemplate,
			openPrPromptTemplate: nextConfig.openPrPromptTemplate,
			userInterfacePreferencesSharedAcrossBrowserOrigins:
				nextConfig.userInterfacePreferencesSharedAcrossBrowserOrigins,
		});
		await writeRuntimeProjectConfigFile(projectConfigPath, {
			shortcuts: nextConfig.shortcuts,
		});
		return createRuntimeConfigStateFromValues({
			globalConfigPath,
			projectConfigPath,
			selectedAgentId: nextConfig.selectedAgentId,
			selectedShortcutLabel: nextConfig.selectedShortcutLabel,
			agentAutonomousModeEnabled: nextConfig.agentAutonomousModeEnabled,
			agentSessionUserTurnIdleProcessRetentionDurationMinutes:
				nextConfig.agentSessionUserTurnIdleProcessRetentionDurationMinutes,
			agentSessionPtyHostEnablementPreference: nextConfig.agentSessionPtyHostEnablementPreference,
			agentWorkspaceTrustPolicy: nextConfig.agentWorkspaceTrustPolicy,
			antigravityAutoCompactOverride: nextConfig.antigravityAutoCompactOverride,
			antigravityAutoCompactOverrideExplicitlyConfigured:
				nextConfig.antigravityAutoCompactOverrideExplicitlyConfigured,
			codexModelContextWindow: nextConfig.codexModelContextWindow,
			codexModelContextWindowExplicitlyConfigured: nextConfig.codexModelContextWindowExplicitlyConfigured,
			codexAutoCompactTokenLimit: nextConfig.codexAutoCompactTokenLimit,
			codexAutoCompactTokenLimitExplicitlyConfigured: nextConfig.codexAutoCompactTokenLimitExplicitlyConfigured,
			claudeAutoCompactWindow: nextConfig.claudeAutoCompactWindow,
			claudeAutoCompactWindowExplicitlyConfigured: nextConfig.claudeAutoCompactWindowExplicitlyConfigured,
			idleContextCompaction: nextConfig.idleContextCompaction,
			newTaskStartInPlanModeByDefault: nextConfig.newTaskStartInPlanModeByDefault,
			ompAgentSessionTransportForNewTasks: nextConfig.ompAgentSessionTransportForNewTasks,
			readyForReviewNotificationsEnabled: nextConfig.readyForReviewNotificationsEnabled,
			notificationSoundEnabled: nextConfig.notificationSoundEnabled,
			autoContinueOnConnectionDropEnabled: nextConfig.autoContinueOnConnectionDropEnabled,
			codexModelCapacityErrorAutoContinuationEnabled: nextConfig.codexModelCapacityErrorAutoContinuationEnabled,
			programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled:
				nextConfig.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled,
			postDeployVerificationForceCompleteEnabled: nextConfig.postDeployVerificationForceCompleteEnabled,
			shortcuts: nextConfig.shortcuts,
			commitPromptTemplate: nextConfig.commitPromptTemplate,
			openPrPromptTemplate: nextConfig.openPrPromptTemplate,
			userInterfacePreferencesSharedAcrossBrowserOrigins:
				nextConfig.userInterfacePreferencesSharedAcrossBrowserOrigins,
		});
	});
}

/**
 * 全局作用域（未选定项目）的 config 更新。
 *
 * `callerHeldConfigSnapshot` 只用于取项目侧的信息（`projectConfigPath` / `shortcuts`——它们不在全局
 * config.json 里）。**全局字段一律在锁内从磁盘重读**，不信任调用方那份快照：
 * 其他并发请求、外部进程或手动编辑都可能已在磁盘上更新全局字段，直接拿调用方快照当底稿就会把较新的
 * 写入原样 revert 回去。界面偏好由**每个浏览器标签页**发起写入，撞上并发窗口的概率远高于设置对话框
 * 里的那些字段，所以这里必须以锁内磁盘为准。
 */
export async function updateGlobalRuntimeConfig(
	callerHeldConfigSnapshot: RuntimeConfigState,
	updates: RuntimeConfigUpdateInput,
): Promise<RuntimeConfigState> {
	const globalConfigPath = getRuntimeGlobalConfigPath();
	return await lockedFileSystem.withLocks(
		[
			{
				path: globalConfigPath,
				type: "file",
			},
		],
		async () => {
			const globalConfigOnDisk = await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(globalConfigPath);
			// 磁盘上还没有全局 config.json 时不存在「更新的事实」可采信，此时必须沿用调用方快照：
			// 首次写入前 selectedAgentId 带的是 loadRuntimeConfig 做过的装机探测结果，而从空文件重建会
			// 把它规范化成 DEFAULT_AGENT_ID，等于把探测结果丢掉。
			const current: RuntimeConfigState =
				globalConfigOnDisk === null
					? callerHeldConfigSnapshot
					: toRuntimeConfigState({
							globalConfigPath,
							projectConfigPath: callerHeldConfigSnapshot.projectConfigPath,
							globalConfig: globalConfigOnDisk,
							projectConfig: { shortcuts: callerHeldConfigSnapshot.shortcuts },
						});
			const currentAntigravityAutoCompactOverride =
				current.antigravityAutoCompactOverride === undefined
					? DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE
					: current.antigravityAutoCompactOverride;
			const nextAntigravityAutoCompactOverride =
				updates.antigravityAutoCompactOverride === undefined
					? currentAntigravityAutoCompactOverride
					: parseAntigravityAutoCompactOverride(updates.antigravityAutoCompactOverride);
			const nextAntigravityAutoCompactOverrideExplicitlyConfigured =
				updates.antigravityAutoCompactOverride !== undefined ||
				Boolean(current.antigravityAutoCompactOverrideExplicitlyConfigured);
			const currentCodexModelContextWindow =
				current.codexModelContextWindow === undefined
					? DEFAULT_CODEX_MODEL_CONTEXT_WINDOW
					: current.codexModelContextWindow;
			const nextCodexModelContextWindow =
				updates.codexModelContextWindow === undefined
					? currentCodexModelContextWindow
					: parseCodexModelContextWindow(updates.codexModelContextWindow);
			const nextCodexModelContextWindowExplicitlyConfigured =
				updates.codexModelContextWindow !== undefined ||
				Boolean(current.codexModelContextWindowExplicitlyConfigured);
			const currentCodexAutoCompactTokenLimit =
				current.codexAutoCompactTokenLimit === undefined
					? DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT
					: current.codexAutoCompactTokenLimit;
			const nextCodexAutoCompactTokenLimit =
				updates.codexAutoCompactTokenLimit === undefined
					? currentCodexAutoCompactTokenLimit
					: parseCodexAutoCompactTokenLimit(updates.codexAutoCompactTokenLimit);
			const nextCodexAutoCompactTokenLimitExplicitlyConfigured =
				updates.codexAutoCompactTokenLimit !== undefined ||
				Boolean(current.codexAutoCompactTokenLimitExplicitlyConfigured);
			assertValidExplicitCodexContextWindowAndAutoCompactLimit({
				modelContextWindow: nextCodexModelContextWindow,
				modelContextWindowExplicitlyConfigured: nextCodexModelContextWindowExplicitlyConfigured,
				autoCompactTokenLimit: nextCodexAutoCompactTokenLimit,
				autoCompactTokenLimitExplicitlyConfigured: nextCodexAutoCompactTokenLimitExplicitlyConfigured,
			});
			const currentClaudeAutoCompactWindow =
				current.claudeAutoCompactWindow === undefined
					? DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW
					: current.claudeAutoCompactWindow;
			const nextClaudeAutoCompactWindow =
				updates.claudeAutoCompactWindow === undefined
					? currentClaudeAutoCompactWindow
					: parseClaudeAutoCompactWindow(updates.claudeAutoCompactWindow);
			const nextClaudeAutoCompactWindowExplicitlyConfigured =
				updates.claudeAutoCompactWindow !== undefined ||
				Boolean(current.claudeAutoCompactWindowExplicitlyConfigured);
			const nextConfig = {
				selectedAgentId: updates.selectedAgentId ?? current.selectedAgentId,
				selectedShortcutLabel:
					updates.selectedShortcutLabel === undefined
						? current.selectedShortcutLabel
						: updates.selectedShortcutLabel,
				agentAutonomousModeEnabled: updates.agentAutonomousModeEnabled ?? current.agentAutonomousModeEnabled,
				agentSessionUserTurnIdleProcessRetentionDurationMinutes:
					resolveAgentSessionUserTurnIdleProcessRetentionDurationMinutes(
						updates.agentSessionUserTurnIdleProcessRetentionDurationMinutes ??
							current.agentSessionUserTurnIdleProcessRetentionDurationMinutes,
					),
				agentSessionPtyHostEnablementPreference:
					updates.agentSessionPtyHostEnablementPreference ?? current.agentSessionPtyHostEnablementPreference,
				agentWorkspaceTrustPolicy: normalizeAgentWorkspaceTrustPolicy(
					updates.agentWorkspaceTrustPolicy ?? current.agentWorkspaceTrustPolicy,
				),
				antigravityAutoCompactOverride: nextAntigravityAutoCompactOverride,
				antigravityAutoCompactOverrideExplicitlyConfigured: nextAntigravityAutoCompactOverrideExplicitlyConfigured,
				codexModelContextWindow: nextCodexModelContextWindow,
				codexModelContextWindowExplicitlyConfigured: nextCodexModelContextWindowExplicitlyConfigured,
				codexAutoCompactTokenLimit: nextCodexAutoCompactTokenLimit,
				codexAutoCompactTokenLimitExplicitlyConfigured: nextCodexAutoCompactTokenLimitExplicitlyConfigured,
				claudeAutoCompactWindow: nextClaudeAutoCompactWindow,
				claudeAutoCompactWindowExplicitlyConfigured: nextClaudeAutoCompactWindowExplicitlyConfigured,
				idleContextCompaction: normalizeIdleContextCompactionConfig(
					updates.idleContextCompaction ?? current.idleContextCompaction,
				),
				newTaskStartInPlanModeByDefault:
					updates.newTaskStartInPlanModeByDefault ?? current.newTaskStartInPlanModeByDefault,
				ompAgentSessionTransportForNewTasks:
					updates.ompAgentSessionTransportForNewTasks ?? current.ompAgentSessionTransportForNewTasks,
				readyForReviewNotificationsEnabled:
					updates.readyForReviewNotificationsEnabled ?? current.readyForReviewNotificationsEnabled,
				notificationSoundEnabled: updates.notificationSoundEnabled ?? current.notificationSoundEnabled,
				autoContinueOnConnectionDropEnabled:
					updates.autoContinueOnConnectionDropEnabled ?? current.autoContinueOnConnectionDropEnabled,
				codexModelCapacityErrorAutoContinuationEnabled:
					updates.codexModelCapacityErrorAutoContinuationEnabled ??
					current.codexModelCapacityErrorAutoContinuationEnabled,
				programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled:
					updates.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled ??
					current.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled,
				postDeployVerificationForceCompleteEnabled:
					updates.postDeployVerificationForceCompleteEnabled ?? current.postDeployVerificationForceCompleteEnabled,
				shortcuts: current.shortcuts,
				commitPromptTemplate: updates.commitPromptTemplate ?? current.commitPromptTemplate,
				openPrPromptTemplate: updates.openPrPromptTemplate ?? current.openPrPromptTemplate,
				userInterfacePreferencesSharedAcrossBrowserOrigins:
					mergeUserInterfacePreferencesSharedAcrossBrowserOriginsUpdate(
						current.userInterfacePreferencesSharedAcrossBrowserOrigins,
						updates.userInterfacePreferencesSharedAcrossBrowserOrigins,
						updates.userInterfacePreferenceDictionaryEntriesMigratedFromBrowserLocalStorage,
					),
			};

			const hasChanges =
				nextConfig.selectedAgentId !== current.selectedAgentId ||
				nextConfig.selectedShortcutLabel !== current.selectedShortcutLabel ||
				nextConfig.agentAutonomousModeEnabled !== current.agentAutonomousModeEnabled ||
				nextConfig.agentSessionUserTurnIdleProcessRetentionDurationMinutes !==
					current.agentSessionUserTurnIdleProcessRetentionDurationMinutes ||
				nextConfig.agentSessionPtyHostEnablementPreference !== current.agentSessionPtyHostEnablementPreference ||
				nextConfig.agentWorkspaceTrustPolicy !==
					normalizeAgentWorkspaceTrustPolicy(current.agentWorkspaceTrustPolicy) ||
				nextConfig.antigravityAutoCompactOverride !== currentAntigravityAutoCompactOverride ||
				nextConfig.antigravityAutoCompactOverrideExplicitlyConfigured !==
					Boolean(current.antigravityAutoCompactOverrideExplicitlyConfigured) ||
				nextConfig.codexModelContextWindow !== currentCodexModelContextWindow ||
				nextConfig.codexModelContextWindowExplicitlyConfigured !==
					Boolean(current.codexModelContextWindowExplicitlyConfigured) ||
				nextConfig.codexAutoCompactTokenLimit !== currentCodexAutoCompactTokenLimit ||
				nextConfig.codexAutoCompactTokenLimitExplicitlyConfigured !==
					Boolean(current.codexAutoCompactTokenLimitExplicitlyConfigured) ||
				nextConfig.claudeAutoCompactWindow !== currentClaudeAutoCompactWindow ||
				nextConfig.claudeAutoCompactWindowExplicitlyConfigured !==
					Boolean(current.claudeAutoCompactWindowExplicitlyConfigured) ||
				!areIdleContextCompactionConfigsEqual(nextConfig.idleContextCompaction, current.idleContextCompaction) ||
				nextConfig.newTaskStartInPlanModeByDefault !== current.newTaskStartInPlanModeByDefault ||
				nextConfig.ompAgentSessionTransportForNewTasks !== current.ompAgentSessionTransportForNewTasks ||
				nextConfig.readyForReviewNotificationsEnabled !== current.readyForReviewNotificationsEnabled ||
				nextConfig.notificationSoundEnabled !== current.notificationSoundEnabled ||
				nextConfig.autoContinueOnConnectionDropEnabled !== current.autoContinueOnConnectionDropEnabled ||
				nextConfig.codexModelCapacityErrorAutoContinuationEnabled !==
					current.codexModelCapacityErrorAutoContinuationEnabled ||
				nextConfig.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled !==
					current.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled ||
				nextConfig.postDeployVerificationForceCompleteEnabled !==
					current.postDeployVerificationForceCompleteEnabled ||
				nextConfig.commitPromptTemplate !== current.commitPromptTemplate ||
				nextConfig.openPrPromptTemplate !== current.openPrPromptTemplate ||
				!areUserInterfacePreferencesSharedAcrossBrowserOriginsEqual(
					nextConfig.userInterfacePreferencesSharedAcrossBrowserOrigins,
					current.userInterfacePreferencesSharedAcrossBrowserOrigins,
				);

			if (!hasChanges) {
				return current;
			}

			await writeRuntimeGlobalConfigFile(globalConfigPath, {
				selectedAgentId: nextConfig.selectedAgentId,
				selectedShortcutLabel: nextConfig.selectedShortcutLabel,
				agentAutonomousModeEnabled: nextConfig.agentAutonomousModeEnabled,
				agentSessionUserTurnIdleProcessRetentionDurationMinutes:
					nextConfig.agentSessionUserTurnIdleProcessRetentionDurationMinutes,
				agentSessionPtyHostEnablementPreference: nextConfig.agentSessionPtyHostEnablementPreference,
				agentWorkspaceTrustPolicy: nextConfig.agentWorkspaceTrustPolicy,
				antigravityAutoCompactOverride: nextConfig.antigravityAutoCompactOverrideExplicitlyConfigured
					? nextConfig.antigravityAutoCompactOverride
					: undefined,
				codexModelContextWindow: nextConfig.codexModelContextWindowExplicitlyConfigured
					? nextConfig.codexModelContextWindow
					: undefined,
				codexAutoCompactTokenLimit: nextConfig.codexAutoCompactTokenLimitExplicitlyConfigured
					? nextConfig.codexAutoCompactTokenLimit
					: undefined,
				claudeAutoCompactWindow: nextConfig.claudeAutoCompactWindowExplicitlyConfigured
					? nextConfig.claudeAutoCompactWindow
					: undefined,
				idleContextCompaction: nextConfig.idleContextCompaction,
				newTaskStartInPlanModeByDefault: nextConfig.newTaskStartInPlanModeByDefault,
				ompAgentSessionTransportForNewTasks: nextConfig.ompAgentSessionTransportForNewTasks,
				readyForReviewNotificationsEnabled: nextConfig.readyForReviewNotificationsEnabled,
				notificationSoundEnabled: nextConfig.notificationSoundEnabled,
				autoContinueOnConnectionDropEnabled: nextConfig.autoContinueOnConnectionDropEnabled,
				codexModelCapacityErrorAutoContinuationEnabled: nextConfig.codexModelCapacityErrorAutoContinuationEnabled,
				programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled:
					nextConfig.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled,
				postDeployVerificationForceCompleteEnabled: nextConfig.postDeployVerificationForceCompleteEnabled,
				commitPromptTemplate: nextConfig.commitPromptTemplate,
				openPrPromptTemplate: nextConfig.openPrPromptTemplate,
				userInterfacePreferencesSharedAcrossBrowserOrigins:
					nextConfig.userInterfacePreferencesSharedAcrossBrowserOrigins,
			});

			return createRuntimeConfigStateFromValues({
				globalConfigPath,
				projectConfigPath: current.projectConfigPath,
				selectedAgentId: nextConfig.selectedAgentId,
				selectedShortcutLabel: nextConfig.selectedShortcutLabel,
				agentAutonomousModeEnabled: nextConfig.agentAutonomousModeEnabled,
				agentSessionUserTurnIdleProcessRetentionDurationMinutes:
					nextConfig.agentSessionUserTurnIdleProcessRetentionDurationMinutes,
				agentSessionPtyHostEnablementPreference: nextConfig.agentSessionPtyHostEnablementPreference,
				agentWorkspaceTrustPolicy: nextConfig.agentWorkspaceTrustPolicy,
				antigravityAutoCompactOverride: nextConfig.antigravityAutoCompactOverride,
				antigravityAutoCompactOverrideExplicitlyConfigured:
					nextConfig.antigravityAutoCompactOverrideExplicitlyConfigured,
				codexModelContextWindow: nextConfig.codexModelContextWindow,
				codexModelContextWindowExplicitlyConfigured: nextConfig.codexModelContextWindowExplicitlyConfigured,
				codexAutoCompactTokenLimit: nextConfig.codexAutoCompactTokenLimit,
				codexAutoCompactTokenLimitExplicitlyConfigured: nextConfig.codexAutoCompactTokenLimitExplicitlyConfigured,
				claudeAutoCompactWindow: nextConfig.claudeAutoCompactWindow,
				claudeAutoCompactWindowExplicitlyConfigured: nextConfig.claudeAutoCompactWindowExplicitlyConfigured,
				idleContextCompaction: nextConfig.idleContextCompaction,
				newTaskStartInPlanModeByDefault: nextConfig.newTaskStartInPlanModeByDefault,
				ompAgentSessionTransportForNewTasks: nextConfig.ompAgentSessionTransportForNewTasks,
				readyForReviewNotificationsEnabled: nextConfig.readyForReviewNotificationsEnabled,
				notificationSoundEnabled: nextConfig.notificationSoundEnabled,
				autoContinueOnConnectionDropEnabled: nextConfig.autoContinueOnConnectionDropEnabled,
				codexModelCapacityErrorAutoContinuationEnabled: nextConfig.codexModelCapacityErrorAutoContinuationEnabled,
				programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled:
					nextConfig.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled,
				postDeployVerificationForceCompleteEnabled: nextConfig.postDeployVerificationForceCompleteEnabled,
				shortcuts: nextConfig.shortcuts,
				commitPromptTemplate: nextConfig.commitPromptTemplate,
				openPrPromptTemplate: nextConfig.openPrPromptTemplate,
				userInterfacePreferencesSharedAcrossBrowserOrigins:
					nextConfig.userInterfacePreferencesSharedAcrossBrowserOrigins,
			});
		},
	);
}
