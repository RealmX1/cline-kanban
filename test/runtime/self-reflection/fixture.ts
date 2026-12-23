import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { ReflectionSource, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { boundaryKey, digest, sampled } from "../../../src/self-reflection/analysis";
import type { ForkProvider, HotBranch, ReflectionRequest, VerifiedRoute } from "../../../src/self-reflection/runner";
import type { ReflectionStore } from "../../../src/self-reflection/store";
import { getWorkspaceDirectoryPath } from "../../../src/state/workspace-state";

export const scope = "test-workspace";
export function prepareWorkspace(id = scope) {
	const path = getWorkspaceDirectoryPath(id);
	mkdirSync(path, { recursive: true });
	return path;
}
export const pilot = { mode: "pilot" as const, maxCalls: 20, maxColdInputTokens: 1_000_000, allowSupplement: false };

export function summary(): RuntimeTaskSessionSummary {
	const at = Date.now();
	return {
		taskId: "session",
		state: "awaiting_review",
		turnOwner: "user",
		userTurnKind: "review",
		liveness: "live",
		agentId: "codex",
		workspacePath: "/fixture",
		startedAt: at - 8_000_000,
		updatedAt: at,
		lastOutputAt: at,
		pid: 1,
		reviewReason: "hook",
		exitCode: null,
		lastHookAt: at,
		latestHookActivity: null,
		restorationContinuationGuardState: "inactive",
		runtimeSessionIncarnationId: randomUUID(),
		agentResponseGenerationTurnSequence: 3,
		agentNativeConversationSessionIdentity: {
			nativeSessionId: "parent",
			transcriptPath: "/fixture/rollout.jsonl",
			sourceAgentId: "codex",
			observedAt: at - 6000,
		},
		lastAgentConversationUserHandoffObservation: {
			observedAtMs: at,
			turnSequence: 3,
			signalConfidence: "harness_turn_complete",
		},
		lastAgentConversationPromptCacheReferenceObservation: {
			observedAtMs: at - 115 * 60_000,
			evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate",
		},
	};
}
export function request(store: ReflectionStore, pair = false, supplement = false): ReflectionRequest {
	const parent = summary();
	const source: ReflectionSource = {
		workspaceId: store.workspaceId,
		taskId: "task",
		taskCreatedAt: 1,
		sessionId: parent.taskId,
		incarnation: parent.runtimeSessionIncarnationId ?? "",
		nativeSessionId: "parent",
		agent: "codex",
		turnId: "turn",
		turnSequence: 3,
		progress: digest("initial"),
		observedAt: Date.now(),
		coverage: "current",
		compaction: null,
		pendingTools: 0,
		truncated: true,
		influences: ["prior_instructions", "unknown"],
		handback: null,
	};
	const seed = store.policy().revision ? store.samplingSeed() : "disabled";
	for (let i = 0; i < 10000; i++) {
		source.progress = digest(String(i));
		const id = boundaryKey(source);
		if (sampled(id, "open", seed) === pair && sampled(id, "supplement", seed) === supplement)
			return {
				summary: parent,
				source,
				revision: store.policy().revision,
				triggers: ["before_cold"],
				inFlight: false,
				revalidate: async () => true,
			};
	}
	throw Error("没有与测试条件匹配的事件");
}
type Result = Awaited<ReturnType<HotBranch["send"]>>;
export function provider(
	options: {
		override?: Partial<VerifiedRoute>;
		capture?: (branch: HotBranch, index: number) => Promise<void>;
		reply?: (op: string, prompt: string, branch: number, result: Result) => Promise<Result>;
	} = {},
) {
	const calls: { op: string; text: string; branch: number }[] = [];
	const closed: number[] = [];
	let opened = 0;
	const driver: ForkProvider = {
		async withSource(input, signal, run) {
			await run({
				profile: digest("synthetic"),
				version: "test-v1",
				model: "test-model",
				evidence: "test-receipt",
				expiresAt: Date.now() + 30_000,
				generation: 3,
				limit: { requests: 1, coldTokens: 10_000 },
				pair: true,
				canContinue: true,
				async capture(_key, paired, consume) {
					const open = async () => {
						const index = opened++;
						const childId = `child-${index}`;
						const branch: HotBranch = {
							snapshot: {
								childId,
								parentId: input.source.nativeSessionId,
								turnId: input.source.turnId,
								generation: 3,
								config: { tools: "inherited" },
								waitMs: 2,
								historyFingerprint: "snapshot-1",
							},
							close: async () => {
								closed.push(index);
							},
							async send(op, text) {
								signal.throwIfAborted();
								calls.push({ op, text, branch: index });
								const result: Result = {
									threadId: childId,
									turnId: randomUUID(),
									text: "  没有新发现。\n",
									first: op === "first",
									compacted: false,
									requests: [{ inputTokens: 10000, cachedInputTokens: 9800, outputTokens: 100 }],
									read: { coverage: 0.98 },
								};
								return options.reply ? options.reply(op, text, index, result) : result;
							},
						};
						await options.capture?.(branch, index);
						return branch;
					};
					const main = await open(),
						other = paired ? await open() : undefined;
					try {
						await consume(main, other);
					} finally {
						await main.close();
						await other?.close();
					}
				},
				...options.override,
			});
		},
	};
	return { driver, calls, closed, opened: () => opened };
}
