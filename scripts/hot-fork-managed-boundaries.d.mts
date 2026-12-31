type ModelRequest = { input: Record<string, unknown>[]; model: string; [field: string]: unknown };

/** 仅比较合成回环中的实际请求。缓存键缺失或不一致时拒绝。 */
export function compareBoundary(
	parent: ModelRequest,
	reply: Record<string, unknown> | Record<string, unknown>[],
	child: ModelRequest,
	pending?: boolean,
	parentAfter?: ModelRequest,
): {
	parentItems: number;
	completedTools: number;
	added: number;
	addedDeveloper: number;
	notices: Array<"aborted" | "empty_mode" | "deferred_goals">;
	model: string;
	route: "loopback";
	sameInstructions: boolean;
	pendingAborted: boolean;
	equalPrefix: true;
	literal: boolean;
	sameSystemPrefix: boolean;
	sameTools: boolean;
	sameCacheKey: true;
	cache: "unmeasured";
};
