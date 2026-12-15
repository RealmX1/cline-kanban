import { describe, expect, it } from "vitest";
import {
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
		expect(describeSaveRequestError(zodError([{ code: "custom", path: ["profile", "unknownField"] }]))).toBe(
			"输入不符合要求（字段 profile.unknownField）",
		);
	});
	it("非 JSON 的运行时中文错误原样保留", () => {
		expect(describeSaveRequestError(new Error("系统钥匙串不可用"))).toBe("系统钥匙串不可用");
		expect(describeSaveRequestError("not an error")).toBe("保存失败");
	});
});
