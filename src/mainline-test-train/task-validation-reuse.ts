// 执行器负责核验命令、日志、内容、进程组和跨操作失败历史。项目端独立核对候选、
// 原件归属、任务差异和环境。这里只裁决是否还需前置全量，不签发任何通过或发布证明。
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { globMatchesRelativePath } from "../../test/affected-integration-test-mapping";
import { publicMainRef } from "../cross-device-sync/public-first";
import { computeValidationRuntimeEnvironment } from "../validation-cache/shared-validation-receipt-store";
import { runReadOnlyGit } from "../validation-cache/validation-cache-io";

export const TASK_VALIDATION_CAPABILITY = "task_validation_reuse_v1";
// 这些输入只影响历史全量的可比性，不决定首次验证强度。
const validationInputs = [
	"biome.json",
	"grit/**",
	"scripts/run-affected-checks.ts",
	"scripts/run-incremental-full-check.ts",
	"scripts/run-resource-gated-command.ts",
	"scripts/run-sync-tier1-with-contract-guards.ts",
	"scripts/plan-base-branch-sync-validation.ts",
	"test/git-repository-mutation-safety/**",
	"test/vitest-setup*.ts",
	"test/affected-integration-test-mapping.ts",
	"test/runtime-integration-serial-files.ts",
	"test/utilities/host-test-resource-concurrency-gate.ts",
	"test/mainline-test-train-policy.json",
	"web-ui/vite.config.ts",
	"package.json",
	"package-lock.json",
	"vitest.*",
	"tsconfig*.json",
	"web-ui/package.json",
	"web-ui/package-lock.json",
	"web-ui/vitest.*",
	"web-ui/tsconfig*.json",
];
const operationId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u);
const oid = z.string().regex(/^[0-9a-f]{40}$/u);
const sha = z.string().regex(/^[0-9a-f]{64}$/u);
const snapshot = z.strictObject({ base: oid, candidate: oid, tree: oid });
const priorFull = z.strictObject({
	operationId,
	planSha256: sha,
	records: z
		.array(z.strictObject({ commandId: z.string().regex(/^[0-9a-f]{32}$/u), sha256: sha }))
		.min(1)
		.max(3),
});
const testPath = z
	.string()
	.regex(/^(?:test|web-ui\/src)\/(?:[\w.-]+\/)*[\w.-]+\.test\.tsx?$/u)
	.refine((path) => !path.split("/").some((part) => part === "." || part === ".."));
const contextSchema = snapshot.extend({
	schemaVersion: z.literal(1),
	capability: z.literal(TASK_VALIDATION_CAPABILITY),
	taskId: z.string().min(1),
	operationId,
	history: z.enum(["clear", "failed", "interrupted", "unknown", "revoked"]),
	review: z.strictObject({ candidate: oid, reason: z.string().trim().min(1).max(500) }).optional(),
	priorFull: priorFull.optional(),
	// 仅接收执行器已核验的本轮语义复核，禁止将用户要求或当前风险从旧证据推断出来。
	integration: z.strictObject({ reviewedTree: oid, tests: z.array(testPath).max(100) }).optional(),
});
type Snapshot = z.infer<typeof snapshot>;
type PriorFull = z.infer<typeof priorFull>;

export interface TaskValidationAssessment {
	context: string;
	snapshot: Snapshot;
	environmentSha256: string;
	policySha256: string;
	review?: { candidate: string; reason: string };
	priorFull?: PriorFull;
	outcome: "initial" | "revalidate" | "reuse";
	reason: string;
	supplementalTests: string[];
	priorCoverage?: string[];
	testedSnapshot?: Snapshot;
}

function hash(bytes: Buffer | string) {
	return createHash("sha256").update(bytes).digest("hex");
}

function readArtifact(path: string, originalDigest?: string): unknown {
	if (realpathSync(path) !== path || !statSync(path).isFile() || statSync(path).size > 1024 * 1024)
		throw new Error("交回原件位置或大小异常");
	const bytes = readFileSync(path);
	if (originalDigest && hash(bytes) !== originalDigest) throw new Error("交回原件摘要不符");
	return JSON.parse(bytes.toString("utf8"));
}

function git(root: string, ...args: string[]) {
	return runReadOnlyGit(root, ["--no-replace-objects", ...args]).trimEnd();
}

function assertActive(file: string, digest: string) {
	if (readArtifact(join(dirname(file), "current.json")) !== digest || existsSync(`${file}.revoked`))
		throw new Error("交回上下文已撤销或过期，须先处置");
}

