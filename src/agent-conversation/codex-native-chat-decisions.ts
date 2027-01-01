import { createHash } from "node:crypto";
import { z } from "zod";
import type { AcpConnectionRuntimeHandlers } from "../acp-client-session/acp-client-connection-runtime";
import type { NativeDecision } from "../acp-client-session/acp-pending-user-decision-broker";
import type { CodexAppServerRequestPort } from "../codex-native-session-protocol/codex-native-conversation-history";
import type { CodexChatOwner } from "./codex-native-chat-owner";

const questions = z
	.array(
		z.object({
			id: z.string().min(1),
			header: z.string().nullish(),
			question: z.string().min(1),
			isSecret: z.literal(false).optional(),
			is_secret: z.literal(false).optional(),
			// GUI 以去掉首尾空白的标签提交答案，归一后仍须能唯一识别选项。
			options: z
				.array(
					z.object({
						label: z.string().trim().min(1),
						description: z
							.string()
							.nullish()
							.transform((v) => v ?? undefined),
					}),
				)
				.refine((options) => new Set(options.map((option) => option.label)).size === options.length)
				.nullish(),
			isOther: z.boolean().nullish(),
			is_other: z.boolean().nullish(),
			multiSelect: z.boolean().nullish(),
			multi_select: z.boolean().nullish(),
		}),
	)
	.min(1)
	.max(50);

// 会话回放与实时问卷必须遵循同一敏感字段和选项校验。
export function parseCodexNativeQuestions(value: unknown) {
	const parsed = questions.safeParse(value);
	if (
		!parsed.success ||
		new Set(parsed.data.map((q) => q.id)).size !== parsed.data.length ||
		parsed.data.some((q) => ["__proto__", "constructor", "prototype"].includes(q.id))
	)
		return null;
	return parsed.data.map((q) => ({
		id: q.id,
		...(q.header ? { header: q.header } : {}),
		question: q.question,
		options: q.options ?? [],
		multiple: (q.multiSelect ?? q.multi_select) === true,
		freeText: !q.options?.length || (q.isOther ?? q.is_other) === true,
	}));
}

const choices = [
	{ optionId: "accept", label: "允许本次", kind: "allow_once" },
	{ optionId: "decline", label: "拒绝", kind: "reject_once" },
];

// 仅包含本机生成的固定提示，不携带原始请求参数。
export class CodexNativeInteractionError extends Error {}

