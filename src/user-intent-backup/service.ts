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
const schema = z.object({
	v: z.literal(1),
	repo: z.string().min(1),
	recipient: z.string().min(1),
	relay: z.boolean(),
	latest: item.extend({ fingerprint: hash, decisions: hash, size: z.number().int().positive().optional() }).optional(),
	queue: z.array(item.extend({ published: z.boolean() })),
	gitSuccess: checkpoint,
	relaySuccess: checkpoint,
	bytes: z.number(),
	attempt: z.number().optional(),
	errors: z.array(z.enum(["snapshot", "private", "relay", "relay_full", "relay_size", "interrupted", "cache"])),
});
type State = z.infer<typeof schema>;
const interval = 4 * 60 * 60 * 1000;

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
		"ZoroCloud " + label(status.relay),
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
										relay_size: "单份密文超过中转机 64 MiB 临时配额，仅私有仓已保存。请联系管理员扩容",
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
			const latest = state.latest;
			if (enabled && latest && !state.queue.some((entry) => entry.hash === latest.hash))
				state.queue.push({ hash: latest.hash, time: latest.time, version: latest.version, published: true });
			await save(dir, state);
		},
		{ acquireTimeoutMs: 60_000 },
	);
}

// 一个变更只加密一次。队列与密文先在本机持久化，每端回读匹配后才推进各自的成功时间。
export async function runBackup(
	root: string,
	options: {
		manual?: boolean;
		now?: number;
		store?: typeof repository;
		relay?: typeof publishRelay;
		signal?: AbortSignal;
	} = {},
) {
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
			async function read(id: string) {
				const data = await readFile(file(id), "utf8");
				if (digest(data) !== id) throw new Error("待发密文损坏");
				return data;
			}
			// 坏缓存保留现场并报告。未发布的最新项下轮重拍，已发布的从私有仓找回同一份密文。
			const cached = async (entry: State["queue"][number]) => {
				try {
					return await read(entry.hash);
				} catch {
					if (entry.published && entry.version) {
						const remote = await store.read(entry.version);
						if (digest(remote) === entry.hash) return remote;
					}
					if (!errors.includes("cache")) errors.push("cache");
					state.queue = state.queue.filter((item) => item !== entry);
					if (state.latest?.hash === entry.hash) state.latest = undefined;
					await save(dir, state);
					return null;
				}
			};
			// 伴生仓不等中转机。每轮限制追补数量，长时间断网后逐轮恢复。
			for (const entry of state.queue.filter((e) => !e.published).slice(0, 4)) {
				try {
					options.signal?.throwIfAborted();
					const data = await cached(entry);
					if (!data) continue;
					const { bytes, oid } = await store.publish(data);
					entry.version = oid;
					if (state.latest?.hash === entry.hash) state.latest.version = oid;
					state.bytes = bytes;
					state.gitSuccess = { at: Date.now(), hash: entry.hash };
					entry.published = true;
				} catch {
					options.signal?.throwIfAborted();
					errors.push("private");
					break;
				}
				await save(dir, state);
			}
			for (const entry of state.queue.slice(0, 4)) {
				if (!entry.published) break;
				if (state.relay) {
					try {
						options.signal?.throwIfAborted();
						const data = await cached(entry);
						if (!data) continue;
						if (Buffer.byteLength(data) > relayStagingBytes) {
							// 超大版本仍由私有仓保留，不让它挡住后来的较小快照。
							if (!errors.includes("relay_size")) errors.push("relay_size");
							if (state.latest?.hash === entry.hash) break;
						} else {
							await (options.relay ?? publishRelay)(dir, entry.time, data, undefined, options.signal);
							state.relaySuccess = { at: Date.now(), hash: entry.hash };
						}
					} catch (error) {
						options.signal?.throwIfAborted();
						errors.push(error instanceof RelayQuotaError ? "relay_full" : "relay");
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
