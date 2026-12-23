import { describe, expect, it } from "vitest";
import type { RuntimeTaskChatMessage } from "../../../src/core/api-contract";
import { taskEvidenceSearchSchema } from "../../../src/core/task-evidence-search-contract";
import {
	evidenceRelevance,
	extractSearchPassages,
	hitRelevance,
	safeSlice,
	safeText,
	TaskEvidenceIndex,
} from "../../../src/task-indexing-support/task-evidence-index";
import { selectEvidenceMembers } from "../../../src/task-indexing-support/task-evidence-search";

const card = { id: "abc12", createdAt: 1, title: "无关标题" };
const messages: RuntimeTaskChatMessage[] = [
	{ id: "1", role: "user", createdAt: 1, content: `${"目录".repeat(2025)}跨设备查找历史原话` },
	{ id: "2", role: "assistant", createdAt: 2, content: "过程播报", meta: { assistantTier: "mid_turn_narration" } },
	{
		id: "3",
		role: "assistant",
		createdAt: 3,
		content: "讨论索引的成本",
		meta: { assistantTier: "mid_turn_substantive_analysis" },
	},
	{ id: "4", role: "tool", createdAt: 4, content: "UNIQUE_TOOL_ERROR", meta: { toolRole: "result" } },
	{ id: "5", role: "user", createdAt: 5, content: "自动注入", meta: { messageAuthorship: "programmatic_injection" } },
	{ id: "6", role: "reasoning", createdAt: 6, content: "隐藏推理" },
	{ id: "7", role: "assistant", createdAt: 7, content: "最终回复", meta: { assistantTier: "turn_final_response" } },
];

