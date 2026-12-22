import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { CodexAppServerRequestPort } from "../codex-native-session-protocol/codex-native-conversation-history";

import { requestUsage as usage } from "./cache";

const id = z.string().min(1);
const profile = z.object({
	model: id,
	modelProvider: id,
	serviceTier: z.string().nullable(),
	cwd: id,
	approvalPolicy: z.union([id, z.record(id, z.unknown())]),
	approvalsReviewer: id,
	sandbox: z.looseObject({ type: z.enum(["dangerFullAccess", "workspaceWrite", "readOnly"]) }),
	activePermissionProfile: z.record(id, z.unknown()).nullable(),
	reasoningEffort: z.string().nullable(),
	runtimeWorkspaceRoots: z.array(id),
	disabledPluginIds: z.array(id),
});
export const codexSession = profile.extend({ thread: z.object({ id, forkedFromId: id.nullish() }) });
export type CodexSession = z.infer<typeof codexSession>;

const turnSchema = z.object({ turn: z.object({ id }) });
const sandboxMode = {
	dangerFullAccess: "danger-full-access",
	workspaceWrite: "workspace-write",
	readOnly: "read-only",
} as const;

export async function captureCodexFork(
	port: CodexAppServerRequestPort,
	parent: CodexSession,
	lastTurnId?: string,
	readOnly = false,
) {
	const source = codexSession.parse(parent);
	const threadId = source.thread.id;
	// 临时分支不接受 deferGoalContinuation，不能尝试恢复目标。
	const goal = z.object({ goal: z.object({ status: z.literal("complete") }).nullable() });
	if (!goal.safeParse(await port.request("thread/goal/get", { threadId })).success)
		throw new Error("父目标未结束，无法保证分身不自动续做");
	const child = codexSession.parse(
		await port.request("thread/fork", {
			threadId,
			ephemeral: true,
			excludeTurns: true,
			lastTurnId,
			cwd: source.cwd,
			model: source.model,
			modelProvider: source.modelProvider,
			serviceTier: source.serviceTier ?? undefined,
			approvalPolicy: readOnly ? "never" : source.approvalPolicy,
			approvalsReviewer: source.approvalsReviewer,
			sandbox: readOnly ? "read-only" : sandboxMode[source.sandbox.type],
			...(source.reasoningEffort ? { config: { model_reasoning_effort: source.reasoningEffort } } : {}),
		}),
	);
	if (child.thread.id === threadId || child.thread.forkedFromId !== threadId) throw new Error("原生分身身份不匹配");
	const expected = profile.parse(source),
		actual = profile.parse(child);
	if (readOnly) {
		expected.sandbox = { type: "readOnly", networkAccess: false };
		expected.approvalPolicy = "never";
	}
	for (const k of Object.keys(expected) as (keyof typeof expected)[]) {
		if (!isDeepStrictEqual(expected[k], actual[k])) {
			await port.request("thread/unsubscribe", { threadId: child.thread.id }).catch(() => undefined);
			throw new Error(`原生分身配置漂移 ${k}`);
		}
	}
	return child;
}

