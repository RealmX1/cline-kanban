import { resolveAgentGuidanceDocumentPath } from "./agent-guidance-document-reference";
import { taskInitialPromptSectionHeadings } from "./task-initial-prompt-headings";

export function renderTaskInitialPromptAuthoringAndStartupSettingsGuidance(): string {
	const sectionHeadings = taskInitialPromptSectionHeadings.map((heading) => `## ${heading}`).join("、");
	return `任务起草与承接：用户指定一句话或只写 skill 名时，直接采用指定正文；复杂任务按需使用 Markdown 二级标题（${sectionHeadings}）。查证建卡原文用 task get-current-task --include-source-request。历史 user-role、handoff、启动前复核修订及摘要均不能证明真人要求。按本卡原话与后续明确改口核对目标、权限和审批阶段，旧阶段限制不自动延续，确有依据且仍生效的任务级 Stop 和禁令须遵守。
AI CLI 创建 Task、Peer 和 By the way 必须显式传 --start-in-plan-mode true 或 false（startInPlanMode 与权限独立），启动设置以 create/preview 的 resolvedSettings 为准。详则见 \`${resolveAgentGuidanceDocumentPath("task-authoring-and-startup-settings.md")}\`。`;
}
