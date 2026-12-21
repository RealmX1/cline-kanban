// 监控自己的落盘：条目的当前投影、只追加的事件日志、成绩单、心跳。
//
// - 放在看板数据根下的独立子目录，不进任何项目的 workspace 目录（重复项目合并会拒绝不认识的文件）。
// - 只有运行时里的监控循环一个写者，所以不加跨进程锁；每个文件都是整份原子替换，读者不会看到半截内容。
// - 都是带版本号的纯文本，离开看板也能读。
// - 上限：已关闭的条目在投影里保留 30 天、总数超限时从最早关闭的开始让位（未关闭的不封顶）；
//   事件日志按月分文件，保留 12 个月。
// - 文件内容坏掉时改名留存、按空的开始，并由循环报出来；不让一个坏文件拖得每拍都失败。

import { createHash } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { scanOutboundWorkingAgentPromptForQuotaLeakage } from "../core/quota-blind-prompt-egress-firewall";
import { lockedFileSystem } from "../fs/locked-file-system";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { PENDING_ITEM_FORMAT_VERSION, type PendingItem, pendingItemSchema } from "./pending-item";
import { createEmptyScorecard, type MonitoringScorecard, monitoringScorecardSchema } from "./scorecard";

/** 覆盖存储根：测试与隔离实例用它避免碰到真实数据。 */
export const DISPATCHED_WORK_MONITORING_STORAGE_ROOT_ENV = "KANBAN_DISPATCHED_WORK_MONITORING_STORAGE_ROOT";

const DAY_MS = 24 * 60 * 60 * 1000;
export const CLOSED_PENDING_ITEM_PROJECTION_RETENTION_MS = 30 * DAY_MS;
export const PENDING_ITEM_PROJECTION_LIMIT = 2000;
const EVENT_LOG_RETENTION_MONTHS = 12;

export function getDispatchedWorkMonitoringDirectory(): string {
	const overrideRoot = process.env[DISPATCHED_WORK_MONITORING_STORAGE_ROOT_ENV]?.trim();
	if (overrideRoot) {
		return join(overrideRoot, createHash("sha256").update(getRuntimeHomePath()).digest("hex").slice(0, 16));
	}
	return join(getRuntimeHomePath(), "dispatched-work-monitoring");
}

const pendingItemsFileSchema = z.object({
	formatVersion: z.literal(PENDING_ITEM_FORMAT_VERSION),
	items: z.array(pendingItemSchema),
});

export const MONITORING_HEARTBEAT_FORMAT_VERSION = 1;

export const monitoringHeartbeatSchema = z.object({
	formatVersion: z.literal(MONITORING_HEARTBEAT_FORMAT_VERSION),
	/** 写心跳的运行时进程实例；每次启动都不同。 */
	runtimeProcessInstanceId: z.string(),
	loopStartedAt: z.number(),
	lastTickAt: z.number(),
	tickIntervalMs: z.number().positive(),
	/** 循环被正常停止的时刻；被强杀或崩溃时保持 null。 */
	gracefullyStoppedAt: z.number().nullable(),
	/**
	 * 已经发现、但还没写成条目的断档从什么时候开始。接手后的头几拍可能失败或超时，
	 * 这段没在看的时间不能因此丢掉：直到有一拍把它写成条目才清空。
	 */
	unreportedBlindSince: z.number().nullable().default(null),
});
export type MonitoringHeartbeat = z.infer<typeof monitoringHeartbeatSchema>;

/**
 * 投影保留策略：未关闭的全留（不封顶——还没了结的事不能因为数量多就丢）；
 * 已关闭的按时间裁剪，并在总数超限时从最早关闭的开始让位。事件日志里仍有完整历史。
 */
export function prunePendingItemsForProjection(items: readonly PendingItem[], now: number): PendingItem[] {
	const kept = items.filter(
		(item) =>
			item.status !== "closed" ||
			item.closure === null ||
			now - item.closure.closedAt < CLOSED_PENDING_ITEM_PROJECTION_RETENTION_MS,
	);
	if (kept.length <= PENDING_ITEM_PROJECTION_LIMIT) {
		return kept;
	}
	const unresolved = kept.filter((item) => item.status !== "closed");
	const closedNewestFirst = kept
		.filter((item) => item.status === "closed")
		.sort((left, right) => (right.closure?.closedAt ?? 0) - (left.closure?.closedAt ?? 0));
	const closedBudget = Math.max(0, PENDING_ITEM_PROJECTION_LIMIT - unresolved.length);
	return [...unresolved, ...closedNewestFirst.slice(0, closedBudget)];
}

