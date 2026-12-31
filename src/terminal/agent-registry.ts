import { hostname, userInfo } from "node:os";
import type { RuntimeConfigState } from "../config/runtime-config";
import { getRuntimeLaunchSupportedAgentCatalog, RUNTIME_AGENT_CATALOG } from "../core/agent-catalog";
import {
	DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE,
	DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW,
	DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT,
	DEFAULT_CODEX_MODEL_CONTEXT_WINDOW,
	DEFAULT_RUNTIME_AGENT_WORKSPACE_TRUST_POLICY,
	type RuntimeAgentDefinition,
	type RuntimeAgentId,
	type RuntimeConfigResponse,
	type RuntimeHostRemoteEditorAccessIdentity,
} from "../core/api-contract";
import { redactSecretShapedSubstringsInCommandLineText } from "../diagnostics/process-command-line-text-truncation-and-secret-redaction";
import { readAmbientAntigravityAutoCompactOverrideEnvValue } from "./antigravity-auto-compact-override-env";
import { readAmbientClaudeAutoCompactWindowOverrideSync } from "./claude-auto-compact-window-env";
import { readAmbientCodexContextWindowAutoCompactConfigSync } from "./codex-context-window-auto-compact-config";
import { isBinaryAvailableOnPath } from "./command-discovery";

export interface ResolvedAgentCommand {
	agentId: RuntimeAgentId;
	label: string;
	command: string;
	binary: string;
	args: string[];
}

function getDefaultArgs(agentId: RuntimeAgentId): string[] {
	const entry = RUNTIME_AGENT_CATALOG.find((candidate) => candidate.id === agentId);
	if (!entry) {
		return [];
	}
	return [...entry.baseArgs];
}

function quoteForDisplay(part: string): string {
	if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(part)) {
		return part;
	}
	return JSON.stringify(part);
}

function joinCommand(binary: string, args: string[]): string {
	if (args.length === 0) {
		return binary;
	}
	return [binary, ...args.map(quoteForDisplay)].join(" ");
}

