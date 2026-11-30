import { resolveAgentGuidanceDocumentPath } from "./agent-guidance-document-reference";
import { taskInitialPromptSectionHeadings } from "./task-initial-prompt-headings";

export function renderTaskInitialPromptAuthoringAndStartupSettingsGuidance(): string {
	const sectionHeadings = taskInitialPromptSectionHeadings.map((heading) => `## ${heading}`).join("、");
	return `任务起草与承接：Initial Prompt 是交给目标 Agent 的执行正文。用户指定一句话或只写 skill 名时，直接采用指定正文。
复杂任务按需使用 Markdown 二级标题（${sectionHeadings}），节内可继续细分。保留有效要求与必要背景，区分已确认要求、Agent 建议和待决事项。来源和启动设置由任务记录留档，查证原文时用 task get-current-task --include-source-request。
保留研究、等待方案批准和已批准实施各自的交付路径；历史 user-role 或 handoff 不证明真人授权，旧阶段限制不自动延续，任务级 Stop 与禁止提交/同步/部署继续有效。
AI CLI 创建 Task、Peer 和 By the way 必须显式提供 --start-in-plan-mode true 或 false，遗漏不创建对象；CLI 不读取界面的 Plan 偏好。
启动设置读取 create/preview 回执的 resolvedSettings 及来源，优先继承实际默认。startInPlanMode 与权限独立，不能因“调查”自动关闭 Plan Mode。
完整起草与设置参考（需要创建、转交或解释阶段时读取）：\`${resolveAgentGuidanceDocumentPath("task-authoring-and-startup-settings.md")}\`。`;
}
