import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { hash, oid, operationId, sha, snapshot } from "../../src/mainline-test-train/handback-operation";

const path = z.string().min(1);
const reference = z
	.strictObject({
		path,
		originalPath: path.refine(isAbsolute).optional(),
		validity: z.enum(["active", "expired", "withdrawn"]).default("active"),
		sha256: sha.optional(),
	})
	.refine((ref) => !ref.originalPath || !!ref.sha256);
type Reference = z.infer<typeof reference>;
const attempt = z.strictObject({
	id: operationId,
	command: reference.optional(),
	validation: reference.optional(),
	facts: reference.optional(),
	receipt: reference.optional(),
});
const operation = z.strictObject({
	// 同一 origin 由清单提供方保证属于同一实例、工作区和任务代次。
	origin: operationId,
	taskId: operationId,
	operationId,
	role: z.enum(["handback", "absorb"]),
	complete: z.boolean(),
	abandonedBeforeValidation: z.boolean().optional(),
	imports: z.array(reference).optional(),
	state: reference.optional(),
	plan: reference.optional(),
	workSummary: reference.optional(),
	attempts: z.array(attempt),
});
const manifest = z.strictObject({
	version: z.literal(1),
	batch: operationId,
	asOf: z.iso.datetime({ offset: true }),
	selection: z.enum(["census", "examples"]),
	operations: z.array(z.unknown()),
});
export type Operation = z.infer<typeof operation>;
export type Attempt = z.infer<typeof attempt>;

// 批次头格式错误必须停下。单条缺身份或格式错误只影响该项，不能顺带抹去有效的对照。
function inventory(data: unknown, base: string) {
	const { operations, ...header } = manifest.parse(data);
	const accepted: Operation[] = [];
	const rejected = new Set<string>();
	const locations: { index: string; key: string; fields?: string[] }[] = [];
	const revoked = new Map<string, Problem>();
	const envelope = operation.extend({ attempts: z.array(z.unknown()) });
	// 缺身份的条目也能撤证。这里只检查已知槽位，不会打开任何文件。
	function observe(value: unknown, index: string) {
		if (!value || typeof value !== "object") return;
		const ref = value as Record<string, unknown>;
		const file = typeof ref.path === "string" ? resolve(base, ref.path) : undefined;
		if (file) locations.push({ index, key: hash(file) });
		if (ref.validity !== "expired" && ref.validity !== "withdrawn") return;
		for (const key of [file, ref.sha256, ref.originalPath]) {
			if (typeof key === "string" && revoked.get(key) !== "withdrawn") revoked.set(key, ref.validity);
		}
	}
	function reject(value: unknown, index: string, error: z.ZodError) {
		const key = hash(JSON.stringify(value));
		rejected.add(key);
		locations.push({ index, key, fields: fields(error) });
	}
	for (const [i, item] of operations.entries()) {
		const index = `operations[${i}]`;
		if (item && typeof item === "object") {
			const raw = item as Record<string, unknown>;
			observe(raw.state, `${index}.state`);
			observe(raw.plan, `${index}.plan`);
			observe(raw.workSummary, `${index}.workSummary`);
			if (Array.isArray(raw.imports))
				for (const [k, ref] of raw.imports.entries()) observe(ref, `${index}.imports[${k}]`);
			if (Array.isArray(raw.attempts))
				for (const [j, row] of raw.attempts.entries()) {
					for (const name of ["command", "validation", "facts", "receipt"])
						observe(row?.[name], `${index}.attempts[${j}].${name}`);
				}
		}
		const parsed = envelope.safeParse(item);
		if (!parsed.success) {
			reject(item, index, parsed.error);
			continue;
		}
		const { attempts, ...entry } = parsed.data;
		const rows: Attempt[] = [];
		for (const [j, row] of attempts.entries()) {
			const checked = attempt.safeParse(row);
			if (checked.success) rows.push(checked.data);
			else {
				reject(row, `${index}.attempts[${j}]`, checked.error);
				entry.complete = false;
			}
		}
		const op = { ...entry, attempts: rows };
		for (const ref of [
			op.state,
			op.plan,
			op.workSummary,
			...(op.imports ?? []),
			...rows.flatMap((r) => [r.command, r.validation, r.facts, r.receipt]),
		]) {
			if (ref) ref.path = resolve(base, ref.path);
		}
		accepted.push(op);
	}
	return { batch: { ...header, operations: accepted, rejected: [...rejected].sort() }, locations, revoked };
}

