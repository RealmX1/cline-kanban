import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";

// 只描述本功能消费的稳定协议字段；其它原生 item 保留在 Codex 内，不复制或改写 transcript。
const nativeItemSchema = z.looseObject({
	id: z.string(),
	type: z.string(),
	content: z.array(z.looseObject({ type: z.string(), text: z.string().optional() })).optional(),
});
const nativeTurnSchema = z.object({
	id: z.string(),
	status: z.string(),
	startedAt: z.number().nullish(),
	error: z.object({ message: z.string() }).nullish(),
	items: z.array(nativeItemSchema),
});
const turnPageSchema = z.object({ data: z.array(nativeTurnSchema), nextCursor: z.string().nullable() });
const forkResponseSchema = z.object({ thread: z.object({ id: z.string(), path: z.string(), cwd: z.string() }) });
export type CodexNativeConversationTurn = z.infer<typeof nativeTurnSchema>;
export interface CodexAppServerRequestPort {
	verifiedStandaloneToolOutput?: boolean;
	serverVersion?: string;
	request: (method: string, parameters: Record<string, unknown>) => Promise<unknown>;
}
export interface RestoredCodexConversationIdentity {
	nativeSessionId: string;
	transcriptPath: string;
}

export async function readCodexConversationTurnPageWithCapabilityFallback(
	port: CodexAppServerRequestPort,
	threadId: string,
	options: { cursor: string | null; limit: number; sortDirection: "asc" | "desc"; itemsView: "summary" | "full" },
) {
	const schema =
		options.itemsView === "full"
			? nativeTurnSchema
			: nativeTurnSchema.extend({ items: z.array(nativeItemSchema).default([]) });
	try {
		return z
			.object({
				data: z.array(schema),
				nextCursor:
					options.itemsView === "full"
						? z.string().nullable()
						: z
								.string()
								.nullish()
								.transform((cursor) => cursor ?? null),
			})
			.parse(await port.request("thread/turns/list", { threadId, ...options }));
	} catch (error) {
		// 只对第一页明确的能力拒绝后备；超时、损坏结果与中途分页失败继续保持未知。
		if (
			options.cursor !== null ||
			!(error instanceof Error) ||
			!(
				error.message.includes("list_turns is not supported yet") ||
				("unsupportedNativeCapability" in error && error.unsupportedNativeCapability === "thread_turns_list")
			)
		)
			throw error;
		const turns = z
			.object({ thread: z.object({ turns: z.array(nativeTurnSchema) }) })
			.parse(await port.request("thread/read", { threadId, includeTurns: true })).thread.turns;
		if (new Set(turns.map((turn) => turn.id)).size !== turns.length) throw new Error("Codex 完整读取重复返回回合。");
		return { data: options.sortDirection === "desc" ? turns.reverse() : turns, nextCursor: null };
	}
}

export async function assertCodexNativeConversationLoadedByCurrentHost(
	port: CodexAppServerRequestPort,
	nativeSessionId: string,
) {
	let cursor: string | null = null;
	const seenCursors = new Set<string>();
	let loaded = false;
	do {
		const page = z
			.object({ data: z.array(z.string()), nextCursor: z.string().nullable() })
			.parse(await port.request("thread/loaded/list", { cursor, limit: 100 }));
		loaded ||= page.data.includes(nativeSessionId);
		cursor = page.nextCursor;
		if (cursor && seenCursors.has(cursor)) throw new Error("原生已加载会话分页循环。");
		if (cursor) seenCursors.add(cursor);
	} while (cursor);
	if (!loaded) throw new Error("恢复会话并未由当前执行宿主持有。");
}

export async function readCodexConversationTurnHistoryPage(
	port: CodexAppServerRequestPort,
	threadId: string,
	cursor: string | null,
) {
	return readCodexConversationTurnPageWithCapabilityFallback(port, threadId, {
		cursor,
		limit: 100,
		sortDirection: "asc",
		itemsView: "full",
	});
}

