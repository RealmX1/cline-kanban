import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { withCodexAppServerRequestConnection } from "../codex-native-session-protocol/codex-app-server-request-connection";
import type { RuntimeTerminalAgentModelSelectionOptionsResponse } from "../core/api-contract";

const codexConfigurationReadResponseSchema = z.object({
	config: z.object({
		model: z.string().trim().min(1).nullish(),
		model_reasoning_effort: z.string().trim().min(1).nullish(),
		plan_mode_reasoning_effort: z.string().trim().min(1).nullish(),
	}),
});
const codexCollaborationModeListResponseSchema = z.object({
	data: z.array(z.object({ mode: z.string().nullish(), reasoning_effort: z.string().trim().min(1).nullish() })),
});

export async function readCodexStartupConfigurationPreview(
	workingDirectory: string,
): Promise<RuntimeTerminalAgentModelSelectionOptionsResponse["codexStartupPreview"]> {
	try {
		// 保留原生配置解析环境，隔离只读探测进程可能初始化的 SQLite 文件。
		const codexSqliteHomeDirectoryPath = await mkdtemp(join(tmpdir(), "kanban-codex-startup-preview-"));
		try {
			return await withCodexAppServerRequestConnection(
				{ workingDirectory, codexSqliteHomeDirectoryPath, experimentalApi: true },
				async (connection) => {
					const { config } = codexConfigurationReadResponseSchema.parse(
						await connection.request("config/read", { cwd: workingDirectory, includeLayers: false }),
					);
					const planModeReasoningEffort =
						config.plan_mode_reasoning_effort ??
						codexCollaborationModeListResponseSchema
							.parse(await connection.request("collaborationMode/list", {}))
							.data.find((preset) => preset.mode === "plan")?.reasoning_effort;
					if (!planModeReasoningEffort) return undefined;
					return {
						configuredModelId: config.model ?? null,
						normalModeReasoningEffort: config.model_reasoning_effort ?? null,
						planModeReasoningEffort,
					};
				},
			);
		} finally {
			await rm(codexSqliteHomeDirectoryPath, { recursive: true, force: true });
		}
	} catch {
		return undefined;
	}
}
