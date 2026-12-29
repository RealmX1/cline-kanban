import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
	isMissingFileError,
	isRecordsLockActive,
	RecordsLockTimeout,
	resolveUserIntentRecordsRootDirectory,
	withRecordsFileLock,
} from "../user-intent-records/records-storage";
import { publishRelay, RelayQuotaError, relayStagingBytes } from "./relay";
import { repository } from "./repository";
import { capture, digest, encryptSnapshot } from "./snapshot";

const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const item = z.object({
	time: z.number().int().positive(),
	hash,
	version: z
		.string()
		.regex(/^[0-9a-f]{40}$/u)
		.optional(),
});
const checkpoint = z.object({ at: z.number(), hash }).optional();
const relayFailures = ["relay", "relay_size", "relay_full", "relay_cache"] as const;
type RelayFailure = (typeof relayFailures)[number];
const schema = z.object({
	v: z.literal(1),
	repo: z.string().min(1),
	recipient: z.string().min(1),
	relay: z.boolean(),
	latest: item.extend({ fingerprint: hash, decisions: hash, size: z.number().int().positive().optional() }).optional(),
	queue: z.array(item.extend({ published: z.boolean() })),
	gitSuccess: checkpoint,
	relaySuccess: checkpoint,
	relayRetry: z
		.object({ failures: z.number().int().positive(), next: z.number(), code: z.enum(relayFailures) })
		.optional(),
	bytes: z.number(),
	attempt: z.number().optional(),
	errors: z.array(z.enum(["snapshot", "private", ...relayFailures, "interrupted", "cache"])),
});
type State = z.infer<typeof schema>;
const interval = 4 * 60 * 60 * 1000;
const relayInterval = 24 * 60 * 60_000;

export function backupDirectory(root: string) {
	return resolve(root) + ".backup";
}

function describe(state: State, running = false) {
	const destination = (success: State["gitSuccess"]) => ({
		lastSuccess: success ? new Date(success.at).toISOString() : null,
		current: !!success && success.hash === state.latest?.hash,
	});
	return {
		enabled: true as const,
		running,
		latestBytes: state.latest?.size,
		private: destination(state.gitSuccess),
		relay: state.relay ? destination(state.relaySuccess) : null,
		relayRetryAt: state.relayRetry ? new Date(state.relayRetry.next).toISOString() : null,
		lastAttempt: state.attempt ? new Date(state.attempt).toISOString() : null,
		errors: running ? state.errors.filter((code) => code !== "interrupted") : state.errors,
		overLimit: state.bytes > 500_000_000,
	};
}
async function load(dir: string) {
	try {
		return schema.parse(JSON.parse(await readFile(join(dir, "state.json"), "utf8")));
	} catch (error) {
		if (isMissingFileError(error)) return null;
		throw error;
	}
}

async function save(dir: string, state: State) {
	const temp = join(dir, randomUUID() + ".tmp");
	await writeFile(temp, JSON.stringify(state), { mode: 0o600, flag: "wx", flush: true });
	await rename(temp, join(dir, "state.json"));
}

export async function backupStatus(root: string) {
	try {
		const state = await load(backupDirectory(root));
		if (!state) return { enabled: false as const, errors: [] };
		const running =
			state.errors.includes("interrupted") && (await isRecordsLockActive(join(backupDirectory(root), "run")));
		return describe(state, running);
	} catch {
		return { enabled: false as const, errors: ["state"] };
	}
}

export function formatStatus(status: Awaited<ReturnType<typeof backupStatus>>) {
	if (!("private" in status)) return status.errors.length ? "备份状态无法读取" : "自动备份未启用";
	const label = (target: typeof status.private | null) =>
		target ? (target.lastSuccess ?? "尚未成功") + (target.current ? "（最新快照）" : "（待上传）") : "未接入";
	return [
		...(status.running ? ["备份进行中"] : []),
		"私有仓 " + label(status.private),
		status.relay
			? "ZoroCloud 每 24 小时最多自动上传一份，上次成功 " +
				(status.relay.lastSuccess ?? "暂无") +
				(status.relay.current ? "（最新快照）" : "")
			: "ZoroCloud 未接入",
		...(status.relayRetryAt ? ["中转机下次重试 " + status.relayRetryAt] : []),
		...(status.latestBytes ? ["最近一份密文 " + Math.ceil(status.latestBytes / 1024) + " KiB"] : []),
		...(status.errors.length
			? [
					"备份异常 " +
						status.errors
							.map(
								(code) =>
									({
										snapshot: "快照或加密失败",
										private: "私有仓失败",
										relay: "中转机传输或回读失败，可能已满。请检查连接，或请管理员检查 448 MiB 空间和 64 MiB 临时配额",
										relay_full:
											"中转机空间或配额已满。请联系管理员检查 448 MiB 快照卷和 64 MiB 临时配额，腾出空间后会自动重试",
										relay_size: "单份密文超过中转机 64 MiB 临时配额，请联系管理员扩容",
										relay_cache: "本地密文缓存不可用，从私有仓取回失败",
										cache: "缓存损坏，已跳过并安排补拍",
										interrupted: "上次运行中断",
									})[code],
							)
							.join("、"),
				]
			: []),
		...(status.overLimit ? ["密文历史已超过 500 MB，请检查容量，历史版本未删除。"] : []),
	].join("  ");
}

