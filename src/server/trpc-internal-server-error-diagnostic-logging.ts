// tRPC 处理器的统一 `onError`：只记录 INTERNAL_SERVER_ERROR（procedure 内部抛出的未预期异常）。
//
// 背景：此前两个 HTTP 入口（本机 runtime 与来访实例 ingress）都没有 `onError`。procedure 里抛出的意外异常
// 只会变成浏览器里一个 5–7 秒的 toast，运行时侧一条记录都没有，事后无从查起。
//
// 只记 5xx：BAD_REQUEST / PRECONDITION_FAILED / CONFLICT / NOT_FOUND 之类是预期内的拒绝，量大且没有排障价值。
// 不记 input：可能含 prompt 正文与凭据。输出走 stderr，由运行时 stderr 镜像加时间戳落盘。

import type { TRPCError } from "@trpc/server";

export function formatTrpcInternalServerErrorDiagnosticLine(input: {
	error: TRPCError;
	type: string;
	path: string | undefined;
	entrypoint: "runtime" | "peer_ingress";
}): string | null {
	if (input.error.code !== "INTERNAL_SERVER_ERROR") return null;
	const cause = input.error.cause;
	const stack =
		cause instanceof Error && typeof cause.stack === "string"
			? cause.stack
			: typeof input.error.stack === "string"
				? input.error.stack
				: null;
	const header = `[error] [trpc] internal_server_error entrypoint=${input.entrypoint} path=${input.path ?? "(unknown)"} type=${input.type} message=${JSON.stringify(input.error.message)}`;
	return stack ? `${header}\n${stack}` : header;
}

export function createTrpcInternalServerErrorDiagnosticLogger(
	entrypoint: "runtime" | "peer_ingress",
): (options: { error: TRPCError; type: string; path: string | undefined }) => void {
	return ({ error, type, path }) => {
		try {
			const line = formatTrpcInternalServerErrorDiagnosticLine({ error, type, path, entrypoint });
			if (line !== null) process.stderr.write(`${line}\n`);
		} catch {
			// 诊断输出绝不能影响错误响应本身。
		}
	};
}
