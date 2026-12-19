import { TRPCClientError } from "@trpc/client";
import { getTaskMainSessionHandoverStatus } from "@/runtime/task-main-session-handover-query";
import type { TaskMainSessionHandoverStatusResponse } from "@/runtime/types";

function delay(signal: AbortSignal) {
	return new Promise<null>((resolve) => {
		const finish = () => {
			window.clearTimeout(timer);
			signal.removeEventListener("abort", finish);
			resolve(null);
		};
		const timer = window.setTimeout(finish, 1000);
		signal.addEventListener("abort", finish, { once: true });
		if (signal.aborted) finish();
	});
}

export class HandoverRejected extends Error {}
function readResult(request: Promise<TaskMainSessionHandoverStatusResponse>) {
	return request.then(
		(response) => ({ response, error: null, rejected: false }),
		(error: unknown) => {
			const code =
				error instanceof TRPCClientError ? (error.data as { code?: string } | undefined)?.code : undefined;
			return {
				response: null,
				error: error instanceof Error ? error.message : String(error),
				rejected:
					!!code &&
					[
						"BAD_REQUEST",
						"FORBIDDEN",
						"CONFLICT",
						"PRECONDITION_FAILED",
						"NOT_FOUND",
						"UNAUTHORIZED",
						"NOT_IMPLEMENTED",
					].includes(code),
			};
		},
	);
}

// 写请求只发一次。即使回执丢失，也可以通过所属实例上相同的交接 ID 确认结果。
export async function followHandover(input: {
	workspaceId: string;
	taskId: string;
	handoverId: string;
	signal: AbortSignal;
	submission?: Promise<TaskMainSessionHandoverStatusResponse>;
	onProgress: (status: TaskMainSessionHandoverStatusResponse) => void;
	onUnconfirmed: () => void;
}) {
	const { workspaceId, taskId, handoverId, signal } = input;
	let receipt = input.submission ? readResult(input.submission) : undefined;
	let accepted = false;
	let errors = 0;
	let receiptError: string | null = null;
	let pollNow = !receipt;
	while (!signal.aborted) {
		// 回执较慢时并行只读核验；一旦查到同一请求，不再采用迟到的初始快照。
		let result = receipt && !pollNow ? await Promise.race([receipt, delay(signal)]) : null;
		if (signal.aborted) return;
		if (result) {
			receipt = undefined;
			if (result.rejected) throw new HandoverRejected(result.error ?? "交接请求已被拒绝。");
			receiptError = result.error;
		} else {
			if (!accepted) input.onUnconfirmed();
			if (!pollNow && !receipt) await delay(signal);
			if (signal.aborted) return;
			const poll = readResult(getTaskMainSessionHandoverStatus(workspaceId, taskId, signal));
			const first = receipt
				? await Promise.race([
						receipt.then((value) => ({ value, fromWrite: true })),
						poll.then((value) => ({ value, fromWrite: false })),
					])
				: { value: await poll, fromWrite: false };
			if (first.fromWrite) {
				receipt = undefined;
				if (first.value.rejected) throw new HandoverRejected(first.value.error ?? "交接请求已被拒绝。");
				receiptError = first.value.error;
			}
			result = first.value;
		}
		if (signal.aborted) return;
		pollNow = false;
		const status = result.response;
		const record = status?.record;
		if (record && record.handoverId === handoverId) {
			accepted = true;
			receipt = undefined;
			errors = 0;
			if (record.status === "completed" || record.status === "awaiting_user_message") return record;
			if (
				record.status === "cancelled" ||
				(record.status === "failed" && record.automaticRecovery?.classification !== "waiting_for_machine_evidence")
			) {
				throw new Error(
					record.errorMessage ??
						(record.status === "cancelled" ? "交接已取消。" : "交接失败，请在 Sessions 面板核对最新状态。"),
				);
			}
			if (record.status === "failed" && record.automaticRecovery?.nextAttemptAt === null) {
				throw new Error(
					`本轮自动核验已暂停。${record.errorMessage ?? record.automaticRecovery.reason} 可重新查询进度，或在 Sessions 查看恢复选项。`,
				);
			}
			input.onProgress(status);
		} else if (accepted && status) {
			throw new Error("当前交接记录已被其他操作替换或移除，请在 Sessions 面板核对最新状态。");
		} else if (!receipt && ++errors >= 3) {
			throw new Error(
				[
					receiptError ?? result.error,
					accepted ? "暂时无法读取进度。" : "未确认本次交接是否受理。",
					"请重新查询或在 Sessions 面板核对，系统不会重发。",
				]
					.filter(Boolean)
					.join(" "),
			);
		}
	}
}