export async function initialize(root: string, repo: string, recipient: string) {
	const dir = backupDirectory(root);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await withRecordsFileLock(join(dir, "run"), async () => {
		if (await load(dir)) throw new Error("备份已启用");
		await save(dir, { v: 1, repo: resolve(repo), recipient, relay: false, queue: [], bytes: 0, errors: [] });
	});
}

export async function setRelay(root: string, enabled: boolean) {
	const dir = backupDirectory(root);
	await withRecordsFileLock(
		join(dir, "run"),
		async () => {
			const state = await load(dir);
			if (!state) throw new Error("未启用");
			if (state.relay === enabled) return;
			if (!enabled) state.errors = state.errors.filter((error) => !error.startsWith("relay"));
			state.relay = enabled;
			state.relayRetry = undefined;
			await save(dir, state);
		},
		{ acquireTimeoutMs: 60_000 },
	);
}

type BackupOptions = {
	manual?: boolean;
	now?: number;
	store?: typeof repository;
	relay?: typeof publishRelay;
	signal?: AbortSignal;
};

async function readVerified(path: string, expected: string) {
	const data = await readFile(path, "utf8");
	if (digest(data) !== expected) throw new Error("待发密文损坏");
	return data;
}

// 中转机只看最新密文，不排队追补逐版历史。手动立即传，但已成功的同一份不重复上传。
async function uploadLatest(state: State, dir: string, options: BackupOptions) {
	const latest = state.latest;
	if (!state.relay || !latest || state.relaySuccess?.hash === latest.hash) return;
	const now = options.now ?? Date.now();
	if (!options.manual) {
		if (state.relayRetry && now < state.relayRetry.next) {
			state.errors.push(state.relayRetry.code);
			return;
		}
		if (state.relaySuccess && now - state.relaySuccess.at < relayInterval) return;
	}
	const deadline = AbortSignal.timeout(180_000);
	const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
	let code: RelayFailure = "relay_cache";
	try {
		signal.throwIfAborted();
		const path = join(dir, latest.hash + ".age");
		let data: string;
		try {
			data = await readVerified(path, latest.hash);
		} catch {
			if (!latest.version) throw new Error("无可回读版本");
			data = await (options.store ?? repository)(state.repo, dir, undefined, signal).read(latest.version);
			if (digest(data) !== latest.hash) throw new Error("私有仓密文不符");
			const temp = join(dir, randomUUID() + ".tmp");
			await writeFile(temp, data, { mode: 0o600, flag: "wx", flush: true });
			await rename(temp, path);
		}
		if (Buffer.byteLength(data) > relayStagingBytes) {
			code = "relay_size";
			throw new Error("密文超过临时配额");
		}
		code = "relay";
		signal.throwIfAborted();
		await (options.relay ?? publishRelay)(dir, latest.time, data, undefined, signal);
		signal.throwIfAborted();
		state.relaySuccess = { at: options.now ?? Date.now(), hash: latest.hash };
		state.relayRetry = undefined;
	} catch (error) {
		options.signal?.throwIfAborted();
		if (error instanceof RelayQuotaError) code = "relay_full";
		const failures = Math.min(5, (state.relayRetry?.failures ?? 0) + 1);
		const delay = Math.min(60, 5 * 2 ** (failures - 1)) * 60_000;
		const next = Math.max(
			(options.now ?? Date.now()) + delay,
			state.relaySuccess ? state.relaySuccess.at + relayInterval : 0,
		);
		state.relayRetry = { failures, next, code };
		state.errors.push(code);
	}
}

