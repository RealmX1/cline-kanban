import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	readSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AffectedChecksPlan, ChangedFilesResolutionResult } from "../../scripts/run-affected-checks";
import {
	DEVELOPMENT_REPORT_ENV,
	observationDirectory,
	writeValidationObservation,
} from "../../test/output-mode/development-validation-reporter";
import { readCanaryStructuredOutcome } from "../../test/utilities/host-test-resource-concurrency-gate";
import { findInstalledDependencyLockfileMismatches } from "../validation-cache/full-test-suite-host-tool-preflight";
import {
	computeValidationRuntimeEnvironment,
	createNormalizedValidationCommandIdentityKey,
	doesArgvMatchValidationSuiteScope,
	findActiveOptInRootTestEnvironmentVariables,
	getReceiptBucketDirectory,
	resolveGitCommonDirectory,
	resolveSharedValidationReceiptStoreRoot,
	rootTestExecutionEnvironment,
	sharedValidationReceiptSchema,
} from "../validation-cache/shared-validation-receipt-store";
import { runReadOnlyGit, writeFileAtomically } from "../validation-cache/validation-cache-io";
import { artifactExists, hash, MAX_OBSERVATION_BYTES, oid, readArtifact, sha, snapshot } from "./handback-operation";

const paths = z.array(z.string().min(1));
export const developmentValidationSchema = z.strictObject({
	snapshot,
	recordSha256: sha,
	contentManifestSha256: sha,
	environmentSha256: sha,
	rootEnvironmentSha256: sha,
	policySha256: sha,
	coverage: paths,
	tests: paths,
	deferred: paths,
});
export type DevelopmentValidation = z.infer<typeof developmentValidationSchema>;

const count = z.number().int().nonnegative();
const reportSchema = z.strictObject({
	complete: z.boolean(),
	files: z.array(z.strictObject({ file: z.string().min(1), passed: count, skipped: count, failed: count })),
});
const interruptSchema = z.union([
	z.strictObject({ signal: z.literal("SIGINT"), exitCode: z.literal(130) }),
	z.strictObject({ signal: z.literal("SIGTERM"), exitCode: z.literal(143) }),
]);
const webReceiptSchema = z.strictObject({
	path: z.string().min(1),
	sha256: sha,
	tree: oid,
	manifest: sha,
	environment: sha,
	target: sha,
});
const commandSchema = z.strictObject({
	argv: paths,
	exitCode: count,
	signal: z.string().nullable(),
	durationMs: count,
	report: reportSchema.nullable(),
	webReceipt: webReceiptSchema.optional(),
	notStarted: z.literal("tool_unavailable").optional(),
	reportedFailure: z.literal(true).optional(),
	interrupted: interruptSchema.optional(),
});

const recordSchema = z.object({
	kind: z.literal("check-task-execution-v1"),
	root: z.string(),
	taskId: z.string().min(1),
	argv: paths,
	base: oid.nullable(),
	head: oid,
	tree: oid,
	contentManifestSha256: sha,
	environmentSha256: sha,
	rootEnvironmentSha256: sha,
	optInSha256: sha,
	logId: z.uuid(),
	logSha256: sha.nullable(),
	policySha256: sha,
	completedAt: count,
	exitCode: count,
	stable: z.boolean(),
	degraded: z.boolean(),
	plan: z.object({
		changedFiles: paths,
		runWebTypecheck: z.boolean(),
		precommitTestMode: z.enum(["skip", "related", "budgeted-explicit"]),
		webTestMode: z.enum(["skip", "full", "related"]),
		truncatedPrecommitOverflowFiles: paths,
		truncatedIntegrationOverflowFiles: paths,
		selectedPrecommitTestFiles: paths,
		selectedParallelIntegrationTestFiles: paths,
		selectedRunnableSerialIntegrationTestFiles: paths,
		skippedEnvGatedSerialIntegrationTestFiles: z.array(z.object({ file: z.string() })),
	}),
	commands: z.array(commandSchema),
	steps: z.array(z.object({ name: z.string(), status: z.enum(["skipped", "passed", "failed"]) })),
});
type RecordData = z.infer<typeof recordSchema>;

function git(root: string, ...args: string[]) {
	return runReadOnlyGit(root, ["--no-replace-objects", ...args]).trimEnd();
}

