// 给一条发现判「确有其事 / 误报」。纯函数，不读写任何文件。
//
// 成绩单上的属实数与误报数只来自这里：规则引擎看到情况消失只会关条目，不会替人判断它当初是不是真的。
// 判断可以改（先判属实、后来发现是误报），也可以在条目自动关闭之后补判。

import type { PendingItem, PendingItemClosureBasis, PendingItemVerdict } from "./pending-item";

export interface JudgePendingItemInput {
	verdict: PendingItemVerdict["verdict"];
	judgedBy: PendingItemVerdict["judgedBy"];
	note: string | null;
	at: number;
}

export interface PendingItemJudgedEvent {
	type: "judged";
	itemId: string;
	/** 规则报的条目是规则 ID；巡查报的统一记在 patrol 名下。 */
	ruleId: string;
	mergeKey: string;
	at: number;
	verdict: PendingItemVerdict["verdict"];
	judgedBy: PendingItemVerdict["judgedBy"];
	/** 改判时是原来的判断；第一次判为 null。 */
	previousVerdict: PendingItemVerdict["verdict"] | null;
	/** 判之前这条已经自动关闭（情况消失，或超出回看窗口）并在成绩单上记成了「未判定」：记的是哪一种。 */
	previouslyCountedUnjudgedClosureBasis: Extract<PendingItemClosureBasis, "condition_cleared" | "aged_out"> | null;
}

export const PATROL_SCORE_RULE_ID = "patrol";

export function judgePendingItem(
	item: PendingItem,
	input: JudgePendingItemInput,
): { item: PendingItem; event: PendingItemJudgedEvent | null } {
	const previousVerdict = item.verdict?.verdict ?? null;
	if (previousVerdict === input.verdict && item.verdict?.note === input.note) {
		return { item, event: null };
	}
	const verdict: PendingItemVerdict = {
		verdict: input.verdict,
		judgedBy: input.judgedBy,
		judgedAt: input.at,
		note: input.note,
	};
	const closureBasis = item.status === "closed" ? (item.closure?.basis ?? null) : null;
	const previouslyCountedUnjudgedClosureBasis =
		previousVerdict === null && (closureBasis === "condition_cleared" || closureBasis === "aged_out")
			? closureBasis
			: null;
	// 判为误报就此关闭（同一次发生不再重开）；判为属实不改变开关状态——事情还在就继续开着。
	const judged: PendingItem =
		input.verdict === "false_alarm"
			? {
					...item,
					verdict,
					status: "closed",
					closure: {
						closedAt: item.closure?.closedAt ?? input.at,
						basis: "false_alarm",
						judgedBy: input.judgedBy,
						note: input.note,
					},
				}
			: item.closure?.basis === "false_alarm"
				? // 原先按误报关掉的，改判属实后重新打开：事情已经不在的话，规则引擎之后会按「情况消失」关它。
					{
						...item,
						verdict,
						status: "open",
						closure: null,
						reopenedGeneration: `judged-${item.closure.closedAt}-${input.at}`,
					}
				: { ...item, verdict };
	return {
		item: judged,
		event: {
			type: "judged",
			itemId: item.id,
			ruleId: item.source.kind === "rule" ? item.source.ruleId : PATROL_SCORE_RULE_ID,
			mergeKey: item.mergeKey,
			at: input.at,
			verdict: input.verdict,
			judgedBy: input.judgedBy,
			previousVerdict,
			previouslyCountedUnjudgedClosureBasis,
		},
	};
}
