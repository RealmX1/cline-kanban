// 结构化诊断事件存储：一个通道一个目录，按 UTC 日分段、只追加，按「最少天数下限 + 软预算 + 硬上限」保留。
//
// 背景：本仓已有若干 `diagnostics/*-logger.ts`（task-session-start、agent-hook-delivery-failure 等）
// 各自实现「stderr + appendFile 双通道 best-effort」的持久化，但它们**都没有轮转、也没有大小上限**——
// 只适合低频事件；一旦某类诊断是高频的（每 30 秒一个采样窗口、每次 pty 启动一条），要么把磁盘写爆，
// 要么被迫降频而丢掉正是排障所需的细粒度。
//
// 于是这里把「细粒度机器可读记录」与「人读日志」拆成两层：
//   - 本模块（机器读）：细粒度事件**一条不丢**地进 JSONL，可 `jq` / `grep` 事后统计，自带保留策略不撑爆磁盘；
//   - stderr（人读）：调用方只在**边沿**（进入/退出异常态）与**周期摘要**时输出，保证终端不被刷屏。
//
// 布局：`<root>/<channel>/<YYYY-MM-DD>[.N].jsonl`。分段**只追加、从不 rename**：同一组文件会被多个进程
// 共写（3484 / 3485 两个运行时、Codex 控制宿主、`kanban` CLI），早期的 rename 链轮转依赖进程内缓存的
// 活动文件尺寸，别的进程轮转后缓存即过时，会提前再轮转一次并多挤掉一档旧分片——保留窗口被悄悄压缩。
// 分段布局下多写入方最坏只是让某一段比阈值稍大。早期布局（`<root>/<channel>[.N].jsonl`）仍按原顺序可读，
// 并纳入同一保留策略：总量超出软预算时它们最旧、最先被删；没超预算时会一直留着（没有写入方的通道从不执行
// 保留策略，旧文件同样留着），需要时可以手工删除。
//
// 行级原子性：多个进程追加同一段时，每一行用**一次** `write`（O_APPEND）落盘，行与行之间不会交错。
// 不能用 `fs.promises.appendFile`：它按 512 KiB 分块写，大记录会被别的进程的行插进中间，读出来两行都坏。
// 新建的分段权限为 0600：部分通道（例如异常退出时的屏幕尾、app-server stderr 尾部）脱敏后仍可能含代码或
// prompt 片段。
//
// 面向复用：任何新的 diagnostic 只需在 `DiagnosticEventJournalChannel` 加一个通道名（必要时选一个保留档），
// 不必再各自造一套持久化文件与轮转逻辑。
//
// 契约：**永不向调用方抛错、永不返回 Promise**。诊断记录失败绝不能影响被诊断的业务路径，也绝不能制造
// 未处理拒绝。写入按通道串行排队，因此同一进程内同一通道的行不会交织。