function store(root: string, taskId: string) {
	return join(
		git(root, "rev-parse", "--absolute-git-dir"),
		"base-branch-sync",
		"development-validation",
		hash(taskId),
	);
}

function environment(root: string) {
	const runtime = computeValidationRuntimeEnvironment(root, { dependencyScope: "web" });
	const active = findActiveOptInRootTestEnvironmentVariables(rootTestExecutionEnvironment());
	return {
		environmentSha256: runtime.environmentKeySha256,
		rootEnvironmentSha256: computeValidationRuntimeEnvironment(root).environmentKeySha256,
		rootInstalled: !!(runtime.rootLockfileSha256 && runtime.installedRootDependencyMetadataSha256),
		webInstalled: !!(runtime.webLockfileSha256 && runtime.installedWebDependencyMetadataSha256),
		optInSha256: hash(JSON.stringify(active.map((key) => [key, process.env[key]]))),
	};
}

// RVF 前检通常在提交之前。按 Git 树的实际排序和对象格式计算，不写真实或临时索引，也不把 WIP 记成 HEAD。
type Directory = Map<string, Directory | { mode: string; id: Buffer }>;
function objectId(type: "blob" | "tree", bytes: Buffer) {
	return createHash("sha1").update(`${type} ${bytes.length}\0`).update(bytes).digest();
}
function treeId(directory: Directory): Buffer {
	const entries = [...directory].map(([name, item]) => {
		const dir = item instanceof Map;
		const { mode, id } = dir ? { mode: "40000", id: treeId(item) } : item;
		return { key: Buffer.from(dir ? `${name}/` : name), data: Buffer.concat([Buffer.from(`${mode} ${name}\0`), id]) };
	});
	entries.sort((a, b) => Buffer.compare(a.key, b.key));
	return objectId("tree", Buffer.concat(entries.map(({ data }) => data)));
}

function contents(root: string) {
	const head = oid.parse(git(root, "rev-parse", "HEAD"));
	const tree: Directory = new Map();
	const manifest = createHash("sha256");
	const append = (value: Buffer) => {
		const length = Buffer.alloc(8);
		length.writeBigUInt64BE(BigInt(value.length));
		manifest.update(length).update(value);
	};
	const entries = git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard")
		.split("\0")
		.filter(Boolean);
	entries.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
	for (const path of entries) {
		const file = join(root, path);
		const stat = lstatSync(file, { throwIfNoEntry: false });
		if (!stat) continue;
		if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error("工作区存在非普通文件");
		const data = stat.isSymbolicLink() ? readlinkSync(file, { encoding: "buffer" }) : readFileSync(file);
		const executable = !!(stat.mode & 0o111);
		// 长度、权限与链接目标同交回执行器的内容清单格式。
		manifest.update("P");
		append(Buffer.from(path));
		manifest.update(stat.isSymbolicLink() ? "L" : executable ? "FX" : "F-");
		append(data);
		let dir = tree;
		const names = path.split("/");
		const name = names.pop();
		if (!name || path.includes("\uFFFD")) throw new Error("工作区路径编码不可核实");
		for (const parent of names) {
			const child: Directory | { mode: string; id: Buffer } = dir.get(parent) ?? new Map();
			if (!(child instanceof Map)) throw new Error("工作区路径冲突");
			dir.set(parent, child);
			dir = child;
		}
		if (dir.has(name)) throw new Error("工作区仍有冲突");
		dir.set(name, {
			// Git 树只认属主执行位，执行器的独立内容清单仍按所有执行位编码。
			mode: stat.isSymbolicLink() ? "120000" : stat.mode & 0o100 ? "100755" : "100644",
			id: objectId("blob", data),
		});
	}
	return {
		head,
		tree: treeId(tree).toString("hex"),
		contentManifestSha256: manifest.digest("hex"),
		policySha256: hash(readFileSync(join(root, "test/mainline-test-train-policy.json"))),
		...environment(root),
	};
}

export interface AffectedCommand {
	command: string;
	args: readonly string[];
	cwd: string;
	env?: NodeJS.ProcessEnv;
}
type Result = {
	exitCode: number;
	signal: NodeJS.Signals | null;
	notStarted?: "tool_unavailable";
	forwarded?: "SIGINT" | "SIGTERM";
};
type Step = { name: string; status: "skipped" | "passed" | "failed" };
type Execution = z.infer<typeof commandSchema>;

