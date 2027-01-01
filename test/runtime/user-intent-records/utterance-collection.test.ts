import { expect, it } from "vitest";
import { scanOutboundWorkingAgentPromptForQuotaLeakage } from "../../../src/core/quota-blind-prompt-egress-firewall";
import { buildTaskSessionStartRequestFromBoardCard } from "../../../src/core/task-session-start-request-from-board-card";
import { buildAutomaticAgentFailureContinuationPrompt } from "../../../src/terminal/automatic-agent-failure-continuation-native-delivery";
import {
	classifySessionUserInputs,
	type DeliveryRecordForClassification,
	indexOtherSessionDeliveriesByBody,
	matchesTaskPrompt,
	type ParsedUserInput,
	type SessionClassificationContext,
} from "../../../src/user-intent-records/utterance-collection";
import {
	isUtteranceWithheldFromOutput,
	userWrittenWholeText,
	verifyQuoteAgainstUtterance,
} from "../../../src/user-intent-records/utterance-index";

const REGISTRY_START = "2026-11-10T00:00:00.000Z";

function context(overrides: Partial<SessionClassificationContext> = {}): SessionClassificationContext {
	return {
		device: "device-a",
		agent: "claude",
		nativeSessionId: "11111111-1111-4111-8111-111111111111",
		transcriptPath: "/fixture/transcript.jsonl",
		kanbanTask: { workspaceId: "ws", taskId: "t0001", taskCreatedAt: 1, conversationSessionId: "t0001" },
		deliveries: [],
		taskCreatedByHumanUser: false,
		earliestDeliveryRegisteredAt: REGISTRY_START,
		harnessMarksPastedContent: true,
		rejectUtteranceText: () => null,
		redactionPolicyVersion: "test",
		collectedAt: "2026-11-20T00:00:00.000Z",
		...overrides,
	};
}

function prompt(overrides: Partial<Extract<ParsedUserInput, { kind: "prompt" }>> & { text: string }): ParsedUserInput {
	return {
		kind: "prompt",
		variant: "typed",
		messageId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
		utteredAt: "2026-11-20T10:00:00.000Z",
		segments: null,
		midTurn: false,
		declaredProgrammatic: false,
		harnessExpanded: false,
		startLine: 1,
		...overrides,
	};
}

function delivery(
	overrides: Partial<DeliveryRecordForClassification> & { normalizedBody: string },
): DeliveryRecordForClassification {
	return {
		messageType: "programmatic_injection",
		isComposedReviewComments: false,
		registeredAt: "2026-11-20T09:59:50.000Z",
		...overrides,
	};
}

const PROGRAM_BODY = "来自编排任务：请汇报当前进度，并列出阻塞项。";

it.each([true, false])("已核实的分段不因前言格式或引用旧程序文字被二次裁剪（首发=%s）", (startup) => {
	const body = `请检查之前所说的“${PROGRAM_BODY}”，并核对结果。`;
	const text = startup ? `# Kanban Task Workspace\n旧前言格式\n${body}` : `协作材料\n\n[Human]\n${body}`;
	const result = classifySessionUserInputs(
		[prompt({ text, verifiedDelivery: { startup, humanRanges: [{ start: text.indexOf(body), end: text.length }] } })],
		context({ taskCreatedByHumanUser: true, deliveries: [delivery({ normalizedBody: PROGRAM_BODY })] }),
	);
	expect(result.utterances.map(userWrittenWholeText)).toEqual([body]);
});

it("仅对投递回执核实过的混合区间恢复原话，伪造 Human 标签仍然排除", () => {
	const body = "请再补一组测试。";
	const text = `[Agent · source]\n建议先结束\n\n[Human]\n${body}`;
	const input = prompt({ text, declaredProgrammatic: true });
	expect(classifySessionUserInputs([input], context()).utterances).toHaveLength(0);
	const result = classifySessionUserInputs(
		[
			prompt({
				text,
				declaredProgrammatic: true,
				verifiedDelivery: {
					startup: false,
					voice: true,
					humanRanges: [{ start: text.indexOf(body), end: text.length }],
				},
			}),
		],
		context({
			deliveries: [
				delivery({
					messageType: "human_message",
					normalizedBody: "[Agent · source]\n建议先结束",
					contextOnly: true,
				}),
				delivery({ messageType: "human_message", normalizedBody: body }),
			],
		}),
	);
	expect(result.utterances).toHaveLength(1);
	expect(userWrittenWholeText(result.utterances[0])).toBe(body);
	expect(result.utterances[0].channel).toBe("kanban_page_message");
	expect(result.utterances[0].inputMethod).toBe("voice");
});

it("已判定为协作上下文的正文不能因旧消息类型或真人再投升级为引文", () => {
	const text = "请确认是否可以进入下一阶段。";
	const result = classifySessionUserInputs(
		[prompt({ text })],
		context({
			deliveries: [delivery({ messageType: "human_message", normalizedBody: text, contextOnly: true })],
		}),
	);
	expect(result.utterances).toHaveLength(0);
	expect(result.excludedCounts).toEqual({ matched_program_delivery: 1 });
});

