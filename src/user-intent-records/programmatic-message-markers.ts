import { splitKanbanWorkspacePreamble } from "deterministic-session-context-core/adapters";
import { legacyProgrammaticInjectionMarkerIn } from "deterministic-session-context-core/core";

import { hasProgramNotificationHeader } from "./program-notification-header";

const SESSION_REPORT_HEADER = /^\s*来自会话 [a-zA-Z0-9_-]+ 的 Agent 回报（程序化消息，不代表真人批准）：\r?\n\r?\n/u;

// 旧转录可能早于投递登记。只认发送方生成的固定开头，不用正文里的“跟进”“继续”等词推断。
// 后台事件第二行允许自定义；交接、旧 RVF 跟进等已有共享标记，只检查消息开头。
export function isKanbanProgramMessage(body: string): boolean {
	const firstLine = body.split("\n", 1)[0] ?? "";
	return (
		SESSION_REPORT_HEADER.test(body) ||
		/^\[(?:Agent(?: · [a-zA-Z0-9_-]{1,40})?|Programmatic)\]\r?\n/u.test(body) ||
		legacyProgrammaticInjectionMarkerIn(firstLine) !== null ||
		/^【所属执行后台事件：[^\n]+】\n/u.test(body) ||
		hasProgramNotificationHeader(body) ||
		/^【跨实例消息｜来自 [^\n]+】\r?\n/u.test(body) ||
		/^<kanban-(?:user-released-harness|restoration-deferred-harness)-notifications>\n/u.test(body) ||
		body.startsWith("请先核对这张卡已有的进展，按当前已确认的要求继续。不要重复已完成的工作。\n") ||
		body.startsWith("请先按上述路径读取冻结的提取上下文包（00-condensed-context.md）了解上游背景，") ||
		/^刚才(?:模型容量暂时不足|服务连接暂时中断)。请先核对上一步的真实执行结果，避免重复已完成的操作；/u.test(body)
	);
}

// 保留试用首发的历史格式。只能从同代卡片首条正文后识别，不按标题片段排除后续键入。
export const trialSuffix =
	/\r?\n\r?\n## (?:全局 Agent 试用|助理试用)的现行要求\r?\n依据 D-[0-9a-z]{4}@[1-9]\d*\r?\n如与原题面冲突，按下列现行要求执行。原有权限和限制不变。\r?\n\r?\n(?=\S|\s+\S)/u;
// 原生转录可能保留旧版的模型修订。只在首发边界识别，不能按现版本重新生成历史正文。
export const readinessSuffix =
	/(?:^|\r?\n\r?\n)## 启动前复核(?:修订|提示（程序追加）)\r?\n来源：开启复核 [a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}(?:，采集时间 |。)/iu;
// 参数启动只登记题面，延迟投递还可能登记 /plan 和 task-image-prompt.ts 生成的路径表。
export const IMAGE_PROMPT_HEADER =
	/^\s*(?:\/plan\s+)?Attached reference images:\r?\n(?:\d+\. [^\r\n]+\r?\n)+\r?\nTask:\r?\n/u;

// 启动时 Antigravity 会在指导前提升用户的 /skill，计划模式还会自动加 /plan。
// 沿用共享包的拆分。null 表示普通输入，空串表示看见了工作区头但找不到题面。
export function workspaceTaskBody(text: string): string | null {
	const start = text.trimStart().replace(/^(?:\/[a-z][\w:-]*\s+)+/u, "");
	if (!/^# Kanban Task Workspace(?:\s|$)/u.test(start)) return null;
	const split = splitKanbanWorkspacePreamble(start);
	return split.preamble ? split.taskBody : "";
}

// 这两种界面草稿由 buildBugReportBody 和部署核对跟进表单自动拼装，点击提交不证明整篇是键入。
export function isGeneratedTaskForm(body: string): boolean {
	return (
		(body.startsWith("## Bug 描述\n") && body.includes("\n\n### 环境信息（自动采集）\n- App 版本: ")) ||
		(body.startsWith("请根据以下来源背景和补充需求开展后续工作，先核查真实表现，不预设存在故障。\n\n## 来源\n") &&
			body.includes("\n\n## 选中的核对项（创建草稿时的快照）\n"))
	);
}