export async function runBackup(root: string, options: BackupOptions = {}) {
	const dir = backupDirectory(root);
	if (!(await load(dir))) return null;
	return withRecordsFileLock(
		join(dir, "run"),
		async () => {
			const state = await load(dir);
			if (!state) return null;
			const now = options.now ?? Date.now();
			const file = (id: string) => join(dir, id + ".age");
			const errors: State["errors"] = [];
			options.signal?.throwIfAborted();
			state.attempt = now;
			state.errors = ["interrupted"];
			await save(dir, state);
			try {
				options.signal?.throwIfAborted();
				const snapshot = await capture(root);
				options.signal?.throwIfAborted();
				const prev = state.latest;
				if (
					!prev ||
					(prev.fingerprint !== snapshot.fingerprint &&
						(options.manual || prev.decisions !== snapshot.decisions || now - prev.time >= interval))
				) {
					const ciphertext = await encryptSnapshot(snapshot, state.recipient);
					const id = digest(ciphertext);
					await writeFile(file(id), ciphertext, { mode: 0o600, flag: "wx", flush: true });
					state.latest = {
						time: now,
						hash: id,
						fingerprint: snapshot.fingerprint,
						decisions: snapshot.decisions,
						size: Buffer.byteLength(ciphertext),
					};
					state.queue.push({ time: now, hash: id, published: false });
					await save(dir, state);
					if (prev && !state.queue.some((entry) => entry.hash === prev.hash))
						await rm(file(prev.hash), { force: true });
				}
			} catch {
				options.signal?.throwIfAborted();
				errors.push("snapshot");
			}
			const store = (options.store ?? repository)(state.repo, dir, undefined, options.signal);
			// 队列只服务于私有仓。已回读的旧版本释放本机副本，最新版本留给中转机。
			for (const entry of state.queue.slice(0, 4)) {
				options.signal?.throwIfAborted();
				if (!entry.published) {
					let data: string | undefined;
					try {
						data = await readVerified(file(entry.hash), entry.hash);
					} catch {
						if (!errors.includes("cache")) errors.push("cache");
						if (state.latest?.hash === entry.hash) state.latest = undefined;
					}
					if (data === undefined) {
						// 无法使用的缓存保留现场，移出队列，避免阻塞后续版本。
						state.queue.shift();
						await save(dir, state);
						continue;
					}
					try {
						const { bytes, oid } = await store.publish(data);
						if (state.latest?.hash === entry.hash) state.latest.version = oid;
						state.bytes = bytes;
						state.gitSuccess = { at: options.now ?? Date.now(), hash: entry.hash };
					} catch {
						options.signal?.throwIfAborted();
						errors.push("private");
						break;
					}
				}
				options.signal?.throwIfAborted();
				state.queue.shift();
				await save(dir, state);
				if (entry.hash !== state.latest?.hash) await rm(file(entry.hash), { force: true });
			}
			options.signal?.throwIfAborted();
			state.errors = errors;
			await uploadLatest(state, dir, options);
			options.signal?.throwIfAborted();
			await save(dir, state);
			return describe(state);
		},
		{ acquireTimeoutMs: options.manual ? 60_000 : 1000 },
	).catch(async (error: unknown) => {
		if (!(error instanceof RecordsLockTimeout)) throw error;
		const current = await load(dir);
		if (!current) throw error;
		return describe(current, true);
	});
}

export function createBackupScheduler(warn: (message: string) => void) {
	const root = resolveUserIntentRecordsRootDirectory();
	const shutdown = new AbortController();
	let timer: NodeJS.Timeout | undefined;
	let running: Promise<void> | undefined;
	let previous = "";
	function tick() {
		if (running) return;
		running = runBackup(root, { signal: shutdown.signal })
			.then((status) => {
				if (shutdown.signal.aborted || status?.running) return;
				const warning = status && (status.errors.length || status.overLimit) ? formatStatus(status) : "";
				if (warning && warning !== previous) warn(warning);
				previous = warning;
			})
			.catch(() => {
				if (!shutdown.signal.aborted && previous !== "failed")
					warn("自动备份失败，请查看 user-intent backup status。");
				previous = "failed";
			})
			.finally(() => {
				running = undefined;
			});
	}
	return {
		start() {
			if (
				process.env.KANBAN_DISABLE_USER_INTENT_BACKUP === "1" ||
				process.env.VITEST ||
				process.env.NODE_ENV === "development"
			)
				return;
			timer = setInterval(tick, 2 * 60 * 1000);
			timer.unref();
			tick();
		},
		stop() {
			clearInterval(timer);
			shutdown.abort();
			// Git 和 SFTP 收到中止信号。可见性核验等外部检查无法取消，关闭流程只做有限等待。
			if (running) return Promise.race([running, new Promise<void>((resolve) => setTimeout(resolve, 1500).unref())]);
		},
	};
}
