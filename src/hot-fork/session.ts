import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { CodexAppServerRequestPort } from "../codex-native-session-protocol/codex-native-conversation-history";
import { measureFirstRead, requestUsage } from "./cache";
import { type Capability, type ParentObservation, requireMeasuredParent } from "./capability";
import { type CodexForkTurns, captureCodexFork } from "./codex";

// 由受信宿主提供专用结果目录、当前原生绑定和已隔离的工具分派器。
// observe 在 Stop、执行归属转移、工具配置变化、控制宿主重启时应拒绝或返回新绑定。
export interface HotForkHost {
	port: CodexAppServerRequestPort;
	turns: CodexForkTurns;
	directory: string;
	observe: (requireBoundary?: boolean) => Promise<ParentObservation>;
	signal: AbortSignal;
}
function location(host: HotForkHost, key: string) {
	if (!key.trim()) throw new Error("缺少分身幂等键");
	return join(host.directory, createHash("sha256").update(key).digest("hex"));
}
class AlreadyRegistered extends Error {}
async function reserve(dir: string) {
	try {
		await mkdir(dir, { mode: 0o700 });
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "EEXIST")
			throw new AlreadyRegistered("该操作已登记，请读取结果，未知状态禁止重发");
		throw error;
	}
}
async function save(file: string, data: unknown) {
	const pending = `${file}.pending`;
	await writeFile(pending, JSON.stringify(data), { mode: 0o600, flag: "wx", flush: true });
	await rename(pending, file);
}

// 仅供隔离校准器使用。业务调用走 openHotFork，不能将请求参数传作校准授权。
export async function captureForMeasurement(
	host: HotForkHost,
	key: string,
	parent: ParentObservation,
	upper: number,
	readOnly = false,
) {
	const dir = location(host, key);
	host.signal.throwIfAborted();
	await mkdir(host.directory, { recursive: true, mode: 0o700 });
	await reserve(dir);
	host.signal.throwIfAborted();
	const started = performance.now();
	const session = await captureCodexFork(host.port, parent.session, parent.turnId, readOnly);
	const snapshot = {
		childId: session.thread.id,
		parentId: parent.session.thread.id,
		turnId: parent.turnId,
		generation: parent.generation,
		waitMs: performance.now() - started,
		config: parent.config,
		readOnly,
		sandbox: session.sandbox,
		approval: session.approvalPolicy,
	};
	const cancel = new AbortController();
	const signal = AbortSignal.any([host.signal, cancel.signal]);
	let busy = false,
		first = true;
	let closing: Promise<void> | undefined;
	const close = () => {
		if (!closing) {
			signal.removeEventListener("abort", onStop);
			cancel.abort();
			closing = host.turns
				.drain(snapshot.childId)
				.then(() => host.port.request("thread/unsubscribe", { threadId: snapshot.childId }))
				.then(
					() => undefined,
					() => undefined,
				);
		}
		return closing;
	};
	const onStop = () => {
		queueMicrotask(() => void close());
	};
	signal.addEventListener("abort", onStop, { once: true });
	try {
		signal.throwIfAborted();
		await save(join(dir, "snapshot.json"), snapshot);
		signal.throwIfAborted();
	} catch (error) {
		await close();
		throw error;
	}
	return {
		snapshot: structuredClone(snapshot),
		close,
		async send(operation: string, text: string, timeoutMs = 120000) {
			signal.throwIfAborted();
			if (busy || !operation.trim() || !text.trim()) throw new Error("分身忙或输入为空");
			busy = true;
			try {
				const resultDir = join(dir, createHash("sha256").update(operation).digest("hex"));
				const active = await host.observe(first);
				if (
					active.hostInstance !== parent.hostInstance ||
					!isDeepStrictEqual(active.session, parent.session) ||
					!isDeepStrictEqual(active.config, parent.config)
				)
					throw new Error("原生绑定已变化");
				if (
					first &&
					(Math.min(parent.cacheExpiresAt, active.cacheExpiresAt) <= Date.now() ||
						active.generation !== parent.generation ||
						active.turnId !== parent.turnId)
				)
					throw new Error("捕获边界已过期");
				await reserve(resultDir);
				if (first && parent.cacheExpiresAt <= Date.now()) throw new Error("捕获边界已过期");
				const turnSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
				const reply = await host.turns.send(host.port, session, text, turnSignal);
				turnSignal.throwIfAborted();
				const read =
					first && !reply.compacted && reply.requests.length > 0
						? measureFirstRead(reply.requests[0], upper, parent.lastRequest.inputTokens)
						: null;
				const result = {
					...reply,
					first,
					read,
					parentId: snapshot.parentId,
					resultPath: join(resultDir, "reply.json"),
				};
				// 原生成功且未取消即提交，写盘期间到达的 Stop 只阻止后续操作。
				await save(result.resultPath, result);
				if (first && (!read || read.coverage < 0.9)) await close();
				first = false;
				return result;
			} catch (error) {
				if (!(error instanceof AlreadyRegistered)) await close();
				throw error;
			} finally {
				busy = false;
			}
		},
	};
}
export async function openHotFork(host: HotForkHost, key: string, requested: Capability[] = []) {
	const parent = structuredClone(await host.observe(true));
	requireMeasuredParent(parent, requested);
	return captureForMeasurement(host, key, parent, 14326, requested.includes("readOnly"));
}

