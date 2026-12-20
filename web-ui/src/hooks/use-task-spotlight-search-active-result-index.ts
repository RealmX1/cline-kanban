import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { spotlightDocumentKey } from "@/search/spotlight-device-tasks";
import type { TaskBoardSearchResult } from "@/search/task-board-search";

/** 上一次收敛时的输入快照：判定「这次变化是不是一次纯粹的实时重排」要拿它对比。 */
interface PreviousActiveResultIndexConvergenceInput {
	resultIdentityKeys: readonly string[];
	hasExactMatch: boolean;
	resultOrderingIntentSignature: string;
	isBrowsingAllTasksWithoutQuery: boolean;
}

export interface TaskSpotlightSearchActiveResultIndex {
	/** 已夹到结果范围内的选中行；-1 = 无选中。 */
	activeIndex: number;
	setActiveIndex: (index: number) => void;
	moveActive: (delta: number) => void;
}

function splitResultsIdentitySignatureIntoKeys(resultsIdentitySignature: string): readonly string[] {
	return resultsIdentitySignature.length === 0 ? [] : resultsIdentitySignature.split("\n");
}

function hasSameResultMembership(previousKeys: readonly string[], nextKeys: readonly string[]): boolean {
	if (previousKeys.length !== nextKeys.length) {
		return false;
	}
	const previousKeySet = new Set(previousKeys);
	return nextKeys.every((key) => previousKeySet.has(key));
}

/**
 * Spotlight 结果列表的选中行（↑↓ 导航 + 回车打开的那一行）。
 *
 * 收敛规则——结果集**身份签名**（成员 + 顺序）变化时：
 * - 默认：浏览态回到「无选中」（-1），搜索态回到第 0 行（有查询串时第 0 行就是最佳命中，回车直达是这个弹层的核心动作）；
 * - 查询意图不变时，迟到的对端结果、实时重排不能抢走原选中任务。原代次消失时取消选择，避免误开同号新卡。
 *   浏览态在成员改变时照常回到无选中。
 *
 * 只认身份签名、**不认 `results` 的数组引用**：结果行上下文的叠加层随会话文案频繁换引用，成员与顺序却分毫未动，
 * 以引用为依赖会把选中行反复钉回去。身份键包含所属项目和创建代次。
 */
export function useTaskSpotlightSearchActiveResultIndex({
	exactTaskId,
	lookupHasResults,
	results,
	isBrowsingAllTasksWithoutQuery,
	resultOrderingIntentSignature,
}: {
	results: readonly TaskBoardSearchResult[];
	exactTaskId: string;
	lookupHasResults: boolean;
	isBrowsingAllTasksWithoutQuery: boolean;
	resultOrderingIntentSignature: string;
}): TaskSpotlightSearchActiveResultIndex {
	// 空查询浏览态刻意不预选任何行（-1）：⌘K 之后直接回车是既有的肌肉记忆，预选第 0 行会让它变成
	// 「随手打开某个任务」。用户按 ↓ 或开始输入后才进入有选中行的状态。
	const [activeIndex, updateActiveIndex] = useState(-1);
	const userSelected = useRef(false);
	const setActiveIndex = useCallback((index: number) => {
		userSelected.current = index >= 0;
		updateActiveIndex(index);
	}, []);
	const first = results[0];
	const hasExactMatch =
		!!first && exactTaskId !== "" && (first.matchedAliasTaskId ?? first.document.taskId) === exactTaskId;

	const resultsIdentitySignature = useMemo(
		() => results.map((result) => spotlightDocumentKey(result.document)).join("\n"),
		[results],
	);

	const previousConvergenceInputRef = useRef<PreviousActiveResultIndexConvergenceInput | null>(null);

	useEffect(() => {
		const resultIdentityKeys = splitResultsIdentitySignatureIntoKeys(resultsIdentitySignature);
		const previousConvergenceInput = previousConvergenceInputRef.current;
		previousConvergenceInputRef.current = {
			resultIdentityKeys,
			hasExactMatch,
			resultOrderingIntentSignature,
			isBrowsingAllTasksWithoutQuery,
		};
		const isLiveReorderOfSameResults =
			previousConvergenceInput !== null &&
			previousConvergenceInput.isBrowsingAllTasksWithoutQuery === isBrowsingAllTasksWithoutQuery &&
			previousConvergenceInput.resultOrderingIntentSignature === resultOrderingIntentSignature &&
			(!isBrowsingAllTasksWithoutQuery ||
				hasSameResultMembership(previousConvergenceInput.resultIdentityKeys, resultIdentityKeys));
		if (!isLiveReorderOfSameResults) userSelected.current = false;
		// 补查命中前默认选中的可能只是引用。只提升自动选择，保留用户主动选中的行。
		const promoteExact =
			hasExactMatch &&
			!userSelected.current &&
			(!previousConvergenceInput?.hasExactMatch ||
				(lookupHasResults && !previousConvergenceInput.resultIdentityKeys.includes(resultIdentityKeys[0]!)));
		updateActiveIndex((previousActiveIndex) => {
			if (promoteExact && previousActiveIndex >= 0) return 0;
			if (isLiveReorderOfSameResults && previousActiveIndex < 0) return -1;
			if (isLiveReorderOfSameResults && previousConvergenceInput.resultIdentityKeys.length > 0) {
				const previouslyActiveResultKey = previousConvergenceInput?.resultIdentityKeys[previousActiveIndex];
				const followedActiveIndex =
					previouslyActiveResultKey === undefined ? -1 : resultIdentityKeys.indexOf(previouslyActiveResultKey);
				return followedActiveIndex;
			}
			return isBrowsingAllTasksWithoutQuery ? -1 : 0;
		});
	}, [
		resultsIdentitySignature,
		isBrowsingAllTasksWithoutQuery,
		resultOrderingIntentSignature,
		hasExactMatch,
		lookupHasResults,
	]);

	const activeIndexClamped = results.length === 0 || activeIndex < 0 ? -1 : Math.min(activeIndex, results.length - 1);

	const moveActive = useCallback(
		(delta: number) => {
			userSelected.current = true;
			updateActiveIndex((previous) => {
				if (results.length === 0) {
					return -1;
				}
				// 「无选中」态下按 ↓ 落到第一行、按 ↑ 落到最后一行。不能走下面的取模式环绕：
				// previous=-1 时它会算出第 1 行，把第 0 行整个跳过去。
				if (previous < 0) {
					return delta > 0 ? 0 : results.length - 1;
				}
				const base = previous % results.length;
				return (base + (delta % results.length) + results.length) % results.length;
			});
		},
		[results.length],
	);

	return { activeIndex: activeIndexClamped, setActiveIndex, moveActive };
}
