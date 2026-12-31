import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { CodexAppServerRequestPort } from "../codex-native-session-protocol/codex-native-conversation-history";
import { KANBAN_RUNTIME_INHERITED_WORK_UNIT_IDENTITY_ENVIRONMENT_VARIABLE_NAMES_TO_SCRUB_AT_START as inheritedIdentity } from "../terminal/kanban-task-agent-session-work-unit-identity-environment";

import { requestUsage as usage } from "./cache";
import { HotForkRejection } from "./rejection";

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

// app-server 默认会把启动它的看板身份交给子 shell。原生的 CODEX_THREAD_ID 则由子线程自己设置。
// 只追加过滤，不替换父级已有的屏蔽项，也不允许显式 set 把任务身份加回来。
const environmentSchema = z.object({
	config: z.object({
		shell_environment_policy: z.object({
			exclude: z.array(z.string()).nullish(),
			include_only: z.null().optional(),
			set: z.record(z.string(), z.string()).nullish(),
			filters: z.null().optional(),
			experimental_use_profile: z.literal(false).nullish(),
		}),
	}),
});

export function childShellExclusions(configuration: unknown) {
	const parsed = environmentSchema.safeParse(configuration);
	if (!parsed.success) throw HotForkRejection.withMessage("tools_not_measured", "无法确认子 shell 的环境继承规则");
	const settings = parsed.data.config.shell_environment_policy;
	if (Object.keys(settings.set ?? {}).some((key) => /^(?:CLINE_)?KANBAN_|^CODEX_(?:THREAD|TOOL_CALL)_ID$/iu.test(key)))
		throw HotForkRejection.withMessage("tools_not_measured", "shell 配置显式绑定了看板或原生身份");
	// 不能删除隔离目录、runtime 端口、RVF 等护栏。只清理归属，Codex 自己生成线程和工具 ID。
	return [
		...new Set([
			...(settings.exclude ?? []),
			...inheritedIdentity.filter((key) => key !== "CODEX_THREAD_ID" && key !== "CODEX_TOOL_CALL_ID"),
			"KANBAN_HOOK_RUNTIME_SESSION_INCARNATION_ID",
			"KANBAN_AGENT_SESSION_PTY_HOST_*",
		]),
	];
}

export async function captureCodexFork(
	port: CodexAppServerRequestPort,
	parent: CodexSession,
	lastTurnId?: string,
	readOnly = false,
	beforeFork?: () => Promise<void>,
	limits?: { parent: number | null; child?: number },
) {
	const source = codexSession.parse(parent);
	const threadId = source.thread.id;
	// 临时分支不接受 deferGoalContinuation，不能尝试恢复目标。
	const goal = z.object({ goal: z.object({ status: z.literal("complete") }).nullable() });
	if (!goal.safeParse(await port.request("thread/goal/get", { threadId })).success)
		throw new Error("父目标未结束，无法保证分身不自动续做");
	const current = await port.request("config/read", { cwd: source.cwd });
	const exclude = childShellExclusions(current);
	if (limits) {
		const checked = z
			.object({ config: z.object({ model_auto_compact_token_limit: z.int().positive().nullish() }) })
			.safeParse(current);
		if (!checked.success || (checked.data.config.model_auto_compact_token_limit ?? null) !== limits.parent)
			throw new HotForkRejection("source_changed", "父自动压缩阈值已变化");
	}
	await beforeFork?.();
	const response = await port.request("thread/fork", {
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
		config: {
			...(source.reasoningEffort ? { model_reasoning_effort: source.reasoningEffort } : {}),
			...(limits?.child !== undefined ? { model_auto_compact_token_limit: limits.child } : {}),
			"shell_environment_policy.exclude": exclude,
			"shell_environment_policy.set.KANBAN_HOT_FORK_SESSION": "1",
		},
	});
	// 若返回持久线程、未知归属或父 ID，绝不能对该线程执行清理。
	const ownership = z
		.object({ thread: z.object({ id, ephemeral: z.literal(true), forkedFromId: z.literal(threadId) }) })
		.safeParse(response);
	if (!ownership.success || ownership.data.thread.id === threadId) throw new Error("原生分身身份不匹配");
	try {
		const child = codexSession.parse(response);
		const expected = profile.parse(source),
			actual = profile.parse(child);
		if (readOnly) {
			expected.sandbox = { type: "readOnly", networkAccess: false };
			expected.approvalPolicy = "never";
		}
		for (const k of Object.keys(expected) as (keyof typeof expected)[]) {
			if (!isDeepStrictEqual(expected[k], actual[k])) throw new Error(`原生分身配置漂移 ${k}`);
		}
		return child;
	} catch (error) {
		await port.request("thread/unsubscribe", { threadId: ownership.data.thread.id }).catch(() => undefined);
		throw error;
	}
}