export async function readCodexConversationTurns(
	port: CodexAppServerRequestPort,
	threadId: string,
	options?: { onNativeTurnHistoryPageReadFailure?: (cursor: string | null) => Promise<void> },
) {
	const turns: CodexNativeConversationTurn[] = [];
	const seenCursors = new Set<string>();
	let cursor: string | null = null;
	do {
		let page: z.infer<typeof turnPageSchema>;
		try {
			page = await readCodexConversationTurnHistoryPage(port, threadId, cursor);
		} catch (error) {
			await options?.onNativeTurnHistoryPageReadFailure?.(cursor);
			throw error;
		}
		turns.push(...page.data);
		cursor = page.nextCursor;
		if (cursor !== null) {
			if (seenCursors.has(cursor)) throw new Error("Codex 回合分页出现循环，无法证明完整历史。");
			seenCursors.add(cursor);
		}
	} while (cursor !== null);
	if (new Set(turns.map((turn) => turn.id)).size !== turns.length) throw new Error("Codex 分页重复返回回合。");
	return turns;
}

export async function forkCodexConversationBeforeBoundaryTurn(
	port: CodexAppServerRequestPort,
	input: { sourceThreadId: string; boundaryTurnId: string; lastPreBoundaryTurnId: string; workingDirectory: string },
	onForkCreated?: (identity: RestoredCodexConversationIdentity) => Promise<void> | void,
	beforeForkRequest?: () => Promise<void>,
	assertImmediatelyBeforeForkRequest?: () => void,
): Promise<RestoredCodexConversationIdentity> {
	const original = await readCodexConversationTurns(port, input.sourceThreadId);
	const boundaryIndex = original.findIndex((turn) => turn.id === input.boundaryTurnId);
	const prefix = original.slice(0, boundaryIndex);
	if (
		boundaryIndex <= 0 ||
		prefix.at(-1)?.id !== input.lastPreBoundaryTurnId ||
		prefix.at(-1)?.status !== "completed"
	) {
		throw new Error("原生回合边界与此前完整回合不一致，未创建恢复分支。");
	}
	await beforeForkRequest?.();
	assertImmediatelyBeforeForkRequest?.();
	const forked = forkResponseSchema.parse(
		await port.request("thread/fork", {
			threadId: input.sourceThreadId,
			lastTurnId: input.lastPreBoundaryTurnId,
			cwd: input.workingDirectory,
		}),
	).thread;
	if (forked.id === input.sourceThreadId) {
		throw new Error("Codex 返回的恢复分支身份或工作目录错误。");
	}
	const identity = { nativeSessionId: forked.id, transcriptPath: forked.path };
	// 副作用先持久化：崩溃重入复验这个分支，不能重新 fork。
	await onForkCreated?.(identity);
	const canonicalWorkingDirectory = await realpath(input.workingDirectory).catch(() =>
		resolve(input.workingDirectory),
	);
	const canonicalForkWorkingDirectory = await realpath(forked.cwd).catch(() => resolve(forked.cwd));
	if (canonicalForkWorkingDirectory !== canonicalWorkingDirectory) {
		throw new Error("Codex 返回的恢复分支工作目录错误，已保留候选身份，未切换主会话。");
	}
	await verifyRestoredCodexConversationPrefix(
		port,
		identity.nativeSessionId,
		prefix.map((turn) => turn.id),
		computeCodexNativeConversationPrefixContentSha256(prefix),
	);
	return identity;
}

export async function verifyRestoredCodexConversationPrefix(
	port: CodexAppServerRequestPort,
	restoredThreadId: string,
	expectedTurnIds: readonly string[],
	expectedPrefixContentSha256?: string,
) {
	const restored = await readCodexConversationTurns(port, restoredThreadId);
	if (
		restored.length !== expectedTurnIds.length ||
		restored.some((turn, index) => turn.id !== expectedTurnIds[index])
	) {
		throw new Error("恢复后的历史没有准确截止于指定边界之前，未切换主会话。");
	}
	if (
		expectedPrefixContentSha256 &&
		computeCodexNativeConversationPrefixContentSha256(restored) !== expectedPrefixContentSha256
	) {
		throw new Error("恢复分支的原生内容与指定历史前缀不同，未切换主会话。");
	}
}

export function computeCodexNativeConversationPrefixContentSha256(
	turns: readonly CodexNativeConversationTurn[],
): string {
	const content = turns.map(({ id, status, error, items }) => ({ id, status, error, items }));
	const serialized = JSON.stringify(content, (_key, value: unknown) =>
		typeof value === "object" && value !== null && !Array.isArray(value)
			? Object.fromEntries(
					Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
				)
			: value,
	);
	return createHash("sha256").update(serialized).digest("hex");
}