// 同文件不同段会改变两端 blob。只对同模式普通文件重放 Git 内置的文本三方合并，
// --stdout 不写对象或工作树，也不运行仓库里的自定义合并驱动。无此能力或冲突时重判。
function sameTaskDelta(root: string, old: Snapshot, now: Snapshot) {
	const delta = (pair: Snapshot) =>
		git(
			root,
			"diff",
			"--raw",
			"-z",
			"--no-renames",
			"--no-abbrev",
			"--ignore-submodules=none",
			pair.base,
			pair.candidate,
		);
	const before = delta(old);
	const after = delta(now);
	if (!before || before.includes("\uFFFD") || after.includes("\uFFFD")) return false;
	if (before === after) return true;
	const previous = before.split("\0");
	const current = after.split("\0");
	if (previous.length !== current.length) return false;
	const modified = /^:(100644|100755) \1 ([0-9a-f]{40}) ([0-9a-f]{40}) M$/u;
	for (let index = 0; index + 1 < previous.length; index += 2) {
		if (previous[index + 1] !== current[index + 1]) return false;
		if (previous[index] === current[index]) continue;
		const original = modified.exec(previous[index]);
		const merged = modified.exec(current[index]);
		if (!original || !merged || original[1] !== merged[1] || original[2] === merged[2]) return false;
		try {
			const expected = runReadOnlyGit(root, [
				"--no-replace-objects",
				"merge-file",
				"--stdout",
				"--object-id",
				merged[2],
				original[2],
				original[3],
			]);
			if (
				expected.includes("\uFFFD") ||
				expected !== runReadOnlyGit(root, ["--no-replace-objects", "cat-file", "blob", merged[3]])
			)
				return false;
		} catch {
			return false;
		}
	}
	return true;
}

// Public-first 只吸收的每一跳均为 [新的主线, 上一候选]。同时核对实际路径、模式、
// 新旧 blob，不能仅凭 patch-id、合并提交说明或没有文本冲突推定任务版本未变。
function taskDeltaChanged(root: string, old: Snapshot, now: Snapshot) {
	if (old.base === now.base) return old.candidate !== now.candidate || old.tree !== now.tree;
	if (git(root, "rev-parse", `${old.candidate}^{tree}`) !== old.tree) return true;
	const ancestor = (a: string, b: string) => git(root, "merge-base", a, b) === a;
	if (!ancestor(old.base, old.candidate) || !ancestor(old.base, now.base)) return true;
	const chain = git(root, "rev-list", "--topo-order", "--parents", now.candidate, `^${now.base}`, `^${old.candidate}`);
	let expected = now.candidate;
	let base = now.base;
	for (const row of chain.split("\n")) {
		const [head, first, second, extra] = row.split(" ");
		if (head !== expected || !first || !second || extra || !ancestor(first, base)) return true;
		if (head === now.candidate && first !== now.base) return true;
		expected = second;
		base = first;
	}
	if (expected !== old.candidate || !ancestor(old.base, base)) return true;
	return !sameTaskDelta(root, old, now);
}

