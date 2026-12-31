import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, rename, rmdir, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { CodexAppServerRequestPort } from "../codex-native-session-protocol/codex-native-conversation-history";
import { resolveSessionFacets } from "../core/session-activity";
import { measureFirstRead, requestUsage } from "./cache";
import { type Capability, type ParentObservation, requireMeasuredParent } from "./capability";
import { type CodexForkTurns, captureCodexFork, HotForkUnconfirmedError } from "./codex";
import type { TaskForkBinding } from "./task-host";
import { readNativeToolProfile } from "./tool-profile";

// 由受信宿主提供专用结果目录、当前原生绑定和已隔离的工具分派器。
// observe 在 Stop、执行归属转移、工具配置变化、控制宿主重启时应拒绝或返回新绑定。
export interface HotForkHost {
	port: CodexAppServerRequestPort;
	turns: CodexForkTurns;
	directory: string;
	observe: (requireBoundary?: boolean, signal?: AbortSignal) => Promise<ParentObservation>;
	signal: AbortSignal;
}
function location(host: Pick<HotForkHost, "directory">, key: string) {
	if (!isAbsolute(host.directory)) throw new Error("需提供分身专属目录绝对路径");
	if (!key.trim()) throw new Error("缺少分身幂等键");
	return join(host.directory, createHash("sha256").update(key).digest("hex"));
}
export class AlreadyRegistered extends Error {}
async function assertUnused(dir: string) {
	const exists = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (exists) throw new AlreadyRegistered("该操作已登记，请读取结果，未知状态禁止重发");
}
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
	evidence: string | null = null,
) {
	const dir = location(host, key);
	host.signal.throwIfAborted();
	await mkdir(host.directory, { recursive: true, mode: 0o700 });
	await assertUnused(dir);
	host.signal.throwIfAborted();
	const started = performance.now();
	const session = await captureCodexFork(host.port, parent.session, parent.turnId, readOnly, async () => {
		host.signal.throwIfAborted();
		await reserve(dir);
		if (host.signal.aborted) {
			await rmdir(dir);
			host.signal.throwIfAborted();
		}
	});
	const snapshot = {
		childId: session.thread.id,
		parentId: parent.session.thread.id,
		hostInstance: parent.hostInstance,
		turnId: parent.turnId,
		generation: parent.generation,
		responseId: parent.responseId,
		parentRequest: parent.lastRequest,
		waitMs: performance.now() - started,
		config: parent.config,
		evidence,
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
			closing = host.turns.drain(snapshot.childId).then(async () => {
				const cleanup = async (method: string) =>
					host.port.request(method, { threadId: snapshot.childId }).then(
						() => "confirmed" as const,
						() => "unknown" as const,
					);
				const terminals = await cleanup("thread/backgroundTerminals/clean");
				const subscription = await cleanup("thread/unsubscribe");
				await save(join(dir, "cleanup.json"), { terminals, subscription });
			});
		}
		return closing;
	};
	const onStop = () => {
		queueMicrotask(() => void close().catch(() => undefined));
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
			if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647)
				throw new Error("无效回合时限");
			busy = true;
			let submitted = false;
			const turnSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
			try {
				const resultDir = location({ directory: dir }, operation);
				await assertUnused(resultDir);
				signal.throwIfAborted();
				if (
					parent.config.tools.startsWith("builtin+codex_tui+codex_apps/") &&
					(await readNativeToolProfile(host.port, snapshot.childId, true, turnSignal)) !== parent.config.tools
				)
					throw new Error("实际分身工具目录与父会话不一致");
				const active = await host.observe(first, turnSignal);
				turnSignal.throwIfAborted();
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
						active.turnId !== parent.turnId ||
						active.responseId !== parent.responseId ||
						active.lastUsageAt !== parent.lastUsageAt ||
						active.lastTurnRequestCount !== parent.lastTurnRequestCount ||
						active.contextWindow !== parent.contextWindow ||
						!isDeepStrictEqual(active.lastRequest, parent.lastRequest))
				)
					throw new Error("捕获边界已过期");
				await reserve(resultDir);
				if (turnSignal.aborted || (first && Math.min(active.cacheExpiresAt, parent.cacheExpiresAt) <= Date.now())) {
					await rmdir(resultDir);
					turnSignal.throwIfAborted();
					throw new Error("捕获边界已过期");
				}
				submitted = true;
				const reply = await host.turns
					.send(host.port, session, text, turnSignal, async (turnId) =>
						save(join(resultDir, "started.json"), { threadId: snapshot.childId, turnId }),
					)
					.catch(async (error: unknown) => {
						if (error instanceof HotForkUnconfirmedError)
							await save(join(resultDir, "unconfirmed.json"), {
								threadId: error.childId,
								turnId: error.turnId ?? null,
								mayStillBeRunning: true,
							});
						throw error;
					});
				turnSignal.throwIfAborted();
				const read =
					first &&
					!reply.compacted &&
					reply.usageComplete &&
					!isDeepStrictEqual(reply.requests[0], parent.lastRequest)
						? measureFirstRead(reply.requests[0], upper, parent.lastRequest.inputTokens)
						: null;
				const result = {
					...reply,
					first,
					read,
					parentId: snapshot.parentId,
					hostInstance: snapshot.hostInstance,
					resultPath: join(resultDir, "reply.json"),
				};
				// 原生成功且未取消即提交，写盘期间到达的 Stop 只阻止后续操作。
				await save(result.resultPath, result);
				if (first && (!read || read.coverage < 0.9)) await close();
				first = false;
				return result;
			} catch (error) {
				if (submitted) await close();
				throw error;
			} finally {
				busy = false;
			}
		},
	};
}
export async function openHotFork(host: HotForkHost, key: string, requested: Capability[] = []) {
	const parent = structuredClone(await host.observe(true));
	const capability = requireMeasuredParent(parent, requested);
	const readOnly = requested.includes("readOnly");
	return captureForMeasurement(
		host,
		key,
		parent,
		capability.calibration.upper,
		readOnly,
		readOnly ? capability.readOnlyEvidence : capability.evidence,
	);
}