export async function readHotForkResult(host: HotForkHost, key: string, operation: string) {
	const file = join(location(host, key), createHash("sha256").update(operation).digest("hex"), "reply.json");
	const result = z
		.object({
			threadId: z.string().min(1),
			parentId: z.string().min(1),
			turnId: z.string().min(1),
			text: z.string(),
			compacted: z.boolean(),
			first: z.boolean(),
			requests: z.array(requestUsage),
			read: z
				.object({
					coldTokens: z.int().nonnegative(),
					coverage: z.number(),
					totalRatio: z.number(),
					historyRead: z.int().nonnegative(),
				})
				.nullable(),
		})
		.parse(JSON.parse(await readFile(file, "utf8")));
	const snapshot = z
		.object({ childId: z.literal(result.threadId), parentId: z.literal(result.parentId) })
		.parse(JSON.parse(await readFile(join(location(host, key), "snapshot.json"), "utf8")));
	if (snapshot.childId === snapshot.parentId) throw new Error("无效分身结果");
	return { ...result, resultPath: file };
}

// 仅传递明确选中的原文区间，入队和送达由已有受管消息协调器分别确认。
export async function forwardHotForkExcerpt<T>(
	host: HotForkHost,
	key: string,
	operation: string,
	start: number,
	end: number,
	enqueue: (message: {
		sourceNativeId: string;
		targetNativeId: string;
		text: string;
		idempotencyKey: string;
		signal: AbortSignal;
	}) => Promise<T>,
) {
	const result = await readHotForkResult(host, key, operation);
	const current = await host.observe();
	host.signal.throwIfAborted();
	if (current.session.thread.id !== result.parentId || result.threadId === result.parentId)
		throw new Error("分身回报目标已变化");
	if (
		!Number.isSafeInteger(start) ||
		!Number.isSafeInteger(end) ||
		start < 0 ||
		start >= end ||
		end > result.text.length ||
		/[\uDC00-\uDFFF]/u.test(result.text.charAt(start)) ||
		/[\uDC00-\uDFFF]/u.test(result.text.charAt(end))
	)
		throw new Error("无效回报范围");
	const idempotencyKey = createHash("sha256")
		.update(JSON.stringify([result.threadId, result.turnId, start, end]))
		.digest("hex");
	return enqueue({
		sourceNativeId: result.threadId,
		targetNativeId: result.parentId,
		text: result.text.slice(start, end),
		idempotencyKey,
		signal: host.signal,
	});
}
