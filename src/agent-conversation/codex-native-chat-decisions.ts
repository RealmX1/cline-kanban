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
			question: z.string().min(1),
			isSecret: z.literal(false).optional(),
			options: z.array(z.object({ label: z.string().min(1), description: z.string().optional() })).nullish(),
			isOther: z.boolean().optional(),
			multiSelect: z.boolean().optional(),
		}),
	)
	.min(1)
	.max(50);
const choices = [
	{ optionId: "accept", label: "允许本次", kind: "allow_once" },
	{ optionId: "decline", label: "拒绝", kind: "reject_once" },
];

export async function handleNativeRequest(input: {
	handlers: AcpConnectionRuntimeHandlers;
	taskId: string;
	threadId: string;
	method: string;
	parameters: Record<string, unknown>;
	requestId: string;
	binding: CodexChatOwner;
	port: CodexAppServerRequestPort;
	assertCurrent: () => void;
}) {
	const { method, parameters: p, binding, requestId, handlers } = input;
	if (!handlers.onNativeDecision) throw new Error("未连接原生待答中心。");
	const key = JSON.stringify([binding.state.generation, input.threadId, p.turnId, requestId]);
	const decision: NativeDecision = {
		requestId,
		kind: "tool_permission",
		options: choices,
		promptMarkdown: "",
		claim: async (resolution) => {
			input.assertCurrent();
			await binding.verify(input.port);
			input.assertCurrent();
			binding.state.decisions ??= {};
			const seen = binding.state.decisions;
			if (seen[key]) throw new Error("此原生请求已认领，未重复提交。");
			seen[key] = "claimed";
			// 只保留答复意图的指纹，恢复时不自动重放授权或私人文字。
			binding.state.lastIntent = createHash("sha256")
				.update(JSON.stringify([key, resolution]))
				.digest("hex");
			await binding.save();
			input.assertCurrent();
		},
	};
	if (method === "item/tool/requestUserInput") {
		const parsed = questions.safeParse(p.questions);
		if (
			!parsed.success ||
			new Set(parsed.data.map((q) => q.id)).size !== parsed.data.length ||
			parsed.data.some((q) => ["__proto__", "constructor", "prototype"].includes(q.id))
		)
			throw new Error("不支持敏感或格式不明的问题。");
		decision.kind = "elicitation_form";
		decision.promptMarkdown = "请回答 Codex 的问题";
		decision.options = [];
		decision.questions = parsed.data.map((q) => ({
			id: q.id,
			question: q.question,
			options: q.options ?? [],
			multiple: q.multiSelect === true,
			freeText: !q.options?.length || q.isOther === true,
		}));
	} else if (
		method === "item/commandExecution/requestApproval" ||
		method === "item/fileChange/requestApproval" ||
		method === "item/permissions/requestApproval"
	) {
		const permissions = method === "item/permissions/requestApproval";
		if (method === "item/commandExecution/requestApproval") {
			const available = p.availableDecisions;
			if (Array.isArray(available)) {
				decision.options = choices.filter((option) => available.includes(option.optionId));
				if (!decision.options.length) throw new Error("命令审批未提供可用的单次答复。");
			}
			if (p.kind === "execCommandInput") throw new Error("暂不支持向既有命令输入内容。");
		}
		if (
			permissions &&
			!z
				.strictObject({ fileSystem: z.unknown().optional(), network: z.unknown().optional() })
				.safeParse(p.permissions).success
		)
			throw new Error("未知权限范围。");
		const details = permissions
			? JSON.stringify(p.permissions, null, 2)
			: [
					p.command,
					p.cwd,
					p.grantRoot,
					p.reason,
					p.additionalPermissions ? JSON.stringify(p.additionalPermissions) : undefined,
				]
					.filter((v) => typeof v === "string")
					.join("\n");
		if (!details && method !== "item/fileChange/requestApproval") throw new Error("原生审批缺少请求内容。");
		decision.promptMarkdown = [
			permissions
				? "授权本回合使用以下权限"
				: method === "item/fileChange/requestApproval"
					? "允许这次文件修改"
					: "允许执行这条命令",
			details
				.split("\n")
				.map((s) => `    ${s}`)
				.join("\n"),
		].join("\n\n");
	} else throw new Error("未知原生请求，未授权。");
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