async function optionalRecord(path: string) {
	try {
		return JSON.parse(await readFile(path, "utf8")) as unknown;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
		throw error;
	}
}
// 读回不取控制权，不会恢复临时线程。登记后无终态时一律不允许自动重发。
export async function readHotForkStatus(host: Pick<HotForkHost, "directory">, key: string, operation: string) {
	const dir = location(host, key);
	const action = location({ directory: dir }, operation);
	const cleanupSchema = z.enum(["confirmed", "unknown"]);
	const cleanup = z
		.object({ terminals: cleanupSchema, subscription: cleanupSchema })
		.nullable()
		.parse(await optionalRecord(join(dir, "cleanup.json")));
	const exists = await lstat(action).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (!exists) {
		const registered = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return null;
			throw error;
		});
		if (!registered) return { status: "unregistered" as const, capture: "unregistered" as const, cleanup };
		const captured = await optionalRecord(join(dir, "snapshot.json"));
		if (!captured) return { status: "unknown" as const, capture: "unconfirmed" as const, cleanup };
		return { status: "unregistered" as const, capture: "registered" as const, cleanup };
	}
	const started = z
		.object({ threadId: z.string(), turnId: z.string() })
		.nullable()
		.parse(await optionalRecord(join(action, "started.json")));
	const uncertain = z
		.object({ threadId: z.string(), turnId: z.string().nullable(), mayStillBeRunning: z.literal(true) })
		.nullable()
		.parse(await optionalRecord(join(action, "unconfirmed.json")));
	if (uncertain) return { status: "unconfirmed" as const, cleanup, ...uncertain };
	if (await optionalRecord(join(action, "reply.json"))) {
		const reply = await readHotForkResult(host, key, operation);
		return {
			status: "completed" as const,
			threadId: reply.threadId,
			turnId: reply.turnId,
			resultPath: reply.resultPath,
			cleanup,
		};
	}
	return { status: "unknown" as const, cleanup, ...started };
}
export async function readHotForkResult(host: Pick<HotForkHost, "directory">, key: string, operation: string) {
	const file = join(location({ directory: location(host, key) }, operation), "reply.json");
	const result = z
		.object({
			threadId: z.string().min(1),
			parentId: z.string().min(1),
			hostInstance: z.string().min(1).optional(),
			usageComplete: z.boolean().optional(),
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
		.object({
			childId: z.literal(result.threadId),
			parentId: z.literal(result.parentId),
			hostInstance: z.literal(result.hostInstance),
		})
		.parse(JSON.parse(await readFile(join(location(host, key), "snapshot.json"), "utf8")));
	if (snapshot.childId === snapshot.parentId) throw new Error("无效分身结果");
	return { ...result, resultPath: file };
}

// 仅传递明确选中的原文区间，入队和送达由已有受管消息协调器分别确认。
export async function forwardHotForkExcerpt<T>(
	host: HotForkHost | TaskForkBinding,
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
	let ownerId: string | undefined, hostInstance: string | undefined;
	if ("observe" in host) {
		const current = await host.observe(false);
		ownerId = current.session.thread.id;
		hostInstance = current.hostInstance;
	} else {
		const summary = host.readOwner ? await host.readOwner() : (await host.read())?.summary;
		if (
			summary?.taskId !== host.conversationSessionId ||
			summary.agentId !== "codex" ||
			summary.agentNativeConversationSessionIdentity?.sourceAgentId !== "codex" ||
			resolveSessionFacets(summary).liveness !== "live" ||
			summary.codexNativeSessionControlEndpoint?.conversationSessionId !== host.conversationSessionId ||
			summary.codexNativeSessionControlEndpoint.runtimeSessionIncarnationId !==
				summary.runtimeSessionIncarnationId ||
			summary?.codexNativeSessionControlEndpoint?.workspaceId !== host.workspaceId
		)
			throw new Error("分身回报任务归属已变化");
		ownerId = summary.agentNativeConversationSessionIdentity?.nativeSessionId;
		hostInstance = summary.runtimeSessionIncarnationId ?? undefined;
	}
	host.signal.throwIfAborted();
	if (
		!hostInstance ||
		hostInstance !== result.hostInstance ||
		ownerId !== result.parentId ||
		result.threadId === result.parentId
	)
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
