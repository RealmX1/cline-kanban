import { lstat, opendir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import {
	parseTranscriptJsonRecord,
	readTranscriptRecord,
} from "../agent-session-history/bounded-agent-transcript-reader";
import type { ReflectionSource } from "../core/self-reflection-contract";
import { artifactExists, oid, operationId, readArtifact, sha } from "../mainline-test-train/handback-operation";
import { readTaskCommandExecutions } from "../task-command-execution/task-command-execution-store";
import { resolveWorktreeGitDir } from "../workspace/git-change-token";
import { digest } from "./analysis";

const completion = z
	.object({
		operationId,
		taskId: z.string().min(1),
		sessionId: z.string().min(1),
		taskTip: oid,
		status: z.string(),
		effectiveCompletionStatus: z.string().optional(),
		completionRoute: z.string().optional(),
		landingStatus: z.string().optional(),
		currentOneWayGoalCompleted: z.boolean().optional(),
	})
	.refine(
		(s) =>
			(s.effectiveCompletionStatus ?? s.status) === "COMPLETED" &&
			!s.currentOneWayGoalCompleted &&
			(s.completionRoute === "independent-backup" ||
				s.landingStatus === "REMOTE_INTEGRATED" ||
				s.landingStatus === "LANDED_AND_VERIFIED"),
	);
type Completion = z.infer<typeof completion> & { truncated?: true; projected?: true };
const original = completion.and(
	z.object({
		worktree: z.string(),
		baseRef: z.string().min(1),
		mode: z.string().optional(),
		completedAtUtc: z.string().optional(),
		publicCandidate: oid.nullish(),
		landedTaskTip: oid.nullish(),
		backupCompletionReference: z.object({ path: z.string(), sha256: sha }).optional(),
	}),
);
export type HandbackCandidate = {
	result: z.infer<typeof original>;
	completedAt: number;
};

// 备用交回不用普通完成时间。只有本操作、同一候选、义务清零的独立回执能用于缺口归属。
async function backupCompletionTime(root: string, result: HandbackCandidate["result"]) {
	const ref = result.backupCompletionReference;
	if (!ref || result.mode === "one-way" || result.mode === "public-absorb" || result.landedTaskTip !== result.taskTip)
		return null;
	const expected = join(root, "derived-backup-completions");
	if (
		!ref.path.startsWith(`${expected}/`) ||
		!sha.safeParse(ref.path.slice(expected.length + 1, -5)).success ||
		!ref.path.endsWith(".json")
	)
		return null;
	try {
		z.object({
			operationId: z.literal(result.operationId),
			taskId: z.literal(result.taskId),
			sessionId: z.literal(result.sessionId),
			recordedTaskTip: z.literal(result.taskTip),
			effectiveCompletionStatus: z.literal("COMPLETED"),
			pendingObligations: z.array(z.unknown()).length(0),
		}).parse(readArtifact(ref.path, ref.sha256));
		return (await stat(ref.path)).mtimeMs;
	} catch {
		return null;
	}
}

// 只在已知工作树的持久目录里按身份查找。不从消息读取路径，不把“最近一次”当作当前回合的证据。
export async function listHandbacks(input: {
	taskId: string;
	nativeSessionId: string;
	workspacePath: string;
	since: number;
	until: number;
	onBackup?: (verified: HandbackCandidate | null) => void;
}) {
	const selected: HandbackCandidate[] = [];
	const backups: (HandbackCandidate | null)[] = [];
	try {
		const git = await resolveWorktreeGitDir(input.workspacePath);
		if (!git) return selected;
		const root = join(await realpath(git), "base-branch-sync", "durable-operations");
		if ((await realpath(root)) !== root) return selected;
		const path = await realpath(input.workspacePath);
		let seen = 0;
		for await (const item of await opendir(root)) {
			if (!item.isDirectory() || !operationId.safeParse(item.name).success) continue;
			// 不在不完整的候选集中进行唯一性判断。
			if (++seen > 128) return [];
			try {
				const state = join(root, item.name, "operation-state.json");
				const file = await lstat(state);
				if (!file.isFile() || file.size > 1024 * 1024 || file.mtimeMs + 1000 < input.since) continue;
				const result = original.parse(readArtifact(state));
				if (
					result.taskId !== input.taskId ||
					result.sessionId !== input.nativeSessionId ||
					result.worktree !== path ||
					result.operationId !== item.name
				)
					continue;
				// 即使独立回执有效，备用交回也不进入补齐投递字段的普通候选集。
				if (result.completionRoute === "independent-backup") {
					if (input.onBackup) {
						const completedAt = await backupCompletionTime(join(root, item.name), result);
						backups.push(
							completedAt !== null && completedAt >= input.since && completedAt <= input.until + 1000
								? { result, completedAt }
								: null,
						);
					}
					continue;
				}
				if (
					!(result.landingStatus === "REMOTE_INTEGRATED"
						? result.mode === "public-handback" && result.publicCandidate === result.taskTip
						: result.landingStatus === "LANDED_AND_VERIFIED" &&
							result.landedTaskTip === result.taskTip &&
							result.mode !== "one-way" &&
							result.mode !== "public-absorb")
				)
					continue;
				const completedAt = Date.parse(result.completedAtUtc ?? "");
				if (completedAt >= input.since && completedAt <= input.until + 1000) selected.push({ result, completedAt });
			} catch {
				/* 未写完、损坏和非当前协议的原件均不能提供成功证据。 */
			}
		}
	} catch {
		/* 无持久交回的工作树仍然允许独立的临冷观察。 */
		return [];
	}
	// 枚举中断或超过目录上限时，普通和备用候选均不参与归属判断。
	for (const backup of backups) input.onBackup?.(backup);
	return selected;
}

const projection = z.object({
	operationId: operationId.optional(),
	taskId: z.string().optional(),
	sessionId: z.string().optional(),
	status: z.literal("COMPLETED").optional(),
	effectiveCompletionStatus: z.literal("COMPLETED").optional(),
	landingStatus: z.string().optional(),
	landing: z.string().optional(),
	handback: z.string().optional(),
	currentOneWayGoalCompleted: z.literal(false).optional(),
	taskTip: oid.nullish(),
	publicCandidate: oid.nullish(),
	landedTaskTip: oid.nullish(),
	candidate: oid.nullish(),
	tip: oid.nullish(),
	baseRef: z.string().optional(),
	completionRoute: z.string().optional(),
});
function matchProjection(obj: unknown, records: readonly HandbackCandidate[], at: number): Completion | null {
	const p = projection.safeParse(obj).data;
	if (!p || (!p.status && !p.effectiveCompletionStatus)) return null;
	const candidates = [p.taskTip, p.publicCandidate, p.landedTaskTip, p.tip, p.candidate].filter((v) => v != null);
	const lands = [p.landingStatus, p.landing, p.handback].filter((v) => v !== undefined);
	if (!candidates.length || !lands.length) return null;
	const matches = records.filter(
		({ result: r, completedAt }) =>
			at >= completedAt - 1000 &&
			at <= completedAt + 30000 &&
			(p.operationId === undefined || p.operationId === r.operationId) &&
			(p.taskId === undefined || p.taskId === r.taskId) &&
			(p.sessionId === undefined || p.sessionId === r.sessionId) &&
			(p.baseRef === undefined || p.baseRef === r.baseRef) &&
			(p.completionRoute === undefined || p.completionRoute === (r.completionRoute ?? "normal")) &&
			lands.every((v) => v === r.landingStatus) &&
			candidates.every((v) => v === r.taskTip),
	);
	const [match] = matches;
	return matches.length === 1 && match ? { ...completion.parse(match.result), projected: true } : null;
}

// 命令常把单个结果投影成键值表或一行字典。只接受一个连续块，不跨行拼接多个对象，
// 不执行输出中的表达式。即便所有字段齐全也仍要通过同任务、同原生会话的唯一原件核验。
function matchPrintedFields(text: string, records: readonly HandbackCandidate[], at: number) {
	const lines = stripVTControlCharacters(text).split("\n");
	const rows = new Map<string, string>();
	let style = "",
		ambiguous = false;
	const flush = () => {
		const match = !ambiguous && rows.size >= 3 ? matchProjection(Object.fromEntries(rows), records, at) : null;
		rows.clear();
		style = "";
		ambiguous = false;
		return match;
	};
	for (const raw of lines) {
		const line = raw.trim();
		const pair = /^\[\s*['"](\w+)['"],\s*['"]([-\w./]+)['"]\s*\],?$/u.exec(line);
		const field = pair ?? /^(\w+)\s+(?:"([^"\\]{1,512})"|'([^'\\]{1,512})'|([-\w./:]+))$/u.exec(line);
		const kind = pair ? "tuple" : "columns";
		const value = field?.[2] ?? field?.[3] ?? field?.[4];
		if (field?.[1] && value) {
			if (style && style !== kind) {
				const prior = flush();
				if (prior) return prior;
			}
			style = kind;
			// 日志前缀可以重复，重复的协议字段仅拒绝当前块。
			if (Object.hasOwn(projection.shape, field[1])) {
				if (rows.has(field[1])) ambiguous = true;
				rows.set(field[1], value);
			}
			continue;
		}
		const table = flush();
		if (table) return table;
		if (/^\{'[^{}]+\}$/u.test(line)) {
			const entries = [
				...line.matchAll(/(?:^\{|, )'(\w+)': ('[^'\\]*'|None|True|False|-?\d+(?:\.\d+)?)(?=, |\})/gu),
			];
			if (
				entries.length &&
				entries.map((x) => x[0]).join("") === line.slice(0, -1) &&
				new Set(entries.map((x) => x[1])).size === entries.length
			) {
				const obj = Object.fromEntries(
					entries.map(([, k, v]) => [
						k,
						v === "None" ? null : v === "False" ? false : v === "True" ? true : v?.slice(1, -1),
					]),
				);
				const result = matchProjection(obj, records, at);
				if (result) return result;
			}
		}
		const summary = /^COMPLETED\s+(REMOTE_INTEGRATED|LANDED_AND_VERIFIED)\s+[-\w./: ]{40,380}$/u.exec(line);
		if (summary) {
			const tips = new Set(line.match(/\b[0-9a-f]{40}\b/gu));
			if (tips.size === 1) {
				const result = matchProjection(
					{ status: "COMPLETED", landingStatus: summary[1], taskTip: [...tips][0] },
					records,
					at,
				);
				if (result) return result;
			}
		}
	}
	return flush();
}

export interface HandbackReceipt {
	result: Completion;
	at: number;
	managedDigest?: string;
}

// 工具结果须有同一回合的调用，所属执行通知另核验投递账本。允许保留关键字段的 stdout 截断前缀。
// 即使转录里有一个可信路径，也不能用它打开文件。
export function completionFromOutput(
	output: unknown,
	records: readonly HandbackCandidate[] = [],
	at = 0,
): Completion | null {
	const texts =
		typeof output === "string"
			? [output]
			: Array.isArray(output)
				? output.flatMap((item) =>
						item?.type === "input_text" && typeof item.text === "string" ? [item.text as string] : [],
					)
				: [];
	let remaining = 256 * 1024;
	const decode = (text: string, depth: number): Completion | null => {
		remaining -= text.length;
		if (remaining < 0 || depth > 2 || (!text.includes("operationId") && !records.length)) return null;
		let fallback: Completion | null = null;
		const canProject = records.length > 0 && /REMOTE_INTEGRATED|LANDED_AND_VERIFIED/u.test(text);
		if (canProject) {
			for (const line of text.split("\n")) {
				if (!/^\s*\[\s*0\s*,/u.test(line)) continue;
				let tuple: unknown;
				try {
					tuple = JSON.parse(line);
				} catch {
					continue;
				}
				if (Array.isArray(tuple) && tuple.length === 2 && tuple[0] === 0 && typeof tuple[1] === "string") {
					const nested = decode(tuple[1], depth + 1);
					if (nested && !nested.projected && !nested.truncated) return nested;
					fallback ??= nested;
					// 有些包装器只返回 stdout 末尾。仅取从首个完整字段到闭合处的单一对象，
					// 并额外要求原生身份及有效终态都可见，不允许拼接两段输出。
					const tail = tuple[1].trim();
					if (/^:\s*"[^"\\]*",/u.test(tail) && tail.endsWith("}")) {
						const fields = parseTranscriptJsonRecord(`{${tail.slice(tail.indexOf('",') + 2)}`);
						if (fields?.sessionId && fields.effectiveCompletionStatus === "COMPLETED") {
							const match = matchProjection(fields, records, at);
							if (match) fallback ??= { ...match, truncated: true };
						}
					}
				}
			}
		}
		let start = -1,
			level = 0,
			lastFieldEnd = -1,
			quoted = false,
			escaped = false;
		for (let i = 0; i < text.length; i++) {
			const c = text[i];
			// 前置诊断行可能有未闭合的花括号。只在独立新行的对象起始处重置。
			if (c === "{" && text[i - 1] === "\n") {
				level = 0;
				quoted = false;
				escaped = false;
			}
			if (!level) {
				if (c === "{") {
					start = i;
					lastFieldEnd = -1;
					level = 1;
				}
				continue;
			}
			if (escaped) {
				escaped = false;
				continue;
			}
			if (quoted && c === "\\") {
				escaped = true;
				continue;
			}
			if (c === '"') {
				quoted = !quoted;
				continue;
			}
			if (quoted) continue;
			if (level === 1 && c === ",") lastFieldEnd = i;
			if (c === "{") level++;
			if (c !== "}" || --level !== 0) continue;
			let obj: Record<string, unknown> | null;
			try {
				obj = readTranscriptRecord(JSON.parse(text.slice(start, i + 1)));
			} catch {
				continue;
			}
			const parsed = completion.safeParse(obj);
			if (parsed.success) return parsed.data;
			if (records.length) {
				const projected = matchProjection(obj, records, at);
				fallback ??= projected;
			}
			for (const nested of [obj?.output, obj?.stdout, obj?.out]) {
				if (typeof nested === "string") {
					const r = decode(nested.trim(), depth + 1);
					if (r && !r.projected && !r.truncated) return r;
					fallback ??= r;
				}
			}
		}
		// 只接收从对象开头连续保留且所有关键字段完整的截断摘要。后面仍须与原件逐项核对。
		// 不匹配任意片段、不拼接输出、不把缺少 effectiveCompletionStatus 的前缀当作终态。
		// CLI 的 Node 进程可能先打印告警。只允许从下一行完整的对象起始处取证，不跨对象拼接字段。
		const startsOnLine = start === 0 || text[start - 1] === "\n";
		if (level > 0 && startsOnLine && lastFieldEnd > start) {
			for (const end of [text.length, lastFieldEnd]) {
				const prefix = parseTranscriptJsonRecord(`${text.slice(start, end)}}`);
				const parsed = completion.safeParse(prefix).data ?? matchProjection(prefix, records, at);
				if (
					parsed?.effectiveCompletionStatus === "COMPLETED" &&
					parsed.status === "COMPLETED" &&
					(parsed.landingStatus === "REMOTE_INTEGRATED" || parsed.landingStatus === "LANDED_AND_VERIFIED")
				)
					return { ...parsed, truncated: true };
			}
		}
		return fallback ?? (canProject ? matchPrintedFields(text, records, at) : null);
	};
	let best: Completion | null = null;
	for (const text of texts) {
		const receipt = decode(text, 0);
		if (receipt && !receipt.projected && !receipt.truncated) return receipt;
		best ??= receipt;
	}
	return best;
}

export async function confirmHandback(input: {
	taskId: string;
	nativeSessionId: string;
	workspacePath: string;
	since: number;
	receipt: HandbackReceipt;
	owner?: { workspaceId: string; taskCreatedAt: number; sessionId: string; incarnation: string };
}): Promise<ReflectionSource["handback"]> {
	const {
		receipt: { result, at },
		taskId,
		nativeSessionId,
		workspacePath,
		since,
	} = input;
	if (result.sessionId !== nativeSessionId || result.taskId !== taskId || !Number.isFinite(at) || at < since)
		return null;
	try {
		const owner = input.owner;
		if (input.receipt.managedDigest) {
			if (!owner) return null;
			const expectedRoot = await realpath(workspacePath);
			const metadata = await stat(expectedRoot);
			const matches = (await readTaskCommandExecutions(owner.workspaceId)).filter((r) => {
				const delivery = r.resultDelivery;
				return (
					r.workspaceId === owner.workspaceId &&
					r.taskId === taskId &&
					r.taskIncarnationCreatedAtEpochMs === owner.taskCreatedAt &&
					r.worktreeIdentity.realPath === expectedRoot &&
					r.worktreeIdentity.inode === metadata.ino &&
					r.worktreeIdentity.device === metadata.dev &&
					r.worktreeIdentity.createdAtEpochMs === metadata.birthtimeMs &&
					r.originatingConversationSessionId === owner.sessionId &&
					r.originatingNativeSessionId === nativeSessionId &&
					(!r.requiresOriginatingSessionBinding ||
						r.originatingRuntimeSessionIncarnationId === owner.incarnation) &&
					r.revokedAtEpochMs === null &&
					r.businessDisposition === "agent_review_ready" &&
					delivery?.state === "native_accepted" &&
					delivery.textSha256 === digest(delivery.text) &&
					digest(delivery.text.trim()) === input.receipt.managedDigest
				);
			});
			const [record] = matches;
			if (matches.length !== 1 || !record) return null;
			const revoked = record.specification.producerExecutionRevocationFile;
			if (artifactExists(record.revocationFile) || (revoked && artifactExists(revoked))) return null;
		}
		const git = await resolveWorktreeGitDir(workspacePath);
		if (!git) return null;
		const root = join(await realpath(git), "base-branch-sync", "durable-operations", result.operationId);
		const current = original.parse(readArtifact(join(root, "operation-state.json")));
		if (
			current.sessionId !== nativeSessionId ||
			current.taskId !== taskId ||
			current.operationId !== result.operationId ||
			current.worktree !== (await realpath(workspacePath)) ||
			current.taskTip !== result.taskTip ||
			current.landingStatus !== result.landingStatus ||
			(current.completionRoute ?? "normal") !== (result.completionRoute ?? "normal") ||
			current.mode === "public-absorb" ||
			current.mode === "one-way" ||
			(current.landingStatus === "LANDED_AND_VERIFIED" && current.landedTaskTip !== result.taskTip)
		)
			return null;
		if (current.completionRoute === "independent-backup") {
			const completedAt = await backupCompletionTime(root, current);
			if (completedAt === null || completedAt < since || completedAt > at + 1000) return null;
		} else {
			const completed = Date.parse(current.completedAtUtc ?? "");
			if (
				!Number.isFinite(completed) ||
				completed < since ||
				completed > at + 1000 ||
				((result.truncated || result.projected) && at - completed > 30_000)
			)
				return null;
			if (
				current.landingStatus === "REMOTE_INTEGRATED" &&
				(current.mode !== "public-handback" || current.publicCandidate !== result.taskTip)
			)
				return null;
		}
		return {
			operationId: result.operationId,
			base: current.baseRef,
			candidate: result.taskTip,
			...(result.projected ? { projected: true as const } : {}),
		};
	} catch {
		return null;
	}
}