describe("会话证据搜索", () => {
	it("大量概况与长回复同词时，最新的短原话仍能进前列；决定状态不挤掉正文命中", () => {
		const index = new TaskEvidenceIndex();
		const allowed = new Set<string>();
		try {
			for (let i = 0; i < 80; i++) {
				const owner = String(i);
				allowed.add(owner);
				index.replace(
					owner,
					{ ...card, id: owner },
					null,
					[
						{
							kind: i < 60 ? "overview" : "discussion",
							timestamp: i,
							text: `跨设备${"概况".repeat(100)}${i}`,
							messageId: owner,
						},
					],
					owner,
				);
			}
			allowed.add("latest");
			index.replace(
				"latest",
				card,
				"side",
				[{ kind: "user_prompt", timestamp: 100, text: "是跨设备的", messageId: "quote" }],
				"new",
			);
			const find = (query: string) => index.find({ query, includeToolOutput: false, limit: 5 }, allowed);
			expect(find("跨设备")[0]?.messageId).toBe("quote");
			allowed.add("decision");
			index.replace(
				"decision",
				card,
				"side",
				[
					{
						kind: "decision",
						timestamp: 101,
						decision: { reference: "D-abcd@1", status: "有效" },
						messageId: "m",
						text: `D-abcd@1 ${"甲".repeat(300)}目标词${"乙".repeat(300)}`,
					},
				],
				"v",
			);
			const hit = find("目标词")[0];
			expect(hit.excerpt.length).toBeLessThanOrEqual(240);
			expect(hit.excerpt).toContain("D-abcd@1 · 有效 · ");
			expect(hit.excerpt).toContain("目标词");
			expect(hitRelevance("有效 目标词", { ...hit, exact: false })).toBeLessThan(1);
		} finally {
			index.close();
		}
	});
	it("工程长文中的其他段落独立保留，跨行读数仍不返回", () => {
		const text = "新增会话检索。\n统计模型用量。\n\n测试查卡延迟。降幅约 69%。\n\n周限\n85%。\n\n复查命中。";
		expect(safeText(text)).toContain("测试查卡延迟");
		expect(safeText(text)).toContain("复查命中");
		expect(safeText(text)).not.toContain("85%");
	});
	it("过滤原生限额错误、换行和结构化答案分散的受限读数", () => {
		for (const raw of [
			"rate_limit_exceeded",
			"You've hit your weekly limit",
			"已达到使用上限",
			"额度\n55%",
			"用量 38％",
			"周限\n剩余不多",
		]) {
			expect(safeText(raw)).toBe("");
		}
		const pair: RuntimeTaskChatMessage[] = [
			{
				id: "q",
				role: "tool",
				createdAt: 1,
				content: "配额如何？",
				meta: { toolName: "AskUserQuestion", toolCallId: "q", toolRole: "call" },
			},
			{ id: "a", role: "tool", createdAt: 2, content: "80%", meta: { toolCallId: "q", toolRole: "result" } },
		];
		expect(extractSearchPassages(pair, true, false)).toEqual([]);
		expect(safeText("项目进度 80%")).toBe("项目进度 80%");
	});
	it("按短英文独立词匹配，短标题和末尾余块不挤掉同一来源中更完整的证据", () => {
		const index = new TaskEvidenceIndex();
		try {
			const find = (query: string) => index.find({ query, limit: 1, includeToolOutput: false }, new Set(["s"]));
			const entry = { kind: "overview" as const, messageId: null, timestamp: 1 };
			index.replace(
				"s",
				card,
				null,
				[
					{ ...entry, text: "main" },
					{ ...entry, text: "跨设备 AI 查卡效果" },
					{ ...entry, text: "路径" },
					{ ...entry, text: `路径与缓存如何协作${"。".repeat(4450)}路径` },
				],
				"1",
			);
			expect(find("AI")[0]?.excerpt).toContain("AI 查卡");
			expect(find("路径 缓存")[0]?.excerpt).toContain("路径与缓存");
		} finally {
			index.close();
		}
	});
	it("拒绝理由、放弃追问与已合并的无编号原始工具结果均须与题面联合过滤", () => {
		const question: RuntimeTaskChatMessage = {
			id: "q",
			role: "tool",
			createdAt: 1,
			content: "额度怎么样？",
			meta: { toolName: "AskUserQuestion", toolRole: "call", toolCallId: "call" },
		};
		const rejection: RuntimeTaskChatMessage = {
			id: "r",
			role: "tool",
			createdAt: 2,
			content: "拒绝",
			meta: {
				toolCallId: "call",
				toolRole: "result",
				toolRejection: { toolCallId: "call", reasonText: "不多了，先暂停" },
			},
		};
		expect(extractSearchPassages([question, rejection], true, false)).toEqual([]);
		const display = {
			decisionToolName: "ask_question",
			questions: [
				{ id: "q", questionText: question.content, multiSelect: false, options: [], selectedOptionLabels: [] },
			],
		};
		for (const resolutionState of [
			"user_rejected_without_answering",
			"abandoned_without_recorded_tool_result",
		] as const) {
			const rejected: RuntimeTaskChatMessage = {
				...question,
				meta: {
					structuredDecisionDisplay: {
						...display,
						resolutionState,
						followupPromptExcerpt: "不多了",
					},
				},
			};
			expect(extractSearchPassages([rejected], true, false)).toEqual([]);
		}
		const answered: RuntimeTaskChatMessage = {
			...question,
			meta: {
				structuredDecisionDisplay: {
					...display,
					resolutionState: "answered",
					questions: [{ ...display.questions[0], rawAnswerText: "不多了" }],
				},
			},
		};
		const raw: RuntimeTaskChatMessage = {
			id: "r",
			role: "tool",
			createdAt: 2,
			content: "A1: 不多了",
			meta: { toolRole: "result" },
		};
		expect(extractSearchPassages([answered, raw], true, false)).toEqual([]);
	});
	it("当前回合未结束也保留截断历史开头的旧末答，注入不构成用户回合", () => {
		const old = messages[6];
		expect(extractSearchPassages([old, messages[5], messages[4]], false, true)).toEqual([]);
		expect(extractSearchPassages([old, { ...messages[0], createdAt: 8 }], false, true)).toContainEqual(
			expect.objectContaining({ kind: "agent_turn_final_response", messageId: old.id }),
		);
		expect(safeSlice("甲😃乙", 0, 2)).toBe("甲");
	});
	it("多字查询不召回孤立单字噪声，超过 64 个词的尾部仍可独立命中", () => {
		const index = new TaskEvidenceIndex();
		try {
			const find = (query: string) => index.find({ query, limit: 5, includeToolOutput: false }, new Set(["s"]));
			index.replace(
				"s",
				card,
				"main",
				[
					{ kind: "discussion", messageId: "noise", timestamp: 1, text: "我在这里的设备上" },
					{ kind: "discussion", messageId: "target", timestamp: 2, text: '修复文件锁冲突，文本为 "abc"' },
				],
				"r",
			);
			const long = Array.from({ length: 80 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join("");
			expect(find("在的查询")).toEqual([]);
			expect(find(`${long}冲突`).map((hit) => hit.messageId)).toEqual(["target"]);
			expect(find("冲突")[0]).toMatchObject({ exact: true, messageId: "target" });
			expect(find('文 "abc"')[0]).toMatchObject({ exact: false, messageId: "target" });
			expect(find('"abc"')[0]).toMatchObject({ exact: true, messageId: "target" });
			expect(evidenceRelevance("文件 锁 冲突", "只有单个文")).toBe(0);
			expect(evidenceRelevance("文件 锁 冲突", "文件锁")).toBeCloseTo(2 / 3);
			expect(evidenceRelevance("文件 锁 冲突", "文件锁冲突")).toBe(1);
		} finally {
			index.close();
		}
	});
	it("问答联合过滤且原始工具结果不回流，长消息保留其他安全段落", () => {
		const pair: RuntimeTaskChatMessage[] = [
			{
				id: "q",
				role: "tool",
				createdAt: 1,
				content: "额度怎么样？",
				meta: { toolName: "AskUserQuestion", toolCallId: "q", toolRole: "call" },
			},
			{ id: "a", role: "tool", createdAt: 2, content: "不多了", meta: { toolCallId: "q", toolRole: "result" } },
		];
		expect(extractSearchPassages(pair, true, false)).toEqual([]);
		const clean = safeText("普通讨论。\n引用 kanban-quota-control-plane\n额度不多了。另一个安全段落");
		expect(clean).toContain("普通讨论");
		expect(clean).toContain("另一个安全段落");
		expect(clean).not.toMatch(/quota|不多了/);
	});
	it("ACP 保留拒绝选项，未结束回合不会靠展示标签补回最终回复", () => {
		const decision: RuntimeTaskChatMessage = {
			id: "acp",
			role: "status",
			createdAt: 8,
			content: "是否执行操作？",
			meta: {
				userDecision: {
					decisionId: "d",
					kind: "tool_permission",
					options: [{ optionId: "no", label: "本次拒绝", kind: "reject_once" }],
					resolvedOptionId: "no",
					resolvedOutcome: "selected",
				},
			},
		};
		const entries = extractSearchPassages([messages[0], messages[6], decision], false, true);
		expect(entries.map((entry) => entry.kind)).toEqual(["user_prompt", "user_question", "rejection"]);
		expect(entries.at(-1)?.text).toContain("本次拒绝");
	});
	it("按 Unicode 字面优先并能命中单字和标点，摘录定位在词项密集处", () => {
		const index = new TaskEvidenceIndex(true);
		try {
			const find = (query: string) => index.find({ query, limit: 5, includeToolOutput: false }, new Set(["s"]));
			const text = `之前${"目录".repeat(1200)}跨设备认领冲突。文件锁异常 ÉTÉ ___`;
			index.replace(
				"s",
				card,
				"main",
				[
					{ kind: "user_prompt", messageId: "m", timestamp: 1, text },
					{ kind: "discussion", messageId: "n", timestamp: 2, text: "之前讨论过的事项" },
				],
				"first",
			);
			expect(find("été")[0]).toMatchObject({ exact: true, messageId: "m" });
			expect(find("___")[0]).toMatchObject({ exact: true, messageId: "m" });
			expect(find("锁 timeout")[0]).toMatchObject({ exact: false, messageId: "m" });
			expect(find("之前讨论过的跨设备认领冲突").find((hit) => hit.messageId === "m")?.excerpt).toContain(
				"跨设备认领冲突",
			);
			expect(find("跨设备认领冲突")[0].score).toBeGreaterThan(0);
			index.replace(
				"s",
				card,
				"main",
				[{ kind: "user_prompt", messageId: "m", timestamp: 3, text: `${"a".repeat(4095)}😃边界` }],
				"next",
			);
			expect(find("___")).toEqual([]);
			expect(find("😃边界")[0].excerpt).toContain("😃边界");
		} finally {
			index.close();
		}
	});
	it("正文独立命中，摘要长度外及重叠区能定位且去重，工具输出双重隔离", () => {
		const index = new TaskEvidenceIndex();
		try {
			const find = (query: string, includeToolOutput = false) =>
				index.find({ query, includeToolOutput, limit: 5 }, new Set(["s"]));
			const entries = extractSearchPassages(messages, false, false);
			expect(entries.map((m) => m.messageId).sort()).toEqual(["1", "3", "7"]);
			index.replace("s", card, "side", entries, "one");
			const hits = find("跨设备查找");
			expect(hits).toHaveLength(1);
			expect(hits[0]).toMatchObject({ sessionId: "side", messageId: "1", kind: "user_prompt", exact: true });
			expect(hits[0].excerpt).toContain("跨设备查找");
			expect(hits[0].excerpt.length).toBeLessThanOrEqual(240);
			expect(find("索引 成本")[0]).toMatchObject({ messageId: "3", exact: false });
			expect(find("UNIQUE_TOOL_ERROR", true)).toEqual([]);
			index.replace("s", card, "side", extractSearchPassages(messages.slice(3), true, false), "two");
			expect(find("UNIQUE_TOOL_ERROR")).toEqual([]);
			expect(find("UNIQUE_TOOL_ERROR", true)[0]).toMatchObject({ kind: "tool_output" });
			expect(find("跨设备查找")).toEqual([]);
			index.remove("s");
			expect(find("UNIQUE_TOOL_ERROR", true)).toEqual([]);
		} finally {
			index.close();
		}
	});
	it("缺少项目和过宽的请求均被拒绝", () => {
		expect(taskEvidenceSearchSchema.safeParse({ query: "q" }).success).toBe(false);
		expect(taskEvidenceSearchSchema.safeParse({ workspaceId: "abc", query: "q", allProjects: true }).success).toBe(
			false,
		);
		expect(taskEvidenceSearchSchema.parse({ workspaceId: "abc", query: " q " })).toMatchObject({
			query: "q",
			limit: 5,
			includeToolOutput: false,
		});
	});
	it("按同源项目而非同名项目聚合，同设备多副本不猜测", () => {
		const member = (id: string, instance: string, gitRemoteOriginUrl: string) => ({
			instance,
			project: { id, name: "共享名", gitRemoteOriginUrl },
		});
		const local = member("a", "local", "https://example.org/org/repo.git");
		const peer = member("b", "remote", "git@example.org:org/repo.git");
		const others = [member("c", "remote", "https://example.org/another"), member("d", "other", "/tmp/other")];
		expect(selectEvidenceMembers([local, peer, ...others], "a")).toEqual([local, peer]);
		expect(selectEvidenceMembers([local, peer, ...others])).toHaveLength(4);
		expect(selectEvidenceMembers([local, peer, member("e", "remote", peer.project.gitRemoteOriginUrl)], "a")).toEqual(
			[local],
		);
		expect(() => selectEvidenceMembers([local], "missing")).toThrow("找不到指定项目");
	});
});