function fields(error: z.ZodError) {
	return [...new Set(error.issues.map((issue) => issue.path.join(".") || "schema"))].sort();
}

// 只解析要对照的原生字段。不得打开原件中的路径、运行 argv 或调用资格评估器。
const owner = z.object({ taskId: operationId, sessionId: path, worktree: path, gitCommonDirectory: path });
export const stateSchema = owner.extend({
	schemaVersion: z.literal(1),
	operationId,
	mode: z.enum(["public-handback", "public-absorb"]).optional(),
	publicIntent: z.enum(["AUTO_ROUTE_FROM_TOPOLOGY", "SYNC_LOCAL_BASE_INTO_TASK_WORKTREE_ONLY"]).optional(),
	status: z.string(),
	landingStatus: z.string().nullish(),
	publicProtocol: z.string().nullish(),
	handbackMode: z.string().nullish(),
	taskValidationResult: z.unknown().optional(),
	validationRecords: z.array(z.object({ path, sha256: sha })).optional(),
	validationPlanPath: path.nullish(),
});
const capability = z.enum(["task_validation_reuse_v1", "task_validation_reuse_v2", "legacy"]);
export const planSchema = z.object({
	schemaVersion: z.union([z.literal(1), z.literal(2)]),
	requiredExecutorCapabilities: z.array(z.string()).optional(),
	candidateBinding: z
		.object({
			fixedBaseCommitSha: oid.nullable(),
			candidateHeadSha: oid.nullable(),
			candidateTreeOid: oid.nullable(),
		})
		.nullish(),
	taskValidation: z
		.object({
			outcome: z.enum(["initial", "revalidate", "reuse"]).optional(),
			testedSnapshot: snapshot.nullish(),
			work: z.object({ version: sha }).optional(),
		})
		.optional(),
	validationScope: z.string().optional(),
	obligations: z.object({ role: z.string().optional() }).optional(),
	commands: z.array(z.unknown()),
});
const binding = owner.extend({
	kind: z.literal("base-branch-sync-current-tree-validation"),
	schemaVersion: z.literal(1),
	context: z.enum(["task-tree", "base-worktree"]),
	treeOid: oid,
	contentManifestSha256: sha,
	environmentFingerprintSha256: sha,
	commandEnvironmentFingerprintSha256: sha,
	argv: z.array(z.string()).min(1),
	coverage: z.array(z.string().min(1)).min(1),
	operationId: operationId.optional(),
	planSha256: sha.optional(),
	fixedBaseTip: oid.nullish(),
	candidateHeadSha: oid.optional(),
	runtimeSha256: sha.nullish(),
	launcherSha256: sha.optional(),
});
export const commandSchema = z.object({
	stage: z.literal("validation"),
	argv: z.array(z.string()),
	status: z.string(),
	returncode: z.number().int().nullish(),
	startedAtUtc: z.iso.datetime({ offset: true }).nullish(),
	finishedAtUtc: z.iso.datetime({ offset: true }).nullish(),
	leaderExitedAtUtc: z.iso.datetime({ offset: true }).nullish(),
	durationSeconds: z.number().nonnegative().nullish(),
	completionObservation: z
		.object({
			contentStable: z.boolean().optional(),
			notStarted: z.string().nullish(),
			interrupted: z.object({ signal: z.string(), exitCode: z.number().int() }).nullish(),
			missingRequiredTests: z.array(z.string()).optional(),
			reportedFailure: z.boolean().optional(),
			failed: z.array(z.unknown()).nullish(),
			inventoryUnknown: z.boolean().optional(),
		})
		.nullish()
		.catch({ inventoryUnknown: true }),
	validationBinding: binding,
});
export const validationSchema = binding.extend({
	sourceCommandRecordPath: path,
	sourceCommandRecordSha256: sha,
	exitCode: z.number().int(),
	status: z.enum(["passed", "rejected", "interrupted"]),
});
export type Binding = z.infer<typeof binding>;
export type State = z.infer<typeof stateSchema>;

