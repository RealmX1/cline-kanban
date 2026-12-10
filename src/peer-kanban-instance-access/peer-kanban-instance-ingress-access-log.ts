import { appendFile, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { peerKanbanInstanceAccessPermissionLevelSchema } from "../core/peer-kanban-instance-access-contract";
import { getPeerKanbanInstanceAccessStorageDirectoryPath } from "./peer-kanban-instance-access-json-document-store";

// 所属实例的来访记录：其他实例经对端入口做过的每一次写操作，以及每一条终端连接，都记在这里。
//
// 「能不能做」与「有没有标记」是两件事：档位只管前者，标记对所有来访写操作一律生效。消息会在正文前加来源行，
// agent 看得到；终端键入、答复 agent 的提问与权限请求不带来源，agent 视同用户本人——但所属实例这里照样记下
// 是哪台设备、哪个 grant、对哪个项目哪张卡做的。这份记录只留在所属实例本地，不进任何 agent 的上下文。
//
// - 只记写操作（mutation，握手除外）与终端连接；读请求量大且不改变什么，不记。终端按连接记，不逐个按键记。
// - 按月一个文件、只追加，权限 0600；只留最近 12 个月。写入不阻塞请求本身：写不进去只是少一条记录。
// - `kanban instance access-log` 直接读这些文件，runtime 停着也能查。

const ACCESS_LOG_RETAINED_MONTH_COUNT = 12;

export const peerKanbanInstanceIngressAccessLogEntrySchema = z.object({
	schemaVersion: z.literal(1),
	recordedAtEpochMs: z.number(),
	grantId: z.string(),
	accessorPersistentKanbanInstanceId: z.string().nullable(),
	accessorDisplayName: z.string(),
	grantedPermissionLevel: peerKanbanInstanceAccessPermissionLevelSchema,
	event: z.enum(["procedure_call", "terminal_connected", "terminal_disconnected"]),
	procedurePath: z.string().nullable(),
	workspaceId: z.string().nullable(),
	taskId: z.string().nullable(),
	// 批量写操作（跨实例认领）入参里没有单个 taskId：这里列出涉及的卡与认领，来访记录本身就看得出迁走了哪些卡。
	taskIds: z.array(z.string()).max(200).optional(),
	claimIds: z.array(z.string()).max(200).optional(),
	// 来访实例转述的发起方（它那边的某张卡、看板用户等）。所属实例无法核实，只照录。
	forwardedActorAsDeclaredByAccessor: z.record(z.string(), z.unknown()).nullable(),
	outcome: z.enum(["succeeded", "failed"]).nullable(),
	failureCode: z.string().nullable(),
	terminalChannel: z.enum(["io", "control"]).nullable(),
	// 终端连接关闭时：这条连接上来访方发来的字节数（含 WebSocket 帧开销，只作量级参考）。
	terminalInboundByteCount: z.number().nullable(),
});
export type PeerKanbanInstanceIngressAccessLogEntry = z.infer<typeof peerKanbanInstanceIngressAccessLogEntrySchema>;

export type PeerKanbanInstanceIngressAccessLogEntryInput = Omit<
	PeerKanbanInstanceIngressAccessLogEntry,
	"schemaVersion" | "recordedAtEpochMs"
>;

function accessLogDirectoryPath(): string {
	return join(getPeerKanbanInstanceAccessStorageDirectoryPath(), "ingress-access-log");
}

function monthFileNameFor(epochMs: number): string {
	const date = new Date(epochMs);
	return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}.jsonl`;
}

function isMonthFileName(name: string): boolean {
	return /^\d{4}-\d{2}\.jsonl$/u.test(name);
}

// 同一进程内串行追加，行不会交错。
let pendingAppend: Promise<void> = Promise.resolve();
let lastPrunedForMonthFileName: string | null = null;

async function pruneMonthsBeyondRetention(directory: string): Promise<void> {
	const monthFiles = (await readdir(directory)).filter(isMonthFileName).sort();
	const expired = monthFiles.slice(0, Math.max(0, monthFiles.length - ACCESS_LOG_RETAINED_MONTH_COUNT));
	await Promise.all(expired.map((name) => rm(join(directory, name), { force: true })));
}

export function recordPeerKanbanInstanceIngressAccess(entry: PeerKanbanInstanceIngressAccessLogEntryInput): void {
	const recordedAtEpochMs = Date.now();
	const line = `${JSON.stringify({ schemaVersion: 1, recordedAtEpochMs, ...entry } satisfies PeerKanbanInstanceIngressAccessLogEntry)}\n`;
	const directory = accessLogDirectoryPath();
	const monthFileName = monthFileNameFor(recordedAtEpochMs);
	pendingAppend = pendingAppend
		.then(async () => {
			await mkdir(directory, { recursive: true, mode: 0o700 });
			await appendFile(join(directory, monthFileName), line, { mode: 0o600 });
			if (lastPrunedForMonthFileName !== monthFileName) {
				lastPrunedForMonthFileName = monthFileName;
				await pruneMonthsBeyondRetention(directory);
			}
		})
		.catch(() => undefined);
}

// 测试用：等已排队的追加写完。
export async function flushPeerKanbanInstanceIngressAccessLog(): Promise<void> {
	await pendingAppend;
}

// 最近的记录，新的在前。坏行（被截断的最后一行、旧格式）跳过。
export async function readRecentPeerKanbanInstanceIngressAccessLogEntries(options: {
	limit: number;
	grantId?: string;
}): Promise<PeerKanbanInstanceIngressAccessLogEntry[]> {
	if (options.limit <= 0) return [];
	const directory = accessLogDirectoryPath();
	let monthFiles: string[];
	try {
		monthFiles = (await readdir(directory)).filter(isMonthFileName).sort().reverse();
	} catch {
		return [];
	}
	const entries: PeerKanbanInstanceIngressAccessLogEntry[] = [];
	for (const monthFile of monthFiles) {
		let fileContent: string;
		try {
			fileContent = await readFile(join(directory, monthFile), "utf8");
		} catch {
			// 并发按月清理或单文件不可读时跳过该月，避免阻断整个来访日志查看。
			continue;
		}
		const lines = fileContent.split("\n").reverse();
		for (const line of lines) {
			if (!line.trim()) continue;
			let parsedJson: unknown;
			try {
				parsedJson = JSON.parse(line);
			} catch {
				continue;
			}
			const parsed = peerKanbanInstanceIngressAccessLogEntrySchema.safeParse(parsedJson);
			if (!parsed.success) continue;
			if (options.grantId && parsed.data.grantId !== options.grantId) continue;
			entries.push(parsed.data);
			if (entries.length >= options.limit) return entries;
		}
	}
	return entries;
}

// 为已签发的各条 grant 独立查找最近一次来访时间戳（与底部日志表的筛选和 limit 截断解耦，所有目标 grant 都命中后立即早停）。
export async function readLatestPeerKanbanInstanceIngressAccessEpochMsByGrantId(
	grantIds: readonly string[],
): Promise<Record<string, number>> {
	const remaining = new Set(grantIds.filter((grantId) => grantId.length > 0));
	if (remaining.size === 0) return {};
	const directory = accessLogDirectoryPath();
	let monthFiles: string[];
	try {
		monthFiles = (await readdir(directory)).filter(isMonthFileName).sort().reverse();
	} catch {
		return {};
	}
	const latestByGrantId: Record<string, number> = {};
	for (const monthFile of monthFiles) {
		let fileContent: string;
		try {
			fileContent = await readFile(join(directory, monthFile), "utf8");
		} catch {
			// 单个月度文件被并发轮转或权限不可读时跳过，绝不阻断授权列表加载与撤销。
			continue;
		}
		const lines = fileContent.split("\n").reverse();
		for (const line of lines) {
			if (!line.trim()) continue;
			let parsedJson: unknown;
			try {
				parsedJson = JSON.parse(line);
			} catch {
				continue;
			}
			const parsed = peerKanbanInstanceIngressAccessLogEntrySchema.safeParse(parsedJson);
			if (!parsed.success) continue;
			if (!remaining.has(parsed.data.grantId)) continue;
			latestByGrantId[parsed.data.grantId] = parsed.data.recordedAtEpochMs;
			remaining.delete(parsed.data.grantId);
			if (remaining.size === 0) return latestByGrantId;
		}
	}
	return latestByGrantId;
}