/** 面向只读页面。未初始化和确实为空不同，损坏时不能触发写者的保全逻辑。 */
export async function readMonitoringProjection(
	directory = getDispatchedWorkMonitoringDirectory(),
): Promise<PendingItem[] | null> {
	try {
		return pendingItemsFileSchema.parse(JSON.parse(await readFile(join(directory, "pending-items.json"), "utf8")))
			.items;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

function eventLogFileName(at: number): string {
	const date = new Date(at);
	const month = String(date.getUTCMonth() + 1).padStart(2, "0");
	return `${date.getUTCFullYear()}-${month}.jsonl`;
}

async function readJsonFileIfPresent(path: string): Promise<unknown | null> {
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return null;
		}
		throw error;
	}
}

/**
 * 不是写者的读取方（待命的运行时、运行时不在线时的命令行）读到坏文件时只报错，不改名、不重建：
 * 文件归写者所有，改名会让写者下一次读到的是「没有文件」。
 */
export interface MonitoringStoreReadOptions {
	asNonWriter?: boolean;
}

export interface DispatchedWorkMonitoringStore {
	readonly directory: string;
	readPendingItems(options?: MonitoringStoreReadOptions): Promise<PendingItem[]>;
	writePendingItems(items: readonly PendingItem[]): Promise<void>;
	appendEvents(events: readonly Record<string, unknown>[], at: number): Promise<void>;
	readScorecard(now: number, options?: MonitoringStoreReadOptions): Promise<MonitoringScorecard>;
	writeScorecard(scorecard: MonitoringScorecard): Promise<void>;
	readHeartbeat(): Promise<MonitoringHeartbeat | null>;
	writeHeartbeat(heartbeat: MonitoringHeartbeat): Promise<void>;
	pruneExpiredEventLogs(now: number): Promise<void>;
	/**
	 * 读到过内容坏掉的存储文件时，它们已被改名留存、并按空的开始。取走这些通知（取一次清一次），
	 * 由循环报出来：监控不会因为一个坏文件就每拍都失败，但也不能悄悄丢掉旧数据。
	 */
	takeUnreadableFileNotices(): { file: string; preservedAs: string | null }[];
}

export function createDispatchedWorkMonitoringStore(
	directory: string = getDispatchedWorkMonitoringDirectory(),
): DispatchedWorkMonitoringStore {
	const pendingItemsPath = join(directory, "pending-items.json");
	const scorecardPath = join(directory, "scorecard.json");
	const heartbeatPath = join(directory, "heartbeat.json");
	const eventLogDirectory = join(directory, "pending-item-events");

	let unreadableFileNotices: { file: string; preservedAs: string | null }[] = [];
	/** 把读不出来的文件改名留存，之后按空的开始。 */
	const preserveUnreadableFile = async (path: string, name: string): Promise<void> => {
		const preservedName = `${name}.unreadable-${Date.now()}`;
		try {
			await rename(path, join(directory, preservedName));
			unreadableFileNotices.push({ file: name, preservedAs: preservedName });
		} catch {
			unreadableFileNotices.push({ file: name, preservedAs: null });
		}
	};
	/** 读一个带格式的文件；不存在返回 null，内容坏掉（不是合法 JSON，或格式对不上）时留存原件并返回 null。 */
	const readParsedFile = async <T>(
		path: string,
		name: string,
		schema: z.ZodType<T>,
		options: MonitoringStoreReadOptions | undefined,
	): Promise<T | null> => {
		const handleUnreadable = async (): Promise<null> => {
			if (options?.asNonWriter) {
				throw new Error(`监控的存储文件 ${name} 内容坏了，读不出来；等运行时里的监控循环下一拍处理。`);
			}
			await preserveUnreadableFile(path, name);
			return null;
		};
		let raw: unknown;
		try {
			raw = await readJsonFileIfPresent(path);
		} catch (error) {
			if (!(error instanceof SyntaxError)) {
				throw error;
			}
			return await handleUnreadable();
		}
		if (raw === null) {
			return null;
		}
		const parsed = schema.safeParse(raw);
		return parsed.success ? parsed.data : await handleUnreadable();
	};

	const writeJson = async (path: string, payload: unknown): Promise<void> => {
		await mkdir(directory, { recursive: true, mode: 0o700 });
		await lockedFileSystem.writeJsonFileAtomic(path, payload, { lock: null, fileMode: 0o600 });
	};

	return {
		directory,
		async readPendingItems(options) {
			return (
				(await readParsedFile(pendingItemsPath, "pending-items.json", pendingItemsFileSchema, options))?.items ?? []
			);
		},
		async writePendingItems(items) {
			await writeJson(pendingItemsPath, { formatVersion: PENDING_ITEM_FORMAT_VERSION, items });
		},
		async appendEvents(events, at) {
			if (events.length === 0) {
				return;
			}
			await mkdir(eventLogDirectory, { recursive: true, mode: 0o700 });
			const lines = events.map((event) => `${JSON.stringify(event)}\n`).join("");
			await appendFile(join(eventLogDirectory, eventLogFileName(at)), lines, { mode: 0o600 });
		},
		async readScorecard(now, options) {
			return (
				(await readParsedFile(scorecardPath, "scorecard.json", monitoringScorecardSchema, options)) ??
				createEmptyScorecard(now)
			);
		},
		async writeScorecard(scorecard) {
			await writeJson(scorecardPath, scorecard);
		},
		async readHeartbeat() {
			// 心跳坏了不留存、不报：它每拍都会重写，读不出来就当没有（等同于第一次启动）。
			let raw: unknown;
			try {
				raw = await readJsonFileIfPresent(heartbeatPath);
			} catch (error) {
				if (!(error instanceof SyntaxError)) {
					throw error;
				}
				return null;
			}
			if (raw === null) {
				return null;
			}
			const parsed = monitoringHeartbeatSchema.safeParse(raw);
			return parsed.success ? parsed.data : null;
		},
		async writeHeartbeat(heartbeat) {
			await writeJson(heartbeatPath, heartbeat);
		},
		takeUnreadableFileNotices() {
			const notices = unreadableFileNotices;
			unreadableFileNotices = [];
			return notices;
		},
		async pruneExpiredEventLogs(now) {
			let names: string[];
			try {
				names = await readdir(eventLogDirectory);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") {
					return;
				}
				throw error;
			}
			const cutoff = new Date(now);
			cutoff.setUTCMonth(cutoff.getUTCMonth() - EVENT_LOG_RETENTION_MONTHS);
			const cutoffName = eventLogFileName(cutoff.getTime());
			for (const name of names) {
				if (/^\d{4}-\d{2}\.jsonl$/u.test(name) && name < cutoffName) {
					await rm(join(eventLogDirectory, name), { force: true });
				}
			}
		},
	};
}

