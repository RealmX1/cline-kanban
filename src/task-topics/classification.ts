import { randomUUID } from "node:crypto";
import { z } from "zod";
import { SUGGESTED_TASK_CATEGORY_TAG_VOCABULARY } from "../core/task-naming-conventions";
import type { TaskTopic, TaskTopicMembership, TopicEdge, TopicMaterial } from "../core/task-topics-contract";
import { auxiliaryAiSystemPromptDefaults } from "../model-provider-access/auxiliary-ai-system-prompts";
import { requestTaskAssistanceJsonObject } from "../model-provider-access/task-assistance-model-provider-routing";
import { digest } from "./material";

const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const stop = new Set(
	"任务 修复 新增 支持 问题 处理 检查 优化 增加 显示 以及 相关 允许 调整 需要 支持 避免 修正 恢复 导致 用户 设置 改进 方案 进行 实现 系统 使用 功能 结果 the and fix add for with from".split(
		" ",
	),
);
function terms(card: TopicMaterial) {
	const result = new Map<string, number>();
	const add = (s: string, w: number) => result.set(s, Math.max(w, result.get(s) ?? 0));
	const title = card.title.replace(/^(?:[[【][^\]】]+[\]】]\s*)+/u, (prefix) => {
		for (const tag of prefix.split(/[[\]【】,，\s]+/u)) {
			if (tag && !SUGGESTED_TASK_CATEGORY_TAG_VOCABULARY[tag.toUpperCase()]?.startsWith("change type"))
				add(tag.toLowerCase(), 0.15);
		}
		return "";
	});
	for (const [text, weight] of [
		[title, 1],
		[card.summary, 0.38],
	] as const) {
		let previous = "";
		for (const part of segmenter.segment(text.toLowerCase())) {
			const word = part.segment;
			if (!part.isWordLike || stop.has(word) || /^\d+$/u.test(word)) {
				previous = "";
				continue;
			}
			if (word.length >= 2 && word.length <= 24) add(word, weight);
			if (previous && word.length + previous.length >= 3 && word.length + previous.length <= 18) {
				add(previous + (/^[a-z]/u.test(word) ? " " : "") + word, weight * 1.35);
			}
			previous = word;
		}
	}
	return result;
}

