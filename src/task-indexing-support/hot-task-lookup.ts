import { createHash } from "node:crypto";
import pLimit from "p-limit";
import {
	filterTaskLookupResultForAgent,
	hiddenTaskLookupCardsNotice,
	isTaskLookupMaterialSafeForAgent,
	isTaskLookupQuestionSafeForAgent,
	isTaskLookupTextSafeForAgent,
} from "../core/quota-blind-prompt-egress-firewall";
import type { TaskIndexingMaterial } from "../core/task-indexing-support-contract";
import type { TaskLookupTurn } from "../core/task-lookup-conversation-contract";
import { HOT_LOOKUP_MODEL, HotLookupFailure, startHotLookupCodex } from "./hot-task-lookup-codex";

type Material = TaskIndexingMaterial;
type Host = Pick<Awaited<ReturnType<typeof startHotLookupCodex>>, "ask" | "inject" | "close"> & {
	readonly disconnected?: boolean;
};
type Collect = (refs: Material["taskReference"][]) => Promise<{ materials: Material[]; missingContextParts: string[] }>;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const keyOf = ({ taskReference: r }: Pick<Material, "taskReference">) =>
	hash(JSON.stringify([r.workspaceId, r.taskId, r.taskIncarnationCreatedAtEpochMs])).slice(0, 12);
// 本机冻结样本中前 1024 张覆盖 25/27 题，80 字题面和创建日期配置实测总输入约 94k token。
const promptLength = 80;
const sources = ["标题", "副标题", "题面（作者未核）", "简介（作者未核）", "Agent 进展"];
function creationDay(m: Material) {
	return new Date(m.taskReference.taskIncarnationCreatedAtEpochMs).toISOString().slice(0, 10);
}

function terms(text: string) {
	const normalized = text.toLowerCase();
	const words = new Set(normalized.match(/[a-z0-9]{3,}/g));
	for (const match of normalized.matchAll(/(?=([\p{Script=Han}]{2}))/gu)) if (match[1]) words.add(match[1]);
	return words;
}

// 只把可能混淆的冷标题给分身作范围判定，不发送冷卡正文或可返回的引用键。
function lookupBoundary(
	materials: Material[],
	hidden: Set<Material>,
	cards: Map<string, Material>,
	question: string,
	askedAt: number,
) {
	const query = terms(question);
	// 只有以卡号本身为目标的短问才强制拒答，复杂问题中它可以是后续任务的线索。
	const requestedId = question
		.trim()
		.match(
			/^(?:(?:请|帮我)?(?:查找|查询|查|打开|找|看|find|show|get)?\s*(?:任务(?:号|卡)?|卡片|卡号|卡|task)?\s*)#?([a-z0-9]{3,})[？?。!！]?$/iu,
		)?.[1]
		?.toLowerCase();
	const frequency = new Map<string, number>();
	const cold: Array<{ m: Material; title: string; common: string[]; exact: boolean }> = [];
	for (const m of materials) {
		if (m.movedOut || m.taskReference.taskIncarnationCreatedAtEpochMs > askedAt) continue;
		const title = lookupTitle(m);
		const common = [...terms(title)].filter((word) => query.has(word));
		for (const word of common) frequency.set(word, (frequency.get(word) ?? 0) + 1);
		const exact = query.has(m.taskReference.taskId.toLowerCase());
		if (!cards.has(keyOf(m)) && (exact || common.length)) cold.push({ m, title, common, exact });
	}
	const weight = (word: string) => 1 / (frequency.get(word) ?? 1);
	const hints = cold
		.filter(({ m }) => !hidden.has(m))
		.map((item) => ({ ...item, score: item.exact ? Infinity : item.common.reduce((s, w) => s + weight(w), 0) }))
		.sort((a, b) => b.score - a.score)
		.slice(0, 16);
	return {
		exactHidden: cold.some(({ m }) => hidden.has(m) && m.taskReference.taskId.toLowerCase() === requestedId),
		exactOutside:
			Boolean(requestedId) &&
			cold.some(({ m }) => m.taskReference.taskId.toLowerCase() === requestedId) &&
			![...cards.values()].some((m) => m.taskReference.taskId.toLowerCase() === requestedId),
		outsideTitles: hints.map(({ m, title }) => [m.taskReference.workspaceId, title, creationDay(m)]),
		// 追溯源头时，若更早的同项目冷卡也包含罕见主题词，仅凭后续卡不能断定最初来源。
		ambiguousOrigin(item: Pick<Material, "taskReference" | "title">) {
			if (!/\b(original|earliest|initial|first)\b|最早|最初|原先|原始|源头/iu.test(question)) return false;
			const title = terms(lookupTitle(cards.get(keyOf(item)) ?? item));
			return cold.some(
				({ m, common }) =>
					item.taskReference.workspaceId === m.taskReference.workspaceId &&
					item.taskReference.taskIncarnationCreatedAtEpochMs > m.taskReference.taskIncarnationCreatedAtEpochMs &&
					common.some(
						(word) => (frequency.get(word) ?? 0) <= Math.max(2, materials.length / 100) && title.has(word),
					),
			);
		},
	};
}