export async function handleNativeRequest(input: {
	handlers: AcpConnectionRuntimeHandlers;
	taskId: string;
	threadId: string;
	method: string;
	parameters: Record<string, unknown>;
	requestId: string;
	replyWritten: Promise<boolean>;
	fileChanges?: string;
	binding: CodexChatOwner;
	port: CodexAppServerRequestPort;
	assertCurrent: () => void;
}) {
	const { method, parameters: p, binding, requestId, handlers } = input;
	if (!handlers.onNativeDecision) throw new Error("未连接原生待答中心。");
	const key = JSON.stringify([binding.state.generation, input.threadId, p.turnId, requestId]);
	const decision: NativeDecision = {
		requestId,
		replyWritten: input.replyWritten,
		kind: "tool_permission",
		options: choices,
		promptMarkdown: "",
		claim: async (resolution) => {
			// Codex 只接收明确选择或问卷答案。中断走 turn/interrupt，不能把取消写成已认领。
			if (resolution.outcome !== "selected") throw new Error("请明确回答 Codex 的请求，或中断当前回合。");
			input.assertCurrent();
			await binding.verify(input.port);
			input.assertCurrent();
			binding.state.decisions ??= {};
			const seen = binding.state.decisions;
			if (seen[key]) throw new Error("此原生请求已认领，未重复提交。");
			seen[key] = "claimed";
			// 只保留答复意图的指纹，恢复时不自动重放授权或私人文字。
			const intent = createHash("sha256")
				.update(JSON.stringify([key, resolution]))
				.digest("hex");
			binding.state.lastIntent = intent;
			try {
				await binding.save();
				input.assertCurrent();
			} catch (error) {
				// 尚未向 socket 返回答复，允许用户在恢复后重新认领同一请求。
				if (seen[key] === "claimed") {
					delete seen[key];
					if (binding.state.lastIntent === intent) delete binding.state.lastIntent;
					await binding.save().catch(() => binding.invalidate());
				}
				throw error;
			}
		},
	};
	if (method === "item/tool/requestUserInput") {
		const parsed = parseCodexNativeQuestions(p.questions);
		if (!parsed) throw new CodexNativeInteractionError("不支持敏感或格式不明的问题。");
		decision.kind = "elicitation_form";
		decision.promptMarkdown = "请回答 Codex 的问题";
		decision.options = [];
		decision.questions = parsed;
		if (typeof p.turnId === "string") decision.nativeTurnId = p.turnId;
		if (typeof p.itemId === "string") decision.nativeItemId = p.itemId;
	} else if (
		method === "item/commandExecution/requestApproval" ||
		method === "item/fileChange/requestApproval" ||
		method === "item/permissions/requestApproval"
	) {
		const permissions = method === "item/permissions/requestApproval";
		const fileChange = method === "item/fileChange/requestApproval";
		if (fileChange && !input.fileChanges)
			decision.options = choices.filter((option) => option.optionId === "decline");
		if (method === "item/commandExecution/requestApproval") {
			const available = p.availableDecisions;
			if (Array.isArray(available)) {
				decision.options = choices.filter((option) => available.includes(option.optionId));
				if (!decision.options.length) throw new CodexNativeInteractionError("命令审批未提供可用的单次答复。");
			}
			if (p.kind === "execCommandInput") throw new CodexNativeInteractionError("暂不支持向既有命令输入内容。");
		}
		if (
			permissions &&
			!z
				.strictObject({ fileSystem: z.unknown().optional(), network: z.unknown().optional() })
				.safeParse(p.permissions).success
		)
			throw new CodexNativeInteractionError("未知权限范围。");
		const details = permissions
			? JSON.stringify(p.permissions, null, 2)
			: [
					fileChange ? (input.fileChanges ?? "未能核验本次修改的路径和内容，只能拒绝。") : undefined,
					p.command,
					p.cwd,
					p.grantRoot,
					p.reason,
					p.additionalPermissions ? JSON.stringify(p.additionalPermissions) : undefined,
				]
					.filter((v) => typeof v === "string")
					.join("\n");
		if (!details) throw new CodexNativeInteractionError("原生审批缺少请求内容。");
		decision.promptMarkdown = [
			permissions ? "授权本回合使用以下权限" : fileChange ? "允许这次文件修改" : "允许执行这条命令",
			details
				.split("\n")
				.map((s) => `    ${s}`)
				.join("\n"),
		].join("\n\n");
	} else throw new CodexNativeInteractionError("未知原生请求，未授权。");
	const resolution = await handlers.onNativeDecision(input.taskId, decision);
	input.assertCurrent();
	if (resolution.outcome !== "selected" || binding.state.decisions?.[key] !== "claimed")
		throw new Error("审批已撤回或未认领。");
	const approved = resolution.optionId === "accept";
	await binding.verify(input.port);
	input.assertCurrent();
	if (binding.state.decisions?.[key]) {
		binding.state.decisions[key] = "writing";
		await binding.save();
		input.assertCurrent();
	}
	if (decision.questions)
		return {
			answers: Object.fromEntries(
				Object.entries(resolution.answers ?? {}).map(([id, answers]) => [id, { answers }]),
			),
		};
	if (method === "item/permissions/requestApproval")
		return { permissions: approved ? p.permissions : {}, scope: "turn" };
	return { decision: approved ? "accept" : "decline" };
}
