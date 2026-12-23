// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
	allocateModelProviderId,
	describeModelProviderIdProblem,
	slugifyDisplayNameToModelProviderId,
	suggestNormalizedModelProviderId,
} from "@/utils/model-provider-id";
import { describeSaveRequestError } from "@/utils/trpc-input-validation-error-message";

describe("Provider ID 客户端校验", () => {
	it.each(["My-Provider", "my_provider", "my provider", "", "中文"])("「%s」不合规", (id) => {
		expect(describeModelProviderIdProblem(id)).toBe("只能包含小写字母、数字和连字符（-），例如 my-openai");
	});
	it("合规与超长", () => {
		expect(describeModelProviderIdProblem("my-openai-2")).toBeNull();
		expect(describeModelProviderIdProblem("a".repeat(81))).toBe("不能超过 80 个字符");
	});
	it("规范化建议", () => {
		expect(suggestNormalizedModelProviderId("My_Open AI!")).toBe("my-open-ai");
		expect(suggestNormalizedModelProviderId("my  provider")).toBe("my-provider");
		expect(suggestNormalizedModelProviderId("中文")).toBeNull();
		expect(suggestNormalizedModelProviderId("ok-id")).toBeNull();
	});
});

describe("F7 ID 分配为冲突后缀预留长度", () => {
	it("80 字符的 ID 冲突时截短后再加后缀，结果不超长也不撞占用", () => {
		const longId = "a".repeat(80);
		const allocated = allocateModelProviderId(longId, new Set([longId]));
		expect(allocated.length).toBeLessThanOrEqual(80);
		expect(allocated).toMatch(/-2$/u);
		expect(allocateModelProviderId(longId, new Set([longId, allocated]))).toMatch(/-3$/u);
	});
	it("规范化建议同样避开占用 ID", () => {
		const longId = "a".repeat(80);
		const suggestion = suggestNormalizedModelProviderId("A".repeat(81), new Set([longId]));
		expect(suggestion).not.toBe(longId);
		expect(suggestion?.length).toBeLessThanOrEqual(80);
	});
});

describe("显示名称生成 ID（不翻译）", () => {
	it.each([
		["我的 OpenAI", "openai"],
		["我的接口", null],
		["My_Gateway  2", "my-gateway-2"],
		["DeepSeek（备用）", "deepseek"],
		["--", null],
	])("「%s」→ %s", (displayName, expected) => {
		expect(slugifyDisplayNameToModelProviderId(displayName)).toBe(expected);
	});
});

describe("保存请求错误文案", () => {
	const zodError = (issues: unknown[]) => new Error(JSON.stringify(issues));
	it("zod issue 映射为界面标签与中文", () => {
		expect(
			describeSaveRequestError(
				zodError([{ code: "invalid_format", format: "regex", path: ["profile", "modelProviderId"], message: "x" }]),
			),
		).toBe("Provider ID：只能包含小写字母、数字和连字符（-），例如 my-openai");
		expect(
			describeSaveRequestError(zodError([{ code: "invalid_format", format: "url", path: ["profile", "baseUrl"] }])),
		).toBe("Base URL：必须是有效的网址");
		expect(describeSaveRequestError(zodError([{ code: "invalid_type", path: ["profile", "unknownField"] }]))).toBe(
			"输入不符合要求，请检查后重试",
		);
	});
	it("F6 后端 custom 中文说明原样显示，整窗设置字段不暴露内部路径", () => {
		expect(
			describeSaveRequestError(
				zodError([{ code: "custom", path: [], message: "密钥输入与凭据来源或删除操作冲突" }]),
			),
		).toBe("密钥输入与凭据来源或删除操作冲突");
		expect(
			describeSaveRequestError(
				zodError([
					{ code: "custom", path: ["auxiliaryAi", "sharedRoute"], message: "首选与备用须使用不同的 Provider" },
				]),
			),
		).toBe("首选与备用须使用不同的 Provider");
		const routeModelIssue = describeSaveRequestError(
			zodError([
				{ code: "too_small", path: ["auxiliaryAi", "sharedRoute", "preferred", "modelId"], message: "Too small" },
			]),
		);
		expect(routeModelIssue).toBe("模型 ID：不能为空");
		expect(
			describeSaveRequestError(
				zodError([
					{ origin: "number", code: "too_small", minimum: 1, inclusive: true, path: ["fallbackAfterMinutes"] },
				]),
			),
		).toBe("延期兜底（分钟）：不能小于 1");
		expect(
			describeSaveRequestError(
				zodError([
					{ origin: "number", code: "too_big", maximum: 60, inclusive: true, path: ["fallbackAfterMinutes"] },
				]),
			),
		).toBe("延期兜底（分钟）：不能大于 60");
		expect(
			describeSaveRequestError(
				zodError([{ origin: "string", code: "too_big", maximum: 200, path: ["profile", "defaultModelId"] }]),
			),
		).toBe("默认文本模型：不能超过 200 个字符");
	});
	it("非 JSON 的运行时中文错误原样保留", () => {
		expect(describeSaveRequestError(new Error("系统钥匙串不可用"))).toBe("系统钥匙串不可用");
		expect(describeSaveRequestError("not an error")).toBe("保存失败");
	});
});
