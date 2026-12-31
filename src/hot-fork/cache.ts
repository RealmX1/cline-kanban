import { z } from "zod";
export const requestUsage = z
	.object({
		inputTokens: z.int().positive(),
		cachedInputTokens: z.int().nonnegative(),
		outputTokens: z.int().nonnegative(),
	})
	.refine((x) => x.cachedInputTokens <= x.inputTokens);
export type RequestUsage = z.infer<typeof requestUsage>;

// targetInput 是分叉截止点的完整父输入（含公共前缀），不可用缩水的子输入替代。
export function measureFirstRead(first: RequestUsage, publicUpper: number, targetInput: number) {
	const { inputTokens, cachedInputTokens } = requestUsage.parse(first);
	if (
		!Number.isSafeInteger(publicUpper) ||
		publicUpper <= 0 ||
		!Number.isSafeInteger(targetInput) ||
		targetInput <= publicUpper
	)
		throw new Error("无法确认公共前缀或目标历史规模");
	const historyRead = Math.max(0, cachedInputTokens - publicUpper);
	return {
		publicUpper,
		targetInput,
		coldTokens: inputTokens - cachedInputTokens,
		totalRatio: cachedInputTokens / inputTokens,
		historyRead,
		coverage: Math.min(1, historyRead / (targetInput - publicUpper)),
	};
}

// 仅用于合成校准。真实调用不得为取对照发父请求。
export function assessCalibration(input: {
	empty: RequestUsage;
	seed: RequestUsage;
	before: RequestUsage;
	after: RequestUsage;
	first: RequestUsage;
	childEmpty?: RequestUsage;
	recalled: boolean;
}) {
	const { empty, seed, before, after, first, childEmpty } = input;
	for (const value of [empty, seed, before, after, first, childEmpty ?? empty]) requestUsage.parse(value);
	const upper = Math.max(empty.inputTokens, seed.cachedInputTokens, childEmpty?.inputTokens ?? 0);
	if ([seed, before, after].some((x) => x.inputTokens <= upper))
		return { status: "unknown", reason: "公共前缀上界过大" } as const;
	const read = measureFirstRead(first, upper, before.inputTokens);
	if ([before, after].some((x) => measureFirstRead(x, upper, x.inputTokens).coverage < 0.8))
		return { status: "unknown", reason: "双向父热对照失效", read } as const;
	const relative = Math.min(
		1,
		read.historyRead / (Math.min(before.cachedInputTokens, after.cachedInputTokens) - upper),
	);
	const status =
		!input.recalled || first.inputTokens < seed.inputTokens * 0.9
			? "unknown"
			: read.coverage < 0.9 || relative < 0.9
				? "miss"
				: "hit";
	return { status, read, relative, upper } as const;
}
