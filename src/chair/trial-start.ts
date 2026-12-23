import { TRPCError } from "@trpc/server";
import { submittedPromptSha256 } from "../agent-session-history/codex-prompt-submission-acceptance-reconciliation";
import { BACKLOG_TASK_START_READINESS_RECENT_TASK_MAXIMUM_AGE_MS } from "../backlog-task-start-readiness/backlog-task-start-readiness-assessment";
import type { RuntimeBoardCard } from "../core/api-contract";
import {
	isTaskLookupTextSafeForAgent,
	scanOutboundWorkingAgentPromptForQuotaLeakage,
} from "../core/quota-blind-prompt-egress-firewall";
import type { DecisionReference } from "../user-intent-records/decision-ledger";
import { containsQuotaPercentage, talksAboutQuotaRemainingStatus } from "../user-intent-records/quota-status-talk";
import {
	type DependentTask,
	isSameDependentTask,
	type loadTaskDecisionDependencies,
} from "../user-intent-records/task-decision-dependencies";
import type { UtteranceRecord } from "../user-intent-records/utterance-index";

function refuse(message: string): never {
	throw new TRPCError({ code: "PRECONDITION_FAILED", message });
}

// 原生转录用当时的主机显示名。只有浏览器来源使用持久实例号。
export function localTrialSources(utterances: readonly UtteranceRecord[], instanceId: string) {
	return utterances.filter((u) => u.agent !== "browser" || u.device === instanceId);
}

export type TrialTask = DependentTask & { instanceId: string };

/** 旧依据投影仅在所属实例内按卡号和创建时间聚合。先核对实例，再查项目与卡代次。 */
export function trialDependency(
	source: { instanceId: string; records: Awaited<ReturnType<typeof loadTaskDecisionDependencies>> },
	task: TrialTask,
	selected: DecisionReference | null,
	requireVersion: boolean,
) {
	if (!source.instanceId?.trim() || source.instanceId !== task.instanceId) refuse("试用卡与依据记录的所属实例不符。");
	const { records } = source;
	if (records.skippedRecordCount) refuse("工作依据没有读全，请先核对。");
	if (records.quoteDependencies.some((d) => isSameDependentTask(d.task, task)))
		refuse("这张卡已有独立的原话依据，试用只支持一条专属决定。");
	const refs = records.dependencies.filter((d) => isSameDependentTask(d.task, task));
	if (
		selected &&
		records.dependencies.some(
			(d) =>
				d.decisionId === selected.decisionId &&
				(d.task.workspaceId !== task.workspaceId || !isSameDependentTask(d.task, task)),
		)
	)
		refuse("这条要求也用于别的工作，不能在单卡试用中更改。");
	if (!refs.length) return null;
	const ref = refs[0];
	if (
		!selected ||
		refs.length !== 1 ||
		ref.decisionId !== selected.decisionId ||
		ref.task.workspaceId !== task.workspaceId
	)
		refuse("这张卡已有其他工作依据，试用只支持一条专属决定。");
	if (requireVersion && ref.version !== selected.version) refuse("这张卡还没有答复要求的变更，请先核对。");
	return ref;
}

export function assertDirectTrialStart(card: RuntimeBoardCard) {
	if (card.startInPlanMode) refuse("这张卡将在启动后再发送计划，暂不支持试用。请选直接开始工作的卡。");
	if (card.parentSessionId || card.taskAgentSessionInitialization)
		refuse("这张卡会接续或复制已有会话，请选从新会话开始的卡。");
	if (
		card.backlogTaskStartReadinessConditionsText?.trim() ||
		card.backlogTaskStartReadinessExecutionRevision ||
		Date.now() - card.createdAt >= BACKLOG_TASK_START_READINESS_RECENT_TASK_MAXIMUM_AGE_MS
	)
		refuse("这张卡需要先复核。请选创建未满 24 小时且没有开启条件的卡。");
}

export const TRIAL_REQUIREMENT_HEADER = "## 全局 Agent 试用的现行要求";

// 回执按 256 KiB 分页。为消息包装、转义与参数留余量，超限时不截断正文。
const maxBytes = 96 * 1024;
function checkText(text: string, extra = 0) {
	if (Buffer.byteLength(JSON.stringify(text)) + extra > maxBytes)
		refuse("原题、附件名和要求合在一起太长，不能完整发给执行卡。请先缩短。");
	if (
		text.includes("\u0000") ||
		!isTaskLookupTextSafeForAgent(text) ||
		!scanOutboundWorkingAgentPromptForQuotaLeakage(text).allowed ||
		containsQuotaPercentage(text) ||
		containsQuotaPercentage(text.replace(/\s+/gu, " ")) ||
		talksAboutQuotaRemainingStatus(text) ||
		talksAboutQuotaRemainingStatus(text.replace(/\s+/gu, " "))
	)
		refuse("这段要求或附件名不能发给执行卡，请先核对。");
}

export function trialPrompt(
	card: { prompt: string; title?: string; imageNames?: string[] },
	reference: string,
	content: string,
) {
	const prompt =
		`${card.prompt.trim()}\n\n${TRIAL_REQUIREMENT_HEADER}\n依据 ${reference}\n如与原题面冲突，按下列现行要求执行。原有权限和限制不变。\n\n本人原话中的附带提问由全局 Agent 回答。收到改口通知时也只执行明确的改动，不把附问当作指令。\n${content}`.trim();
	const images = card.imageNames ?? [];
	// 文件名既进入路径又以原名显示。临时目录实际产生后还要在进程启动之前复核。
	checkText([card.title, ...images, prompt, ...images].join("\n"), images.length * 1024);
	checkText([card.title, card.prompt, content].join("\n"));
	return prompt;
}

// Codex 直接启动保留正文，仅有附件时多一段由 task-image-prompt.ts 生成的路径表。
export function assertTrialHandedPrompt(actual: string, prompt: string, imageCount: number) {
	checkText(actual);
	if (!imageCount && actual === prompt) return;
	const prefix = "Attached reference images:\n";
	const suffix = `\n\nTask:\n${prompt}`;
	if (imageCount && actual.startsWith(prefix) && actual.endsWith(suffix)) {
		const lines = actual.slice(prefix.length, -suffix.length).split("\n");
		if (lines.length === imageCount && lines.every((line, i) => line.startsWith(`${i + 1}. /`))) return;
	}
	refuse("即将发送的首条消息与确认内容不符，已停止启动。");
}

export function trialPromptMatches(text: string, expected: string, handed: string | null) {
	if (handed && submittedPromptSha256(text) !== handed) return false;
	const normalized = text.replace(/\r\n/gu, "\n").trim();
	const separator = "\n\nTask:\n";
	const offset = normalized.startsWith("Attached reference images:\n") ? normalized.indexOf(separator) : -1;
	return submittedPromptSha256(offset < 0 ? normalized : normalized.slice(offset + separator.length)) === expected;
}
