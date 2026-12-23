import { createHash } from "node:crypto";
import { createReadStream, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { artifactExists, hash, oid, readArtifact, sha } from "./handback-operation";

function stamp(path: string) {
	const stat = statSync(path, { bigint: true });
	if (!stat.isFile() || realpathSync(path) !== path) throw new Error("验证原件必须是本机原文件");
	return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join("/");
}

const command = z.object({
	status: z.string(),
	argv: z.array(z.string()).optional(),
	mutationReservationPath: z.string().optional(),
	mutationReservationSnapshot: z.unknown().optional(),
	stage: z.string(),
	validationBinding: z
		.object({ context: z.string(), treeOid: oid, taskId: z.string(), worktree: z.string() })
		.optional(),
	returncode: z.number().nullable().optional(),
	completionObservation: z
		.object({
			notStarted: z.string().optional(),
			failed: z.array(z.string()).optional(),
			reportedFailure: z.boolean().optional(),
			inventoryUnknown: z.boolean().optional(),
			interrupted: z.object({ signal: z.string(), exitCode: z.number() }).optional(),
		})
		.optional(),
});
function interrupted(value: z.infer<typeof command>) {
	const facts = value.completionObservation;
	const code = value.returncode;
	if (facts?.reportedFailure || facts?.failed?.length || facts?.inventoryUnknown) return false;
	return (
		(code === 2 && facts?.notStarted === "candidate_changed_before_start") ||
		(code != null && [1, 2, 126, 127].includes(code) && facts?.notStarted === "tool_unavailable") ||
		((code === 130 || code === 143) &&
			facts?.interrupted?.exitCode === code &&
			facts.interrupted.signal === (code === 130 ? "SIGINT" : "SIGTERM"))
	);
}
const owner = z.object({
	interruptedValidations: z.record(z.string(), sha).default({}),
	unknownValidations: z.record(z.string(), z.object({ sha256: sha, reservationSha256: sha })).default({}),
	taskId: z.string(),
	worktree: z.string(),
	validationRecords: z.array(z.object({ path: z.string(), sha256: sha })).default([]),
	failureAssessments: z
		.array(
			z.object({
				tree: oid,
				retryCollection: z.boolean().optional(),
				decisionSha256: sha.optional(),
				supersededPackageDecisionSha256: sha.optional(),
				digest: sha.optional(),
				originalExitCode: z.number().optional(),
			}),
		)
		.default([]),
});

export interface WorkDispositions {
	digests: ReadonlySet<string>;
	candidateTree?: string;
	observe?: (key: string, original?: z.infer<typeof command>) => void;
}

// 执行器在退出码落盘后才写回执。确认窗口内也要能看到尚未登记的同一任务非零。
// 同步命令本身会追加日志，不绑定其不断增长的 stdout。
export function prepareWorkHistory(
	operations: string,
	root: string,
	taskId: string,
	trees: Set<string>,
	failureReference?: string,
	disposed?: WorkDispositions,
) {
	const current = () => {
		const relevant: string[] = [];
		for (const item of readdirSync(operations, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name),
		)) {
			if (!item.isDirectory()) continue;
			const op = item.name;
			const directory = join(operations, op);
			const state = join(directory, "operation-state.json");
			if (!artifactExists(state)) continue;
			const data = owner.parse(readArtifact(state, undefined, 16 * 1024 * 1024));
			if (data.taskId !== taskId || data.worktree !== root) continue;
			for (const attempt of data.failureAssessments) {
				if (!trees.has(attempt.tree) || attempt.retryCollection) continue;
				const key = attempt.decisionSha256;
				if (!key) throw new Error("存在未处置的交回采证或后发失败");
				const previous = attempt.supersededPackageDecisionSha256;
				if (previous) {
					const original = join(directory, "handback", `${previous}.decision`);
					if (artifactExists(`${original}.revoked`)) throw new Error("换包前的处置已撤销");
					z.object({ digest: sha })
						.refine((d) => d.digest === attempt.digest)
						.parse(readArtifact(`${original}.json`, previous));
					relevant.push(previous);
				}
				if (attempt.originalExitCode !== 0) {
					const latest = data.failureAssessments.at(-1);
					const paired =
						!!failureReference &&
						failureReference.startsWith(`${op}/`) &&
						!!latest?.decisionSha256 &&
						failureReference.endsWith(`/${latest.decisionSha256}`) &&
						latest.tree === disposed?.candidateTree;
					if (!(paired && (latest === attempt || attempt.tree !== latest.tree)) && !disposed?.digests.has(key))
						throw new Error("存在未处置的交回采证或后发失败");
					const file = join(directory, "handback", `${key}.decision`);
					if (artifactExists(`${file}.revoked`)) throw new Error("原处置已撤销");
					z.object({ digest: sha, originalExitCode: z.number() })
						.refine((d) => d.digest === attempt.digest && d.originalExitCode === attempt.originalExitCode)
						.parse(readArtifact(`${file}.json`, key));
					disposed?.observe?.(key);
				}
				relevant.push(key);
			}
			const accepted = new Map<string, string>();
			for (const entry of data.validationRecords) {
				const record = z
					.object({
						context: z.string(),
						treeOid: oid,
						exitCode: z.number(),
						status: z.string(),
						sourceCommandRecordPath: z.string().optional(),
						sourceCommandRecordSha256: sha.optional(),
					})
					.parse(readArtifact(entry.path, entry.sha256));
				if (record.context !== "task-tree" || !trees.has(record.treeOid)) continue;
				if (
					record.status === "interrupted" &&
					record.sourceCommandRecordPath &&
					record.sourceCommandRecordSha256 &&
					interrupted(
						command.parse(readArtifact(record.sourceCommandRecordPath, record.sourceCommandRecordSha256)),
					)
				)
					continue;
				if (record.exitCode !== 0) {
					const key = record.sourceCommandRecordSha256;
					const path = record.sourceCommandRecordPath;
					if (!key || !path || !disposed?.digests.has(key)) throw new Error("本任务已有非零验证结果，须先处置");
					const original = command.parse(readArtifact(path, key));
					if (original.returncode !== record.exitCode || original.status !== "COMPLETED")
						throw new Error("失败原件不符");
					accepted.set(path, key);
				}
				relevant.push(entry.sha256);
			}
			const commands = join(directory, "commands");
			if (!artifactExists(commands) && !accepted.size) continue;
			for (const id of readdirSync(commands).sort()) {
				const path = join(commands, id, "command.json");
				if (!artifactExists(path)) continue;
				const value = command.parse(readArtifact(path));
				const bound = value.validationBinding;
				if (
					value.stage !== "validation" ||
					bound?.context !== "task-tree" ||
					!trees.has(bound.treeOid) ||
					["SUPERSEDED_BY_BASE_DRIFT", "ABORTING_FOR_BASE_DRIFT"].includes(value.status)
				)
					continue;
				if (value.status === "COMPLETED" && interrupted(value)) continue;
				const key = accepted.get(path);
				if (key && hash(readFileSync(path)) === key && bound.taskId === taskId && bound.worktree === root) {
					disposed?.observe?.(key, value);
					relevant.push(key);
					accepted.delete(path);
					continue;
				}
				const unknown = data.unknownValidations[id];
				if (
					unknown &&
					value.returncode == null &&
					disposed?.digests.has(unknown.sha256) &&
					["INTENT_PERSISTED", "RESULT_UNKNOWN", "LEADER_EXITED", "PROCESS_GROUP_VERIFICATION_PENDING"].includes(
						value.status,
					) &&
					bound.taskId === taskId &&
					bound.worktree === root
				) {
					readArtifact(path, unknown.sha256);
					const proof = join(directory, "handback", `${unknown.reservationSha256}.reservation`);
					if (artifactExists(`${proof}.revoked`)) throw new Error("预留证据已撤销");
					z.object({
						operation: z.literal("durable-base-branch-sync:validation"),
						worktree: z.literal(root),
					}).parse(readArtifact(`${proof}.json`, unknown.reservationSha256));
					disposed.observe?.(unknown.sha256, value);
					relevant.push(unknown.sha256, unknown.reservationSha256);
					continue;
				}
				if (
					((value.status === "INTENT_PERSISTED" &&
						!value.mutationReservationPath &&
						!value.mutationReservationSnapshot &&
						value.returncode == null) ||
						(["LEADER_EXITED", "PROCESS_GROUP_VERIFICATION_PENDING"].includes(value.status) &&
							value.returncode === 0)) &&
					data.interruptedValidations[id] &&
					bound.taskId === taskId &&
					bound.worktree === root
				) {
					readArtifact(path, data.interruptedValidations[id]);
					relevant.push(id, stamp(path));
					continue;
				}
				if (
					bound.taskId !== taskId ||
					bound.worktree !== root ||
					value.status !== "COMPLETED" ||
					value.returncode !== 0
				)
					throw new Error("发现未完成或非零的验证命令，须核实原件");
				relevant.push(id, stamp(path));
			}
			if (accepted.size) throw new Error("复验引用的失败命令原件缺失");
		}
		return relevant.join("\n");
	};
	const before = current();
	return () => {
		if (current() !== before) throw new Error("等待确认期间任务验证历史已变化");
	};
}