const eventSchema = z.object({
	threadId: id,
	turnId: id.optional(),
	turn: z.object({ id, status: z.string(), error: z.unknown().optional() }).optional(),
	item: z.looseObject({ type: id, text: z.string().optional() }).optional(),
	tokenUsage: z.unknown().optional(),
});
type Event = { method: string; data: z.infer<typeof eventSchema> };
export interface CodexReply {
	threadId: string;
	turnId: string;
	text: string;
	requests: z.infer<typeof usage>[];
	compacted: boolean;
}
// 一个控制连接可收到多个 thread 的交错通知，turn/start 回执也可能落在首批通知之后。
export class CodexForkTurns {
	private readonly active = new Map<
		string,
		{ started: Promise<string>; signal: AbortSignal; finished: Promise<void> }
	>();
	async interactionSignal(threadId: string, turnId: unknown) {
		const entry = this.active.get(threadId);
		if (
			!entry ||
			typeof turnId !== "string" ||
			(await entry.started) !== turnId ||
			this.active.get(threadId) !== entry
		)
			throw new Error("分身交互无归属或已结束");
		entry.signal.throwIfAborted();
		return entry.signal;
	}
	async drain(threadId: string) {
		await this.active.get(threadId)?.finished;
	}
	private readonly listeners = new Map<string, (event: Event | null) => void>();
	notify = (method: string, parameters: Record<string, unknown>) => {
		if (
			![
				"turn/completed",
				"item/completed",
				"item/started",
				"thread/tokenUsage/updated",
				"thread/compacted",
			].includes(method)
		)
			return;
		const parsed = eventSchema.safeParse(parameters);
		if (parsed.success) this.listeners.get(parsed.data.threadId)?.({ method, data: parsed.data });
		else if (typeof parameters.threadId === "string") {
			const listener = this.listeners.get(parameters.threadId);
			const nested = z.object({ id }).safeParse(parameters.turn);
			const badTurn = parameters.turnId ?? nested.data?.id;
			if (!listener) return;
			if (method === "thread/compacted" || !badTurn) listener(null);
			else listener({ method: "invalid", data: { threadId: parameters.threadId, turnId: String(badTurn) } });
		}
	};
	close = () => {
		for (const listener of this.listeners.values()) listener(null);
	};
	async send(
		port: CodexAppServerRequestPort,
		session: CodexSession,
		text: string,
		signal: AbortSignal,
	): Promise<CodexReply> {
		const threadId = session.thread.id;
		signal.throwIfAborted();
		if (this.listeners.has(threadId)) throw new Error("原生分身仍在执行");
		const early: Event[] = [];
		let turnId: string | undefined,
			accepted = false,
			compacted = false;
		const replies: string[] = [];
		let invalidUsage = false;
		const requests = new Map<string, z.infer<typeof usage>>();
		let resolve!: (result: CodexReply) => void, reject!: (reason: unknown) => void;
		const promise = new Promise<CodexReply>((ok, fail) => {
			resolve = ok;
			reject = fail;
		});
		const done = { promise, resolve, reject };
		const abort = () => {
			done.reject(new Error("子回合已中止或连接中断，提交结果未知"));
		};
		const consume = (event: Event | null) => {
			if (!event) {
				done.reject(new Error("原生连接或计量异常，结果未知"));
				return;
			}
			if (!turnId) {
				early.push(event);
				return;
			}
			const { method, data } = event;
			if (method === "thread/compacted" || data.item?.type === "contextCompaction") compacted = true;
			if ((data.turnId ?? data.turn?.id) !== turnId) return;
			if (method === "invalid") {
				done.reject(new Error("子回合通知无效"));
				return;
			}

			if (
				data.item?.type === "userMessage" &&
				z
					.array(z.object({ text: z.string() }))
					.safeParse(data.item.content)
					.data?.some((c) => c.text === text)
			)
				accepted = true;
			if (
				method === "item/completed" &&
				data.item?.type === "agentMessage" &&
				data.item.phase !== "commentary" &&
				data.item.text
			)
				replies.push(data.item.text);
			if (method === "thread/tokenUsage/updated" && accepted) {
				const measurement = z.object({ last: usage }).safeParse(data.tokenUsage);
				if (measurement.success) requests.set(JSON.stringify(data.tokenUsage), measurement.data.last);
				else invalidUsage = true;
			}
			if (method === "turn/completed") {
				if (!accepted || data.turn?.status !== "completed" || data.turn.error)
					done.reject(new Error(`缺少已接受且正常完成的回合 ${data.turn?.status}`));
				else
					done.resolve({
						threadId,
						turnId,
						text: replies.join("\n"),
						requests: invalidUsage ? [] : [...requests.values()],
						compacted,
					});
			}
		};
		this.listeners.set(threadId, consume);
		signal.addEventListener("abort", abort, { once: true });
		let finish!: () => void;
		const finished = new Promise<void>((ok) => {
			finish = ok;
		});
		const ended = new AbortController();
		const started = Promise.resolve()
			.then(() => {
				signal.throwIfAborted();
				return port.request("turn/start", {
					threadId,
					input: [{ type: "text", text, text_elements: [] }],
					model: session.model,
					effort: session.reasoningEffort,
				});
			})
			.then((raw) => turnSchema.parse(raw).turn.id);
		this.active.set(threadId, { started, signal: AbortSignal.any([signal, ended.signal]), finished });
		try {
			void started
				.then((value) => {
					turnId = value;
					if (!signal.aborted) for (const item of early) consume(item);
				})
				.catch(done.reject);
			return await done.promise;
		} catch (error) {
			ended.abort();
			// 控制端口自带请求时限。已提交但稍晚返回的回合只中断一次，待回执后才允许退订。
			const lateId = await started.catch(() => undefined);
			if (lateId) await port.request("turn/interrupt", { threadId, turnId: lateId }).catch(() => undefined);
			throw error;
		} finally {
			ended.abort();
			signal.removeEventListener("abort", abort);
			finish();
			this.active.delete(threadId);
			this.listeners.delete(threadId);
		}
	}
}