const epoch = z.number().int().nonnegative();
const interval = z.tuple([epoch, epoch]);
export const timingSchema = z.strictObject({
	queue: interval.optional(),
	compute: interval.optional(),
	delivery: interval.optional(),
	resume: interval.optional(),
	blocked: interval.optional(),
});
export type Timing = z.infer<typeof timingSchema>;

// 这是可选的本地补证格式，不是当前执行器已输出的协议。事实须由所属来源确认。
export const factsSchema = z.strictObject({
	version: z.literal(1),
	taskId: operationId,
	operationId,
	attemptId: operationId,
	target: operationId,
	capability,
	snapshot,
	netChangeSha256: sha.optional(),
	dependenciesSha256: sha.optional(),
	receiptEnvironmentKeySha256: sha.optional(),
	commandSha256: sha.optional(),
	planSha256: sha.optional(),
	action: z.enum(["run", "review_only", "reuse"]),
	trigger: z.enum(["policy", "agent", "user", "executor", "unknown"]),
	reason: z.enum([
		"initial",
		"dependencies_changed",
		"candidate_changed",
		"after_failure",
		"scope_changed",
		"environment_changed",
		"required",
		"not_found",
		"declined",
		"packaged_dist_present",
		"covered",
		"unknown",
	]),
	decidedAtMs: epoch,
	prior: z
		.strictObject({
			operationId,
			attemptId: operationId,
			validationSha256: sha,
			eligibility: z.enum(["eligible", "ineligible", "unissued", "unknown"]),
			observedAtMs: epoch,
			receiptSha256: sha.optional(),
		})
		.optional(),
	timing: z.unknown().optional(),
});
export type Facts = z.infer<typeof factsSchema>;

const fileLimit = 1024 * 1024;
export type Problem = "missing" | "invalid" | "digest" | "expired" | "withdrawn" | "unsafe";
type ReadResult = { data: unknown; digest: string } | { problem: Problem };
export type Source<T> = { data: T; digest: string; path: string };
export type Trace = { source: string; key: string; digest?: string; problem?: Problem; fields?: string[] };

export function stateRole(state: State) {
	if (
		state.mode === "public-absorb" ||
		(!state.mode && state.publicIntent === "SYNC_LOCAL_BASE_INTO_TASK_WORKTREE_ONLY")
	)
		return "absorb";
	if (state.mode === "public-handback" || (!state.mode && state.publicIntent === "AUTO_ROUTE_FROM_TOPOLOGY"))
		return "handback";
	return undefined;
}

function selectedPath(file: string) {
	const path = resolve(file);
	// macOS 的 mktemp 常以 /var 开头。只规范化用户点名的入口目录，仍拒绝软链文件。
	return join(realpathSync(dirname(path)), basename(path));
}

export class InputError extends Error {}

// 一份原件每批只读一次。读取计量与业务结果分开，避免重放被机器负载影响。
function reader() {
	const cache = new Map<string, ReadResult>();
	const metrics = { filesRead: 0, bytesRead: 0 };
	function read(file: string): ReadResult {
		const cached = cache.get(file);
		if (cached) return cached;
		const result = readOnce(file);
		cache.set(file, result);
		return result;
	}
	function readOnce(file: string): ReadResult {
		let result: ReadResult;
		try {
			if (realpathSync(file) !== file) return { problem: "unsafe" };
			const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			try {
				const stat = fstatSync(fd);
				if (!stat.isFile() || stat.size > fileLimit) return { problem: "unsafe" };
				const bytes = Buffer.alloc(stat.size + 1);
				let n = 0;
				while (n < bytes.length) {
					const count = readSync(fd, bytes, n, bytes.length - n, null);
					if (!count) break;
					n += count;
				}
				metrics.filesRead++;
				metrics.bytesRead += n;
				if (n !== stat.size) return { problem: "invalid" };
				const body = bytes.subarray(0, n);
				result = { data: JSON.parse(body.toString("utf8")), digest: hash(body) };
			} finally {
				closeSync(fd);
			}
		} catch (error) {
			result = { problem: error instanceof SyntaxError ? "invalid" : "missing" };
		}
		return result;
	}
	return { read, metrics };
}

