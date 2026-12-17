// tRPC 输入校验失败时，客户端拿到的 error.message 是 zod issue 数组的 JSON。界面绝不直接显示它：
// 后端自带的中文说明（custom refine 等）原样使用；其余按字段路径映射成界面标签与中文说明；
// 识别不了的只给通用中文说明，不向用户暴露内部字段路径。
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

// 整窗 Save（saveSettings）等嵌套路径按最后一段字段名映射，例如 auxiliaryAi.sharedRoute.preferred.modelId。
const FIELD_LABELS_BY_LAST_PATH_SEGMENT: Record<string, string> = {
	modelId: "模型 ID",
	modelProviderId: "Provider ID",
	fallbackAfterMinutes: "延期兜底（分钟）",
	speechVoice: "音色",
	speechStyleInstruction: "播报风格说明",
};

const CHINESE_TEXT_PATTERN = /[\u4e00-\u9fff]/u;

interface ZodIssueLike {
	code?: unknown;
	format?: unknown;
	message?: unknown;
	/** zod v4 too_small/too_big 的取值类别：number、string、array 等。 */
	origin?: unknown;
	minimum?: unknown;
	maximum?: unknown;
	inclusive?: unknown;
	path: unknown[];
}

// 数值越界说「不能小于/不能大于」边界；字符串说「不能为空/不能超过 N 个字符」；其余给通用说明。
function describeSizeIssue(issue: ZodIssueLike): string {
	const isTooSmall = issue.code === "too_small";
	const bound = isTooSmall ? issue.minimum : issue.maximum;
	const exclusive = issue.inclusive === false;
	if (issue.origin === "number" && (typeof bound === "number" || typeof bound === "bigint")) {
		if (isTooSmall) return exclusive ? `必须大于 ${bound}` : `不能小于 ${bound}`;
		return exclusive ? `必须小于 ${bound}` : `不能大于 ${bound}`;
	}
	if (issue.origin === "string" && typeof bound === "number") {
		if (isTooSmall) return bound <= 1 ? "不能为空" : `至少需要 ${bound} 个字符`;
		return `不能超过 ${bound} 个字符`;
	}
	return isTooSmall ? "不能为空" : "过长";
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
	if (typeof issue.message === "string" && CHINESE_TEXT_PATTERN.test(issue.message)) return issue.message;
	const path = issue.path.map(String).join(".");
	const label = FIELD_LABELS[path] ?? FIELD_LABELS_BY_LAST_PATH_SEGMENT[String(issue.path.at(-1) ?? "")];
	if (!label) return "输入不符合要求，请检查后重试";
	if (path.endsWith("modelProviderId") && issue.code === "invalid_format")
		return `${label}：${MODEL_PROVIDER_ID_FORMAT_MESSAGE}`;
	if (issue.code === "invalid_format" && issue.format === "url") return `${label}：必须是有效的网址`;
	if (issue.code === "too_small" || issue.code === "too_big") return `${label}：${describeSizeIssue(issue)}`;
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