const eventSchema = z.object({
	threadId: id,
	turnId: id.nullish(),
	turn: z.object({ id, status: z.string(), error: z.unknown().optional() }).optional(),
	item: z.looseObject({ type: id, text: z.string().nullish() }).nullish(),
	tokenUsage: z.unknown().optional(),
});
type Event = { method: string; data: z.infer<typeof eventSchema> };
export interface CodexReply {
	threadId: string;
	turnId: string;
	text: string;
	requests: z.infer<typeof usage>[];
	usageComplete: boolean;
	compacted: boolean;
}
function matchingInput(data: Event["data"], text: string) {
	return (
		data.item?.type === "userMessage" &&
		Array.isArray(data.item.content) &&
		data.item.content.some((block: unknown) => z.object({ text: z.literal(text) }).safeParse(block).success)
	);
}
export class HotForkUnconfirmedError extends Error {
	constructor(
		readonly childId: string,
		readonly turnId: string | undefined,
	) {
		super("分身提交或中断未获确认，子回合可能仍在运行，禁止重发");
	}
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
		onStart?: (turnId: string) => Promise<void>,
	): Promise<CodexReply> {
		const threadId = session.thread.id;
		signal.throwIfAborted();
		if (this.listeners.has(threadId)) throw new Error("原生分身仍在执行");
		const early: Event[] = [];
		let turnId: string | undefined,
			accepted = false,
			compacted = false;
		const replies: string[] = [];
		let invalidUsage = false,
			terminated = false;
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
			if (method === "thread/compacted" && (!data.turnId || data.turnId === turnId)) compacted = true;
			if ((data.turnId ?? data.turn?.id) !== turnId) return;
			if (data.item?.type === "contextCompaction") compacted = true;
			if (method === "invalid") {
				done.reject(new Error("子回合通知无效"));
				return;
			}

			if (matchingInput(data, text)) accepted = true;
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
				terminated = true;
				if (!accepted || data.turn?.status !== "completed" || data.turn.error)
					done.reject(new Error(`缺少已接受且正常完成的回合 ${data.turn?.status}`));
				else
					done.resolve({
						threadId,
						turnId,
						text: replies.join("\n"),
						requests: [...requests.values()],
						usageComplete: !invalidUsage && requests.size > 0,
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
		let submitted = false;
		const started = Promise.resolve()
			.then(() => {
				signal.throwIfAborted();
				submitted = true;
				return port.request("turn/start", {
					threadId,
					input: [{ type: "text", text, text_elements: [] }],
					model: session.model,
					effort: session.reasoningEffort,
				});
			})
			.then((raw) => turnSchema.parse(raw).turn.id);
		this.active.set(threadId, { started, signal: AbortSignal.any([signal, ended.signal]), finished });
		const journal = started.then((value) => onStart?.(value));
		try {
			void journal.catch(done.reject);
			void started
				.then((value) => {
					turnId = value;
					if (!signal.aborted) for (const item of early) consume(item);
				})
				.catch(done.reject);
			const reply = await done.promise;
			await journal;
			return reply;
		} catch (error) {
			ended.abort();
			// 控制端口自带请求时限。已提交但稍晚返回的回合只中断一次，待回执后才允许退订。
			const lateId = await started.catch(() => undefined);
			await journal.catch(() => undefined);
			if (submitted && !terminated) {
				const seen = new Set(
					early.filter((e) => matchingInput(e.data, text) && e.data.turnId).map((e) => e.data.turnId),
				);
				const owned = lateId ?? (seen.size === 1 ? [...seen][0] : undefined);
				if (!owned) throw new HotForkUnconfirmedError(threadId, undefined);
				try {
					await port.request("turn/interrupt", { threadId, turnId: owned });
				} catch {
					throw new HotForkUnconfirmedError(threadId, owned);
				}
			}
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