/** 只展开用户点名的状态原件。草稿不是授权清单，输出中的路径需在下一次回放前核对。 */
export function draft(origin: string, files: string[]) {
	operationId.parse(origin);
	const { read } = reader();
	const operations = files.map((file) => {
		const path = selectedPath(file);
		const raw = read(path);
		if ("problem" in raw) throw new InputError(raw.problem);
		const state = stateSchema.parse(raw.data);
		const role = stateRole(state);
		if (!role) throw new InputError("role");
		const imports = [];
		const attempts = [];
		for (const validation of state.validationRecords ?? []) {
			const folder = dirname(validation.path);
			const id = basename(folder);
			if (
				/^[0-9a-f]{32}$/.test(id) &&
				validation.path === join(dirname(path), "commands", id, "current-tree-validation.json")
			)
				attempts.push({ id, validation, command: { path: join(folder, "command.json") } });
			else imports.push(validation);
		}
		return {
			origin,
			taskId: state.taskId,
			operationId: state.operationId,
			role,
			imports,
			complete: false,
			state: { path, sha256: raw.digest },
			plan: state.validationPlanPath ? { path: state.validationPlanPath } : undefined,
			attempts,
		};
	});
	return { version: 1, batch: "draft", asOf: new Date().toISOString(), selection: "examples", operations };
}

export function loadBatch(input: string) {
	const path = selectedPath(input);
	const { read, metrics } = reader();
	const original = read(path);
	if ("problem" in original) throw new InputError(original.problem);
	const { batch, revoked, locations } = inventory(original.data, dirname(path));
	// 相同原件有的引用已固定摘要、有的仅列路径，补齐同一批的实际摘要再比较修订。
	for (const op of batch.operations) {
		for (const ref of [
			op.state,
			op.plan,
			op.workSummary,
			...(op.imports ?? []),
			...op.attempts.flatMap((r) => [r.command, r.validation, r.facts, r.receipt]),
		]) {
			if (!ref || ref.sha256 || revoked.has(ref.path)) continue;
			const value = read(ref.path);
			if ("digest" in value) ref.sha256 = value.digest;
		}
	}
	function source<T>(
		traces: Trace[],
		name: string,
		ref: Reference | undefined,
		schema: z.ZodType<T>,
	): Source<T> | undefined {
		if (!ref) return;
		const file = ref.path;
		const trace: Trace = { source: name, key: hash(file), digest: ref.sha256 };
		traces.push(trace);
		const invalidations = [file, ref.originalPath, ref.sha256].map((key) => key && revoked.get(key));
		trace.problem = invalidations.includes("withdrawn")
			? "withdrawn"
			: invalidations.includes("expired")
				? "expired"
				: undefined;
		if (trace.problem) return;
		const value = read(file);
		if ("problem" in value) {
			trace.problem = value.problem;
			return;
		}
		trace.digest = value.digest;
		trace.problem = revoked.get(value.digest) ?? (ref.sha256 && ref.sha256 !== value.digest ? "digest" : undefined);
		if (trace.problem) return;
		const parsed = schema.safeParse(value.data);
		if (!parsed.success) {
			trace.problem = "invalid";
			trace.fields = fields(parsed.error);
			return;
		}
		return { data: parsed.data, digest: value.digest, path: ref.originalPath ?? file };
	}
	return { batch, source, metrics, locations };
}
export type Batch = ReturnType<typeof loadBatch>;