function vitest(argv: string[]) {
	return argv.includes("vitest") || argv[2] === "web:test";
}

function observation<T>(directory: string | undefined, file: string, schema: z.ZodType<T>) {
	if (directory)
		try {
			return schema.parse(readArtifact(join(directory, file), undefined, MAX_OBSERVATION_BYTES));
		} catch {
			/* 缺证不能推断通过或中断。 */
		}
}

function interrupt(signal: NodeJS.Signals | null | undefined, code: number) {
	const parsed = interruptSchema.safeParse({ signal, exitCode: code });
	if (parsed.success) return parsed.data;
}

// 一项测试结束后才读取其独占目录。每个子进程的实际退出码和 signal 字段保持原样。
async function observeCommand(
	options: AffectedCommand,
	launch: (spec: AffectedCommand, output: (data: Buffer) => void) => Promise<Result>,
	output: (data: Buffer) => void,
): Promise<Execution> {
	const argv = [options.command, ...options.args];
	const start = Date.now();
	const env = { ...(options.env ?? process.env) };
	delete env.CLINE_HANDBACK_OBSERVATION;
	delete env[DEVELOPMENT_REPORT_ENV];
	let tmp: string | undefined;
	try {
		if (
			vitest(argv) ||
			argv[2] === "typecheck" ||
			argv[2] === "web:typecheck" ||
			argv[3] === "test/output-mode/run-check-biome.ts"
		) {
			try {
				const parent = observationDirectory(process.env.CLINE_HANDBACK_OBSERVATION) ?? realpathSync(tmpdir());
				tmp = mkdtempSync(join(parent, "kanban-check-task-"));
				env[DEVELOPMENT_REPORT_ENV] = tmp;
				if (argv.includes("vitest")) env.KANBAN_TEST_CANARY_OUTCOME_FILE = join(tmp, "canary.json");
			} catch {
				/* 不能获取观察目录时仍运行命令。 */
			}
		}
		const result = await launch({ ...options, env }, output);
		const report = observation(tmp, "result.json", reportSchema) ?? null;
		const webReceipt = observation(tmp, "web-receipt.json", webReceiptSchema);
		const command: Execution = {
			argv,
			exitCode: result.exitCode,
			signal: result.signal,
			durationMs: Date.now() - start,
			report,
			webReceipt,
		};
		if (tmp && artifactExists(join(tmp, "assertion-failed.json"))) command.reportedFailure = true;
		if (result.exitCode && !command.reportedFailure && !report?.files.some((file) => file.failed)) {
			const canary = tmp && argv.includes("vitest") ? readCanaryStructuredOutcome(join(tmp, "canary.json")) : null;
			const raw = observation(tmp, "interrupted.json", interruptSchema);
			const absent = observation(tmp, "not-started.json", z.object({ reason: z.literal("tool_unavailable") }));
			const source = canary?.exitCode === result.exitCode && !canary.canaryDrifted ? canary : null;
			command.interrupted = interrupt(
				result.signal ?? source?.originalChildSignal ?? source?.forwardedSignal ?? raw?.signal ?? result.forwarded,
				result.exitCode,
			);
			if (!report && (result.notStarted || absent || source?.toolUnavailable))
				command.notStarted = "tool_unavailable";
		}
		return command;
	} finally {
		if (tmp)
			try {
				rmSync(tmp, { recursive: true, force: true });
			} catch {
				/* 原始退出码优先。 */
			}
	}
}

function failedFiles(commands: Execution[]) {
	const failed = new Set<string>();
	for (const { report } of commands)
		for (const entry of report?.files ?? []) {
			if (entry.failed > 0) failed.add(entry.file);
		}
	return failed;
}

function writeAffected(directory: string, commands: Execution[]) {
	const tests = new Set<string>();
	const deferred = new Set<string>();
	const failed = failedFiles(commands);
	for (const { report, exitCode } of commands) {
		if (exitCode || !report?.complete) continue;
		for (const f of report.files) {
			if (f.passed && !failed.has(f.file)) tests.add(f.file);
			if (!f.passed || f.failed || f.skipped) deferred.add(f.file);
		}
	}
	writeValidationObservation(directory, "affected.json", {
		tests: [...tests].sort(),
		deferred: [...deferred].sort(),
		passedWithSkips: [...tests].filter((file) => deferred.has(file)).sort(),
		failed: [...failed].sort(),
	});
}

