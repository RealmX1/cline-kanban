import { open, stat } from "node:fs/promises";
import {
	MAX_AGENT_NATIVE_PLAN_ENTRIES,
	type RuntimeAgentNativePlanEntry,
	type RuntimeAgentNativePlanSnapshot,
	type RuntimeTaskSessionSummary,
} from "../core/api-contract";

const INITIAL_CODEX_ROLLOUT_TAIL_READ_BYTES = 256 * 1024;
const MAX_CODEX_ROLLOUT_TAIL_READ_BYTES = 2 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 64;

export interface CodexRolloutNativePlanReadResult {
	snapshot: RuntimeAgentNativePlanSnapshot | null;
	unavailableReason: string | null;
}

interface CachedCodexRolloutPlan {
	mtimeMs: number;
	size: number;
	result: CodexRolloutNativePlanReadResult;
}

const cachedRolloutPlans = new Map<string, CachedCodexRolloutPlan>();

function normalizeCodexPlanStatus(raw: unknown): RuntimeAgentNativePlanEntry["status"] {
	if (raw === "in_progress" || raw === "completed" || raw === "cancelled" || raw === "pending") return raw;
	if (raw === "inProgress" || raw === "active") return "in_progress";
	if (raw === "done") return "completed";
	return "pending";
}

function parsePlanEntriesFromUnknownArray(rawPlan: unknown): RuntimeAgentNativePlanEntry[] | null {
	if (!Array.isArray(rawPlan)) return null;
	const entries: RuntimeAgentNativePlanEntry[] = [];
	for (const item of rawPlan) {
		if (entries.length >= MAX_AGENT_NATIVE_PLAN_ENTRIES) break;
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const record = item as Record<string, unknown>;
		const rawText =
			typeof record.step === "string"
				? record.step
				: typeof record.content === "string"
					? record.content
					: typeof record.title === "string"
						? record.title
						: "";
		const content = rawText.replace(/\s+/gu, " ").trim().slice(0, 200);
		if (!content) continue;
		entries.push({
			content,
			status: normalizeCodexPlanStatus(record.status),
		});
	}
	return entries;
}

function parseCodexPlanFromRolloutLine(
	line: string,
): { entries: RuntimeAgentNativePlanEntry[]; observedAt: number } | null {
	if (!line.includes("update_plan") && !line.includes("plan_update")) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const row = parsed as Record<string, unknown>;
	const payload = row.payload && typeof row.payload === "object" ? (row.payload as Record<string, unknown>) : null;
	if (!payload) return null;

	const parsedTs = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : Number.NaN;
	const observedAt = Number.isFinite(parsedTs) ? parsedTs : Date.now();

	if (row.type === "event_msg" && payload.type === "plan_update") {
		const entries = parsePlanEntriesFromUnknownArray(payload.plan);
		// 允许空数组覆写清空旧计划，绝不跳过空更新回退到更早的非空计划。
		return entries !== null ? { entries, observedAt } : null;
	}
	if (
		row.type === "response_item" &&
		(payload.type === "function_call" || payload.type === "custom_tool_call") &&
		payload.name === "update_plan"
	) {
		const rawArgs = payload.arguments ?? payload.input;
		let argsObj: Record<string, unknown> | null = null;
		if (typeof rawArgs === "string") {
			try {
				const decoded = JSON.parse(rawArgs);
				if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
					argsObj = decoded as Record<string, unknown>;
				}
			} catch {
				return null;
			}
		} else if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
			argsObj = rawArgs as Record<string, unknown>;
		}
		if (!argsObj) return null;
		const entries = parsePlanEntriesFromUnknownArray(argsObj.plan ?? argsObj.steps ?? argsObj.entries);
		return entries !== null ? { entries, observedAt } : null;
	}
	return null;
}

async function scanRolloutTailForLatestPlan(
	transcriptPath: string,
	fileSize: number,
	maxWindowBytes: number,
): Promise<{
	extracted: { entries: RuntimeAgentNativePlanEntry[]; observedAt: number } | null;
	truncatedWindow: boolean;
}> {
	const readBytes = Math.min(fileSize, maxWindowBytes);
	const startOffset = Math.max(0, fileSize - readBytes);
	const handle = await open(transcriptPath, "r");
	try {
		const buffer = Buffer.alloc(readBytes);
		const { bytesRead } = await handle.read(buffer, 0, readBytes, startOffset);
		const text = buffer.subarray(0, bytesRead).toString("utf8");
		const lines = text.split("\n");
		const firstIndex = startOffset > 0 ? 1 : 0;
		for (let index = lines.length - 1; index >= firstIndex; index -= 1) {
			const line = lines[index];
			if (!line) continue;
			const extracted = parseCodexPlanFromRolloutLine(line);
			if (extracted) {
				return { extracted, truncatedWindow: false };
			}
		}
		return { extracted: null, truncatedWindow: startOffset > 0 };
	} finally {
		await handle.close();
	}
}

