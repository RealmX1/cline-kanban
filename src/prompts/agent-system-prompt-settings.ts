import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
	formatCodexDeveloperInstructionsLaunchArgument,
	getNativeBaseSystemPromptUnsupportedReason,
	type SystemPromptHarness,
	type SystemPromptSettings,
	systemPromptSaveRequestSchema,
	systemPromptSettingsSchema,
} from "../core/agent-system-prompt-contract";
import { lockedFileSystem } from "../fs/locked-file-system";
import { getRuntimeHomePath } from "../state/workspace-state";
import { combineAppendSystemPrompts } from "./append-system-prompt";

const defaults: SystemPromptSettings = {
	revision: 0,
	extraAppend: null,
	taskGuidance: null,
	sidebarGuidance: null,
	nativeBase: null,
};

function settingsPath(harness: SystemPromptHarness) {
	return join(getRuntimeHomePath(), "agent-system-prompts", `${harness}.json`);
}

export async function readSystemPromptSettings(harness: SystemPromptHarness): Promise<SystemPromptSettings> {
	try {
		return systemPromptSettingsSchema.parse(JSON.parse(await readFile(settingsPath(harness), "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...defaults };
		throw error;
	}
}

export class SystemPromptSettingsConflictError extends Error {}

export async function saveSystemPromptSetting(request: unknown): Promise<SystemPromptSettings> {
	const { harness, layer, expectedValue, value } = systemPromptSaveRequestSchema.parse(request);
	const nativeBaseUnsupportedReason =
		layer === "nativeBase" && value !== null ? getNativeBaseSystemPromptUnsupportedReason(harness) : null;
	if (nativeBaseUnsupportedReason) {
		throw new Error(nativeBaseUnsupportedReason);
	}
	const path = settingsPath(harness);
	return lockedFileSystem.withLock({ path, type: "file" }, async () => {
		const current = await readSystemPromptSettings(harness);
		if (current[layer] === value) return current;
		if (current[layer] !== expectedValue) {
			throw new SystemPromptSettingsConflictError("此项提示词已在其他窗口修改。请重新读取后再保存。");
		}
		const next = { ...current, [layer]: value, revision: current.revision + 1 };
		if (harness === "codex" && layer !== "nativeBase") {
			const guidanceLayers = layer === "extraAppend" ? (["taskGuidance", "sidebarGuidance"] as const) : [layer];
			for (const guidanceLayer of guidanceLayers) {
				const guidance = combineAppendSystemPrompts(next[guidanceLayer], next.extraAppend);
				if (guidance !== null) formatCodexDeveloperInstructionsLaunchArgument(guidance);
			}
		}
		await lockedFileSystem.writeJsonFileAtomic(path, next, { lock: null, fileMode: 0o600, durable: true });
		return next;
	});
}
