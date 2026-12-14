import {
	type AgentConversationCurrentContextSnapshot,
	readAgentConversationCurrentContextSnapshot,
} from "../agent-session-history/agent-conversation-current-context-tokens-reader";
import type { RuntimeTaskSessionSummary } from "../core/api-contract";
import type { SilentIdleCompactionExecutionOutcome } from "../server/agent-session-idle-compaction-scheduler";

const DEFAULT_POLL_INTERVAL_MS = 1_000;
const BRACKETED_PASTE_PREFIX = "\x1b[200~";
const BRACKETED_PASTE_SUFFIX = "\x1b[201~";
const PASTE_SETTLE_DELAY_MS = 250;

export const ANTIGRAVITY_SILENT_IDLE_COMPACTION_COMMAND = "/compact";

export interface PtyMaintenanceCompactionHost {
	isSessionEligibleAndComposerEmptyForSilentCompaction(taskId: string): Promise<
		| { eligible: true }
		| {
				eligible: false;
				reason: "composer_occupied" | "native_execution_still_active" | "session_not_live";
				detail: string;
		  }
	>;
	setMaintenanceIdleCompactionInFlight(taskId: string, inFlight: boolean): void;
	isMaintenanceIdleCompactionStillInFlight(taskId: string): boolean;
	markComposerUnknownAfterInterruptedMaintenancePaste?(taskId: string): void;
	writeRawMaintenanceTerminalBytes(taskId: string, bytes: string): boolean;
	isAntigravityTerminalIdleWithNoBackgroundWork(taskId: string): boolean;
	recordSilentIdleCompactionCompleted(taskId: string, contextTokensAfter: number | null, observedAtMs: number): void;
}

