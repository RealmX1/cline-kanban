// tRPC 输入校验失败时，客户端拿到的 error.message 是 zod issue 数组的 JSON。界面绝不直接显示它：
// 按字段路径映射成界面标签与中文说明；识别不了的给「输入不符合要求」加字段名。
import { MODEL_PROVIDER_ID_FORMAT_MESSAGE } from "@/utils/model-provider-id";

const FIELD_LABELS: Record<string, string> = {
	"profile.modelProviderId": "Provider ID",
	"profile.displayName": "显示名称",
	"profile.baseUrl": "Base URL",
	"profile.defaultModelId": "默认文本模型",
	"profile.credentialSource": "凭据来源",
	"profile.providerProtocol": "服务类型",
	"profile.alibabaWorkspaceId": "Workspace ID",
	"profile.alibabaRegion": "凭据地域",
	apiKey: "API Key",
	modelProviderId: "Provider ID",
	modelId: "模型 ID",
};

interface ZodIssueLike {
	code?: unknown;
	format?: unknown;
	path: unknown[];
}

function isZodIssueLike(value: unknown): value is ZodIssueLike {
	return typeof value === "object" && value !== null && Array.isArray((value as { path?: unknown }).path);
}

function parseZodIssues(message: string): ZodIssueLike[] | null {
	const trimmed = message.trim();
	if (!trimmed.startsWith("[")) return null;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		return Array.isArray(parsed) && parsed.length > 0 && parsed.every(isZodIssueLike) ? parsed : null;
	} catch {
		return null;
	}
}

function describeZodIssue(issue: ZodIssueLike): string {
	const path = issue.path.map(String).join(".");
	const label = FIELD_LABELS[path];
	if (!label) return `输入不符合要求（字段 ${path || "未知"}）`;
	if (path.endsWith("modelProviderId") && issue.code === "invalid_format")
		return `${label}：${MODEL_PROVIDER_ID_FORMAT_MESSAGE}`;
	if (issue.code === "invalid_format" && issue.format === "url") return `${label}：必须是有效的网址`;
	if (issue.code === "too_small") return `${label}：不能为空`;
	if (issue.code === "too_big") return `${label}：过长`;
	return `${label}：输入不符合要求`;
}

/** 把保存类请求的错误转成可直接显示的中文；非 zod JSON 的错误（运行时自己的中文文案）原样返回。 */
export function describeSaveRequestError(error: unknown, fallback = "保存失败"): string {
	const message = error instanceof Error ? error.message : "";
	if (!message) return fallback;
	const issues = parseZodIssues(message);
	if (!issues) return message;
	return [...new Set(issues.map(describeZodIssue))].join("；");
}
