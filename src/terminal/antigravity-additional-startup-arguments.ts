// Antigravity (`agy`) CLI 启动参数校验、去重合并与 `--settings` 键级融合。
// 对照 `agy 1.5.23+ --help`：识别已知值选项、单次布尔选项（含 `=true`/`=false`）与非交互/立即退出拒绝项；
// 未知旗标逐字保留透传，但绝不跳过后续受控选项（`--settings`、`--conversation` 等），确保托管 `title` 回调不可被绕过。
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { isAntigravityConversationId } from "./antigravity-terminal-status";

const ANTIGRAVITY_VALUE_OPTION_CANONICAL_NAMES: Record<string, string> = {
	"--add-dir": "add-dir",
	"--agent": "agent",
	"--conversation": "conversation",
	"--resume": "resume",
	"-r": "resume",
	"--effort": "effort",
	"--input-format": "input-format",
	"--json-schema": "json-schema",
	"--log-file": "log-file",
	"--mode": "mode",
	"--model": "model",
	"--output-format": "output-format",
	"--print-timeout": "print-timeout",
	"--project": "project",
	"--prompt-interactive": "prompt-interactive",
	"-i": "prompt-interactive",
	"--settings": "settings",
};

const ANTIGRAVITY_REPEATABLE_VALUE_OPTIONS = new Set(["add-dir"]);

const ANTIGRAVITY_BOOLEAN_FLAGS: Record<string, string> = {
	"-c": "--continue",
	"--continue": "--continue",
	"--dangerously-skip-permissions": "--dangerously-skip-permissions",
	"--disable-slash-commands": "--disable-slash-commands",
	"--new-project": "--new-project",
	"--remote-agent": "--remote-agent",
	"--remote-control": "--remote-control",
	"--sandbox": "--sandbox",
};

const ANTIGRAVITY_SHORT_VALUE_OPTIONS = ["-r", "-i"] as const;

interface AntigravityStartupArgumentSegment {
	arguments: string[];
	overrideKeys: string[];
	canonicalOption?: string;
	optionValue?: string;
	booleanFlagEnabled?: boolean;
	isPositional?: boolean;
	selectsConversation?: boolean;
	isInteractivePrompt?: boolean;
	isSettings?: boolean;
	settingsObject?: Record<string, unknown>;
}

function isPlainRecordObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function parseAntigravitySettingsArgumentValue(
	value: string,
	workingDirectoryPath?: string,
): Record<string, unknown> {
	const trimmed = value.trim();
	if (!trimmed) {
		throw new Error("Antigravity --settings 参数不能为空。");
	}
	let rawText = trimmed;
	if (!trimmed.startsWith("{")) {
		const resolvedFilePath =
			!isAbsolute(trimmed) && workingDirectoryPath ? resolve(workingDirectoryPath, trimmed) : trimmed;
		try {
			rawText = readFileSync(resolvedFilePath, "utf8");
		} catch {
			throw new Error("Antigravity --settings 参数必须是合法的 JSON 对象或可读 JSON 文件路径。");
		}
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch {
		throw new Error("Antigravity --settings 参数必须是合法的 JSON 对象或可读 JSON 文件路径。");
	}
	if (!isPlainRecordObject(parsed)) {
		throw new Error("Antigravity --settings 参数必须是 JSON 对象。");
	}
	return parsed;
}

function normalizeAntigravityFlagName(rawOption: string): string {
	if (rawOption.startsWith("--")) return rawOption;
	if (rawOption.startsWith("-") && rawOption.length > 2) return `-${rawOption}`;
	return rawOption;
}

function isDisallowedImmediateExitAntigravityArgument(argument: string): boolean {
	const equalsIndex = argument.startsWith("-") ? argument.indexOf("=") : -1;
	const rawOption = equalsIndex > 0 ? argument.slice(0, equalsIndex) : argument;
	const normalizedOption = normalizeAntigravityFlagName(rawOption);
	return rawOption === "-h" || normalizedOption === "--help" || normalizedOption === "--version";
}

function isDisallowedNonInteractiveAntigravityArgument(argument: string): boolean {
	if (isDisallowedImmediateExitAntigravityArgument(argument)) return true;
	const equalsIndex = argument.startsWith("-") ? argument.indexOf("=") : -1;
	const rawOption = equalsIndex > 0 ? argument.slice(0, equalsIndex) : argument;
	const normalizedOption = normalizeAntigravityFlagName(rawOption);
	if (rawOption === "-p" || normalizedOption === "--print" || normalizedOption === "--prompt") return true;
	// 短旗标紧连值形式如 -pfoo / -p=foo（排除已知 -project / -print-timeout 等 Go 单横线长旗标）
	if (
		rawOption.startsWith("-p") &&
		rawOption.length > 2 &&
		!Object.hasOwn(ANTIGRAVITY_VALUE_OPTION_CANONICAL_NAMES, normalizedOption) &&
		!Object.hasOwn(ANTIGRAVITY_BOOLEAN_FLAGS, normalizedOption)
	) {
		return true;
	}
	return false;
}

function parseExplicitBooleanFlagValue(option: string, rawValue: string): boolean {
	const normalized = rawValue.trim().toLowerCase();
	if (normalized === "true" || normalized === "1") return true;
	if (normalized === "false" || normalized === "0") return false;
	throw new Error(`Antigravity ${option} 的布尔值无效：${rawValue}`);
}

function segmentAntigravityStartupArguments(
	arguments_: readonly string[],
	workingDirectoryPath?: string,
): AntigravityStartupArgumentSegment[] {
	if (arguments_.some((argument) => argument.includes("\0"))) throw new Error("启动参数不能包含空字符。");
	const segments: AntigravityStartupArgumentSegment[] = [];
	for (let index = 0; index < arguments_.length; index++) {
		const argument = arguments_[index];
		if (argument === "--") {
			// agy 1.5.24 在 `--` 之后仍会响应 --version / --help / -h 并立即退出，必须在停掉旧进程前拒绝。
			const tailArguments = arguments_.slice(index + 1);
			if (tailArguments.some((tailArgument) => isDisallowedImmediateExitAntigravityArgument(tailArgument))) {
				throw new Error(
					"受管交互 Antigravity 会话不支持非交互或立即退出参数（-p / --print / --prompt / -h / --help / --version）。",
				);
			}
			segments.push({ arguments: arguments_.slice(index), overrideKeys: [] });
			break;
		}
		if (isDisallowedNonInteractiveAntigravityArgument(argument)) {
			throw new Error(
				"受管交互 Antigravity 会话不支持非交互或立即退出参数（-p / --print / --prompt / -h / --help / --version）。",
			);
		}
		const equalsIndex = argument.startsWith("-") ? argument.indexOf("=") : -1;
		const rawOption = equalsIndex > 0 ? argument.slice(0, equalsIndex) : argument;
		// Go flag 对单横线长选项（如 -settings / -conversation / -mode）与双横线等价解析，必须统一归一化。
		const normalizedOption = normalizeAntigravityFlagName(rawOption);
		const isKnownNormalizedOption =
			Object.hasOwn(ANTIGRAVITY_VALUE_OPTION_CANONICAL_NAMES, normalizedOption) ||
			Object.hasOwn(ANTIGRAVITY_BOOLEAN_FLAGS, normalizedOption);
		const attachedShortOption = isKnownNormalizedOption
			? undefined
			: ANTIGRAVITY_SHORT_VALUE_OPTIONS.find(
					(option) => argument.startsWith(option) && argument.length > option.length,
				);
		const option = attachedShortOption ?? normalizedOption;
		const canonicalName = Object.hasOwn(ANTIGRAVITY_VALUE_OPTION_CANONICAL_NAMES, option)
			? ANTIGRAVITY_VALUE_OPTION_CANONICAL_NAMES[option]
			: undefined;
		if (canonicalName) {
			const value = attachedShortOption
				? argument.slice(attachedShortOption.length).replace(/^=/u, "")
				: equalsIndex > 0
					? argument.slice(equalsIndex + 1)
					: arguments_[++index];
			if (
				value === undefined ||
				(!attachedShortOption && equalsIndex < 0 && value.startsWith("-") && value !== "-")
			) {
				throw new Error(`Antigravity ${option} 缺少参数值。`);
			}
			const optionArguments = attachedShortOption || equalsIndex > 0 ? [argument] : [argument, value];
			if (canonicalName === "settings") {
				segments.push({
					arguments: optionArguments,
					overrideKeys: [],
					canonicalOption: "settings",
					optionValue: value,
					isSettings: true,
					settingsObject: parseAntigravitySettingsArgumentValue(value, workingDirectoryPath),
				});
				continue;
			}
			const selectsConversation = canonicalName === "conversation" || canonicalName === "resume";
			segments.push({
				arguments: optionArguments,
				overrideKeys: ANTIGRAVITY_REPEATABLE_VALUE_OPTIONS.has(canonicalName)
					? []
					: selectsConversation
						? ["conversation_selection"]
						: [canonicalName],
				canonicalOption: canonicalName,
				optionValue: value,
				selectsConversation,
				isInteractivePrompt: canonicalName === "prompt-interactive",
			});
			continue;
		}
		const normalizedFlag = Object.hasOwn(ANTIGRAVITY_BOOLEAN_FLAGS, option)
			? ANTIGRAVITY_BOOLEAN_FLAGS[option]
			: undefined;
		if (normalizedFlag) {
			const booleanFlagEnabled =
				equalsIndex > 0 ? parseExplicitBooleanFlagValue(option, argument.slice(equalsIndex + 1)) : true;
			const selectsConversation = normalizedFlag === "--continue" && booleanFlagEnabled;
			segments.push({
				arguments: [argument],
				overrideKeys: normalizedFlag === "--continue" ? ["conversation_selection"] : [`flag:${normalizedFlag}`],
				canonicalOption: normalizedFlag,
				booleanFlagEnabled,
				selectsConversation,
			});
			continue;
		}
		if (argument.startsWith("-")) {
			// 未收录选项逐字透传；若紧随其后是一个非旗标 token 且当前选项不含 `=`，一并附带作为其候选参数值，
			// 但绝不跳出循环，确保后续任何 `--settings` / `--conversation` / 禁止项仍受完整解析与保护。
			const unknownTokens = [argument];
			if (equalsIndex < 0 && index + 1 < arguments_.length && !arguments_[index + 1].startsWith("-")) {
				unknownTokens.push(arguments_[++index]);
			}
			segments.push({
				arguments: unknownTokens,
				overrideKeys: [],
			});
			continue;
		}
		// 位置参数（例如裸 prompt 文本）
		segments.push({
			arguments: [argument],
			overrideKeys: [],
			isPositional: true,
		});
	}
	return segments;
}

export function hasExplicitAntigravityConversationSelectionForRestart(
	arguments_: readonly string[],
	workingDirectoryPath?: string,
): boolean {
	const segments = segmentAntigravityStartupArguments(arguments_, workingDirectoryPath);
	const latestSelectionSegment = [...segments]
		.reverse()
		.find((segment) => segment.overrideKeys.includes("conversation_selection"));
	return latestSelectionSegment?.selectsConversation === true;
}

export function readExplicitAntigravityConversationSelection(
	arguments_: readonly string[],
	workingDirectoryPath?: string,
): { nativeSessionId: string | null } | null {
	const segments = segmentAntigravityStartupArguments(arguments_, workingDirectoryPath);
	const latestSelectionSegment = [...segments]
		.reverse()
		.find((segment) => segment.overrideKeys.includes("conversation_selection"));
	if (!latestSelectionSegment || latestSelectionSegment.selectsConversation !== true) return null;
	const candidate = latestSelectionSegment.optionValue?.trim();
	return {
		nativeSessionId: candidate && isAntigravityConversationId(candidate) ? candidate : null,
	};
}

export function removeAntigravityConversationSelectionAndPromptFromStartupArguments(
	arguments_: readonly string[],
	workingDirectoryPath?: string,
): string[] {
	return segmentAntigravityStartupArguments(arguments_, workingDirectoryPath)
		.filter(
			(segment) =>
				!segment.selectsConversation &&
				!segment.overrideKeys.includes("conversation_selection") &&
				!segment.isInteractivePrompt &&
				!segment.isPositional &&
				segment.arguments[0] !== "--",
		)
		.flatMap((segment) => segment.arguments);
}

// 崩溃自动重启与断连/容量故障自动续跑复用历史 restartRequest 时，除会话选择与提示词外，
// 还必须剥离单次手动重启留下的 `--mode` 与 `--settings.agentMode`，避免把已切出 Plan 的实施会话拉回 Plan
// 或把后续切入 Plan 的会话踢回默认模式。
export function removeAntigravityConversationSelectionPromptAndModeFromStartupArguments(
	arguments_: readonly string[],
	workingDirectoryPath?: string,
): string[] {
	const result: string[] = [];
	for (const segment of segmentAntigravityStartupArguments(arguments_, workingDirectoryPath)) {
		if (
			segment.selectsConversation ||
			segment.overrideKeys.includes("conversation_selection") ||
			segment.isInteractivePrompt ||
			segment.isPositional ||
			segment.arguments[0] === "--" ||
			segment.canonicalOption === "mode"
		) {
			continue;
		}
		if (segment.isSettings && segment.settingsObject && Object.hasOwn(segment.settingsObject, "agentMode")) {
			const { agentMode: _omittedAgentMode, ...remainingSettings } = segment.settingsObject;
			if (Object.keys(remainingSettings).length > 0) {
				result.push("--settings", JSON.stringify(remainingSettings));
			}
			continue;
		}
		result.push(...segment.arguments);
	}
	return result;
}

export function appendAntigravityManagedArgumentsBeforeDoubleDash(
	baseArguments: readonly string[],
	managedExtraArguments: readonly string[],
): string[] {
	if (managedExtraArguments.length === 0) return [...baseArguments];
	const doubleDashIndex = baseArguments.indexOf("--");
	if (doubleDashIndex < 0) return [...baseArguments, ...managedExtraArguments];
	return [
		...baseArguments.slice(0, doubleDashIndex),
		...managedExtraArguments,
		...baseArguments.slice(doubleDashIndex),
	];
}

export interface MergedAntigravityStartupArguments {
	passthroughArgs: string[];
	userSettingsObjects: Record<string, unknown>[];
	hasExplicitMode: boolean;
	// 仅本次重启额外参数中显式携带 `--mode` 时为 true（与 hasExplicitAgentModeInAdditionalSettings 对称）。
	hasExplicitModeInAdditional: boolean;
	explicitModeValue: string | null;
	// 仅本次重启额外参数中的 `--settings` 显式携带了 `agentMode` 键时为 true；
	// 不因默认参数里的 `--settings` 而置位，保证新建 startInPlanMode 覆盖默认设置与续跑尊重显式重启覆盖兼得。
	hasExplicitAgentModeInAdditionalSettings: boolean;
	explicitDangerouslySkipPermissionsState: "enabled" | "disabled" | null;
	hasExplicitInteractivePrompt: boolean;
	explicitInteractivePromptText: string | null;
	hasExplicitConversationSelectionInAdditional: boolean;
	hasExplicitConversationSelectionInMerged: boolean;
	explicitNativeSessionId: string | null;
}

export function validateAndMergeAntigravityStartupArguments(input: {
	defaultArguments: readonly string[];
	additionalArguments?: readonly string[];
	stripConversationSelectionAndPromptFromDefaults?: boolean;
	workingDirectoryPath?: string;
}): MergedAntigravityStartupArguments {
	let defaultSegments = segmentAntigravityStartupArguments(input.defaultArguments, input.workingDirectoryPath);
	if (input.stripConversationSelectionAndPromptFromDefaults) {
		defaultSegments = defaultSegments.filter(
			(segment) =>
				!segment.selectsConversation &&
				!segment.overrideKeys.includes("conversation_selection") &&
				!segment.isInteractivePrompt &&
				!segment.isPositional &&
				segment.arguments[0] !== "--",
		);
	}
	const additionalSegments = segmentAntigravityStartupArguments(
		input.additionalArguments ?? [],
		input.workingDirectoryPath,
	);
	const latestAdditionalSelection = [...additionalSegments]
		.reverse()
		.find((segment) => segment.overrideKeys.includes("conversation_selection"));
	const hasExplicitConversationSelectionInAdditional = latestAdditionalSelection?.selectsConversation === true;
	const hasExplicitModeInAdditional = additionalSegments.some((segment) => segment.canonicalOption === "mode");
	const hasExplicitAgentModeInAdditionalSettings = additionalSegments.some(
		(segment) =>
			segment.isSettings &&
			segment.settingsObject !== undefined &&
			Object.hasOwn(segment.settingsObject, "agentMode"),
	);
	const userSettingsObjects: Record<string, unknown>[] = [];
	const keptDefaultSegments: AntigravityStartupArgumentSegment[] = [];
	for (const segment of defaultSegments) {
		if (segment.isSettings && segment.settingsObject) {
			userSettingsObjects.push(segment.settingsObject);
			continue;
		}
		if (segment.overrideKeys.length > 0) {
			for (let index = keptDefaultSegments.length - 1; index >= 0; index--) {
				if (keptDefaultSegments[index].overrideKeys.some((key) => segment.overrideKeys.includes(key))) {
					keptDefaultSegments.splice(index, 1);
				}
			}
		}
		keptDefaultSegments.push(segment);
	}
	const keptAdditionalSegments: AntigravityStartupArgumentSegment[] = [];
	for (const segment of additionalSegments) {
		if (segment.isSettings && segment.settingsObject) {
			userSettingsObjects.push(segment.settingsObject);
			continue;
		}
		if (segment.overrideKeys.length > 0) {
			for (let index = keptDefaultSegments.length - 1; index >= 0; index--) {
				if (keptDefaultSegments[index].overrideKeys.some((key) => segment.overrideKeys.includes(key))) {
					keptDefaultSegments.splice(index, 1);
				}
			}
			for (let index = keptAdditionalSegments.length - 1; index >= 0; index--) {
				if (keptAdditionalSegments[index].overrideKeys.some((key) => segment.overrideKeys.includes(key))) {
					keptAdditionalSegments.splice(index, 1);
				}
			}
		}
		keptAdditionalSegments.push(segment);
	}
	const combinedSegments = [...keptDefaultSegments, ...keptAdditionalSegments];
	const mergedOptionSegments: AntigravityStartupArgumentSegment[] = [];
	const mergedDoubleDashTails: string[] = [];
	let sawDoubleDash = false;
	for (const segment of combinedSegments) {
		if (segment.arguments[0] === "--") {
			sawDoubleDash = true;
			mergedDoubleDashTails.push(...segment.arguments.slice(1));
			continue;
		}
		mergedOptionSegments.push(segment);
	}
	const latestSelectionSegment = [...mergedOptionSegments]
		.reverse()
		.find((segment) => segment.overrideKeys.includes("conversation_selection"));
	const activeSelection = latestSelectionSegment?.selectsConversation === true ? latestSelectionSegment : null;
	const candidateSessionId = activeSelection?.optionValue?.trim();
	const latestModeSegment = [...mergedOptionSegments].reverse().find((segment) => segment.canonicalOption === "mode");
	const latestBypassSegment = [...mergedOptionSegments]
		.reverse()
		.find((segment) => segment.canonicalOption === "--dangerously-skip-permissions");
	const latestInteractivePromptSegment = [...mergedOptionSegments]
		.reverse()
		.find((segment) => segment.isInteractivePrompt === true);
	const passthroughArgs = [
		...mergedOptionSegments.flatMap((segment) => segment.arguments),
		...(sawDoubleDash ? ["--", ...mergedDoubleDashTails] : []),
	];
	return {
		passthroughArgs,
		userSettingsObjects,
		hasExplicitMode: Boolean(latestModeSegment),
		hasExplicitModeInAdditional,
		explicitModeValue: latestModeSegment?.optionValue?.trim() ?? null,
		hasExplicitAgentModeInAdditionalSettings,
		explicitDangerouslySkipPermissionsState: latestBypassSegment
			? latestBypassSegment.booleanFlagEnabled === false
				? "disabled"
				: "enabled"
			: null,
		hasExplicitInteractivePrompt: Boolean(latestInteractivePromptSegment),
		explicitInteractivePromptText: latestInteractivePromptSegment?.optionValue ?? null,
		hasExplicitConversationSelectionInAdditional,
		hasExplicitConversationSelectionInMerged: Boolean(activeSelection),
		explicitNativeSessionId:
			candidateSessionId && isAntigravityConversationId(candidateSessionId) ? candidateSessionId : null,
	};
}

export function collectAntigravityTrustedWorkspacesFromSettingsObjects(
	settingsObjects: readonly Record<string, unknown>[],
): string[] {
	const collected = new Set<string>();
	for (const settingsObject of settingsObjects) {
		const trusted = settingsObject.trustedWorkspaces;
		if (!Array.isArray(trusted)) continue;
		for (const item of trusted) {
			if (typeof item === "string" && item.trim().length > 0) collected.add(item);
		}
	}
	return [...collected];
}

export function buildMergedAntigravitySettingsObject(input: {
	defaultSettings: Record<string, unknown>;
	userSettingsObjects: readonly Record<string, unknown>[];
	worktreeTrustedWorkspaces?: readonly string[];
	managedTitleSetting?: { type: "command"; enabled: true; command: string };
}): Record<string, unknown> {
	const merged: Record<string, unknown> = { ...input.defaultSettings };
	for (const userSettings of input.userSettingsObjects) {
		Object.assign(merged, userSettings);
	}
	if (input.worktreeTrustedWorkspaces && input.worktreeTrustedWorkspaces.length > 0) {
		const mergedTrusted = new Set<string>();
		const existingTrusted = merged.trustedWorkspaces;
		if (Array.isArray(existingTrusted)) {
			for (const entry of existingTrusted) {
				if (typeof entry === "string" && entry.trim().length > 0) mergedTrusted.add(entry);
			}
		}
		for (const entry of input.worktreeTrustedWorkspaces) {
			if (entry.trim().length > 0) mergedTrusted.add(entry);
		}
		merged.trustedWorkspaces = [...mergedTrusted];
	}
	if (input.managedTitleSetting) {
		// title 回调由 Kanban 托管，驱动状态机与 conversation_id 追踪，禁止被透传 --settings 覆盖。
		merged.title = input.managedTitleSetting;
	}
	return merged;
}