const fullPlan = z.object({
	schemaVersion: z.literal(2),
	requiredExecutorCapabilities: z.tuple([z.literal(TASK_VALIDATION_CAPABILITY)]),
	validationScope: z.literal("full"),
	taskValidation: z.object({ snapshot, environmentSha256: sha, policySha256: sha }),
	candidateBinding: z.object({
		baseRef: z.literal("main"),
		fixedBaseCommitSha: oid,
		candidateHeadSha: oid,
		candidateTreeOid: oid,
		policySha256: sha,
		worktreeDirty: z.literal(false),
		dirtyPaths: z.tuple([]),
	}),
	commands: z.array(z.object({ argv: z.array(z.string()), coverage: z.array(z.string()) })),
});
const recordSchema = z.object({
	kind: z.literal("base-branch-sync-current-tree-validation"),
	schemaVersion: z.literal(1),
	taskId: z.string(),
	sessionId: z.string(),
	worktree: z.string(),
	context: z.literal("task-tree"),
	treeOid: oid,
	contentManifestSha256: sha,
	status: z.literal("passed"),
	exitCode: z.literal(0),
	argv: z.array(z.string()),
	coverage: z.array(z.string()),
	sourceCommandRecordPath: z.string(),
	sourceCommandRecordSha256: sha,
});
function checkFullRecords(dir: string, sessionId: string, taskId: string, root: string, prior: PriorFull) {
	if (existsSync(join(dir, "handback", `${prior.planSha256}.plan.revoked`))) throw new Error("历史全量资格已撤销");
	const original = fullPlan.parse(
		readArtifact(join(dir, "handback", `${prior.planSha256}.plan.json`), prior.planSha256),
	);
	const { candidateBinding: binding, taskValidation: tested } = original;
	if (
		binding.fixedBaseCommitSha !== tested.snapshot.base ||
		binding.candidateHeadSha !== tested.snapshot.candidate ||
		binding.candidateTreeOid !== tested.snapshot.tree ||
		binding.policySha256 !== tested.policySha256 ||
		original.commands.length !== prior.records.length
	)
		throw new Error("原计划绑定不一致或回执不齐");
	const coverage = new Set<string>();
	const manifests = new Set<string>();
	for (const [index, entry] of prior.records.entries()) {
		const commands = join(dir, "commands", entry.commandId);
		const record = recordSchema.parse(readArtifact(join(commands, "current-tree-validation.json"), entry.sha256));
		const path = join(commands, "command.json");
		if (
			record.taskId !== taskId ||
			record.sessionId !== sessionId ||
			record.treeOid !== binding.candidateTreeOid ||
			record.worktree !== root ||
			record.sourceCommandRecordPath !== path
		)
			throw new Error("历史全量回执与原操作不匹配");
		const command = z
			.object({
				stage: z.literal("validation"),
				status: z.literal("COMPLETED"),
				returncode: z.literal(0),
				argv: z.array(z.string()),
			})
			.parse(readArtifact(path, record.sourceCommandRecordSha256));
		const planned = original.commands[index];
		if (
			JSON.stringify(command.argv) !== JSON.stringify(record.argv) ||
			command.argv[1] !== "run" ||
			JSON.stringify(planned.argv) !== JSON.stringify(record.argv) ||
			JSON.stringify([...planned.coverage].sort()) !== JSON.stringify([...record.coverage].sort())
		)
			throw new Error("历史验证命令与原件不符");
		const script = command.argv[2];
		const incremental = script === "check:full:incremental";
		const full = incremental || script === "check:full";
		if (
			incremental
				? command.argv[3] !== "--" ||
					command.argv[4] !== "--ledger" ||
					!command.argv[5] ||
					command.argv[5].startsWith("-") ||
					!(command.argv.length === 6 || (command.argv.length === 7 && command.argv[6] === "--skip-web"))
				: command.argv.length !== 3
		)
			throw new Error("历史全量命令含未识别参数");
		const required = full
			? ["lint", "typecheck", incremental ? "root-full-tests-incremental" : "root-full-tests"]
			: [];
		if (incremental)
			required.push("web:typecheck", ...(command.argv.includes("--skip-web") ? [] : ["web:test:full"]));
		if (script === "web:typecheck" || script === "web:test:full") required.push(script);
		if (
			!required.length ||
			required.length !== record.coverage.length ||
			required.some((name) => !record.coverage.includes(name))
		)
			throw new Error("历史验证未证明对应范围");
		for (const name of required) coverage.add(name);
		manifests.add(record.contentManifestSha256);
	}
	if (manifests.size !== 1 || (!coverage.has("root-full-tests") && !coverage.has("root-full-tests-incremental")))
		throw new Error("没有同一内容的完整根验证");
	return { coverage, tested };
}

function verifyOperation(dir: string, id: string, taskId: string, root: string, ref: string) {
	const state = z
		.object({
			operationId: z.literal(id),
			taskId: z.literal(taskId),
			sessionId: z.string().min(1),
			worktree: z.literal(root),
			baseRef: z.literal("main"),
			publicIntent: z.literal("AUTO_ROUTE_FROM_TOPOLOGY"),
			publicProtocol: z.literal(`v1:${ref.split("/")[2]}`),
		})
		.parse(readArtifact(join(dir, id, "operation-state.json")));
	return state.sessionId;
}

