import { z } from "zod";
import { formatCodexConfigurationOverrideTomlValue } from "../codex-conversation-storage/codex-native-configuration-override-toml-value";

export const systemPromptHarnessSchema = z.enum([
	"claude",
	"codex",
	"cursor",
	"gemini",
	"opencode",
	"kimi",
	"omp",
	"antigravity",
]);
export type SystemPromptHarness = z.infer<typeof systemPromptHarnessSchema>;

export function getNativeBaseSystemPromptUnsupportedReason(harness: SystemPromptHarness): string | null {
	if (harness === "cursor") return "Cursor CLI 未提供基础系统提示词替换入口。";
	if (harness === "antigravity") return "Antigravity CLI 未提供基础系统提示词替换入口。";
	return null;
}

export function usesStartupUserPromptForSystemPromptAppend(harness: SystemPromptHarness): boolean {
	return (
		harness === "cursor" ||
		harness === "gemini" ||
		harness === "opencode" ||
		harness === "kimi" ||
		harness === "antigravity"
	);
}

export const systemPromptTemplateVariablePattern =
	/\{\{(taskId|workspacePath|agentId|commandPrefix|commandReferencePath)\}\}/g;
export const MAX_EXPANDED_KANBAN_GUIDANCE_BYTES = 48_000;
const CODEX_DEVELOPER_INSTRUCTIONS_LAUNCH_BYTE_LIMIT = 110_000;

export function formatCodexDeveloperInstructionsLaunchArgument(text: string) {
	const key = "developer_instructions=";
	const bytes = new TextEncoder();
	const quoted = key + formatCodexConfigurationOverrideTomlValue(text).replaceAll(String.fromCharCode(127), "\\u007f");
	if (bytes.encode(quoted).length <= CODEX_DEVELOPER_INSTRUCTIONS_LAUNCH_BYTE_LIMIT) return quoted;
	// Literal TOML can avoid the cost of escaping newlines, quotes and backslashes in a long prompt.
	const canUseLiteral =
		!text.includes("'''") &&
		![...text].some((character) => {
			const code = character.charCodeAt(0);
			return (code < 32 && code !== 9 && code !== 10) || code === 127;
		});
	if (canUseLiteral) {
		const literal = `${key}'''\n${text}'''`;
		if (bytes.encode(literal).length <= CODEX_DEVELOPER_INSTRUCTIONS_LAUNCH_BYTE_LIMIT) return literal;
	}
	throw new Error("Codex developer_instructions 编码后超出启动参数容量，请缩短指导或额外追加。");
}

const templateVariableByteBudget: Record<string, number> = {
	taskId: 512,
	workspacePath: 4096,
	agentId: 32,
	commandPrefix: 4096,
	commandReferencePath: 4096,
};

const editablePromptText = z
	.string()
	.max(120_000)
	.refine((text) => !text.includes("\0"), "提示词不能包含 NUL");
const systemPromptLayerInput = z.object({
	layer: z.enum(["extraAppend", "taskGuidance", "nativeBase"]),
	value: editablePromptText.nullable(),
});
const systemPromptLayerInputWithLimits = systemPromptLayerInput.superRefine(({ layer, value }, context) => {
	if (value === null) return;
	if (layer === "nativeBase" && !value.trim()) {
		context.addIssue({ code: z.ZodIssueCode.custom, path: ["value"], message: "请填写基础提示词或恢复默认。" });
	}
	// 各 Harness 均可经 argv/env 交付，限制单次编辑在跨平台启动参数预算内。
	if (new TextEncoder().encode(value).length > (layer === "nativeBase" ? 100_000 : 24_000))
		context.addIssue({ code: z.ZodIssueCode.custom, path: ["value"], message: "提示词超出启动通道的文本大小限制。" });
	if (layer === "taskGuidance") {
		const estimated = value.replace(systemPromptTemplateVariablePattern, (_, key: string) =>
			"x".repeat(templateVariableByteBudget[key] ?? 0),
		);
		if (new TextEncoder().encode(estimated).length > MAX_EXPANDED_KANBAN_GUIDANCE_BYTES)
			context.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["value"],
				message: "变量展开后可能超出指导大小限制，请减少重复变量。",
			});
	}
});
export const systemPromptSettingsSchema = z.object({
	revision: z.number().int().nonnegative(),
	extraAppend: editablePromptText.nullable(),
	taskGuidance: editablePromptText.nullable(),
	// 旧配置随其他层保存，已退出编辑与启动。
	sidebarGuidance: editablePromptText.nullable(),
	nativeBase: editablePromptText.nullable(),
});
export const systemPromptSaveRequestSchema = z
	.object({
		harness: systemPromptHarnessSchema,
		expectedValue: editablePromptText.nullable(),
	})
	.and(systemPromptLayerInputWithLimits);
export type SystemPromptSettings = z.infer<typeof systemPromptSettingsSchema>;

export const systemPromptEvidenceSchema = z.object({
	status: z.enum(["unrecorded", "handed_to_harness", "native_record", "awaiting_user_prompt"]),
	source: z.string().nullable(),
	text: z.string().nullable(),
});
export type SystemPromptEvidence = z.infer<typeof systemPromptEvidenceSchema>;

export const sessionSystemPromptSnapshotSchema = z.object({
	harness: systemPromptHarnessSchema,
	kanbanGuidance: z.string().nullable(),
	guidanceTemplate: z.string().nullable(),
	usesCustomGuidance: z.boolean(),
	extraAppend: z.string().nullable(),
	generatedGuidance: z.array(z.object({ title: z.string(), text: z.string() })),
	base: systemPromptEvidenceSchema,
	append: systemPromptEvidenceSchema,
	nativeAppend: systemPromptEvidenceSchema.optional(),
	// 保留继承配置，单次启动覆盖只写上面的交付证据。
	replayNativeBase: z.string().nullable(),
	replayCodexExplicitAppend: z.string().nullable().optional(),
	suppressesClaudeDefaultAppend: z.boolean().optional(),
});
export type SessionSystemPromptSnapshot = z.infer<typeof sessionSystemPromptSnapshotSchema>;

export const systemPromptEditorRequestSchema = z.object({
	harness: systemPromptHarnessSchema,
	task: z
		.object({
			taskId: z.string().min(1),
			createdAt: z.number(),
			conversationSessionId: z.string().min(1),
		})
		.optional(),
	draft: systemPromptLayerInputWithLimits.optional(),
});

export const systemPromptEditorResponseSchema = z.object({
	settings: systemPromptSettingsSchema,
	templates: z.object({ taskGuidance: z.string() }),
	nextLaunch: z.object({
		kanbanGuidance: z.string().nullable(),
		extraAppend: z.string().nullable(),
		nativeBase: z.string().nullable(),
		explicitBaseSource: z.string().nullable(),
		explicitAppendSource: z.string().nullable(),
		generatedGuidance: sessionSystemPromptSnapshotSchema.shape.generatedGuidance,
		configurationError: z.string().optional(),
	}),
	recordedLaunch: sessionSystemPromptSnapshotSchema
		.omit({
			replayNativeBase: true,
			replayCodexExplicitAppend: true,
			suppressesClaudeDefaultAppend: true,
			guidanceTemplate: true,
			usesCustomGuidance: true,
		})
		.extend({ explicitAppendOverride: z.boolean().optional() })
		.nullable(),
	nativeBaseEvidence: systemPromptEvidenceSchema,
});