function parseBooleanEnvValue(value: string | undefined): boolean {
	const normalized = value?.trim().toLowerCase();
	return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function isRuntimeDebugModeEnabled(): boolean {
	const debugModeValue = process.env.KANBAN_DEBUG_MODE ?? process.env.DEBUG_MODE ?? process.env.debug_mode;
	return parseBooleanEnvValue(debugModeValue);
}

export function detectInstalledCommands(): string[] {
	const candidates = [...RUNTIME_AGENT_CATALOG.map((entry) => entry.binary), "npx"];
	const detected: string[] = [];

	for (const candidate of candidates) {
		if (isBinaryAvailableOnPath(candidate)) {
			detected.push(candidate);
		}
	}

	return detected;
}

function getCuratedDefinitions(runtimeConfig: RuntimeConfigState, detected: string[]): RuntimeAgentDefinition[] {
	const detectedSet = new Set(detected);
	return getRuntimeLaunchSupportedAgentCatalog().map((entry) => {
		const defaultArgs = getDefaultArgs(entry.id);
		const command = joinCommand(entry.binary, defaultArgs);
		const isInstalled = detectedSet.has(entry.binary);
		return {
			id: entry.id,
			label: entry.label,
			binary: entry.binary,
			command,
			defaultArgs,
			installed: isInstalled,
			configured: runtimeConfig.selectedAgentId === entry.id,
		};
	});
}

export function resolveAgentCommand(runtimeConfig: RuntimeConfigState): ResolvedAgentCommand | null {
	const selected = getRuntimeLaunchSupportedAgentCatalog().find((entry) => entry.id === runtimeConfig.selectedAgentId);
	if (!selected) {
		return null;
	}
	const defaultArgs = getDefaultArgs(selected.id);
	const command = joinCommand(selected.binary, defaultArgs);
	if (isBinaryAvailableOnPath(selected.binary)) {
		return {
			agentId: selected.id,
			label: selected.label,
			command,
			binary: selected.binary,
			args: defaultArgs,
		};
	}
	return null;
}

export interface UnresolvableAgentCommandDescription {
	/** 面向用户的报错：点名缺的是哪个 agent 的哪个命令，不含 PATH 原文。 */
	userFacingMessage: string;
	/** 只进诊断日志：附上运行时实际继承的 PATH（已脱敏），用来对照命令为何找不到。 */
	diagnosticMessage: string;
}

/** `resolveAgentCommand` 返回 null 后调用，说明缺什么。检测只认运行时启动时继承的 PATH，改 PATH 要重启看板。 */
export function describeUnresolvableAgentCommand(
	runtimeConfig: RuntimeConfigState,
): UnresolvableAgentCommandDescription {
	const agentId = runtimeConfig.selectedAgentId;
	const selected = getRuntimeLaunchSupportedAgentCatalog().find((entry) => entry.id === agentId);
	const userFacingMessage = selected
		? `No runnable agent command is configured: the ${selected.label} CLI ("${selected.binary}") was not found on the Kanban runtime PATH. Install it if needed, then restart Kanban with a PATH that includes it.`
		: `No runnable agent command is configured: agent "${agentId}" can no longer be launched. Existing sessions stay bound to their agent; start a new one with a supported CLI.`;
	return {
		userFacingMessage,
		diagnosticMessage: `${userFacingMessage} runtimePath=${redactSecretShapedSubstringsInCommandLineText(process.env.PATH ?? "")}`,
	};
}

export function buildRuntimeConfigResponse(runtimeConfig: RuntimeConfigState): RuntimeConfigResponse {
	const detectedCommands = detectInstalledCommands();
	const agents = getCuratedDefinitions(runtimeConfig, detectedCommands);
	const resolved = resolveAgentCommand(runtimeConfig);
	const effectiveCommand = resolved ? joinCommand(resolved.binary, resolved.args) : null;
	const codexModelContextWindowExplicitlyConfigured = Boolean(
		runtimeConfig.codexModelContextWindowExplicitlyConfigured,
	);
	const codexModelContextWindow =
		runtimeConfig.codexModelContextWindow === undefined
			? DEFAULT_CODEX_MODEL_CONTEXT_WINDOW
			: runtimeConfig.codexModelContextWindow;
	const codexAutoCompactTokenLimitExplicitlyConfigured = Boolean(
		runtimeConfig.codexAutoCompactTokenLimitExplicitlyConfigured,
	);
	const codexAutoCompactTokenLimit =
		runtimeConfig.codexAutoCompactTokenLimit === undefined
			? DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT
			: runtimeConfig.codexAutoCompactTokenLimit;
	const claudeAutoCompactWindowExplicitlyConfigured = Boolean(
		runtimeConfig.claudeAutoCompactWindowExplicitlyConfigured,
	);
	const claudeAutoCompactWindow =
		runtimeConfig.claudeAutoCompactWindow === undefined
			? DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW
			: runtimeConfig.claudeAutoCompactWindow;
	const shouldReadAmbientCodexConfig =
		!codexModelContextWindowExplicitlyConfigured ||
		codexModelContextWindow === null ||
		!codexAutoCompactTokenLimitExplicitlyConfigured ||
		codexAutoCompactTokenLimit === null;
	const ambientCodexContextWindowAutoCompactConfig = shouldReadAmbientCodexConfig
		? readAmbientCodexContextWindowAutoCompactConfigSync()
		: null;
	const claudeAutoCompactWindowAmbientOverride = !claudeAutoCompactWindowExplicitlyConfigured
		? readAmbientClaudeAutoCompactWindowOverrideSync()
		: claudeAutoCompactWindow === null
			? readAmbientClaudeAutoCompactWindowOverrideSync({ includeProcessEnv: false })
			: null;

	return {
		selectedAgentId: runtimeConfig.selectedAgentId,
		selectedShortcutLabel: runtimeConfig.selectedShortcutLabel,
		agentAutonomousModeEnabled: runtimeConfig.agentAutonomousModeEnabled,
		agentSessionUserTurnIdleProcessRetentionDurationMinutes:
			runtimeConfig.agentSessionUserTurnIdleProcessRetentionDurationMinutes ?? 60,
		agentSessionPtyHostEnablementPreference: runtimeConfig.agentSessionPtyHostEnablementPreference,
		agentWorkspaceTrustPolicy:
			runtimeConfig.agentWorkspaceTrustPolicy ?? DEFAULT_RUNTIME_AGENT_WORKSPACE_TRUST_POLICY,
		antigravityAutoCompactOverride:
			runtimeConfig.antigravityAutoCompactOverride === undefined
				? DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE
				: runtimeConfig.antigravityAutoCompactOverride,
		antigravityAutoCompactOverrideAmbientEnvValue: runtimeConfig.antigravityAutoCompactOverrideExplicitlyConfigured
			? null
			: readAmbientAntigravityAutoCompactOverrideEnvValue(),
		codexModelContextWindow,
		codexModelContextWindowExplicitlyConfigured,
		codexModelContextWindowAmbientConfigValue:
			!codexModelContextWindowExplicitlyConfigured || codexModelContextWindow === null
				? (ambientCodexContextWindowAutoCompactConfig?.modelContextWindow ?? null)
				: null,
		codexAutoCompactTokenLimit,
		codexAutoCompactTokenLimitExplicitlyConfigured,
		codexAutoCompactTokenLimitAmbientConfigValue:
			!codexAutoCompactTokenLimitExplicitlyConfigured || codexAutoCompactTokenLimit === null
				? (ambientCodexContextWindowAutoCompactConfig?.autoCompactTokenLimit ?? null)
				: null,
		claudeAutoCompactWindow,
		claudeAutoCompactWindowExplicitlyConfigured,
		claudeAutoCompactWindowAmbientOverride,
		idleContextCompaction: runtimeConfig.idleContextCompaction,
		newTaskStartInPlanModeByDefault: runtimeConfig.newTaskStartInPlanModeByDefault,
		ompAgentSessionTransportForNewTasks: runtimeConfig.ompAgentSessionTransportForNewTasks,
		debugModeEnabled: isRuntimeDebugModeEnabled(),
		effectiveCommand,
		globalConfigPath: runtimeConfig.globalConfigPath,
		projectConfigPath: runtimeConfig.projectConfigPath,
		readyForReviewNotificationsEnabled: runtimeConfig.readyForReviewNotificationsEnabled,
		notificationSoundEnabled: runtimeConfig.notificationSoundEnabled,
		autoContinueOnConnectionDropEnabled: runtimeConfig.autoContinueOnConnectionDropEnabled,
		codexModelCapacityErrorAutoContinuationEnabled:
			runtimeConfig.codexModelCapacityErrorAutoContinuationEnabled ?? true,
		programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled:
			runtimeConfig.programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled,
		postDeployVerificationForceCompleteEnabled: runtimeConfig.postDeployVerificationForceCompleteEnabled,
		userInterfacePreferencesSharedAcrossBrowserOrigins:
			runtimeConfig.userInterfacePreferencesSharedAcrossBrowserOrigins,
		detectedCommands,
		agents,
		shortcuts: runtimeConfig.shortcuts,
		commitPromptTemplate: runtimeConfig.commitPromptTemplate,
		openPrPromptTemplate: runtimeConfig.openPrPromptTemplate,
		commitPromptTemplateDefault: runtimeConfig.commitPromptTemplateDefault,
		openPrPromptTemplateDefault: runtimeConfig.openPrPromptTemplateDefault,
		runtimeHostRemoteEditorAccessIdentity: readRuntimeHostRemoteEditorAccessIdentity(),
	};
}

export function readRuntimeHostRemoteEditorAccessIdentity(): RuntimeHostRemoteEditorAccessIdentity {
	let operatingSystemAccountUsername: string | null = null;
	try {
		operatingSystemAccountUsername = userInfo().username || null;
	} catch {
		// 没有 passwd 记录（某些容器）时 userInfo() 会抛错；浏览器会省掉深链里的 `<user>@`。
	}
	return { operatingSystemAccountUsername, operatingSystemHostname: hostname() };
}