import { readdirSync } from "node:fs";
import { mkdir, open, readdir, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { journalDequeued, journalError, journalQueued, journalWritten } from "./performance-window";

import {
	buildDailySegmentFileName,
	formatUtcDayStamp,
	listDailySegmentFileNamesOldestFirst,
	listRetainedFileSegments,
	parseDailySegmentFileName,
	type RetainedFileSegmentRetentionPolicy,
	reportRetainedFileSegmentRetentionFloorBreach,
	resolveHighestExistingDailySegmentOrdinal,
	selectRetainedFileSegmentsToDelete,
} from "./retained-append-only-file-segments";

const RUNTIME_HOME_PARENT_DIR = ".cline";
const RUNTIME_HOME_DIR = "kanban";
const DIAGNOSTIC_EVENT_JOURNAL_DIR = "diagnostic-event-journals";

// 测试与离线验证用：把 journal 根目录挪出真实的 ~/.cline，避免污染用户运行目录。
export const DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR = "KANBAN_DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR";

// 单段超过 8 MiB 就在当天另起一段（`.2`、`.3` …）。
const DIAGNOSTIC_EVENT_JOURNAL_SEGMENT_MAX_BYTES = 8 * 1024 * 1024;
const DIAGNOSTIC_EVENT_JOURNAL_SEGMENT_FILE_EXTENSION = ".jsonl";
// 每个进程每个通道至多每 6 小时执行一次保留策略（首次写入时立即执行一次）。
const DIAGNOSTIC_EVENT_JOURNAL_RETENTION_ENFORCEMENT_INTERVAL_MS = 6 * 60 * 60 * 1000;

// 通道名同时是文件名，故一律用这里声明的 kebab-case 字面量联合（而非任意字符串），
// 既是单一声明点，也从类型上杜绝路径注入。
export type DiagnosticEventJournalChannel =
	| "daily-work-progress-collection-cost-window-sample"
	// 当前没有写入方（RVF 编排已移出 Kanban）。保留通道名，是为了历史文件仍能经同一读取入口读出、
	// 并随保留策略自然老化；docs 里的 runbook 也仍引用这个名字。
	| "rvf-late-native-closeout-prompt-acceptance-automatic-recovery"
	| "event-loop-delay-window-sample"
	| "runtime-state-broadcast-cost-window-sample"
	| "network-usage-window"
	| "terminal-board-mutation-snapshot-compaction"
	// 当前没有写入方，保留理由同上（post-mortem 引用了这个通道）。
	| "codex-native-control-socket-request-diagnostic"
	| "git-command-failure"
	// 以下四个通道原是 2026-08 那次 fd 耗尽调查的临时探针，现已转为常设绊线。转正的理由是根因修复
	// 本身会**抹掉症状而不抹掉成因**：node-pty 的 kqueue 泄漏一旦补上，「谁在高速创建 pty」就不再
	// 表现为 fd 增长，只剩安静的空转，届时这四条通道是仅存的抓手。四者互相印证，缺一条就断链：
	// 创建归因回答「谁在建」，退出记录回答「这些创建是先后还是重叠」（少了它，先后两次刷新与重叠两次
	// 刷新逐字同形），自动重启打点回答「是不是它在成环」，fd 计数回答「这次有没有真的漏」。
	| "pty-session-spawn"
	| "pty-session-exit"
	| "codex-remote-conversation-bootstrap-confirmed"
	| "task-session-auto-restart-scheduled"
	| "task-session-abnormal-exit"
	// Codex app-server 异常收场时 stderr 日志的尾部（≤16 KB，已脱敏）。日志本体随本代启动目录删除，这是唯一副本。
	| "codex-app-server-abnormal-exit-stderr-tail"
	| "process-file-descriptor-count-sample"
	// Kanban 每次调用外部模型 provider 的一条用量记录（用途角色、provider、模型、结果、耗时、token）。
	// 与上面那些「排障绊线」不同，这一条是为**事后统计**而留的：哪些功能在烧钱、哪家 provider 在超时、
	// 某个用途的 token 量级是多少，事后 `jq` 就能算，不必再去翻各功能自己的日志。
	| "model-provider-usage"
	| "task-assistance-routing"
	| "task-evidence-search-usage"
	// 按 task 归因的资源占用采集（见 task-attributed-process-tree-resource-sampler.ts）。同属「事后统计」
	// 而非排障绊线：每个被归因的进程在消失时写一条生命周期记录（观测到的峰值 RSS、累计 CPU、存活
	// 时长、是否活过了会话根），每个活会话每 5 分钟写一条按分类聚合的快照。
	| "task-attributed-process-lifetime-episode"
	| "task-attributed-process-tree-periodic-resource-snapshot"
	// Kanban 运行时进程自身的内存 / CPU 基线：「固定服务器成本」的对照，也是进程内 Cline SDK 会话唯一
	// 可见的资源面（它与 Kanban 同进程，无法按 OS 进程拆分）。
	| "kanban-runtime-process-self-resource-sample"
	// 每次工具调用的执行结果（Claude 等经 hook 上报；Cline SDK 经事件流）：时长、成败、中断、截断脱敏后的
	// 命令文本、MCP server/tool。短命令的开销只能靠这里的 duration 看到——进程采样只看得见活过一个采样周期的进程。
	| "agent-tool-call-execution-outcome"
	// `kanban hooks` CLI 进程自身的开销（每次 hook 调用一条）：Kanban 注入到每个 agent 工具调用上的固定成本。
	| "kanban-hook-cli-invocation-resource-usage"
	// 模型 token 用量的「累计快照」：每条 = 截至此刻某个原生会话的累计用量（报告取每会话最后一条）。
	| "task-agent-conversation-model-token-usage-cumulative-snapshot"
	// task worktree 的实体磁盘体积（不跟随符号链接），低频测量。
	| "task-worktree-disk-usage-measurement";

// 三档保留策略。按字节轮转时保留窗口随流量浮动（高频通道只剩几天），出事时最需要的「上周那次」往往
// 已被挤掉；这里改为先保证天数下限，只有突破硬上限才越过下限（并在保留报告里如实标出）。
//   - trip_wire：低频排障绊线，量小，30 天。
//   - high_frequency_window_sample：每 30 秒一个窗口的性能采样，量大、价值随时间衰减快，14 天。
//   - statistics：为事后按 task / 时间窗统计而留（资源占用、模型用量、工具调用），三周。
export type DiagnosticEventJournalRetentionClass = "trip_wire" | "high_frequency_window_sample" | "statistics";

const MEBIBYTE = 1024 * 1024;

export const DIAGNOSTIC_EVENT_JOURNAL_RETENTION_POLICY_BY_CLASS: Readonly<
	Record<DiagnosticEventJournalRetentionClass, RetainedFileSegmentRetentionPolicy>
> = {
	trip_wire: { minRetainDays: 30, maxTotalBytes: 40 * MEBIBYTE, hardCapBytes: 200 * MEBIBYTE },
	high_frequency_window_sample: { minRetainDays: 14, maxTotalBytes: 64 * MEBIBYTE, hardCapBytes: 256 * MEBIBYTE },
	statistics: { minRetainDays: 21, maxTotalBytes: 104 * MEBIBYTE, hardCapBytes: 512 * MEBIBYTE },
};

const DIAGNOSTIC_EVENT_JOURNAL_RETENTION_CLASS_OVERRIDES_BY_CHANNEL: Partial<
	Record<DiagnosticEventJournalChannel, DiagnosticEventJournalRetentionClass>
> = {
	"daily-work-progress-collection-cost-window-sample": "high_frequency_window_sample",
	"event-loop-delay-window-sample": "high_frequency_window_sample",
	"runtime-state-broadcast-cost-window-sample": "high_frequency_window_sample",
	"network-usage-window": "high_frequency_window_sample",
	"terminal-board-mutation-snapshot-compaction": "high_frequency_window_sample",
	"process-file-descriptor-count-sample": "high_frequency_window_sample",
	"model-provider-usage": "statistics",
	"task-assistance-routing": "statistics",
	"task-evidence-search-usage": "statistics",
	"task-attributed-process-lifetime-episode": "statistics",
	"task-attributed-process-tree-periodic-resource-snapshot": "statistics",
	"kanban-runtime-process-self-resource-sample": "statistics",
	"agent-tool-call-execution-outcome": "statistics",
	"kanban-hook-cli-invocation-resource-usage": "statistics",
	"task-agent-conversation-model-token-usage-cumulative-snapshot": "statistics",
	"task-worktree-disk-usage-measurement": "statistics",
};

// 用 Record 而不是数组声明：漏登记一个新通道时编译期就报错，保留报告不会悄悄漏掉它。
const DIAGNOSTIC_EVENT_JOURNAL_CHANNEL_REGISTRY: Readonly<Record<DiagnosticEventJournalChannel, true>> = {
	"daily-work-progress-collection-cost-window-sample": true,
	"rvf-late-native-closeout-prompt-acceptance-automatic-recovery": true,
	"event-loop-delay-window-sample": true,
	"runtime-state-broadcast-cost-window-sample": true,
	"network-usage-window": true,
	"terminal-board-mutation-snapshot-compaction": true,
	"codex-native-control-socket-request-diagnostic": true,
	"git-command-failure": true,
	"pty-session-spawn": true,
	"pty-session-exit": true,
	"codex-remote-conversation-bootstrap-confirmed": true,
	"task-session-auto-restart-scheduled": true,
	"task-session-abnormal-exit": true,
	"codex-app-server-abnormal-exit-stderr-tail": true,
	"process-file-descriptor-count-sample": true,
	"model-provider-usage": true,
	"task-assistance-routing": true,
	"task-evidence-search-usage": true,
	"task-attributed-process-lifetime-episode": true,
	"task-attributed-process-tree-periodic-resource-snapshot": true,
	"kanban-runtime-process-self-resource-sample": true,
	"agent-tool-call-execution-outcome": true,
	"kanban-hook-cli-invocation-resource-usage": true,
	"task-agent-conversation-model-token-usage-cumulative-snapshot": true,
	"task-worktree-disk-usage-measurement": true,
};

export const ALL_DIAGNOSTIC_EVENT_JOURNAL_CHANNELS = Object.keys(
	DIAGNOSTIC_EVENT_JOURNAL_CHANNEL_REGISTRY,
) as DiagnosticEventJournalChannel[];

export function resolveDiagnosticEventJournalRetentionClass(
	channel: DiagnosticEventJournalChannel,
): DiagnosticEventJournalRetentionClass {
	return DIAGNOSTIC_EVENT_JOURNAL_RETENTION_CLASS_OVERRIDES_BY_CHANNEL[channel] ?? "trip_wire";
}

export function resolveDiagnosticEventJournalRetentionPolicy(
	channel: DiagnosticEventJournalChannel,
): RetainedFileSegmentRetentionPolicy {
	return DIAGNOSTIC_EVENT_JOURNAL_RETENTION_POLICY_BY_CLASS[resolveDiagnosticEventJournalRetentionClass(channel)];
}

// 以下字段由本模块权威写入。类型上的 `never` 只能挡住对象字面量与已知形状的展开：一个声明为
// `Record<string, unknown>` 的变量传进来时 TS 不会拿索引签名去比对可选属性，编译期一个错都不报。
// 因此运行时另有一道无条件覆盖（见 serializeDiagnosticEventJournalLine），两道一起才真的杜绝覆盖。
export type DiagnosticEventJournalPayload = Record<string, unknown> & {
	recordedAtIso?: never;
	channel?: never;
	journalWriterProcessId?: never;
	journalWriterProcessStartedAtIso?: never;
};

interface DiagnosticEventJournalChannelWriteState {
	// 同通道写入串行化：同一进程内的行按调用顺序落盘。
	pendingWriteChain: Promise<void>;
	// 当前写入的分段：UTC 日 + 当天序号 + 本进程看到的字节数。dayStamp 为 null 表示尚未探测磁盘。
	segmentDayStamp: string | null;
	segmentOrdinal: number;
	segmentByteSize: number;
	lastRetentionEnforcedAtEpochMs: number | null;
}

// 以「通道目录绝对路径」而非通道名作键：根目录被 env 改写时（测试、离线验证）自然失效重建，
// 不会把上一份目录的分段缓存带到下一份。
const diagnosticEventJournalWriteStatesByChannelDirectoryPath = new Map<
	string,
	DiagnosticEventJournalChannelWriteState
>();

// 记录通道自身的失败也要可见：每个通道第一次失败（以及之后每 100 次）写一行 stderr，由运行时 stderr
// 镜像落盘。只计数、不抛，诊断写入绝不能影响业务路径。
const diagnosticEventJournalWriteFailureCountByChannel = new Map<DiagnosticEventJournalChannel, number>();

export function getDiagnosticEventJournalWriteFailureCountsForThisProcess(): ReadonlyMap<
	DiagnosticEventJournalChannel,
	number
> {
	return diagnosticEventJournalWriteFailureCountByChannel;
}

export function getDiagnosticEventJournalDirectoryPath(): string {
	const rootDirOverride = process.env[DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR];
	if (rootDirOverride) {
		return rootDirOverride;
	}
	return join(homedir(), RUNTIME_HOME_PARENT_DIR, RUNTIME_HOME_DIR, DIAGNOSTIC_EVENT_JOURNAL_DIR);
}

export function getDiagnosticEventJournalChannelDirectoryPath(channel: DiagnosticEventJournalChannel): string {
	return join(getDiagnosticEventJournalDirectoryPath(), channel);
}

function isDiagnosticEventJournalDailySegmentFileName(fileName: string): boolean {
	return parseDailySegmentFileName(fileName, DIAGNOSTIC_EVENT_JOURNAL_SEGMENT_FILE_EXTENSION) !== null;
}

// 早期布局：`<root>/<channel>.jsonl`（活动文件）与 `<root>/<channel>.<N>.jsonl`（第 N 代轮转文件，N 越大越旧）。
function parseLegacyDiagnosticEventJournalRotationIndex(
	channel: DiagnosticEventJournalChannel,
	fileName: string,
): number | null {
	if (fileName === `${channel}.jsonl`) return 0;
	const prefix = `${channel}.`;
	if (!fileName.startsWith(prefix) || !fileName.endsWith(".jsonl")) return null;
	const indexText = fileName.slice(prefix.length, fileName.length - ".jsonl".length);
	return /^[1-9]\d*$/u.test(indexText) ? Number(indexText) : null;
}

function readDirectoryFileNamesSync(directoryPath: string): string[] {
	try {
		return readdirSync(directoryPath);
	} catch {
		return [];
	}
}

// 今天的最新分段（下一次写入的落点，除非它已超过单段上限）。供测试与离线核对直接读取「刚写进去的那几行」。
export function getDiagnosticEventJournalActiveFilePath(channel: DiagnosticEventJournalChannel): string {
	const channelDirectoryPath = getDiagnosticEventJournalChannelDirectoryPath(channel);
	const dayStamp = formatUtcDayStamp(Date.now());
	const ordinal = resolveHighestExistingDailySegmentOrdinal(
		readDirectoryFileNamesSync(channelDirectoryPath),
		dayStamp,
		DIAGNOSTIC_EVENT_JOURNAL_SEGMENT_FILE_EXTENSION,
	);
	return join(
		channelDirectoryPath,
		buildDailySegmentFileName(dayStamp, ordinal, DIAGNOSTIC_EVENT_JOURNAL_SEGMENT_FILE_EXTENSION),
	);
}

// 读取侧入口：先列早期布局（最旧的轮转代 → 活动文件），再列日分段（按日、按序号）。按此顺序拼接即得到
// 保留策略留下的完整窗口。多个写入方共写时，相邻分段之间的行可能有少量时间交错，需要严格时序的读者
// 应按 `recordedAtIso` 排序。读取途中某段被保留策略删除时，调用方应容忍 ENOENT（跳过即可）。
export function listExistingDiagnosticEventJournalShardFilePathsOldestFirst(
	channel: DiagnosticEventJournalChannel,
): string[] {
	const journalDirectoryPath = getDiagnosticEventJournalDirectoryPath();
	const legacyShardFilePaths = readDirectoryFileNamesSync(journalDirectoryPath)
		.map((fileName) => ({
			fileName,
			rotationIndex: parseLegacyDiagnosticEventJournalRotationIndex(channel, fileName),
		}))
		.filter((entry): entry is { fileName: string; rotationIndex: number } => entry.rotationIndex !== null)
		.sort((left, right) => right.rotationIndex - left.rotationIndex)
		.map((entry) => join(journalDirectoryPath, entry.fileName));
	const channelDirectoryPath = getDiagnosticEventJournalChannelDirectoryPath(channel);
	const dailySegmentFilePaths = listDailySegmentFileNamesOldestFirst(
		readDirectoryFileNamesSync(channelDirectoryPath),
		DIAGNOSTIC_EVENT_JOURNAL_SEGMENT_FILE_EXTENSION,
	).map((fileName) => join(channelDirectoryPath, fileName));
	return [...legacyShardFilePaths, ...dailySegmentFilePaths];
}

// journal 落点按用户固定（`~/.cline/kanban/…`），与运行实例无关：同一台机器上并行跑多个 Kanban
// 实例（例如一个监听 3484 端口、另一个监听 3485）时，两个进程写的是**同一组文件**，样本在同一份
// JSONL 里逐行交织。没有写入方标识就无法把任一通道拆回单进程视角，任何「A 通道的增量 ≈ B 通道的
// 增量」式对账都不成立。因此标识写在**序列化核心**而不是各调用点：所有通道一并覆盖，调用方无从遗漏。
//
// 名字带 `journalWriter` 前缀是必需的消歧：像 `git-command-failure` 这样的通道，整条记录讲的都是
// **另一个**进程（被 spawn 的 git 子进程）的事，一个光秃秃的 `processId` 摆在 `errorCode` / `args`
// 旁边，最自然的读法恰好是错的。
const DIAGNOSTIC_EVENT_JOURNAL_WRITER_PROCESS_ID = process.pid;

// pid 会被操作系统回收复用，而单通道保留数周：同一个 pid 在一份 journal
// 里既可能属于当前实例，也可能属于几周前那个早已退出的实例，只按 pid 分组会把两次运行的样本混成
// 一条时间线——恰好毁掉「拆回单进程视角」这个目的。配上进程启动时刻才构成真正唯一的键。
const DIAGNOSTIC_EVENT_JOURNAL_WRITER_PROCESS_STARTED_AT_ISO = new Date(
	Date.now() - Math.round(process.uptime() * 1000),
).toISOString();

// 供同进程的其他留存通道（例如运行时 stderr 镜像的文件头）复用同一个启动时刻：两边用 (pid, 启动时刻)
// 作联合键对账时，任何一毫秒的取整差都会让键对不上。
export function getDiagnosticEventJournalWriterProcessStartedAtIso(): string {
	return DIAGNOSTIC_EVENT_JOURNAL_WRITER_PROCESS_STARTED_AT_ISO;
}

// 序列化失败（循环引用、BigInt 等）不得让调用方崩溃：降级成一条自述失败原因的记录，
// 保住「这一刻确实发生过一个事件」这个事实，而不是整条丢掉。
export function serializeDiagnosticEventJournalLine(
	channel: DiagnosticEventJournalChannel,
	payload: DiagnosticEventJournalPayload,
	recordedAtIso: string,
): string {
	// 权威字段先写一遍以固定 JSON 里的键序（时间戳与来源在最前，便于肉眼扫），payload 展开之后
	// 再无条件写回一遍以夺回所有权——绕过类型约束传进来的同名键只会被覆盖，绝不会污染记录。
	const record: Record<string, unknown> = {
		recordedAtIso,
		journalWriterProcessId: DIAGNOSTIC_EVENT_JOURNAL_WRITER_PROCESS_ID,
		journalWriterProcessStartedAtIso: DIAGNOSTIC_EVENT_JOURNAL_WRITER_PROCESS_STARTED_AT_ISO,
		channel,
		...payload,
	};
	record.recordedAtIso = recordedAtIso;
	record.journalWriterProcessId = DIAGNOSTIC_EVENT_JOURNAL_WRITER_PROCESS_ID;
	record.journalWriterProcessStartedAtIso = DIAGNOSTIC_EVENT_JOURNAL_WRITER_PROCESS_STARTED_AT_ISO;
	record.channel = channel;

	try {
		return `${JSON.stringify(record)}\n`;
	} catch (error) {
		const serializationError = error instanceof Error ? error.message : String(error);
		return `${JSON.stringify({
			recordedAtIso,
			journalWriterProcessId: DIAGNOSTIC_EVENT_JOURNAL_WRITER_PROCESS_ID,
			journalWriterProcessStartedAtIso: DIAGNOSTIC_EVENT_JOURNAL_WRITER_PROCESS_STARTED_AT_ISO,
			channel,
			journalPayloadSerializationError: serializationError,
		})}\n`;
	}
}

function getOrCreateDiagnosticEventJournalWriteState(
	channelDirectoryPath: string,
): DiagnosticEventJournalChannelWriteState {
	const existingState = diagnosticEventJournalWriteStatesByChannelDirectoryPath.get(channelDirectoryPath);
	if (existingState) {
		return existingState;
	}
	const createdState: DiagnosticEventJournalChannelWriteState = {
		pendingWriteChain: Promise.resolve(),
		segmentDayStamp: null,
		segmentOrdinal: 1,
		segmentByteSize: 0,
		lastRetentionEnforcedAtEpochMs: null,
	};
	diagnosticEventJournalWriteStatesByChannelDirectoryPath.set(channelDirectoryPath, createdState);
	return createdState;
}

async function probeExistingFileByteSize(filePath: string): Promise<number> {
	try {
		return (await stat(filePath)).size;
	} catch {
		// 文件不存在（当天首次写入）即视为 0 字节。
		return 0;
	}
}

export interface DiagnosticEventJournalChannelRetentionEnforcementResult {
	readonly deletedFilePaths: readonly string[];
	readonly retentionFloorBreached: boolean;
}

// 早期布局文件与日分段合在一起按同一策略执行：早期文件最旧，自然先被老化掉。
export async function enforceDiagnosticEventJournalChannelRetention(
	channel: DiagnosticEventJournalChannel,
	nowEpochMs: number,
	protectedFilePaths: ReadonlySet<string> = new Set(),
): Promise<DiagnosticEventJournalChannelRetentionEnforcementResult> {
	const [dailySegmentEntries, legacyEntries] = await Promise.all([
		listRetainedFileSegments(
			getDiagnosticEventJournalChannelDirectoryPath(channel),
			isDiagnosticEventJournalDailySegmentFileName,
		),
		listRetainedFileSegments(
			getDiagnosticEventJournalDirectoryPath(),
			(fileName) => parseLegacyDiagnosticEventJournalRotationIndex(channel, fileName) !== null,
		),
	]);
	const entriesOldestFirst = [...legacyEntries, ...dailySegmentEntries].sort(
		(left, right) => left.modifiedAtEpochMs - right.modifiedAtEpochMs || left.fileName.localeCompare(right.fileName),
	);
	const selection = selectRetainedFileSegmentsToDelete({
		entriesOldestFirst,
		policy: resolveDiagnosticEventJournalRetentionPolicy(channel),
		nowEpochMs,
		protectedFilePaths,
	});
	for (const filePath of selection.filePathsToDelete) {
		await rm(filePath, { force: true });
	}
	if (selection.retentionFloorBreached) {
		reportRetainedFileSegmentRetentionFloorBreach(`diagnostic-event-journal:${channel}`, {
			channel,
			deletedFileCount: selection.filePathsToDelete.length,
			retainedTotalBytes: selection.retainedTotalBytes,
		});
	}
	return { deletedFilePaths: selection.filePathsToDelete, retentionFloorBreached: selection.retentionFloorBreached };
}

// 一行一次 write：O_APPEND 下单次 write 的落点由内核原子决定，多个进程追加同一文件时行不会交错。
async function appendWholeLineWithSingleWrite(filePath: string, line: string): Promise<void> {
	const handle = await open(filePath, "a", 0o600);
	try {
		const bytes = Buffer.from(line, "utf8");
		let offset = 0;
		while (offset < bytes.length) {
			const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset);
			if (bytesWritten <= 0) throw new Error("diagnostic event journal write made no progress");
			offset += bytesWritten;
		}
	} finally {
		await handle.close();
	}
}

