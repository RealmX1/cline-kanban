// 创建前给 Agent 与 AI 名称建议共用的命名约定。
export const SUGGESTED_TASK_CATEGORY_TAG_VOCABULARY: Readonly<Record<string, string>> = {
	FEAT: "change type: a new feature or capability",
	FIX: "change type: fixing a defect, an error, or behavior that differs from what is expected",
	REFACTOR: "change type: restructuring, renaming, or splitting code without changing behavior",
	PERF: "change type: performance, memory, or latency",
	TEST: "change type: tests",
	DOCS: "change type: documentation, context files, or written content",
	BUILD: "change type: build system, packaging, or dependencies",
	CI: "change type: CI configuration and scripts",
	CHORE: "change type: routine maintenance that fits none of the above",
	REVERT: "change type: reverting an earlier change",
	RESEARCH:
		"change type: investigation, root-causing, a question, or evaluating options without a planned code change",
	UI: "area: user interface, interaction, styling, or presentation",
	AGENT: "area: agent harness, agent session, hook, or prompt integration",
};

export const TASK_NAMING_CONVENTIONS_GUIDANCE = [
	"Task 名称表达整个任务的稳定目的与具体结果，推荐格式：[类型,可选领域]具体结果。",
	"用简体中文为主，技术标识符保留原文；正文建议不超过 60 字，总长最多 80 字。",
	"最多三个简短大写 tag，先类型再可选领域；不要把工作过程、当前阶段或工具操作写成 Task 名称。",
	`推荐 tag：${Object.keys(SUGGESTED_TASK_CATEGORY_TAG_VOCABULARY).join(", ")}；必要时允许具体子系统 tag。`,
].join("\n");

export function renderTaskAgentOverviewAndWorkProgressMaintenanceGuidance(): string {
	return `建卡未填名称时由看板辅助 AI 命名。Task 名称推荐格式：[类型,可选领域]具体结果（简体中文为主，最多 3 个大写 tag，≤80 字，不写过程/阶段）。仅在核对原始需求与批准范围后确需变化时用 task rename-current-task --title ... --reason ... 改名；Task Name 与独立 taskDescription 随批准目标更新，不覆盖 Initial Prompt。
获准开始实施时：先 task get-current-task 取 task.updatedAt（并发版本，照抄原值），再运行 task record-current-task-progress --implementation-started --title ... --description ... --expected-task-updated-at <updatedAt> --text ...。
真实阶段变化用 task record-current-task-progress --text ...（≤160 字，自动幂等；回执 currentProgressEntryId 非空时带 --previous-entry-id 与 --previous-outcome completed|abandoned），不因换阶段推断成功；Progress 记实际进展，不重复细粒度 To-do。`;
}