// 只观察生产者实际启动的子进程。交回执行器已有独立的候选、日志与身份校验，不向开发目录倒填资格。
export function beginDevelopmentValidation(root: string, argv = process.argv) {
	if (argv.includes("--json-plan") || argv.includes("--tests-only")) return;
	const taskId = process.env.KANBAN_TASK_ID ?? process.env.CLINE_KANBAN_TASK_ID;
	const handback = observationDirectory(process.env.CLINE_HANDBACK_OBSERVATION);
	if (!handback && (!taskId || process.env.CLINE_DEVELOPMENT_VALIDATION === "off")) return;
	try {
		const startedAt = Date.now();
		const before = handback ? undefined : contents(root);
		const directory = before && taskId ? join(store(root, taskId), before.tree) : undefined;
		const commands: Execution[] = [];
		const logId = randomUUID();
		let fd: number | undefined;
		if (directory) {
			mkdirSync(directory, { recursive: true, mode: 0o700 });
			if (realpathSync(directory) !== directory) return;
			fd = openSync(join(directory, `${logId}.log`), "wx", 0o600);
		}
		const logger = createHash("sha256");
		let logComplete = true;
		const output = (data: Buffer) => {
			if (fd === undefined || !logComplete) return;
			try {
				writeFileSync(fd, data);
				logger.update(data);
			} catch {
				logComplete = false;
			}
		};
		return {
			async run(
				options: AffectedCommand,
				launch: (spec: AffectedCommand, output: (data: Buffer) => void) => Promise<Result>,
			) {
				const result = await observeCommand(options, launch, output);
				commands.push(result);
				return result.exitCode;
			},
			async finish(
				resolution: ChangedFilesResolutionResult,
				plan: AffectedChecksPlan,
				steps: Step[],
				exitCode: number,
			) {
				const failures = commands.filter((c) => c.exitCode !== 0);
				const only = failures.length === 1 ? failures[0] : undefined;
				if (handback) {
					writeAffected(handback, commands);
					if (commands.some((c) => c.reportedFailure || c.report?.files.some((file) => file.failed)))
						writeValidationObservation(handback, "assertion-failed.json", { failed: true });
					else if (only?.notStarted)
						writeValidationObservation(handback, "not-started.json", { reason: only.notStarted });
					else if (only?.interrupted) writeValidationObservation(handback, "interrupted.json", only.interrupted);
					return only?.interrupted?.exitCode;
				}
				if (fd === undefined || !before || !directory) return;
				try {
					closeSync(fd);
					const stable = isDeepStrictEqual(before, contents(root));
					const record = {
						kind: "check-task-execution-v1",
						root,
						taskId,
						sessionId: process.env.KANBAN_TASK_CONVERSATION_SESSION_ID,
						argv,
						base: resolution.mergeBaseCommit,
						...before,
						logId,
						logSha256: logComplete ? logger.digest("hex") : null,
						degraded:
							resolution.degraded ||
							!before.rootInstalled ||
							((plan.runWebTypecheck || plan.webTestMode !== "skip") && !before.webInstalled) ||
							findInstalledDependencyLockfileMismatches(root).length > 0,
						stable,
						startedAt,
						completedAt: Date.now(),
						plan,
						steps,
						commands,
						exitCode: only?.interrupted?.exitCode ?? exitCode,
					};
					const bytes = JSON.stringify(record);
					const failed =
						stable &&
						failures.some(
							(c) =>
								c.reportedFailure ||
								c.report?.files.some((file) => file.failed) ||
								(!c.signal && !c.interrupted && !c.notStarted),
						);
					await writeFileAtomically(join(directory, hash(bytes) + (failed ? ".failed.json" : ".json")), bytes);
				} catch {
					process.stderr.write("[check:task] 无法保存开发核验原件，保留本次执行结果。\n");
				}
				return only?.interrupted?.exitCode;
			},
		};
	} catch {
		process.stderr.write("[check:task] 无法建立候选快照，继续原核验。\n");
		return;
	}
}