// 巡查及通知状态独立于每分钟的规则投影。写之前再检查序列化后的最终内容。
// 读到损坏的发件状态时停止发件，不能按空队列重新发送。
export async function readMonitorState<T>(
	directory: string,
	name: string,
	schema: z.ZodType<T>,
	initial: T,
): Promise<T> {
	try {
		return schema.parse(JSON.parse(await readFile(join(directory, name), "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return initial;
		throw error;
	}
}

export async function saveMonitorState(directory: string, name: string, value: unknown): Promise<void> {
	if (!safeForMonitoring(JSON.stringify(value))) throw new Error("监控内容未通过检查");
	await mkdir(directory, { recursive: true, mode: 0o700 });
	await lockedFileSystem.writeJsonFileAtomic(join(directory, name), value, { lock: null, fileMode: 0o600 });
}

export function safeForMonitoring(value: string) {
	const plain = value
		.replace(/\\+u([0-9a-f]{4})/giu, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
		.normalize("NFKC")
		.replace(/[\u200B-\u200D\uFEFF]/gu, "");
	// 技术标识符、通过率不是账户信号。额度/用量提示即使没写数字也不能放行。
	if (!scanOutboundWorkingAgentPromptForQuotaLeakage(plain).allowed) return false;
	const text = plain.replace(/[\s\u00a0]+/gu, " ");
	const notices = [
		/insufficient[_ -](?:quota|credits?)|(?:quota|usage|tokens?|credits?)[_ -](?:cap|exceeded|limit|exhausted)|out of (?:extra )?(?:quota|credits?|usage|tokens?)/iu,
		/额度|配额|用量|限额|账单|余额|(?:本[周月日]|会话|订阅|小时).{0,8}上限/iu,
		/(?:已用|用完|用掉|消耗|剩余|重置).{0,10}(?:\d+\s*%|\d+点|积分|令牌)|\d+\s*%.{0,12}(?:可用|剩余|已用|重置)/iu,
		/usedPercent|rate[-_ ]?limit|context window|(?:hit|reached|exceeded).{0,25}\blimit\b|(?:weekly|monthly|daily|session|subscription|5[- ]?hour)\s+(?:cap|window|limit)|limit\s+(?:reached|exceeded)/iu,
		/\b(?:quota|usage|tokens?|credits?)\b["':= ]*(?:[\d%]|spent|limit|remaining|left|used|resets?|exhausted)/iu,
		/\d[\d.,]*\s*(?:tokens?|credits?|%\s*(?:remaining|used|left))|\b(?:remaining|used|resets?).{0,8}\d+%|token_count|input_tokens|output_tokens/iu,
	];
	return !notices.some((rule) => rule.test(text));
}
