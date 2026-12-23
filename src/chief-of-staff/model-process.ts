import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { privateDirectory, safeForPreview, safeLookupCatalog, safeLookupReply } from "./board-port";
import { type ConversationDriver, DriverError } from "./conversation";
import { checkedPickReply } from "./lookup-answer";
import { checkedCatalogIds } from "./lookup-catalog";
import { canOverlap, inference, interpretationResult, type ModelRequest, modelResponse } from "./model-protocol";
import { choice } from "./topics";

export interface ModelProcess extends ConversationDriver {
	pick(catalog: string, question: string, signal: AbortSignal): Promise<string>;
	interpret(
		text: string,
		subject: string | null,
		signal: AbortSignal,
		cancelled: string[],
		context: string,
	): Promise<z.infer<typeof interpretationResult>>;
	read(threadId: string, text: string, signal: AbortSignal): Promise<string | null>;
	close(): Promise<void>;
}

// 只读推理按请求号配对，管道上的回包不得扩大方法范围或改变现有原生线程。
export async function launchModel(root: string, onDisconnect: () => void, entry?: string): Promise<ModelProcess> {
	const executable =
		entry ??
		fileURLToPath(
			new URL(import.meta.url.endsWith(".ts") ? "./model-host-entry.ts" : "./chief-model-host.js", import.meta.url),
		);
	const env: NodeJS.ProcessEnv = {
		HOME: root,
		CODEX_HOME: resolve(process.env.CODEX_HOME?.trim() || join(homedir(), ".codex")),
		KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT: join(root, "relations"),
	};
	for (const k of ["PATH", "LANG", "TZ", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR"])
		if (process.env[k]) env[k] = process.env[k];
	const child = fork(executable, [], {
		cwd: privateDirectory(root),
		env,
		execArgv: executable.endsWith(".ts")
			? ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href]
			: [],
		stdio: ["ignore", "ignore", "ignore", "ipc"],
	});
	const failure = () => new DriverError("failed", "模型进程不可用");
	// 先断开 IPC 且 stdio 全忽略时，Node 可以只发 exit、不发 close。
	const exited = new Promise<void>((resolve) => {
		child.once("exit", () => resolve());
		child.once("error", () => {
			if (!child.pid) resolve();
		});
	});
	type Started = (threadId: string, turnId: string) => Promise<void>;
	const pending = new Map<
		string,
		{ kind: ModelRequest["kind"]; onStart?: Started; resolve: (value: unknown) => void; reject: () => void }
	>();
	let closed = false;
	let online = false;
	let ready!: () => void;
	let failed!: () => void;
	const opening = new Promise<void>((resolve, reject) => {
		ready = resolve;
		failed = () => reject(failure());
	});
	const lost = () => {
		if (closed) return;
		closed = true;
		failed();
		for (const active of pending.values()) active.reject();
		if (child.connected) child.disconnect();
		if (online) onDisconnect();
	};
	child.on("disconnect", lost);
	child.on("error", lost);
	child.on("exit", lost);
	child.on("message", (raw) => {
		const event = modelResponse.safeParse(raw);
		if (!event.success) return lost();
		const value = event.data;
		if ("ready" in value) {
			if (online || closed) return lost();
			online = true;
			ready();
			return;
		}
		const active = pending.get(value.id);
		if (!active) return lost();
		if ("threadId" in value) {
			if (!active.onStart) return lost();
			const onStart = active.onStart;
			active.onStart = undefined;
			void onStart(value.threadId, value.turnId).catch(lost);
		} else if ("failed" in value) active.reject();
		else active.resolve(value.value);
	});
	const close = async () => {
		if (!closed) {
			closed = true;
			for (const active of pending.values()) active.reject();
			if (child.connected) child.disconnect();
		}
		const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
		try {
			await exited;
		} finally {
			clearTimeout(timer);
		}
	};
	const startup = setTimeout(lost, 45000);
	try {
		await opening;
	} catch (error) {
		await close();
		throw error;
	} finally {
		clearTimeout(startup);
	}
	async function ask(request: ModelRequest, signal: AbortSignal, onStart?: Started) {
		if (closed || signal.aborted || [...pending.values()].some((item) => !canOverlap(item.kind, request.kind)))
			throw failure();
		const id = randomUUID();
		const cancel = () => {
			if (child.connected) child.send({ cancel: id }, () => {});
		};
		const timeout = setTimeout(lost, 200000);
		let started: Promise<void> | undefined;
		try {
			const result = await new Promise<unknown>((resolve, reject) => {
				pending.set(id, {
					kind: request.kind,
					resolve,
					reject: () => reject(failure()),
					onStart: onStart
						? (thread, turn) => {
								started = onStart(thread, turn);
								return started;
							}
						: undefined,
				});
				signal.addEventListener("abort", cancel, { once: true });
				child.send({ id, request: inference.parse(request) }, (err) => {
					if (err) lost();
				});
			});
			if (onStart && !started && result !== null) throw failure();
			return result;
		} finally {
			signal.removeEventListener("abort", cancel);
			clearTimeout(timeout);
			try {
				await started;
			} finally {
				pending.delete(id);
			}
		}
	}
	const text = z.string().refine(safeForPreview).nullable();
	return {
		close,
		async pick(catalog, question, signal) {
			const ids = checkedCatalogIds(catalog, question, safeLookupCatalog);
			if (!ids) throw failure();
			const raw = await ask({ kind: "pick", catalog, question }, signal);
			const safe = typeof raw === "string" && checkedPickReply(raw, ids, safeLookupReply);
			if (!safe) throw failure();
			return safe;
		},
		async choose(prompt, signal) {
			if (!safeForPreview(prompt)) return;
			const result = await ask({ kind: "choose", text: prompt }, signal);
			return result === null ? undefined : choice.parse(result);
		},
		async seed(signal) {
			return z
				.string()
				.uuid()
				.parse(await ask({ kind: "seed" }, signal));
		},
		async run({ text: input, threadId, forkFrom, opening, onStart, signal }) {
			if (!safeForPreview(input)) throw new DriverError("filtered", "输入不可转交");
			return text.parse(await ask({ kind: "turn", text: input, threadId, forkFrom, opening }, signal, onStart));
		},
		async interpret(input, subject, signal, cancelled, context) {
			const data = { kind: "interpret" as const, text: input, subject, cancelled, context };
			if (![input, subject ?? "", ...cancelled, context, JSON.stringify(data)].every(safeForPreview))
				return { kind: "clarify" };
			return interpretationResult.parse(await ask(data, signal));
		},
		async read(threadId, input, signal) {
			return z
				.string()
				.min(1)
				.nullable()
				.parse(await ask({ kind: "read", threadId, text: input }, signal));
		},
	};
}
