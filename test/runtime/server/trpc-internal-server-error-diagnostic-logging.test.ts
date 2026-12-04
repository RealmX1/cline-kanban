import { TRPCError } from "@trpc/server";
import { describe, expect, it } from "vitest";

import { formatTrpcInternalServerErrorDiagnosticLine } from "../../../src/server/trpc-internal-server-error-diagnostic-logging";

describe("tRPC internal server error diagnostic logging", () => {
	it("INTERNAL_SERVER_ERROR 带 procedure 路径与原始异常的 stack，不带 input", () => {
		const cause = new Error("disk exploded");
		const line = formatTrpcInternalServerErrorDiagnosticLine({
			error: new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "disk exploded", cause }),
			type: "mutation",
			path: "runtime.moveTaskCard",
			entrypoint: "runtime",
		});
		expect(line).toContain(
			'[error] [trpc] internal_server_error entrypoint=runtime path=runtime.moveTaskCard type=mutation message="disk exploded"',
		);
		expect(line).toContain(cause.stack?.split("\n")[1] ?? "");
	});

	it("预期内的拒绝（BAD_REQUEST、CONFLICT 等）不记", () => {
		for (const code of ["BAD_REQUEST", "CONFLICT", "PRECONDITION_FAILED", "NOT_FOUND", "UNAUTHORIZED"] as const) {
			expect(
				formatTrpcInternalServerErrorDiagnosticLine({
					error: new TRPCError({ code, message: "expected" }),
					type: "query",
					path: "runtime.x",
					entrypoint: "peer_ingress",
				}),
			).toBeNull();
		}
	});
});