/**
 * 仅在按需读取任务进度快照时触发（不常驻轮询）：读 Codex rollout 尾部窗口（256 KiB 起、未命中扩展至 2 MiB）
 * 提取最近一次 `update_plan`。缓存键绑定 `(transcriptPath, taskId, nativeSessionId)`，且不把当前 incarnation 硬写进历史磁盘行。
 */
export async function readCodexRolloutLatestNativePlanResult(
	summary: RuntimeTaskSessionSummary | null | undefined,
): Promise<CodexRolloutNativePlanReadResult> {
	if (!summary || summary.agentId !== "codex") {
		return { snapshot: null, unavailableReason: null };
	}
	const identity = summary.agentNativeConversationSessionIdentity;
	if (!identity || identity.sourceAgentId !== "codex") {
		return {
			snapshot: null,
			unavailableReason: "当前会话原生身份不属于 Codex，无法核查 Codex 原生计划（未知）。",
		};
	}
	const transcriptPath = identity.transcriptPath;
	if (!transcriptPath) {
		return {
			snapshot: null,
			unavailableReason: "当前 Codex 会话尚未绑定持久化 rollout 转录路径，无法核查原生计划（未知）。",
		};
	}
	if (transcriptPath.toLowerCase().endsWith(".jsonl.zst")) {
		return {
			snapshot: null,
			unavailableReason: "Codex 转录已压缩归档（.jsonl.zst），暂不支持直接解析原生计划（未知）。",
		};
	}
	if (!transcriptPath.toLowerCase().endsWith(".jsonl")) {
		return {
			snapshot: null,
			unavailableReason: "Codex 转录路径非标准 .jsonl 文件，原生计划状态未知。",
		};
	}

	let fileStat: { mtimeMs: number; size: number };
	try {
		const info = await stat(transcriptPath);
		if (!info.isFile()) {
			return {
				snapshot: null,
				unavailableReason: "Codex rollout 转录路径不是常规文件，原生计划状态未知。",
			};
		}
		fileStat = { mtimeMs: info.mtimeMs, size: info.size };
	} catch {
		return {
			snapshot: null,
			unavailableReason: "Codex rollout 转录文件不可读或不存在，原生计划状态未知。",
		};
	}

	const cacheKey = `${transcriptPath}::${summary.taskId}::${identity.nativeSessionId}`;
	const cached = cachedRolloutPlans.get(cacheKey);
	if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
		return cached.result;
	}

	let result: CodexRolloutNativePlanReadResult;
	try {
		let scan = await scanRolloutTailForLatestPlan(
			transcriptPath,
			fileStat.size,
			INITIAL_CODEX_ROLLOUT_TAIL_READ_BYTES,
		);
		if (!scan.extracted && scan.truncatedWindow && fileStat.size > INITIAL_CODEX_ROLLOUT_TAIL_READ_BYTES) {
			scan = await scanRolloutTailForLatestPlan(transcriptPath, fileStat.size, MAX_CODEX_ROLLOUT_TAIL_READ_BYTES);
		}
		if (scan.extracted) {
			result = {
				snapshot: {
					source: "codex_rollout_update_plan",
					entries: scan.extracted.entries,
					observedAt: scan.extracted.observedAt,
					owningKanbanTaskConversationSessionId: summary.taskId,
					owningNativeConversationSessionId: identity.nativeSessionId,
					// 磁盘 rollout 行本身不携带 runtimeSessionIncarnationId，留 null 由展示层按 observedAt vs startedAt 判定重启归档。
					owningRuntimeSessionIncarnationId: null,
				},
				unavailableReason: null,
			};
		} else if (scan.truncatedWindow) {
			result = {
				snapshot: null,
				unavailableReason:
					"最近 2 MiB 的 Codex rollout 尾部未发现 update_plan；更早转录未扫描，是否曾建计划为未知。",
			};
		} else {
			result = { snapshot: null, unavailableReason: null };
		}
	} catch {
		result = {
			snapshot: null,
			unavailableReason: "读取 Codex rollout 转录失败，原生计划状态未知。",
		};
	}

	if (cachedRolloutPlans.size >= MAX_CACHE_ENTRIES) {
		const oldestKey = cachedRolloutPlans.keys().next().value;
		if (oldestKey !== undefined) cachedRolloutPlans.delete(oldestKey);
	}
	cachedRolloutPlans.set(cacheKey, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, result });
	return result;
}

export async function readCodexRolloutLatestNativePlanSnapshot(
	summary: RuntimeTaskSessionSummary | null | undefined,
): Promise<RuntimeAgentNativePlanSnapshot | null> {
	return (await readCodexRolloutLatestNativePlanResult(summary)).snapshot;
}