export async function assessTaskValidation(
	root: string,
	taskId: string,
	context: string,
): Promise<TaskValidationAssessment> {
	const [op, digest] = z.tuple([operationId, sha]).parse(context.split("/"));
	const dir = join(git(root, "rev-parse", "--absolute-git-dir"), "base-branch-sync", "durable-operations");
	const file = join(dir, op, "handback", digest);
	const input = contextSchema.parse(readArtifact(`${file}.json`, digest));
	const ref = await publicMainRef(root);
	if (!ref || !taskId || input.operationId !== op || input.taskId !== taskId)
		throw new Error("需要同一绑定任务的 Public-first 操作");
	verifyOperation(dir, op, taskId, root, ref);
	assertActive(file, digest);
	if (input.history !== "clear") throw new Error("历史失败、中断、撤销或缺证须先处置");
	const now = { base: input.base, candidate: input.candidate, tree: input.tree };
	if (
		git(root, "rev-parse", ref, "HEAD", "HEAD^{tree}") !== [now.base, now.candidate, now.tree].join("\n") ||
		git(root, "merge-base", now.base, now.candidate) !== now.base ||
		git(root, "status", "--porcelain", "-uall")
	)
		throw new Error("交回上下文与当前基线或洁净候选不符");
	const policySha256 = hash(readFileSync(join(root, "test/mainline-test-train-policy.json")));
	const environment = computeValidationRuntimeEnvironment(root, { dependencyScope: "web" });
	const environmentSha256 = environment.environmentKeySha256;
	if (input.integration && input.integration.reviewedTree !== now.tree) throw new Error("本轮整合语义复核不匹配");
	const tests = [...new Set(input.integration?.tests)].sort();
	for (const test of tests) {
		const path = join(root, test);
		if (realpathSync(path) !== path || !statSync(path).isFile()) throw new Error("补验目标不可用");
	}
	const common = {
		context,
		snapshot: now,
		environmentSha256,
		policySha256,
		review: input.review,
		priorFull: input.priorFull,
	};
	const result = (outcome: TaskValidationAssessment["outcome"], reason: string): TaskValidationAssessment => ({
		...common,
		outcome,
		reason,
		supplementalTests: tests,
	});
	const old = input.priorFull;
	if (!old) return result("initial", "no_prior_full");
	const { coverage, tested } = checkFullRecords(
		join(dir, old.operationId),
		verifyOperation(dir, old.operationId, taskId, root, ref),
		taskId,
		root,
		old,
	);
	if (
		!environment.rootLockfileSha256 ||
		!environment.installedRootDependencyMetadataSha256 ||
		!environment.webLockfileSha256 ||
		!environment.installedWebDependencyMetadataSha256 ||
		tested.environmentSha256 !== environmentSha256 ||
		tested.policySha256 !== policySha256
	)
		return result("revalidate", "environment_or_policy_changed");
	if (taskDeltaChanged(root, tested.snapshot, now)) return result("revalidate", "task_or_merge_changed");
	const changed = git(root, "diff", "--name-only", "-z", "--no-renames", tested.snapshot.base, now.base).split("\0");
	if (changed.some((path) => validationInputs.some((pattern) => globMatchesRelativePath(pattern, path))))
		return result("revalidate", "validation_inputs_changed");
	if (tested.snapshot.base !== now.base && input.integration?.reviewedTree !== now.tree)
		throw new Error("缺少本轮整合语义复核，先补证再规划");
	return {
		...result("reuse", "verified_task_delta"),
		testedSnapshot: tested.snapshot,
		priorCoverage: [...coverage].sort(),
	};
}

// 解析 Git 父链放在锁外，确认后锁内只复核同一区间、快照和本机原件。此门只能拒绝，
// 完成当前计划、授权、敏感信息检查和远端 CAS 仍各自独立。
export async function prepareTaskValidationRecheck(root: string, taskId: string, reference: string) {
	const [op, digest, expected] = z.tuple([operationId, sha, sha]).parse(reference.split("/"));
	const assessment = await assessTaskValidation(root, taskId, `${op}/${digest}`);
	if (hash(JSON.stringify(assessment)) !== expected) throw new Error("交回资格已变化，须重新规划");
	const dir = join(git(root, "rev-parse", "--absolute-git-dir"), "base-branch-sync", "durable-operations");
	const file = join(dir, op, "handback", digest);
	const old = assessment.priorFull;
	const ref = await publicMainRef(root);
	if (!ref) throw new Error("项目协议已变化");
	const session = verifyOperation(dir, op, taskId, root, ref);
	return (base: string, candidate: string) => {
		if (
			verifyOperation(dir, op, taskId, root, ref) !== session ||
			assessment.snapshot.base !== base ||
			assessment.snapshot.candidate !== candidate ||
			hash(readFileSync(join(root, "test/mainline-test-train-policy.json"))) !== assessment.policySha256 ||
			computeValidationRuntimeEnvironment(root, { dependencyScope: "web" }).environmentKeySha256 !==
				assessment.environmentSha256
		)
			throw new Error("交回区间、环境或策略已变化");
		if (old) {
			const priorDir = join(dir, old.operationId);
			const sessionId = verifyOperation(dir, old.operationId, taskId, root, ref);
			checkFullRecords(priorDir, sessionId, taskId, root, old);
		}
		readArtifact(`${file}.json`, digest);
		assertActive(file, digest);
	};
}
