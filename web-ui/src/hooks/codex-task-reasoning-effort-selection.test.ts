// @vitest-environment node
import { describe, expect, it } from "vitest";
import { resolveCodexTaskReasoningEffortSelection } from "@/hooks/codex-task-reasoning-effort-selection";
import type { RuntimeTerminalAgentModelSelectionOptionsResponse } from "@/runtime/types";

const catalog: RuntimeTerminalAgentModelSelectionOptionsResponse = {
	agentId: "codex",
	defaultModelId: "native-model",
	defaultLabel: "默认",
	options: [
		{
			modelId: "native-model",
			label: "原生模型",
			supportedReasoningEfforts: [{ effort: "high" }, { effort: "max" }, { effort: "ultra" }, { effort: "future" }],
			defaultReasoningEffort: "max",
		},
		{ modelId: "limited-model", label: "受限模型", supportedReasoningEfforts: [{ effort: "low" }] },
	],
};
const selection = (overrides: Partial<Parameters<typeof resolveCodexTaskReasoningEffortSelection>[0]> = {}) =>
	resolveCodexTaskReasoningEffortSelection({
		catalog,
		catalogVerifiedInWorkspace: true,
		codexStartupPreview: {
			configuredModelId: null,
			normalModeReasoningEffort: null,
			planModeReasoningEffort: "medium",
		},
		startInPlanMode: false,
		explicitModelId: undefined,
		override: undefined,
		catalogWarning: null,
		...overrides,
	});

describe("Codex 任务推理档位", () => {
	it("用所选项目的配置和启动模式预览沿用值", () => {
		const codexStartupPreview = {
			configuredModelId: "limited-model",
			normalModeReasoningEffort: "high",
			planModeReasoningEffort: "xhigh",
		};
		expect(selection({ codexStartupPreview })).toMatchObject({
			inheritedEffort: "high",
			options: [{ effort: "low" }],
			validationError: null,
		});
		expect(selection({ codexStartupPreview, startInPlanMode: true }).inheritedEffort).toBe("xhigh");
		expect(selection({ codexStartupPreview, override: "high" }).validationError).toContain("不支持");
	});
	it("配置读取待定或失败时保留档位选项和可核实的显式模型校验", () => {
		const unavailable = { codexStartupPreview: null, override: "future" };
		expect(selection(unavailable)).toMatchObject({ inheritedEffort: undefined, validationError: null });
		expect(selection(unavailable).options).toHaveLength(4);
		expect(selection({ ...unavailable, explicitModelId: "limited-model" }).validationError).toContain("不支持");
	});
	it("普通档位未配置时使用所选模型默认，Plan Mode 使用原生预设", () => {
		expect(selection().inheritedEffort).toBe("max");
		expect(selection({ startInPlanMode: true }).inheritedEffort).toBe("medium");
	});
	it("沿用原生默认模型时仍能独立选择原生新档位", () => {
		expect(selection({ override: "ultra" })).toMatchObject({
			inheritedEffort: "max",
			validationError: null,
			recoveryMessage: null,
		});
		expect(selection().options.map((option) => option.effort)).toEqual(["high", "max", "ultra", "future"]);
	});
	it("显式模型筛选档位，只有确证不兼容时才报错", () => {
		expect(selection({ explicitModelId: "limited-model" }).validationError).toBeNull();
		expect(selection({ explicitModelId: "limited-model", override: "ultra" }).validationError).toContain("不支持");
		expect(selection({ explicitModelId: "limited-model", override: "low" }).validationError).toBeNull();
		expect(selection({ explicitModelId: "unknown-model", override: "ultra" })).toMatchObject({
			validationError: null,
			recoveryMessage: expect.any(String),
		});
	});
	it("目录读取失败保留选择与恢复提示，不把未知当成不兼容", () => {
		expect(
			selection({
				catalogWarning: "读取失败",
				catalogVerifiedInWorkspace: false,
				explicitModelId: "limited-model",
				override: "ultra",
			}),
		).toMatchObject({ validationError: null, recoveryMessage: expect.any(String) });
		expect(selection({ catalog: null, override: "ultra" }).validationError).toBeNull();
	});
	it("任务未指定模型时，使用目录里的原生默认模型", () => {
		expect(
			selection({
				catalog: { ...catalog, defaultModelId: "native-model" },
			}).options.map((option) => option.effort),
		).toEqual(["high", "max", "ultra", "future"]);
	});
	it("首次读取目录不是失败，已有目录的刷新也不放开已确认的不兼容", () => {
		expect(
			selection({ catalog: null, catalogVerifiedInWorkspace: false, catalogIsLoading: true, override: "ultra" }),
		).toMatchObject({
			validationError: null,
			recoveryMessage: null,
		});
		expect(
			selection({
				catalogVerifiedInWorkspace: false,
				catalogIsLoading: true,
				explicitModelId: "limited-model",
				override: "ultra",
			}),
		).toMatchObject({ validationError: null, recoveryMessage: null });
		expect(
			selection({ explicitModelId: "limited-model", override: "ultra", catalogIsLoading: true }).validationError,
		).toContain("不支持");
		expect(
			selection({ explicitModelId: "limited-model", override: "ultra", catalogIsLoading: true }).recoveryMessage,
		).toBeNull();
	});
});