// 锁外校验长日志，锁内只检查文件身份与变更时间。其他操作有新失败另由历史复读检查。
export async function prepareWorkLogs(
	operations: string,
	proofs: { operationId: string; records: { commandId: string; sha256: string }[] }[],
) {
	const stamps = new Map<string, string>();
	for (const proof of proofs)
		for (const entry of proof.records) {
			const dir = join(operations, proof.operationId, "commands", entry.commandId);
			const record = z
				.object({ sourceCommandRecordSha256: sha, stdoutSha256: sha, stderrSha256: sha })
				.parse(readArtifact(join(dir, "current-tree-validation.json"), entry.sha256));
			const original = z
				.object({
					completionObservation: z.object({ contentStable: z.literal(true) }),
					stdoutPath: z.literal(join(dir, "stdout")),
					stderrPath: z.literal(join(dir, "stderr")),
					stdoutSha256: z.literal(record.stdoutSha256),
					stderrSha256: z.literal(record.stderrSha256),
				})
				.parse(readArtifact(join(dir, "command.json"), record.sourceCommandRecordSha256));
			for (const [path, expected] of [
				[original.stdoutPath, record.stdoutSha256],
				[original.stderrPath, record.stderrSha256],
			]) {
				const before = stamp(path);
				const hash = createHash("sha256");
				for await (const bytes of createReadStream(path)) hash.update(bytes);
				if (stamp(path) !== before || hash.digest("hex") !== expected) throw new Error("验证日志与原始命令不符");
				stamps.set(path, before);
			}
		}
	return () => {
		for (const [path, before] of stamps) if (stamp(path) !== before) throw new Error("等待确认期间验证日志已变化");
	};
}
