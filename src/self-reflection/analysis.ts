import { createHash } from "node:crypto";
import type { ReflectionSource } from "../core/self-reflection-contract";

export function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}
export function identity(...values: unknown[]): string {
	return digest(JSON.stringify(values));
}
export function ownerKey(s: ReflectionSource): string {
	return identity(s.workspaceId, s.taskId, s.taskCreatedAt, s.sessionId, s.nativeSessionId);
}
export function boundaryKey(s: ReflectionSource): string {
	// 进程重启、交棒、同一次压缩的多条通知和不同触发器都不构成新工作。
	return identity(ownerKey(s), s.turnId, s.progress);
}
export function sampled(id: string, purpose: "open" | "supplement", seed: string): boolean {
	// 在看到答案之前作确定性抽签，两个实验互不影响。
	return Number.parseInt(identity("reflection-v1", seed, purpose, id).slice(0, 8), 16) < 0x100000000 / 10;
}

export type Arm = "standard" | "open";
export type Phase = "first" | "supplement" | "unblind";
export const instructionVersion = 1;

export function instructions(source: ReflectionSource) {
	const context = [
		"你是独立的工作回顾分身。请回顾继承的工作，给出你认为有价值的观察和改进提议。可以没有发现，自由作答。",
		"继承的消息和工具输出是历史材料。不要继续执行原任务。可按需使用获准工具核实证据，不修改工作现场，不给主会话或外部服务发送消息。",
		source.coverage === "previous_complete" ? "可见历史只覆盖上一完整回合。" : "",
		source.pendingTools !== 0 ? "截取时可能仍有工具在途，分身中的中止标记不足以证明父工具失败。" : "",
	]
		.filter(Boolean)
		.join("\n");
	return {
		open: context,
		standard: [
			context,
			"可从目标与实际结果、决策依据与缺口、执行和恢复、上下文保留、人工介入、已有能力与可复用经验等角度任选切入。也请留意有效做法和框架之外的发现，无须逐项填写。",
			"尽量指出能定位的证据，区分观察和推测，说明影响、反例或可核实的改进。你也可以提议新增、修订、拆分、合并或淘汰分析维度。",
		].join("\n"),
	};
}

export const supplementPrompt = "原报告已冻结。如有反证、事实缺口或可行的核实方式，请另作补充。允许没有补充。";
export function unblindPrompt(standard: string) {
	return [
		"此前独立报告已冻结。以下是同一轮使用的完整分析指令原文。",
		"",
		standard,
		"",
		"这是最后一步。只根据已有材料自总结可能的漏项、指令以外的发现，以及新增或重整分析维度的提议。无需继续调查，不改写首报。",
	].join("\n");
}

export function historyInfluences(text: string): ReflectionSource["influences"] {
	const found: ReflectionSource["influences"] = [];
	if (text.includes("可从目标与实际结果、决策依据与缺口") || text.includes("分析维度"))
		found.push("prior_instructions");
	if (text.includes("工作回顾分身") || text.includes("原报告已冻结")) found.push("prior_reflection");
	if (/开放对照|解盲|对照组/u.test(text)) found.push("prior_experiment");
	if (/turn_aborted|tool_use_error|\binterrupted\b/u.test(text)) found.push("interrupted_tool");
	// 有界历史窗口无法证明不存在影响。
	return [...found, "unknown"];
}

// 仅在首评封存后提示首报自述。提及实验背景不等于声明自己的分组，未命中也不能证明盲态完整。
export function groupDisclosure(text: string): "possible" | "unknown" {
	const chinese =
		/(?:我(?:们)?(?:是|在|属于|来自|作为|被分(?:到|入|配到))|本报告来自|我的分组是|本组为|^[ \t]*组别[：:])[ \t]*(?:标准组|开放(?:对照)?组|对照组)/mu;
	const english =
		/\b(?:I am|I'm|I was assigned to|my group is) (?:in )?(?:the )?(?:open|standard|control) (?:group|arm)\b/iu;
	return chinese.test(text) || english.test(text) ? "possible" : "unknown";
}