export interface ExecuteAntigravityPtySilentIdleCompactionInput {
	taskId: string;
	summary: RuntimeTaskSessionSummary;
	contextSnapshot: AgentConversationCurrentContextSnapshot;
	timeoutMs: number;
	signal?: AbortSignal;
	host: PtyMaintenanceCompactionHost;
	readCurrentContextSnapshot?: typeof readAgentConversationCurrentContextSnapshot;
	pollIntervalMs?: number;
	pasteSettleDelayMs?: number;
	now?: () => number;
	waitMilliseconds?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function defaultWaitMillisecondsWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.resolve();
	return new Promise<void>((resolve) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export async function executeAntigravityPtySilentIdleCompaction(
	input: ExecuteAntigravityPtySilentIdleCompactionInput,
): Promise<SilentIdleCompactionExecutionOutcome> {
	const { taskId, summary, contextSnapshot, host } = input;
	if (summary.agentId !== "antigravity") {
		return {
			status: "failed",
			reason: "unsupported_agent_for_pty_idle_compaction",
			detail: `Expected antigravity, received ${summary.agentId ?? "unknown"}.`,
		};
	}

	if (input.signal?.aborted) {
		return {
			status: "failed",
			reason: "compaction_aborted",
			detail: "Antigravity silent idle compaction aborted before precheck.",
		};
	}

	const precheck = await host.isSessionEligibleAndComposerEmptyForSilentCompaction(taskId);
	if (!precheck.eligible) {
		return {
			status: "skipped",
			reason: precheck.reason,
			detail: precheck.detail,
		};
	}

	if (input.signal?.aborted) {
		return {
			status: "failed",
			reason: "compaction_aborted",
			detail: "Antigravity silent idle compaction aborted after precheck.",
		};
	}

	const readSnapshot = input.readCurrentContextSnapshot ?? readAgentConversationCurrentContextSnapshot;
	const now = input.now ?? Date.now;
	const pollIntervalMs = input.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
	const pasteSettleDelayMs = input.pasteSettleDelayMs ?? PASTE_SETTLE_DELAY_MS;
	const waitMs = input.waitMilliseconds ?? defaultWaitMillisecondsWithSignal;

	const baselineCheckpointStepIndex = contextSnapshot.latestCheckpointStepIndex;
	const baselineCompactionCount = contextSnapshot.latestCompactionObservedCount;
	const startedAt = now();
	const deadlineAt = startedAt + input.timeoutMs;

	host.setMaintenanceIdleCompactionInFlight(taskId, true);
	try {
		// 分步 bracketed paste 发送裸 `/compact` + CR，复用 Antigravity 原生克制压缩，绝不修改草稿或工作树文件。
		const pasted = host.writeRawMaintenanceTerminalBytes(
			taskId,
			`${BRACKETED_PASTE_PREFIX}${ANTIGRAVITY_SILENT_IDLE_COMPACTION_COMMAND}${BRACKETED_PASTE_SUFFIX}`,
		);
		if (!pasted) {
			return {
				status: "failed",
				reason: "pty_write_failed",
				detail: "Failed to write bracketed paste /compact into Antigravity PTY.",
			};
		}
		await waitMs(pasteSettleDelayMs, input.signal);
		if (input.signal?.aborted) {
			host.markComposerUnknownAfterInterruptedMaintenancePaste?.(taskId);
			return {
				status: "failed",
				reason: "compaction_aborted",
				detail: "Antigravity silent idle compaction aborted before submit CR.",
			};
		}
		if (!host.isMaintenanceIdleCompactionStillInFlight(taskId)) {
			// `/compact` 已粘贴进输入框但尚未提交，标记输入基线未知（fail-closed），避免冷却重试时二次追加提交。
			host.markComposerUnknownAfterInterruptedMaintenancePaste?.(taskId);
			return {
				status: "skipped",
				reason: "composer_occupied",
				detail: "Human terminal input interrupted silent idle compaction before submit.",
			};
		}
		const submitted = host.writeRawMaintenanceTerminalBytes(taskId, "\r");
		if (!submitted) {
			return {
				status: "failed",
				reason: "pty_submit_cr_failed",
				detail: "Failed to write submit CR for /compact into Antigravity PTY.",
			};
		}

		// 等待 transcript_full.jsonl 出现新的 SYSTEM/CHECKPOINT 且 OSC title 回归 idle。
		let checkpointObserved = false;
		let observedTokensAfter: number | null = null;
		while (now() < deadlineAt) {
			if (input.signal?.aborted) {
				return {
					status: "failed",
					reason: "compaction_aborted",
					detail: "Antigravity silent idle compaction aborted while waiting for confirmation.",
				};
			}
			if (!host.isMaintenanceIdleCompactionStillInFlight(taskId)) {
				return {
					status: "skipped",
					reason: "composer_occupied",
					detail: "Human terminal input or modal/error status interrupted Antigravity idle compaction.",
				};
			}

			const latest = await readSnapshot({ summary });
			if (input.signal?.aborted) {
				return {
					status: "failed",
					reason: "compaction_aborted",
					detail: "Antigravity silent idle compaction aborted after transcript poll.",
				};
			}
			if (
				latest &&
				(latest.latestCompactionObservedCount > baselineCompactionCount ||
					(latest.latestCheckpointStepIndex !== null &&
						(baselineCheckpointStepIndex === null ||
							latest.latestCheckpointStepIndex > baselineCheckpointStepIndex)))
			) {
				checkpointObserved = true;
				observedTokensAfter = latest.currentContextTokens;
			}

			if (checkpointObserved && host.isAntigravityTerminalIdleWithNoBackgroundWork(taskId)) {
				if (!input.signal?.aborted && host.isMaintenanceIdleCompactionStillInFlight(taskId)) {
					host.recordSilentIdleCompactionCompleted(taskId, observedTokensAfter, now());
				}
				return {
					status: "completed",
					contextTokensAfter: observedTokensAfter,
					detail: "Antigravity silent /compact confirmed via SYSTEM/CHECKPOINT and idle OSC status.",
				};
			}

			await waitMs(Math.min(pollIntervalMs, Math.max(50, deadlineAt - now())), input.signal);
		}

		return {
			status: "failed",
			reason: checkpointObserved
				? "antigravity_terminal_did_not_return_idle"
				: "antigravity_compaction_confirmation_timeout",
			detail: checkpointObserved
				? `Timed out after ${input.timeoutMs}ms waiting for Antigravity terminal to return idle after SYSTEM/CHECKPOINT.`
				: `Timed out after ${input.timeoutMs}ms waiting for Antigravity SYSTEM/CHECKPOINT.`,
		};
	} finally {
		host.setMaintenanceIdleCompactionInFlight(taskId, false);
	}
}