async function appendLineToDiagnosticEventJournalChannel(
	channel: DiagnosticEventJournalChannel,
	channelDirectoryPath: string,
	writeState: DiagnosticEventJournalChannelWriteState,
	line: string,
): Promise<void> {
	const nowEpochMs = Date.now();
	const dayStamp = formatUtcDayStamp(nowEpochMs);
	await mkdir(channelDirectoryPath, { recursive: true });
	if (writeState.segmentDayStamp !== dayStamp) {
		writeState.segmentOrdinal = resolveHighestExistingDailySegmentOrdinal(
			await readdir(channelDirectoryPath),
			dayStamp,
			DIAGNOSTIC_EVENT_JOURNAL_SEGMENT_FILE_EXTENSION,
		);
		writeState.segmentByteSize = await probeExistingFileByteSize(
			join(
				channelDirectoryPath,
				buildDailySegmentFileName(
					dayStamp,
					writeState.segmentOrdinal,
					DIAGNOSTIC_EVENT_JOURNAL_SEGMENT_FILE_EXTENSION,
				),
			),
		);
		writeState.segmentDayStamp = dayStamp;
	}
	const lineByteSize = Buffer.byteLength(line, "utf8");
	// 空段即便单行超限也不换段，否则会退化成「每行一个文件」。
	if (
		writeState.segmentByteSize > 0 &&
		writeState.segmentByteSize + lineByteSize > DIAGNOSTIC_EVENT_JOURNAL_SEGMENT_MAX_BYTES
	) {
		writeState.segmentOrdinal += 1;
		writeState.segmentByteSize = 0;
	}
	const segmentFilePath = join(
		channelDirectoryPath,
		buildDailySegmentFileName(dayStamp, writeState.segmentOrdinal, DIAGNOSTIC_EVENT_JOURNAL_SEGMENT_FILE_EXTENSION),
	);
	await appendWholeLineWithSingleWrite(segmentFilePath, line);
	writeState.segmentByteSize += lineByteSize;
	journalWritten(lineByteSize);
	if (
		writeState.lastRetentionEnforcedAtEpochMs === null ||
		nowEpochMs - writeState.lastRetentionEnforcedAtEpochMs >=
			DIAGNOSTIC_EVENT_JOURNAL_RETENTION_ENFORCEMENT_INTERVAL_MS
	) {
		writeState.lastRetentionEnforcedAtEpochMs = nowEpochMs;
		await enforceDiagnosticEventJournalChannelRetention(channel, nowEpochMs, new Set([segmentFilePath]));
	}
}