export type Advice = Pick<TaskTopicMembership, "primary" | "secondary" | "reason" | "source">;
export const normalizeTopicName = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
export function topicByName(topics: Map<string, TaskTopic>, name: string, goal: string) {
	const normalized = normalizeTopicName(name);
	const id = digest(["topic", normalized]);
	const matched = [...topics.values()].find((t) => normalizeTopicName(t.name) === normalized) ?? topics.get(id);
	if (matched) {
		if (!matched.renamed && goal && !goal.startsWith("共同关键词")) matched.goal = goal;
		return matched.id;
	}
	topics.set(id, { id, name, goal, renamed: false, representativeKeys: [] });
	return id;
}
export function prepareClassification(
	cards: Map<string, TopicMaterial>,
	edges: TopicEdge[],
	topics: Map<string, TaskTopic>,
) {
	const domains = new Map<string, Set<string>>();
	const words = new Map<string, Map<string, number>>();
	const frequencies = new Map<string, number>();
	const links = new Map<string, { other: string; kind: string; direction: string }[]>();
	for (const [key, card] of cards) {
		const termsOfCard = terms(card);
		words.set(key, termsOfCard);
		for (const [word, w] of termsOfCard)
			if (w < 0.3) {
				const set = domains.get(word) ?? new Set<string>();
				set.add(key);
				domains.set(word, set);
			}
		for (const [word, w] of termsOfCard) if (w >= 0.3) frequencies.set(word, 1 + (frequencies.get(word) ?? 0));
		links.set(key, []);
	}
	for (const { source, target, kind, symmetric } of edges) {
		if (kind.startsWith("interaction_")) continue;
		links.get(source)?.push({ other: target, kind, direction: symmetric ? "both" : "out" });
		links.get(target)?.push({ other: source, kind, direction: symmetric ? "both" : "in" });
	}
	const fingerprints = new Map<string, string>(),
		suggestions = new Map<string, Advice>();
	for (const [key, card] of cards) {
		const neighbors = links.get(key) ?? [];
		fingerprints.set(key, digest([card.title, card.summary, card.project, neighbors]));
		const scores = new Map<string, number>();
		for (const [word, w] of words.get(key) ?? []) {
			const count = frequencies.get(word) ?? 0;
			if (count < 2 || w < 0.3 || count > Math.max(6, cards.size * 0.45)) continue;
			const affinity = neighbors.some((n) => words.get(n.other)?.has(word)) ? 1.24 : 1;
			const weight = Math.log(1 + cards.size / count) * Math.log2(1 + Math.min(count, 5));
			const sharedTag = [...domains.values()].some(
				(set) => set.has(key) && neighbors.some((n) => set.has(n.other) && words.get(n.other)?.has(word)),
			);
			scores.set(word, weight * w * affinity * (sharedTag ? 1.05 : 1));
		}
		const ranked = [...scores].sort(([a, x], [b, y]) => y - x || b.length - a.length || a.localeCompare(b));
		const best = ranked[0];
		const secondary = best
			? ranked
					.filter(
						([word, score]) =>
							score > best[1] * 0.85 &&
							!word.includes(best[0]) &&
							!best[0].includes(word) &&
							neighbors.some((n) => words.get(n.other)?.has(word)),
					)
					.slice(0, 2)
			: [];
		suggestions.set(key, {
			primary: best ? topicByName(topics, best[0], `共同关键词 · ${best[0]}`) : null,
			secondary: secondary.map(([word]) => topicByName(topics, word, `共同关键词 · ${word}`)),
			source: "local",
			reason: best
				? "共同关键词「" +
					best[0] +
					"」" +
					(neighbors.some((n) => words.get(n.other)?.has(best[0])) ? "，存在直接关系" : "")
				: "缺少共同的工作目标",
		});
	}
	return { fingerprints, suggestions, links };
}
const resultSchema = z.object({
	items: z.array(
		z.object({
			index: z.number().int().nonnegative(),
			primary: z.string().trim().max(48),
			secondary: z.array(z.string().trim().min(1).max(48)).max(2),
			goal: z.string().max(160),
			reason: z.string().max(160),
		}),
	),
});
export async function requestTopicBatch(
	keys: string[],
	cards: Map<string, TopicMaterial>,
	links: ReturnType<typeof prepareClassification>["links"],
	topics: Map<string, TaskTopic>,
	advice: Map<string, Advice>,
	abortSignal: AbortSignal,
) {
	const indexByKey = new Map(keys.map((key, i) => [key, i]));
	const related = new Set<string>();
	const tasks = keys.map((key, index) => {
		const card = cards.get(key);
		const relations = links
			.get(key)
			?.slice(0, 12)
			.map(({ other, kind, direction }) => {
				const topic = advice.get(other)?.primary;
				if (topic) related.add(topic);
				return {
					kind,
					direction,
					index: indexByKey.get(other),
					topic: topic ? topics.get(topic)?.name : undefined,
				};
			});
		const current = advice.get(key)?.primary;
		if (current) related.add(current);
		return { index, title: card?.title, summary: card?.summary, project: card?.project, relations };
	});
	const existing = [...topics.values()]
		.sort((a, b) => Number(related.has(b.id)) - Number(related.has(a.id)))
		.slice(0, 100)
		.map(({ name, goal }) => ({ name, goal }));
	const response = await requestTaskAssistanceJsonObject(
		{
			operationId: randomUUID(),
			stage: "task_topics",
			modelUsagePurpose: "task_topic_classification",
			abortSignal,
			systemPrompt: auxiliaryAiSystemPromptDefaults.task_topic_classification,
			userPrompt: JSON.stringify({ tasks, existing }),
		},
		resultSchema,
		{
			validateParsedJsonObject: ({ items }) => {
				if (
					items.length !== keys.length ||
					new Set(items.map((i) => i.index)).size !== keys.length ||
					items.some((i) => i.index >= keys.length)
				)
					throw new Error("话题结果未完整覆盖本批任务");
			},
		},
	);
	if (response.status === "unavailable" || abortSignal.aborted) return null;
	return response.parsedJsonObject.items.map((item) => {
		const key = keys[item.index];
		if (key === undefined) throw new Error("无效任务索引");
		const primary = item.primary ? topicByName(topics, item.primary, item.goal) : null;
		const secondary = primary
			? [...new Set(item.secondary.map((name) => topicByName(topics, name, "")))].filter((id) => id !== primary)
			: [];
		return [key, { primary, secondary, reason: item.reason, source: "ai" }] as const;
	});
}
