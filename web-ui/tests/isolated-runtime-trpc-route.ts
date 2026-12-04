import type { Route } from "@playwright/test";

export interface IsolatedRuntimeTrpcCall {
	procedure: string;
	input: Record<string, unknown>;
}

/**
 * 隔离页面截获的一次 `/api/trpc` 请求。浏览器 client 有两种形态：
 * - 批量（httpBatchLink，`?batch=1`）：路径是逗号分隔的多个 procedure，input 是按下标的对象，响应是数组；
 * - 独立请求（httpLink，`sendAsIndependentHttpRequest`，例如读单张卡）：路径只有一个 procedure，input 是原始值，
 *   响应是单个对象。按批量格式回复会让 client 报「Unable to transform response from server」。
 */
export function readIsolatedRuntimeTrpcRequest(route: Route): {
	method: string;
	isBatch: boolean;
	calls: IsolatedRuntimeTrpcCall[];
} {
	const request = route.request();
	const url = new URL(request.url());
	const isBatch = url.searchParams.get("batch") === "1";
	const procedures = url.pathname.split("/api/trpc/")[1]?.split(",") ?? [];
	const rawInput =
		request.method() === "GET" ? (url.searchParams.get("input") ?? "null") : (request.postData() ?? "null");
	const parsedInput = JSON.parse(rawInput) as unknown;
	const inputAt = (index: number): Record<string, unknown> => {
		const value = isBatch ? (parsedInput as Record<string, unknown> | null)?.[index] : parsedInput;
		return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
	};
	return {
		method: request.method(),
		isBatch,
		calls: procedures.map((procedure, index) => ({ procedure, input: inputAt(index) })),
	};
}

export async function fulfillIsolatedRuntimeTrpcRequest(
	route: Route,
	isBatch: boolean,
	responses: readonly unknown[],
): Promise<void> {
	await route.fulfill({ json: isBatch ? responses : responses[0] });
}