function reportDiagnosticEventJournalWriteFailure(channel: DiagnosticEventJournalChannel, error: unknown): void {
	const failureCount = (diagnosticEventJournalWriteFailureCountByChannel.get(channel) ?? 0) + 1;
	diagnosticEventJournalWriteFailureCountByChannel.set(channel, failureCount);
	if (failureCount !== 1 && failureCount % 100 !== 0) return;
	try {
		const message = error instanceof Error ? error.message : String(error);
		process.stderr.write(
			`[warn] [diagnostic-event-journal] write_failed channel=${channel} failureCountThisProcess=${failureCount} error=${JSON.stringify(message)}\n`,
		);
	} catch {
		// 连 stderr 都写不了时只能放弃。
	}
}

// fire-and-forget：同步返回，写入排进本通道的串行队列。任何失败都在内部吞掉（但计数并在 stderr 留痕）。
export function appendDiagnosticEventToRotatingJsonlJournal(
	channel: DiagnosticEventJournalChannel,
	payload: DiagnosticEventJournalPayload,
): void {
	const line = serializeDiagnosticEventJournalLine(channel, payload, new Date().toISOString());
	const channelDirectoryPath = getDiagnosticEventJournalChannelDirectoryPath(channel);
	const writeState = getOrCreateDiagnosticEventJournalWriteState(channelDirectoryPath);
	const queuedAt = journalQueued();
	writeState.pendingWriteChain = writeState.pendingWriteChain
		.then(() => {
			journalDequeued(queuedAt);
			return appendLineToDiagnosticEventJournalChannel(channel, channelDirectoryPath, writeState, line);
		})
		.catch((error: unknown) => {
			// Best-effort persistence only —— 写失败既不冒泡，也不得中断后续写入链。
			// 磁盘状态已不可信，清空分段缓存，下次写入重新探测。
			writeState.segmentDayStamp = null;
			journalError();
			reportDiagnosticEventJournalWriteFailure(channel, error);
		});
}

// 供测试与优雅关停使用：等待所有通道当前排队的写入落盘。
export async function waitForPendingDiagnosticEventJournalWrites(): Promise<void> {
	await Promise.all(
		Array.from(
			diagnosticEventJournalWriteStatesByChannelDirectoryPath.values(),
			(writeState) => writeState.pendingWriteChain,
		),
	);
}
