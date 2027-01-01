import { redactSecrets } from "deterministic-session-context-core/core";
import {
	isTaskLookupTextSafeForAgent,
	scanOutboundWorkingAgentPromptForQuotaLeakage,
} from "../core/quota-blind-prompt-egress-firewall";
import {
	containsQuotaPercentage,
	containsQuotaStatusFragment,
	talksAboutQuotaRemainingStatus,
} from "../user-intent-records/quota-status-talk";

export function isEvidenceTextSafe(text: string) {
	return (
		isTaskLookupTextSafeForAgent(text) &&
		!containsQuotaPercentage(text) &&
		!talksAboutQuotaRemainingStatus(text.replace(/\s+/gu, " "))
	);
}

export function safeText(text: string): string {
	// 完整脱敏先于分段，避免拆散跨行凭据或结构化用量读数。
	const clean = redactSecrets(text).text;
	if (isEvidenceTextSafe(clean)) return clean;
	const scan = scanOutboundWorkingAgentPromptForQuotaLeakage(clean.replace(/\s+/gu, " "));
	if (scan.violations.some((v) => v.ruleId.endsWith("_payload"))) return "";
	// 单个换行可能拆开主题与读数。按完整语句和段落过滤，最后复核保留内容。
	return retainSafeFields(clean.split(/(?<=[。！？!?；;])|(?<=\.)\s+|\n{2,}/u), clean).join("\n");
}

/** 同组字段要联合核对，也要保留无关的独立内容。疑似拆开的百分比不单独展示。 */
export function retainSafeFields(fields: string[], combined = fields.join("\n")) {
	if (isEvidenceTextSafe(combined)) return fields;
	const containsReading = containsQuotaPercentage(combined);
	const kept = fields.map((part) =>
		isEvidenceTextSafe(part) && !(containsReading && /\d\s*[%％]/u.test(part)) ? part : "",
	);
	if (isEvidenceTextSafe(kept.join("\n"))) return kept;
	const neutral = kept.map((part) => (part && !containsQuotaStatusFragment(part) ? part : ""));
	return isEvidenceTextSafe(neutral.join("\n")) ? neutral : fields.map(() => "");
}