function lookupTitle(m: Pick<Material, "title" | "taskSubtitle">) {
	return [m.title.slice(0, 64), m.taskSubtitle?.slice(0, 64)].filter(Boolean).join(" · ");
}

function row(m: Material, cap: number) {
	return [
		keyOf(m),
		m.taskReference.workspaceId,
		m.taskReference.taskId,
		m.title.slice(0, 64),
		m.prompt.trim().slice(0, cap),
		m.taskDescription?.slice(0, 64) ?? "",
		m.latestTaskProgressSummaryText?.slice(0, 32) ?? "",
		creationDay(m),
		...(m.taskSubtitle ? [m.taskSubtitle.slice(0, 64)] : []),
	];
}
export function hotLookupRows(materials: readonly Material[], limit = 1024, cap = promptLength) {
	const ranked = materials
		.filter((m) => !m.movedOut)
		.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) || keyOf(a).localeCompare(keyOf(b)))
		.slice(0, limit);
	const cards = new Map(ranked.map((m) => [keyOf(m), m]));
	if (cards.size !== ranked.length) throw new Error("热索引卡片键冲突。");
	return { cards, lines: new Map(ranked.map((m) => [keyOf(m), JSON.stringify(row(m, cap))])) };
}

export function createHotTaskLookup(start: (signal: AbortSignal) => Promise<Host> = startHotLookupCodex) {
	const serial = pLimit(1);
	const shutdown = new AbortController();
	let host: Host | undefined;
	let base = new Map<string, string>();
	let prefix = "";
	let baseSize = 0;
	let appendedSize = 0;
	const reset = async () => {
		const previous = host;
		host = undefined;
		base.clear();
		await previous?.close().catch(() => undefined);
	};
	return {
		close: () => {
			shutdown.abort();
			return serial(reset);
		},
		query: (
			readMaterials: () => Promise<Material[]>,
			question: string,
			caller: AbortSignal,
			collect: Collect,
			askedAt = Date.now(),
		) =>
			serial(async () => {
				const signal = AbortSignal.any([caller, shutdown.signal]);
				signal.throwIfAborted();
				if (!isTaskLookupQuestionSafeForAgent(question))
					throw new HotLookupFailure("提问含不可转发的状态信息，请仅描述要找的任务。");
				const asOf = Date.now();
				const snapshotMaterials = await readMaterials();
				signal.throwIfAborted();
				const hidden = new Set(snapshotMaterials.filter((m) => !isTaskLookupMaterialSafeForAgent(m)));
				const materials = snapshotMaterials.filter((m) => !hidden.has(m));
				const gaps: string[] = [];
				let hiddenMatches = 0;
				const { cards, lines } = hotLookupRows(materials);
				const boundary = lookupBoundary(snapshotMaterials, hidden, cards, question, askedAt);
				const coverage = `热索引单轮查卡，仅覆盖本机 ${cards.size}/${snapshotMaterials.length} 张卡，不含其他实例、历史全文或前轮对话。`;
				if (boundary.exactOutside || !cards.size)
					return {
						execution: null,
						result: {
							answerText: boundary.exactHidden
								? `这张卡的内容无法展示。${coverage}`
								: `没找到。目标不在热索引范围内。${coverage}`,
							candidates: [],
							contextAsOf: asOf,
							contextCompleteness: hidden.size
								? [coverage, hiddenTaskLookupCardsNotice(hidden.size)]
								: [coverage],
						},
					};
				const changes = [...lines].filter(([key, line]) => base.get(key) !== line).map(([, line]) => line);
				for (const key of base.keys()) if (!lines.has(key)) changes.push(JSON.stringify([key]));
				// 基线仅在注入成功后推进。小变更相对同一基线重算，问答不会回写。
				let delta = changes.join("\n");
				const size = Buffer.byteLength(delta);
				const started = performance.now();

				try {
					if (!host || host.disconnected || appendedSize + size > baseSize / 4) {
						await reset();
						signal.throwIfAborted();
						const snapshot = [...lines.values()].join("\n");
						host = await start(signal);
						signal.throwIfAborted();
						await host.inject(`索引资料\n${snapshot}`, signal);
						base = lines;
						baseSize = Buffer.byteLength(snapshot);
						appendedSize = 0;
						prefix = hash(snapshot);
						delta = "";
					} else if (changes.length >= 32 || size >= 8192) {
						await host.inject(`累计变更\n${delta}`, signal);
						base = lines;
						appendedSize += size;
						prefix = hash(prefix + delta);
						delta = "";
					}
				} catch (error) {
					await reset();
					throw error;
				}
				signal.throwIfAborted();
				const reply = await host.ask(
					JSON.stringify({
						changes: delta,
						outsideTitles: boundary.outsideTitles,
						askedAt: new Date(askedAt).toISOString(),
						question,
					}),
					signal,
				);
				const execution: TaskLookupTurn["executions"][number] = {
					phase: "recall",
					elapsedMs: Math.round(performance.now() - started),
					stablePromptPrefixSha256: prefix,
					resolvedModelId: HOT_LOOKUP_MODEL,
					inputTokens: reply.usage?.inputTokens,
					cacheReadTokens: reply.usage?.cachedInputTokens,
					outputTokens: reply.usage?.outputTokens,
				};
				const matches = reply.verdict === "direct" ? reply.matches : [];
				const selected = new Map<string, (typeof matches)[number]>();
				for (const hit of matches) {
					if (cards.has(hit.key) && !selected.has(hit.key)) selected.set(hit.key, hit);
				}
				if (matches.length && !selected.size) throw new Error("热索引只返回未知或已移除的卡片。");
				if (matches.length !== selected.size) gaps.push("已忽略未知或重复引用，未按相似标题重新绑定。");
				const eligible: Material[] = [];
				for (const key of selected.keys()) {
					const card = cards.get(key);
					if (!card || card.taskReference.taskIncarnationCreatedAtEpochMs > askedAt) {
						selected.delete(key);
						gaps.push("已排除提问后创建的卡片。");
					} else eligible.push(card);
				}
				signal.throwIfAborted();
				const direct = [...selected.values()];
				const fresh = direct.length
					? await collect(eligible.map((m) => m.taskReference))
					: { materials: [], missingContextParts: [] };
				const latest = new Map(fresh.materials.map((m) => [keyOf(m), m]));
				let stale = 0;
				const candidates = direct.flatMap(({ key, reason, quote }) => {
					const m = latest.get(key);
					if (
						!m ||
						m.movedOut ||
						m.columnId !== cards.get(key)?.columnId ||
						m.sessionId !== cards.get(key)?.sessionId ||
						m.nativeSessionId !== cards.get(key)?.nativeSessionId ||
						(m.nativeSessionId !== undefined &&
							m.sessionIntent &&
							m.sessionIntent.nativeSessionId !== m.nativeSessionId) ||
						(m.sessionId && m.sessionIntent && m.sessionId !== m.sessionIntent.taskConversationSessionId) ||
						JSON.stringify(row(m, promptLength)) !== lines.get(key)
					) {
						stale++;
						return [];
					}
					if (!quote.trim()) return [];
					if (!isTaskLookupTextSafeForAgent(`${reason}\n${quote}`)) {
						hiddenMatches++;
						return [];
					}
					for (const missing of m.missingContextParts)
						gaps.push(`${m.taskReference.workspaceId}/${m.taskReference.taskId}:${missing}`);
					const fields = [
						m.title,
						m.taskSubtitle ?? "",
						m.prompt,
						m.taskDescription ?? "",
						m.latestTaskProgressSummaryText ?? "",
					];
					const visible = row(m, promptLength);
					const pos = [visible[3] ?? "", visible[8] ?? "", ...visible.slice(4, 7)].findIndex(
						(field, index) =>
							field.includes(quote) &&
							([...quote.trim()].length >= 4 || (index <= 1 && quote === fields[index])),
					);
					const intent = m.sessionIntent;
					const original =
						pos < 0
							? undefined
							: intent?.messages.find((msg) => msg.kind === "user_prompt" && msg.text.includes(quote));
					const evidence: string[] = [];
					if (pos >= 0 && fields[pos])
						evidence.push(`${sources[pos]} · 偏移 ${fields[pos].indexOf(quote)} · ${quote.slice(0, 160)}`);
					if (original && intent)
						evidence.push(
							"用户角色消息（作者未核） " +
								intent.taskConversationSessionId +
								" / " +
								original.sourceMessageId +
								" · 投影偏移 " +
								original.text.indexOf(quote) +
								" · " +
								quote.slice(0, 160),
						);
					return {
						taskReference: m.taskReference,
						title: m.title,
						columnId: m.columnId,
						projectName: m.projectName,
						matchingReason: reason.slice(0, 300),
						evidence,
						limitations: [...(original ? [] : ["未核到对应会话原话。"]), ...m.missingContextParts.slice(0, 18)],
						sessionId: m.sessionId,
					};
				});
				if (stale && stale === direct.length) throw new Error("候选已变化，请重新查询。");
				if (stale) gaps.push("部分候选已变化，未采用其证据。");
				const verified = candidates.filter((candidate) => candidate.evidence.length > 0);
				if (verified.length < direct.length - stale - hiddenMatches) gaps.push("已忽略未通过原文核对的摘录。");
				const accepted = verified.filter((item) => !boundary.ambiguousOrigin(item));
				const ambiguous = accepted.length < verified.length;
				if (ambiguous) gaps.push("部分项目存在更早的范围外候选，无法确认原始任务。");
				return {
					execution,
					result: filterTaskLookupResultForAgent(
						{
							answerText: accepted.length
								? coverage
								: "没找到。" +
									(reply.verdict === "outside" || ambiguous
										? "可能的目标在热索引范围外。"
										: "范围内缺少直接证据。") +
									coverage,
							candidates: accepted,
							contextAsOf: asOf,
							contextCompleteness: [coverage, ...new Set(gaps), ...fresh.missingContextParts],
						},
						hidden.size + hiddenMatches,
					),
				};
			}),
	};
}