function list(directory: string) {
	if (!artifactExists(directory)) return [];
	if (realpathSync(directory) !== directory) throw new Error("开发核验原件目录不符");
	return readdirSync(directory);
}

function readRecord(root: string, taskId: string, dir: string, name: string) {
	const digest = sha.parse(name.split(".")[0]);
	const record = recordSchema.parse(readArtifact(join(dir, name), digest, MAX_OBSERVATION_BYTES));
	if (record.root !== root || record.taskId !== taskId || record.tree !== basename(dir))
		throw new Error("开发核验原件与任务、候选或工作树不符");
	return record;
}

function failureHistory(root: string, taskId: string, trees: string[]) {
	const base = store(root, taskId);
	const directories = [...new Set(trees)].map((tree) => join(base, oid.parse(tree)));
	return () => {
		const entries = [];
		for (const directory of directories) {
			for (const failed of list(directory)
				.filter((name) => name.endsWith(".failed.json"))
				.sort()) {
				const record = readRecord(root, taskId, directory, failed);
				entries.push({ record, digest: failed.split(".")[0], path: join(directory, failed) });
			}
		}
		return entries;
	};
}

export function readDevelopmentFailureDigests(root: string, taskId: string, trees: string[]) {
	return failureHistory(root, taskId, trees)()
		.map((entry) => entry.digest)
		.sort();
}

export function readDevelopmentFailedTests(
	root: string,
	taskId: string,
	trees: string[],
	digests: ReadonlySet<string>,
): string[] {
	const selected = failureHistory(root, taskId, trees)().filter((entry) => digests.has(entry.digest));
	return [...failedFiles(selected.flatMap(({ record }) => record.commands))].sort();
}

// 豁免仅接受调用者已核实的逐条处置。确认等待期间新增、消失或更换的原件一律重判。
export function prepareDevelopmentFailureRecheck(
	root: string,
	taskId: string,
	trees: string[],
	disposed?: ReadonlySet<string>,
) {
	const history = failureHistory(root, taskId, trees);
	const accepted = new Set(disposed);
	const inspect = () => {
		const entries = history();
		for (const { record, digest, path } of entries)
			if (!accepted.has(digest))
				throw new Error(
					`候选 ${record.tree} 的 check:task 有未处置的实跑失败（退出码 ${record.exitCode}），请核对 ${path}`,
				);
		return entries.map((item) => item.digest).join("\n");
	};
	const initial = inspect();
	return () => {
		if (initial !== inspect()) throw new Error("开发验证的失败原件已变化");
	};
}