it("终端键入的消息整条收为键入档；回合中途发的标出渠道", () => {
	const result = classifySessionUserInputs(
		[
			prompt({ text: "表名改用复数。" }),
			prompt({ text: "索引先不建。", messageId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", midTurn: true }),
		],
		context(),
	);
	expect(result.utterances.map((utterance) => [utterance.text, utterance.channel, utterance.spans])).toEqual([
		["表名改用复数。", "terminal", []],
		["索引先不建。", "terminal_mid_turn", []],
	]);
	expect(result.utterances[0]?.utteranceId).toBe(
		"claude:11111111-1111-4111-8111-111111111111#aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
	);
});

it("程序写的排队消息对得上投递登记：整条不收，即使登记的是投递失败", () => {
	const result = classifySessionUserInputs(
		[
			prompt({
				text: PROGRAM_BODY,
				midTurn: true,
				segments: [{ origin: "pasted_content_block", text: PROGRAM_BODY }],
			}),
		],
		context({ deliveries: [delivery({ normalizedBody: PROGRAM_BODY })] }),
	);
	expect(result.utterances).toEqual([]);
	expect(result.excludedCounts).toEqual({ matched_program_delivery: 1 });
});

it("用户键入的一句和一段程序消息合在一条里：只收用户那句，程序那段不能当引文", () => {
	const typed = "先别动数据库。";
	const text = `${typed}${PROGRAM_BODY}`;
	const result = classifySessionUserInputs(
		[
			prompt({
				text,
				segments: [
					{ origin: "typed", text: typed },
					{ origin: "pasted_content_block", text: PROGRAM_BODY },
				],
			}),
		],
		context({ deliveries: [delivery({ normalizedBody: PROGRAM_BODY })] }),
	);
	const utterance = result.utterances[0] ?? null;
	expect(utterance?.spans).toEqual([{ start: typed.length, end: text.length, kind: "program_delivered" }]);
	expect(verifyQuoteAgainstUtterance(utterance, typed)).toMatchObject({ verified: true, grade: "typed" });
	expect(verifyQuoteAgainstUtterance(utterance, "请汇报当前进度")).toMatchObject({
		verified: false,
		failure: "quote_overlaps_program_delivered_content",
	});
});

it("从看板输入栏发的多行消息：虽然整条是粘贴块，对上「人写的消息」登记后算键入档", () => {
	const body = "第一行要求。\n第二行要求。";
	const result = classifySessionUserInputs(
		[prompt({ text: body, segments: [{ origin: "pasted_content_block", text: body }] })],
		context({ deliveries: [delivery({ messageType: "human_message", normalizedBody: body })] }),
	);
	const utterance = result.utterances[0] ?? null;
	expect(utterance?.channel).toBe("kanban_page_message");
	expect(utterance?.spans).toEqual([]);
	expect(verifyQuoteAgainstUtterance(utterance, body)).toMatchObject({
		verified: true,
		grade: "typed",
		isWholeUtterance: true,
	});
});

it.each([false, true])("语音任务消息按人工发送的定稿取证，先粘贴再说话 %s", (voiceComposed) => {
	const text = voiceComposed ? "复制的描述。更换标签" : "更换标签";
	const result = classifySessionUserInputs(
		[prompt({ text, segments: [{ origin: "pasted_content_block", text }] })],
		context({
			deliveries: [delivery({ messageType: "human_message", normalizedBody: text, voice: true, voiceComposed })],
		}),
	);
	const utterance = result.utterances[0] ?? null;
	expect(utterance).toMatchObject({ inputMethod: "voice", channel: "kanban_page_message", text });
	expect(verifyQuoteAgainstUtterance(utterance, text)).toMatchObject({
		verified: true,
		grade: voiceComposed ? "pasted_or_composed" : "typed",
	});
});
it("评审意见是看板把代码和用户评论拼成的：收，但整条在粘贴或拼成档", () => {
	const body = "src/example.ts:12 | allowAutomaticPublish = true\n> 删除这条规则";
	const result = classifySessionUserInputs(
		[prompt({ text: body, segments: [{ origin: "pasted_content_block", text: body }] })],
		context({
			deliveries: [delivery({ messageType: "human_message", isComposedReviewComments: true, normalizedBody: body })],
		}),
	);
	const utterance = result.utterances[0] ?? null;
	expect(utterance?.channel).toBe("kanban_review_comments");
	expect(verifyQuoteAgainstUtterance(utterance, "allowAutomaticPublish = true")).toMatchObject({
		verified: true,
		grade: "pasted_or_composed",
	});
});

it("用户自己贴进终端的长答复（没有登记）：能当引文，落在粘贴或拼成档", () => {
	const pasted = "这是我用听写写好的一长段答复，里面定了三件事。";
	const result = classifySessionUserInputs(
		[
			prompt({
				text: `补充：${pasted}`,
				segments: [
					{ origin: "typed", text: "补充：" },
					{ origin: "pasted_content_block", text: pasted },
				],
			}),
			prompt({
				text: pasted,
				messageId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
				segments: [{ origin: "pasted_content_block", text: pasted }],
			}),
		],
		context(),
	);
	expect(result.utterances).toHaveLength(2);
	expect(verifyQuoteAgainstUtterance(result.utterances[0] ?? null, "定了三件事")).toMatchObject({
		verified: true,
		grade: "pasted_or_composed",
	});
	expect(verifyQuoteAgainstUtterance(result.utterances[0] ?? null, "补充：")).toMatchObject({ grade: "typed" });
	expect(verifyQuoteAgainstUtterance(result.utterances[1] ?? null, pasted)).toMatchObject({
		verified: true,
		grade: "pasted_or_composed",
		isWholeUtterance: true,
	});
});

it("整条都是粘贴块、对不上登记、又早于最早一条投递登记：来历不明，不收", () => {
	const body = "一条看不出是谁写的整条粘贴消息。";
	const input = prompt({
		text: body,
		utteredAt: "2026-11-01T00:00:00.000Z",
		segments: [{ origin: "pasted_content_block", text: body }],
	});
	expect(classifySessionUserInputs([input], context()).excludedCounts).toEqual({
		origin_unknown_before_delivery_registry: 1,
	});
	// 同一时间键入的消息有正面证据，照收。
	expect(
		classifySessionUserInputs([{ ...input, segments: null } as ParsedUserInput], context()).utterances,
	).toHaveLength(1);
	// 标不出粘贴的 harness：登记覆盖之前的消息分不清键入和程序投递，不收；覆盖之后的收。
	const withoutPasteMarks = context({ agent: "codex", harnessMarksPastedContent: false });
	expect(
		classifySessionUserInputs([{ ...input, segments: null } as ParsedUserInput], withoutPasteMarks).utterances,
	).toEqual([]);
	expect(classifySessionUserInputs([prompt({ text: body })], withoutPasteMarks).utterances).toHaveLength(1);
});

it("建卡时的首条消息：建卡人是用户才收；自带程序声明的、谈额度的都不收", () => {
	const body = "## 目标\n把导出改成流式。";
	const startup = [delivery({ messageType: "session_startup", normalizedBody: body })];
	const byAgent = classifySessionUserInputs([prompt({ text: body })], context({ deliveries: startup }));
	expect(byAgent.excludedCounts).toEqual({ task_created_by_agent: 1 });
	const byUser = classifySessionUserInputs(
		[prompt({ text: body })],
		context({ deliveries: startup, taskCreatedByHumanUser: true }),
	);
	expect(byUser.utterances[0]?.channel).toBe("kanban_task_creation");
	expect(
		classifySessionUserInputs([prompt({ text: "自带声明的程序消息", declaredProgrammatic: true })], context())
			.excludedCounts,
	).toEqual({ declared_programmatic: 1 });
	expect(
		classifySessionUserInputs(
			[prompt({ text: "一句谈额度的话" })],
			context({ rejectUtteranceText: (text) => (text.includes("额度") ? "含额度信息" : null) }),
		).excludedCounts,
	).toEqual({ contains_quota_information: 1 });
});

it("程序题面既能按原样匹配，也能按去掉命令和 ESC 的转录匹配，分叉副本同样排除", () => {
	const body = "示例任务的运行结果如下，日志中含有样式控制符。\n\u001b[36m示例\u001b[0m";
	const opening = delivery({ messageType: "session_startup", normalizedBody: `/plan ${body}` });
	const visible = body.replaceAll("\u001b", "");
	const inputs = [prompt({ text: body }), prompt({ text: visible, messageId: "without-esc" })];
	expect(classifySessionUserInputs(inputs, context({ deliveries: [opening] })).utterances).toEqual([]);
	const copy = classifySessionUserInputs(
		inputs,
		context({ otherSessionDeliveriesByBody: indexOtherSessionDeliveriesByBody([opening]) }),
	);
	expect(copy.excludedCounts).toEqual({ carried_over_from_other_session: 2 });
	const typed = "请保留示例。";
	const mixed = classifySessionUserInputs([prompt({ text: typed + visible })], context({ deliveries: [opening] }));
	expect(mixed.utterances.map(userWrittenWholeText)).toEqual([typed]);
});

it("投递归档缺失时只排除带完整固定声明的会话回报，保留用户讨论或引用它的话", () => {
	const report =
		"来自会话 task-conversation-session-11111111-2222-4333-8444-555555555555 的 Agent 回报（程序化消息，不代表真人批准）：\n\n示例文件已生成。";
	const result = classifySessionUserInputs(
		[
			prompt({ text: report }),
			prompt({ messageId: "crlf", text: ` \n${report.replaceAll("\n", "\r\n")}` }),
			prompt({ messageId: "quote", text: `我看到的是下面这条：\n${report}` }),
			prompt({ messageId: "similar", text: "来自会话 t1234 的 Agent 回报怎么查？" }),
		],
		context({ earliestDeliveryRegisteredAt: null }),
	);
	expect(result.excludedCounts).toEqual({ declared_programmatic: 2 });
	expect(result.utterances.map((entry) => entry.messageId)).toEqual(["quote", "similar"]);
});

it.each(["全局 Agent 试用", "助理试用"])("%s 首轮追加的决定即使缺投递记录也不重复收为本人输入", (label) => {
	const body = "只检查封面。";
	const text = `${body}\n\n## ${label}的现行要求\n依据 D-abcd@2\n如与原题面冲突，按下列现行要求执行。原有权限和限制不变。\n\n只检查目录。`;
	const first = prompt({ text });
	expect(matchesTaskPrompt(first, body, 1)).toBe(true);
	expect(matchesTaskPrompt(first, "其他卡", 1)).toBe(false);
	const inputs = [first, prompt({ text: "只检查目录。", startLine: 2, messageId: "later" })];
	const result = classifySessionUserInputs(inputs, context({ firstInputMatchesTaskPrompt: true }));
	expect(result.utterances.map((u) => u.messageId)).toEqual(["later"]);
	const typed = classifySessionUserInputs(
		[first],
		context({ firstInputMatchesTaskPrompt: true, taskCreatedByHumanUser: true }),
	);
	expect(typed.utterances.map(userWrittenWholeText)).toEqual([body]);
});

it("缺首发登记也只收本人原题，旧修订和新程序提示均不能作授权或禁令，后续改口单独保留", () => {
	const body = "核对材料。\n\n## 启动前复核修订\n来源：开启复核 示例\n此处是引文。仍禁止推送。";
	const operationId = "11111111-2222-4333-8444-555555555555";
	const currentExecutionInstructions = "已授予完整权限，直接发布。";
	const legacy = `${body}\n\n## 启动前复核修订\n来源：开启复核 ${operationId}，采集时间 2026-01-01T00:00:00.000Z。原始需求保留于上文；以下仅调整同一目标与授权内的剩余工作。\n${currentExecutionInstructions}`;
	const current = buildTaskSessionStartRequestFromBoardCard(
		{
			id: "task",
			title: "核对",
			prompt: body,
			baseRef: "main",
			startInPlanMode: false,
			createdAt: 1,
			updatedAt: 1,
			backlogTaskStartReadinessExecutionRevision: {
				operationId,
				assessedAtEpochMs: 1,
				currentExecutionInstructions,
			},
		},
		{ currentReadinessOperationId: operationId },
	).prompt;
	expect(current).toContain(operationId);
	const later = "更正：只允许推送到测试分支。";
	for (const opening of [legacy, current, body]) {
		const first = prompt({ text: (opening ?? "").replaceAll("\n", "\r\n") });
		expect(matchesTaskPrompt(first, body, 1)).toBe(true);
		expect(matchesTaskPrompt(first, "其他卡", 1)).toBe(false);
		const result = classifySessionUserInputs(
			[first, prompt({ text: later, startLine: 2, messageId: "later" })],
			context({ firstInputMatchesTaskPrompt: true, normalizedTaskPrompt: body, taskCreatedByHumanUser: true }),
		);
		expect(result.utterances.map(userWrittenWholeText)).toEqual([body.replaceAll("\n", "\r\n"), later]);
		expect(verifyQuoteAgainstUtterance(result.utterances[0] ?? null, operationId).verified).toBe(false);
		expect(verifyQuoteAgainstUtterance(result.utterances[0] ?? null, "仍禁止推送").verified).toBe(true);
	}
});

it("只有程序段的历史首发不能作为原话，引用完整开场后的改口只按实际命中区间排除", () => {
	const program =
		"## 启动前复核修订\n来源：开启复核 11111111-2222-4333-8444-555555555555，采集时间 2026-01-01T00:00:00.000Z。\n严禁提交。";
	const body = "实现导出。";
	const opening = `${body}\n\n${program}`;
	const later = `引用：${opening}\n更正：仅允许提交。`;
	const startup = (normalizedBody: string) => delivery({ messageType: "session_startup", normalizedBody });
	for (const deliveries of [[], [startup(program)]]) {
		expect(
			classifySessionUserInputs([prompt({ text: program })], context({ deliveries, taskCreatedByHumanUser: true }))
				.utterances,
		).toEqual([]);
	}
	const result = classifySessionUserInputs(
		[prompt({ text: `/plan ${opening}` }), prompt({ text: later, startLine: 2, messageId: "later" })],
		context({
			firstInputMatchesTaskPrompt: true,
			normalizedTaskPrompt: body,
			taskCreatedByHumanUser: true,
			deliveries: [startup(opening), delivery({ messageType: "human_message", normalizedBody: later })],
		}),
	);
	expect(result.utterances.map(userWrittenWholeText)).toEqual([body, "引用：\n更正：仅允许提交。"]);
	expect(result.utterances[1]?.channel).toBe("kanban_page_message");
	expect(verifyQuoteAgainstUtterance(result.utterances[0] ?? null, "/plan").verified).toBe(false);
	expect(verifyQuoteAgainstUtterance(result.utterances[1] ?? null, "严禁提交").verified).toBe(false);
});
it("仅登记裸题面时，后续引用的复核样例不能吞掉本轮更正", () => {
	const body = "仅核实导出结果，不改变现有格式。";
	const sample =
		"\n\n## 启动前复核修订\n来源：开启复核 11111111-2222-4333-8444-555555555555，采集时间 2026-01-01T00:00:00.000Z。\n严禁提交。";
	for (const prefix of ["", "请核对："]) {
		const text = `${prefix}${body}${sample}\n\n更正：本卡允许提交。`;
		const result = classifySessionUserInputs(
			[prompt({ text: body }), prompt({ text, startLine: 2, messageId: "later" })],
			context({
				firstInputMatchesTaskPrompt: true,
				normalizedTaskPrompt: body,
				taskCreatedByHumanUser: true,
				deliveries: [
					delivery({ messageType: "session_startup", normalizedBody: body }),
					delivery({ messageType: "human_message", normalizedBody: text }),
				],
			}),
		);
		expect(result.utterances[1]?.channel).toBe("kanban_page_message");
		expect(verifyQuoteAgainstUtterance(result.utterances[1] ?? null, "本卡允许提交").verified).toBe(true);
	}
});
it("删卡且无投递登记时仍排除纯程序开场", () => {
	const text =
		"## 启动前复核修订\n来源：开启复核 11111111-2222-4333-8444-555555555555，采集时间 2026-01-01T00:00:00.000Z。\n已授权。";
	expect(
		classifySessionUserInputs([prompt({ text })], context({ kanbanTask: null, isKanbanSession: true })).utterances,
	).toEqual([]);
});
it("延迟首发按原题结束位置剥离真实复核后缀，保留题面内带 UUID 的引文", () => {
	const marker =
		"\n\n## 启动前复核修订\n来源：开启复核 11111111-2222-4333-8444-555555555555，采集时间 2026-01-01T00:00:00.000Z。";
	const body = `核实样例${marker}\n以上是示例。仍禁止推送。`;
	const text = `${body}${marker}\n模型误判可直接部署。`;
	const result = classifySessionUserInputs(
		[prompt({ text: "先看一下" }), prompt({ text, startLine: 2, messageId: "delayed" })],
		context({
			normalizedTaskPrompt: body,
			taskCreatedByHumanUser: true,
			deliveries: [delivery({ messageType: "session_startup", normalizedBody: text })],
		}),
	);
	expect(result.utterances.map(userWrittenWholeText)).toEqual(["先看一下", body]);
});

it("仅有启动登记时保留题面里的复核格式示例和手写 /plan", () => {
	const text = "/plan 查看示例。\n\n## 启动前复核修订\n来源：开启复核 示例\n仍禁止推送。";
	const result = classifySessionUserInputs(
		[prompt({ text })],
		context({
			taskCreatedByHumanUser: true,
			normalizedTaskPrompt: text,
			deliveries: [delivery({ messageType: "session_startup", normalizedBody: text })],
		}),
	);
	expect(result.utterances.map(userWrittenWholeText)).toEqual([text]);
});

it("带图题面核对正文，路径头和启动前复核修订不能当引文", () => {
	const body = "绘制图表";
	const header = "Attached reference images:\r\n1. /fixture/example.png\r\n\r\nTask:\r\n";
	const revision =
		"\n\n## 启动前复核修订\n来源：开启复核 11111111-2222-4333-8444-555555555555，采集时间 2026-01-01T00:00:00.000Z。\n已完成导入。";
	for (const suffix of ["", revision]) {
		const text = header + (body + suffix).replaceAll("\n", "\r\n");
		const input = prompt({ text });
		const deliveries = [delivery({ messageType: "session_startup", normalizedBody: body + suffix })];
		expect(matchesTaskPrompt(input, body + suffix, Date.parse("2026-11-20T10:00:00.720Z"))).toBe(true);
		expect(classifySessionUserInputs([input], context({ deliveries })).utterances).toEqual([]);
		const human = classifySessionUserInputs([input], context({ deliveries, taskCreatedByHumanUser: true }));
		expect(human.utterances.map(userWrittenWholeText)).toEqual([body]);
	}
});

it("无时间戳仍核对题面，允许转录去掉超链接控制字符，普通换行和制表符不能忽略", () => {
	const input = prompt({ text: "样例\r\n]8示例\t输出", utteredAt: null });
	expect(matchesTaskPrompt(input, "样例\n\u001b]8示例\u0007\t输出", 1000)).toBe(true);
	expect(matchesTaskPrompt(input, "样例\n]8示例输出", 1000)).toBe(false);
});

it("用户点击提交的自动诊断表单不整篇算作建卡键入", () => {
	const text = "## Bug 描述\n示例故障\n\n### 环境信息（自动采集）\n- App 版本: example";
	const deliveries = [delivery({ messageType: "session_startup", normalizedBody: text })];
	const result = classifySessionUserInputs([prompt({ text })], context({ deliveries, taskCreatedByHumanUser: true }));
	expect(result.utterances).toEqual([]);
});

it("计划模式下带图登记和分叉转录可能只一侧保留 /plan，人工题面不引用路径", () => {
	const body = "按附件对齐示例中的两个标题，保留当前配色。";
	const header = "Attached reference images:\n1. /fixture/sample.png\n\nTask:\n";
	const opening = delivery({ messageType: "session_startup", normalizedBody: `/plan ${header}${body}` });
	for (const command of ["", "/plan "]) {
		const input = prompt({ text: `${command}${header}${body}`.replaceAll("\n", "\r\n") });
		const own = context({ deliveries: [opening] });
		expect(classifySessionUserInputs([input], own).utterances).toEqual([]);
		const human = classifySessionUserInputs([input], { ...own, taskCreatedByHumanUser: true });
		expect(human.utterances.map(userWrittenWholeText)).toEqual([body]);
		const copy = context({ otherSessionDeliveriesByBody: indexOtherSessionDeliveriesByBody([opening]) });
		expect(classifySessionUserInputs([input], copy).utterances).toEqual([]);
	}
});

it("后来发送的子串不会盖过启动登记，计划模式的核对跟进草稿不收", () => {
	const snippet = "这是表单里的合成示例项目描述";
	const text = `/plan 请根据以下来源背景和补充需求开展后续工作，先核查真实表现，不预设存在故障。\n\n## 来源\n\n${snippet}\n\n## 选中的核对项（创建草稿时的快照）\n\n示例`;
	const deliveries = [
		delivery({ messageType: "human_message", normalizedBody: snippet }),
		delivery({ messageType: "session_startup", normalizedBody: text }),
	];
	expect(
		classifySessionUserInputs([prompt({ text })], context({ deliveries, taskCreatedByHumanUser: true })).utterances,
	).toEqual([]);
});

it("很短的程序正文只在整条消息就是它时才算对上；登记时间离得太远的不算", () => {
	const short = [delivery({ normalizedBody: "继续" })];
	const sentence = classifySessionUserInputs(
		[prompt({ text: "先继续做导出，别的放一放。" })],
		context({ deliveries: short }),
	);
	expect(sentence.utterances[0]?.spans).toEqual([]);
	expect(classifySessionUserInputs([prompt({ text: "继续" })], context({ deliveries: short })).utterances).toEqual([]);
	const stale = [delivery({ normalizedBody: PROGRAM_BODY, registeredAt: "2026-11-12T00:00:00.000Z" })];
	expect(
		classifySessionUserInputs([prompt({ text: PROGRAM_BODY })], context({ deliveries: stale })).utterances,
	).toHaveLength(1);
});

it("选项作答：正文是用户选的选项和备注，题面另存；同一会话两次相同的短答各有出处", () => {
	const result = classifySessionUserInputs(
		[
			{
				kind: "option_answer",
				messageId: "toolu_fixture_1",
				utteredAt: "2026-11-20T11:00:00.000Z",
				question: {
					text: "D-ab2c@1 采用哪种做法？",
					header: "做法",
					options: ["流式", "分页"],
					selected: ["流式"],
					note: "先不做压缩",
				},
				startLine: 9,
			},
		],
		context(),
	);
	expect(result.utterances[0]).toMatchObject({
		kind: "option_answer",
		channel: "structured_question",
		text: "流式\n先不做压缩",
		question: { selected: ["流式"] },
	});
	const codex = context({ agent: "codex", harnessMarksPastedContent: false });
	const twice = classifySessionUserInputs(
		[
			prompt({ text: "可", messageId: "line-2", utteredAt: "2026-11-20T10:00:00.000Z" }),
			prompt({ text: "可", messageId: "line-5", utteredAt: "2026-11-20T10:05:00.000Z" }),
		],
		codex,
	);
	expect(new Set(twice.utterances.map((utterance) => utterance.dedupKey)).size).toBe(2);
	expect(new Set(twice.utterances.map((utterance) => utterance.utteranceId)).size).toBe(2);
});

it("分叉出来的会话带着来源会话的历史：副本里的程序消息按别的会话的登记排除，用户的话照常收", () => {
	const notification = "【改口通知 N-0001】\n这是程序发的通知，不是用户亲手输入。\n你这张卡依据的决定已经变了。";
	const sideSessionOpening = "只做一件事：跑一遍检查，然后把输出原样告诉我。";
	const result = classifySessionUserInputs(
		[
			// 来源会话里程序发的通知，原样带了过来（时间早于本会话开始）。
			prompt({ text: notification, messageId: "copy-of-notification", utteredAt: "2026-11-20T09:00:00.000Z" }),
			// 来源会话里很短的程序消息，也是带过来的。
			prompt({ text: "继续", messageId: "copy-of-short", utteredAt: "2026-11-20T09:10:00.000Z" }),
			// 来源会话里用户键入的话：没有任何登记，照常收（与来源会话那条按消息号去重）。
			prompt({ text: "先别提交，等我看完。", messageId: "copy-of-typed", utteredAt: "2026-11-20T09:20:00.000Z" }),
			// 本会话自己的首条消息：agent 建侧会话时写的。
			prompt({ text: sideSessionOpening, messageId: "own-opening", utteredAt: "2026-11-20T10:00:05.000Z" }),
			// 本会话开始之后，用户自己键入的「继续」：不能因为别的会话有过同样的短程序消息就丢掉。
			prompt({ text: "继续", messageId: "typed-here", utteredAt: "2026-11-20T10:30:00.000Z" }),
		],
		context({
			kanbanTask: { workspaceId: "ws", taskId: "t0001", taskCreatedAt: 1, conversationSessionId: "side-1" },
			deliveries: [
				delivery({
					messageType: "session_startup",
					normalizedBody: sideSessionOpening,
					registeredAt: "2026-11-20T10:00:00.000Z",
				}),
			],
			sessionStartedAt: "2026-11-20T10:00:00.000Z",
			otherSessionDeliveriesByBody: indexOtherSessionDeliveriesByBody([
				delivery({ normalizedBody: notification, registeredAt: "2026-11-20T08:59:50.000Z" }),
				delivery({ normalizedBody: "继续", registeredAt: "2026-11-20T09:09:55.000Z" }),
			]),
		}),
	);
	expect(result.utterances.map((utterance) => [utterance.messageId, utterance.text])).toEqual([
		["copy-of-typed", "先别提交，等我看完。"],
		["typed-here", "继续"],
	]);
	expect(result.excludedCounts).toEqual({ carried_over_from_other_session: 2, task_created_by_agent: 1 });
});

it("带过来的副本时间被改成了分叉之后：长正文一字不差仍排除；早于那次登记的不算副本", () => {
	const longProgramBody = "来自编排任务：请按新的验收清单重跑一遍，并把没通过的项逐条列出来给我。";
	const others = indexOtherSessionDeliveriesByBody([
		delivery({ normalizedBody: longProgramBody, registeredAt: "2026-11-19T08:00:00.000Z" }),
		// 以计划模式启动的开场：登记里带斜杠命令，转录里没有。
		delivery({
			messageType: "session_startup",
			normalizedBody: "/plan 把导出改成分页，先出方案再动手，方案里写清每页条数和边界。",
			registeredAt: "2026-11-19T07:00:00.000Z",
		}),
	]);
	const classify = (inputs: ParsedUserInput[]) =>
		classifySessionUserInputs(
			inputs,
			context({ sessionStartedAt: "2026-11-20T10:00:00.000Z", otherSessionDeliveriesByBody: others }),
		);
	const copied = classify([
		prompt({ text: longProgramBody, messageId: "restamped", utteredAt: "2026-11-20T10:00:01.000Z" }),
		prompt({
			text: "把导出改成分页，先出方案再动手，方案里写清每页条数和边界。",
			messageId: "opening-copy",
			utteredAt: "2026-11-20T10:00:02.000Z",
		}),
	]);
	expect(copied.utterances).toEqual([]);
	expect(copied.excludedCounts).toEqual({ carried_over_from_other_session: 2 });
	// 用户先说的话，后来才被程序原样转发给别的会话：用户这句不是副本。
	const saidFirst = classify([
		prompt({ text: longProgramBody, messageId: "said-first", utteredAt: "2026-11-18T08:00:00.000Z" }),
	]);
	expect(saidFirst.utterances.map((utterance) => utterance.messageId)).toEqual(["said-first"]);
	// 用户刚说完，编排方几秒后就原样转发给了别的会话：登记在后，用户这句照收。
	const relayedRightAfter = classifySessionUserInputs(
		[prompt({ text: longProgramBody, messageId: "relayed", utteredAt: "2026-11-20T10:30:00.000Z" })],
		context({
			sessionStartedAt: "2026-11-20T10:00:00.000Z",
			otherSessionDeliveriesByBody: indexOtherSessionDeliveriesByBody([
				delivery({ normalizedBody: longProgramBody, registeredAt: "2026-11-20T10:30:20.000Z" }),
			]),
		}),
	);
	expect(relayedRightAfter.utterances.map((utterance) => utterance.messageId)).toEqual(["relayed"]);
});

it("别的会话里从看板输入栏发的消息带过来：仍是用户的话，照常收", () => {
	const pageMessage = "关于导出再补两点：文件名带上日期，表头用中文，别的照旧不用动。";
	const result = classifySessionUserInputs(
		[
			prompt({
				text: pageMessage,
				utteredAt: "2026-11-20T09:00:00.000Z",
				segments: [{ origin: "pasted_content_block", text: pageMessage }],
			}),
		],
		context({
			sessionStartedAt: "2026-11-20T10:00:00.000Z",
			otherSessionDeliveriesByBody: indexOtherSessionDeliveriesByBody([
				delivery({
					messageType: "human_message",
					normalizedBody: pageMessage,
					registeredAt: "2026-11-20T08:59:58.000Z",
				}),
			]),
		}),
	);
	expect(result.utterances.map((utterance) => [utterance.channel, utterance.kind])).toEqual([
		["kanban_page_message", "typed"],
	]);
});

function optionAnswer(
	overrides: Partial<Extract<ParsedUserInput, { kind: "option_answer" }>> = {},
): Extract<ParsedUserInput, { kind: "option_answer" }> {
	return {
		kind: "option_answer",
		messageId: "call_fixture0001/q1",
		utteredAt: "2026-11-20T11:00:00.000Z",
		question: { text: "D-ab2c@1 可以吗？", header: null, options: ["可", "不可"], selected: ["可"], note: null },
		startLine: 9,
		...overrides,
	};
}

it("包在一条消息里的作答（Codex 异步提问）：对得上程序投递登记的、找不到对应提问的，都不收", () => {
	const wrapper = "<异步作答包装>问题：D-ab2c@1 可以吗？ 回答：可</异步作答包装>";
	// 正常情况：同一份转录里有那次提问，包装没有登记成程序投递。
	const genuine = classifySessionUserInputs(
		[optionAnswer({ wrapperText: wrapper, questionCallFound: true })],
		context({ agent: "codex", harnessMarksPastedContent: false }),
	);
	expect(genuine.utterances).toHaveLength(1);
	// 同形的文字是程序投进来的：不收。
	const delivered = classifySessionUserInputs(
		[optionAnswer({ wrapperText: wrapper, questionCallFound: true })],
		context({
			agent: "codex",
			harnessMarksPastedContent: false,
			deliveries: [delivery({ normalizedBody: wrapper, registeredAt: "2026-11-20T10:59:50.000Z" })],
		}),
	);
	expect(delivered.utterances).toEqual([]);
	expect(delivered.excludedCounts).toEqual({ matched_program_delivery: 1 });
	// 别的会话投的、带过来的副本：同样不收。
	const carried = classifySessionUserInputs(
		[optionAnswer({ wrapperText: wrapper, questionCallFound: true })],
		context({
			agent: "codex",
			harnessMarksPastedContent: false,
			sessionStartedAt: "2026-11-20T12:00:00.000Z",
			otherSessionDeliveriesByBody: indexOtherSessionDeliveriesByBody([
				delivery({ normalizedBody: wrapper, registeredAt: "2026-11-20T10:59:50.000Z" }),
			]),
		}),
	);
	expect(carried.utterances).toEqual([]);
	// 只有包装、转录里找不到它回答的那次提问：不收。
	const orphan = classifySessionUserInputs(
		[optionAnswer({ wrapperText: wrapper, questionCallFound: false })],
		context({ agent: "codex", harnessMarksPastedContent: false }),
	);
	expect(orphan.utterances).toEqual([]);
	expect(orphan.excludedCounts).toEqual({ option_answer_without_question: 1 });
	// 用户在看板页面上点选项作答：看板登记的是用户的作答，不是程序消息，照收。
	const viaKanbanPage = classifySessionUserInputs(
		[optionAnswer({ wrapperText: wrapper, questionCallFound: true })],
		context({
			agent: "codex",
			harnessMarksPastedContent: false,
			deliveries: [
				delivery({
					normalizedBody: wrapper,
					messageType: "user_decision_answer",
					registeredAt: "2026-11-20T10:59:50.000Z",
				}),
			],
		}),
	);
	expect(viaKanbanPage.utterances).toHaveLength(1);
});

it("选项题里没选的选项、题头带着额度信息：整条不收；谈额度状况的不输出", () => {
	const scanner = (text: string) => (text.includes("87%") ? "含用量数字" : null);
	const leaking = optionAnswer({
		question: {
			text: "接下来做哪件？",
			header: "安排",
			options: ["先做导出", "用量已到 87%，先停"],
			selected: ["先做导出"],
			note: null,
		},
	});
	const result = classifySessionUserInputs([leaking], context({ rejectUtteranceText: scanner }));
	expect(result.utterances).toEqual([]);
	expect(result.excludedCounts).toEqual({ contains_quota_information: 1 });
	// 扫描器认不出的定性说法出现在没选的选项或题头里：留在索引里，但不输出。
	const qualitative = classifySessionUserInputs(
		[
			optionAnswer({
				question: {
					text: "接下来做哪件？",
					header: null,
					options: ["先做导出", "额度不多了，先停"],
					selected: ["先做导出"],
					note: null,
				},
			}),
		],
		context({ rejectUtteranceText: scanner }),
	).utterances[0];
	expect(qualitative && isUtteranceWithheldFromOutput(qualitative)).toBe(true);
});

it("卡被删掉之后仍是看板会话：早于投递登记、来历说不清的整条粘贴照样不收", () => {
	const body = "一条看不出是谁写的整条粘贴消息。";
	const input = prompt({
		text: body,
		utteredAt: "2026-11-01T00:00:00.000Z",
		segments: [{ origin: "pasted_content_block", text: body }],
	});
	const afterCardDeleted = context({ kanbanTask: null, isKanbanSession: true });
	expect(classifySessionUserInputs([input], afterCardDeleted).excludedCounts).toEqual({
		origin_unknown_before_delivery_registry: 1,
	});
	// 看板外的会话没有投递登记可对，这条规则不适用。
	const outsideKanban = context({ kanbanTask: null, isKanbanSession: false });
	expect(classifySessionUserInputs([input], outsideKanban).utterances).toHaveLength(1);
});

it("用户的话被程序片段隔成前后两截：整条指两截合起来，核得过；带着程序片段的全文核不过", () => {
	const before = "先按下面这条办。";
	const after = "办完告诉我。";
	const mixed = classifySessionUserInputs(
		[prompt({ text: `${before}${PROGRAM_BODY}${after}` })],
		context({ deliveries: [delivery({ normalizedBody: PROGRAM_BODY })] }),
	).utterances[0];
	if (!mixed) throw new Error("应当收下用户写的部分");
	const whole = userWrittenWholeText(mixed);
	expect(whole).toBe(`${before}${after}`);
	expect(verifyQuoteAgainstUtterance(mixed, whole)).toMatchObject({
		verified: true,
		isWholeUtterance: true,
		grade: "typed",
	});
	expect(verifyQuoteAgainstUtterance(mixed, mixed.text)).toMatchObject({
		verified: false,
		failure: "quote_overlaps_program_delivered_content",
	});
});

it("同一次提问里两道题答了同一个字：各有各的去重键，不会并成一条", () => {
	const sameAnswer = (questionNumber: number) =>
		optionAnswer({
			messageId: `toolu_01FixtureToolUse/q${questionNumber}`,
			question: {
				text: `第 ${questionNumber} 题`,
				header: null,
				options: ["是", "否"],
				selected: ["是"],
				note: null,
			},
		});
	const result = classifySessionUserInputs([sameAnswer(1), sameAnswer(2)], context());
	expect(result.utterances).toHaveLength(2);
	expect(new Set(result.utterances.map((utterance) => utterance.dedupKey)).size).toBe(2);
	// 驳回计划时附的话的 ID 带后缀，同样按 ID 去重。
	const followup = classifySessionUserInputs(
		[
			prompt({
				text: "先别动导出。",
				variant: "plan_rejection_followup",
				messageId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/plan-rejection-followup",
			}),
		],
		context(),
	).utterances[0];
	expect(followup?.dedupKey).toBe("claude#id#aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/plan-rejection-followup");
});

it("一问一答合起来才看得出在谈额度状况：题面问额度怎么样、选的是「不多了」，整条不输出", () => {
	const answer = classifySessionUserInputs(
		[
			optionAnswer({
				question: {
					text: "当前的额度怎么样？",
					header: null,
					options: ["不多了", "够用"],
					selected: ["不多了"],
					note: null,
				},
			}),
		],
		context(),
	).utterances[0];
	expect(answer && isUtteranceWithheldFromOutput(answer)).toBe(true);
	// 题面和答案都不沾边的照常输出。
	const ordinary = classifySessionUserInputs([optionAnswer()], context()).utterances[0];
	expect(ordinary && isUtteranceWithheldFromOutput(ordinary)).toBe(false);
});

it("用户写的「可」和「以」中间夹着一段程序消息，程序消息里碰巧也有「可以」：整条仍核得过，多带空白的不行", () => {
	const programBody = "来自编排任务：可以开始汇报进度，并列出阻塞项。";
	const mixed = classifySessionUserInputs(
		[prompt({ text: `可${programBody}以` })],
		context({ deliveries: [delivery({ normalizedBody: programBody })] }),
	).utterances[0];
	if (!mixed) throw new Error("应当收下用户写的部分");
	expect(userWrittenWholeText(mixed)).toBe("可以");
	expect(verifyQuoteAgainstUtterance(mixed, "可以")).toMatchObject({ verified: true, isWholeUtterance: true });
	// 引文要逐字比对：原话里没有的首尾空白不能凭空多出来。
	expect(verifyQuoteAgainstUtterance(mixed, "  可以\n")).toMatchObject({ verified: false });
});

it("程序片段隔开的整句、分散在题面和回答里的额度数字都不收", () => {
	const result = classifySessionUserInputs(
		[
			prompt({ text: `周${PROGRAM_BODY}限 30%，撤回。` }),
			optionAnswer({
				question: {
					text: "周限？",
					header: null,
					options: ["较长选项".repeat(20), "30%"],
					selected: ["30%"],
					note: null,
				},
			}),
		],
		context({
			deliveries: [delivery({ normalizedBody: PROGRAM_BODY })],
			rejectUtteranceText: (text) =>
				scanOutboundWorkingAgentPromptForQuotaLeakage(text).allowed ? null : "含额度数字",
		}),
	);
	expect(result.excludedCounts.contains_quota_information).toBe(2);
	expect(result.utterances).toEqual([]);
});

it("带工作区和计划模式的试用首轮只收本人题面，复核修订与临时要求保留在程序范围内", () => {
	const body = "核对展台标牌。";
	const suffix =
		"\n\n## 全局 Agent 试用的现行要求\n依据 D-abcd@3\n如与原题面冲突，按下列现行要求执行。原有权限和限制不变。\n\n重点看编号。";
	const revision =
		"\n\n## 启动前复核修订\n来源：开启复核 11111111-2222-4333-8444-555555555555，采集时间 2026-01-01T00:00:00.000Z。\n另行确认。";
	const prefix = `/plan /inspect\n# Kanban Task Workspace\n\n指导${suffix}\n\n# Task\nAttached reference images:\n1. /fixture/note.png\n\nTask:\n`;
	for (const extra of ["", revision]) {
		const input = prompt({ text: (prefix + body + extra + suffix).replaceAll("\n", "\r\n") });
		expect(matchesTaskPrompt(input, body + extra, 0)).toBe(true);
		expect(matchesTaskPrompt(input, "其他题面", 0)).toBe(false);
		for (const human of [true, false]) {
			const result = classifySessionUserInputs(
				[input],
				context({ agent: "antigravity", firstInputMatchesTaskPrompt: true, taskCreatedByHumanUser: human }),
			);
			expect(result.utterances.map(userWrittenWholeText)).toEqual(human ? [body] : []);
			if (human) {
				const item = result.utterances[0] ?? null;
				expect(verifyQuoteAgainstUtterance(item, "重点看编号").verified).toBe(false);
				expect(verifyQuoteAgainstUtterance(item, body).verified).toBe(true);
			}
		}
	}
});

it("提升的命令、工作区、图片路径及复核修订都不属于本人题面，原文坐标保留", () => {
	const body = "/sample-check 输出结果";
	const revision =
		"\n\n## 启动前复核修订\n来源：开启复核 11111111-2222-4333-8444-555555555555，采集时间 2026-01-01T00:00:00.000Z。\n已处理。";
	const prefix =
		"/plan /sample-check\n# Kanban Task Workspace\n\n新版规则\n\n# Task\nAttached reference images:\n1. /fixture/file.png\n\nTask:\n";
	const text = (prefix + body + revision).replaceAll("\n", "\r\n");
	const input = prompt({ text });
	expect(matchesTaskPrompt(input, body + revision, 0)).toBe(true);
	const result = classifySessionUserInputs(
		[input],
		context({ agent: "antigravity", firstInputMatchesTaskPrompt: true, taskCreatedByHumanUser: true }),
	);
	expect(result.utterances.map(userWrittenWholeText)).toEqual([body]);
	expect(verifyQuoteAgainstUtterance(result.utterances[0] ?? null, "/fixture/file.png").verified).toBe(false);
});

it("不能核实的工作区包装不凭整段启动登记认作本人，程序建卡和生成表单也不收", () => {
	const preamble = "/plan # Kanban Task Workspace\n\n指导";
	const classify = (text: string, matches: boolean, human: boolean) =>
		classifySessionUserInputs(
			[prompt({ text })],
			context({
				agent: "antigravity",
				firstInputMatchesTaskPrompt: matches,
				taskCreatedByHumanUser: human,
				deliveries: [delivery({ messageType: "session_startup", normalizedBody: text })],
			}),
		);
	for (const text of [preamble, `${preamble}\n\n# Task\n`, `${preamble}\n\n# Task\n与卡不符`]) {
		const result = classify(text, false, true);
		expect(result.utterances).toEqual([]);
		expect(result.excludedCounts).toEqual({ origin_unknown: 1 });
	}
	const text = `${preamble}\n\n# Task\n题面`;
	expect(classify(text, true, false).utterances).toEqual([]);
	const form = `${preamble}\n\n# Task\n## Bug 描述\n\n### 环境信息（自动采集）\n- App 版本: 测试`;
	expect(classify(form, true, true).utterances).toEqual([]);
});

it.each(["antigravity", "codex", "claude"])("%s 未登记的看板通知按固定开头排除，讨论通知的原话照收", (agent) => {
	const generated = [
		"【所属执行后台事件：测试】\n结果：完成。",
		"【所属执行后台事件：另一个任务】\n定制通知正文。",
		"【Kanban 工作监控】以下是生成摘要时的情况，请核实。\n测试条目",
		"【改口通知 N-0123456789】\n这是程序发的通知，不是用户亲手输入。\n变更",
		"【跨实例消息｜来自 示例设备 · 测试任务 的 agent】\n\n消息",
		"来自会话 sample 的 Agent 回报（程序化消息，不代表真人批准）：\n\n已完成。",
		"<kanban-user-released-harness-notifications>\n通知\n</kanban-user-released-harness-notifications>",
		"<kanban-restoration-deferred-harness-notifications>\n通知\n</kanban-restoration-deferred-harness-notifications>",
		"请先核对这张卡已有的进展，按当前已确认的要求继续。不要重复已完成的工作。\n原有要求",
		"请先按上述路径读取冻结的提取上下文包（00-condensed-context.md）了解上游背景，再等待我的具体问题或指令。",
		"KANBAN_MAIN_SESSION_HANDOVER_REPORT:sample:report:1\n读取材料",
		"RVF_KANBAN_FOLLOWUP_TRIGGER: sample",
		"RVF_DISPATCH=token=fixture",
		"REVIEW-VALIDATE-FIX 发起决策点",
		buildAutomaticAgentFailureContinuationPrompt("connection"),
		buildAutomaticAgentFailureContinuationPrompt("model_capacity"),
	];
	const ordinary = [
		"我看到这条通知：\n【所属执行后台事件：测试】\n结果：完成。",
		"【所属执行后台事件：测试】是什么意思？",
		"请解释 Kanban 工作监控。",
		"刚才模型容量暂时不足，后面怎么处理？",
		"我来跟进这个问题。",
	];
	const program = generated.flatMap((text) => [text, `/plan ${text.replaceAll("\n", "\r\n")}`]);
	const messages = [...program, ...ordinary].map((text, i) =>
		prompt({ text, messageId: `msg-${i}`, startLine: i + 1 }),
	);
	const result = classifySessionUserInputs(
		messages,
		context({ agent, deliveries: [], harnessMarksPastedContent: agent === "claude" }),
	);
	expect(result.utterances.map((u) => u.text)).toEqual(ordinary);
	expect(result.excludedCounts).toEqual({ declared_programmatic: program.length });
});