function stamp(path: string) {
	if (realpathSync(path) !== path) throw new Error("开发核验原件路径不符");
	const info = lstatSync(path, { bigint: true });
	if (!info.isFile()) throw new Error("开发核验原件类型不符");
	return [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join("/");
}

function verifyLog(path: string, expected: string) {
	const initial = stamp(path);
	const fd = openSync(path, "r");
	try {
		const buffer = Buffer.alloc(64 * 1024);
		const digest = createHash("sha256");
		for (let length = readSync(fd, buffer); length; length = readSync(fd, buffer))
			digest.update(buffer.subarray(0, length));
		if (initial !== stamp(path) || digest.digest("hex") !== expected) throw new Error("开发核验日志内容已变化");
		return initial;
	} finally {
		closeSync(fd);
	}
}

function coverageOf(record: RecordData) {
	const { commands, plan, steps } = record;
	if (
		!record.stable ||
		record.degraded ||
		record.exitCode !== 0 ||
		!record.logSha256 ||
		record.argv[1] !== join(record.root, "scripts/run-affected-checks.ts") ||
		record.argv.includes("--json-plan") ||
		record.argv.includes("--tests-only") ||
		commands.some((c) => c.exitCode !== 0 || c.signal) ||
		steps.some((s) => s.status === "failed") ||
		steps.filter((s) => s.status === "passed").length !== commands.length
	)
		return;

	const covered = new Set<string>();
	const observed = new Set<string>();
	const skipped = new Set([
		...plan.truncatedPrecommitOverflowFiles,
		...plan.truncatedIntegrationOverflowFiles,
		...plan.skippedEnvGatedSerialIntegrationTestFiles.map((s) => s.file),
	]);
	let policy = false;
	let web = false;
	for (const { argv, report, webReceipt } of commands) {
		if (vitest(argv)) {
			if (
				webReceipt &&
				!report &&
				argv.length === 3 &&
				argv[1] === "run" &&
				argv[2] === "web:test" &&
				plan.webTestMode === "full" &&
				webReceipt.tree === record.tree &&
				webReceipt.manifest === record.contentManifestSha256 &&
				webReceipt.environment === record.environmentSha256
			) {
				web = true;
				continue;
			}
			if (!report?.complete) return;
			if (argv[2] === "web:test") web = true;
			for (const file of report.files) {
				if (file.failed || !/^(test|web-ui\/src)\//u.test(file.file) || file.file.split("/").includes("..")) return;
				observed.add(file.file);
				if (!file.passed || file.skipped) skipped.add(file.file);
			}
		} else if (argv[1] === "run" && argv.length === 3 && ["npm", "npm.cmd"].includes(basename(argv[0]))) {
			if (argv[2] === "test:policy") policy = true;
			else if (argv[2] === "typecheck" || argv[2] === "web:typecheck") covered.add(argv[2]);
			else return;
		} else if (argv[3] === "test/output-mode/run-check-biome.ts") covered.add("lint");
		else return;
	}
	if (
		!policy ||
		!covered.has("typecheck") ||
		(plan.runWebTypecheck && !covered.has("web:typecheck")) ||
		(plan.webTestMode === "full" && !web)
	)
		return;
	const required = [...plan.selectedParallelIntegrationTestFiles, ...plan.selectedRunnableSerialIntegrationTestFiles];
	if (plan.precommitTestMode === "budgeted-explicit") required.push(...plan.selectedPrecommitTestFiles);
	if (required.some((file) => !observed.has(file))) return;
	for (const file of plan.selectedPrecommitTestFiles) if (!observed.has(file)) skipped.add(file);
	covered.add("affected-tests");
	return {
		coverage: [...covered].sort(),
		tests: [...observed].filter((file) => !skipped.has(file)).sort(),
		deferred: [...skipped].sort(),
	};
}

// Web 整套由共享收据履行时复读该次真正使用的原件，不能把另一份更新的通过当成本次实跑文件。
function prepareReusedWebLogs(root: string, record: RecordData) {
	const stamps = new Map<string, string>();
	for (const { webReceipt: proof } of record.commands) {
		if (!proof) continue;
		const common = resolveGitCommonDirectory(root);
		const directory = getReceiptBucketDirectory(
			resolveSharedValidationReceiptStoreRoot(),
			common,
			record.environmentSha256,
			"web:test",
			proof.target,
		);
		if (dirname(proof.path) !== realpathSync(directory)) throw new Error("Web 复用原件目录不符");
		stamps.set(proof.path, stamp(proof.path));
		const receipt = sharedValidationReceiptSchema.parse(readArtifact(proof.path, proof.sha256));
		if (
			receipt.gitCommonDirectory !== common ||
			receipt.suiteScope !== "web:test" ||
			receipt.status !== "passed" ||
			receipt.exitCode !== 0 ||
			receipt.environment.environmentKeySha256 !== proof.environment ||
			receipt.subtreeFingerprint.targetFingerprintSha256 !== proof.target ||
			receipt.subtreeScope === "packages-desktop-subtree" ||
			receipt.subtreeScope !== receipt.subtreeFingerprint.subtreeScope ||
			(receipt.subtreeScope === "full-tree" &&
				(receipt.treeOid !== proof.tree || receipt.contentManifestSha256 !== proof.manifest)) ||
			!doesArgvMatchValidationSuiteScope(receipt.argv, "web:test") ||
			createNormalizedValidationCommandIdentityKey(receipt.argv) !== receipt.commandIdentityKey ||
			basename(proof.path) !== `${receipt.receiptId}.json`
		)
			throw new Error("Web 复用原件与原检查不符");
		for (const key of ["stdout", "stderr"] as const) {
			const path = join(dirname(proof.path), `${receipt.receiptId}.logs`, `${key}.log`);
			if (realpathSync(receipt[`${key}Path`]) !== path) throw new Error("Web 复用日志位置不符");
			stamps.set(path, verifyLog(path, receipt[`${key}Sha256`]));
		}
	}
	return () => {
		for (const [path, before] of stamps) if (stamp(path) !== before) throw new Error("Web 复用原件已变化");
	};
}

function examine(root: string, taskId: string, directory: string, candidate: string, base: string, digest: string) {
	const path = join(directory, `${digest}.json`);
	const initial = stamp(path);
	const record = readRecord(root, taskId, directory, basename(path));
	const coverage = coverageOf(record);
	if (
		!coverage ||
		!record.logSha256 ||
		record.base !== base ||
		git(root, "merge-base", record.head, candidate) !== record.head ||
		git(root, "merge-base", base, record.head) !== base
	)
		return;
	const { tree, policySha256, contentManifestSha256, environmentSha256, rootEnvironmentSha256 } = record;
	const compatible = () => {
		const env = environment(root);
		return (
			record.optInSha256 === env.optInSha256 &&
			env.rootEnvironmentSha256 === rootEnvironmentSha256 &&
			(!(record.plan.runWebTypecheck || record.plan.webTestMode !== "skip") ||
				env.environmentSha256 === environmentSha256)
		);
	};
	if (!compatible()) return;
	const proof: DevelopmentValidation = {
		snapshot: { base, candidate, tree },
		recordSha256: digest,
		contentManifestSha256,
		environmentSha256,
		rootEnvironmentSha256,
		policySha256,
		...coverage,
	};
	const log = join(directory, `${record.logId}.log`);
	const verified = verifyLog(log, record.logSha256);
	const recheckWeb = prepareReusedWebLogs(root, record);
	const recheck = () => {
		recheckWeb();
		if (stamp(path) !== initial || stamp(log) !== verified || !compatible())
			throw new Error("开发核验原件或执行环境已变化");
	};
	recheck();
	return { proof, recheck, completedAt: record.completedAt };
}

// 发现和复读只访问已有原件及 Git 对象。候选可以是已经提交的历史 WIP，主体必须仍在提交链上。
export function findDevelopmentValidation(
	root: string,
	taskId: string,
	base: string,
	candidate: string,
	disposed?: ReadonlySet<string>,
): DevelopmentValidation | undefined {
	const tree = oid.parse(git(root, "rev-parse", `${oid.parse(candidate)}^{tree}`));
	const recheck = prepareDevelopmentFailureRecheck(root, taskId, [tree], disposed);
	if (process.env.CLINE_DEVELOPMENT_VALIDATION === "off") return;
	const directory = join(store(root, taskId), tree);
	let latest: ReturnType<typeof examine>;
	for (const name of list(directory)) {
		if (!/^[a-f0-9]{64}\.json$/u.test(name)) continue;
		try {
			const result = examine(root, taskId, directory, candidate, oid.parse(base), name.slice(0, 64));
			if (result && (!latest || result.completedAt > latest.completedAt)) latest = result;
		} catch {
			/* 破损成功记录不能充当通过证明 */
		}
	}
	recheck();
	return latest?.proof;
}

export function prepareDevelopmentValidationRecheck(
	root: string,
	taskId: string,
	proof: DevelopmentValidation,
	disposed?: ReadonlySet<string>,
) {
	const {
		snapshot: { base, candidate, tree },
		recordSha256,
	} = developmentValidationSchema.parse(proof);
	const failures = prepareDevelopmentFailureRecheck(root, taskId, [tree], disposed);
	const verified = examine(root, taskId, join(store(root, taskId), tree), candidate, base, recordSha256);
	if (!verified || !isDeepStrictEqual(verified.proof, proof) || git(root, "rev-parse", `${candidate}^{tree}`) !== tree)
		throw new Error("开发核验原件与所用覆盖或候选不符");
	return () => {
		if (process.env.CLINE_DEVELOPMENT_VALIDATION === "off") throw new Error("开发核验复用已停用");
		verified.recheck();
		failures();
	};
}

export function verifyDevelopmentValidation(
	root: string,
	taskId: string,
	proof: DevelopmentValidation,
	disposed?: ReadonlySet<string>,
): void {
	prepareDevelopmentValidationRecheck(root, taskId, proof, disposed)();
}
