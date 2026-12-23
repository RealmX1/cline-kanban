import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { developmentValidationSchema } from "./development-validation";
import { artifactExists, oid, operationId, readArtifact, sha, snapshot } from "./handback-operation";

export const TASK_VALIDATION_CAPABILITY = "task_validation_reuse_v1";
export const WORK_VALIDATION_CAPABILITY = "task_validation_reuse_v2";
export const priorFull = z.strictObject({
	operationId,
	planSha256: sha,
	records: z
		.array(z.strictObject({ commandId: z.string().regex(/^[0-9a-f]{32}$/u), sha256: sha }))
		.min(1)
		.max(8),
});
export const testPath = z
	.string()
	.regex(/^(?:test|web-ui\/src)\/(?:[\w.-]+\/)*[\w.-]+\.test\.tsx?$/u)
	.refine((path) => !path.split("/").some((part) => part === "." || part === ".."));
export const sharedAnchor = z.strictObject({
	snapshot,
	manifest: sha,
	policySha256: sha,
	receipts: z
		.array(
			z.strictObject({
				path: z.string(),
				sha256: sha,
				suite: z.enum(["lint", "typecheck", "root-tests", "check:full", "web:typecheck", "web:test"]),
			}),
		)
		.min(1),
});
export type SharedAnchor = z.infer<typeof sharedAnchor>;
export type PriorFull = z.infer<typeof priorFull>;
export const workRecovery = z.strictObject({
	reviewedTree: oid,
	reason: z.string().trim().min(1).max(500),
	failures: z.array(sha).min(1),
	replacements: z.record(testPath, z.array(testPath).min(1)).optional(),
});
export type WorkRecovery = z.infer<typeof workRecovery>;
const verifiedPlan = z.object({
	schemaVersion: z.literal(2),
	requiredExecutorCapabilities: z.tuple([z.enum([TASK_VALIDATION_CAPABILITY, WORK_VALIDATION_CAPABILITY])]),
	validationScope: z.enum(["full", "affected", "targeted"]),
	taskValidation: z.object({
		snapshot,
		environmentSha256: sha,
		policySha256: sha,
		work: z.object({ rootEnvironmentSha256: sha, relationship: z.string() }).optional(),
		recovery: workRecovery.optional(),
		retryTests: z.array(testPath).optional(),
		priorValidation: priorFull.optional(),
		development: developmentValidationSchema.optional(),
		shared: sharedAnchor.optional(),
		supplements: z.array(priorFull).optional(),
	}),
	obligations: z
		.object({
			role: z.enum(["primary", "supplement"]),
			required: z.array(z.string()),
			inputs: z.record(testPath, z.array(z.string())),
			selection: z.object({
				rootTests: z.array(z.string()),
				guards: z.array(z.string()),
				overflow: z.array(z.string()),
				webMode: z.string(),
			}),
		})
		.optional(),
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
function limitedCoverage(argv: string[], base: string, coverage: string[]) {
	const [, run, script, separator, flag, pinned, ...guards] = argv;
	if (run === "run" && (script === "check:task" || script === "sync:tier1-contract-gate")) {
		if (separator !== "--" || flag !== "--base" || pinned !== base) throw new Error("受影响检查未固定原基线");
		const guarded = script === "sync:tier1-contract-gate";
		if (
			guarded !== !!guards.length ||
			guards.length % 2 ||
			guards.some((arg, i) =>
				i % 2 ? !testPath.safeParse(arg).success || !arg.startsWith("test/") : arg !== "--guard",
			)
		)
			throw new Error("受影响检查含未知参数");
		const required = ["lint", "typecheck", "affected-tests"];
		if (coverage.includes("web:typecheck")) required.push("web:typecheck");
		if (guarded || coverage.includes("contract-fast-gate-guards")) required.push("contract-fast-gate-guards");
		return required;
	}
	if (
		run === "run" &&
		argv.length === 3 &&
		(script === "lint" || script === "typecheck" || script === "web:typecheck" || script === "web:test:full")
	)
		return [script];
	const web = run === "run" && script === "web:test" && separator === "--";
	const root = run === "test" && script === "--";
	const files = argv.slice(web ? 4 : 3);
	if (
		!(web || root) ||
		!files.length ||
		files.some(
			(file) => !testPath.safeParse(web ? `web-ui/${file}` : file).success || (root && !file.startsWith("test/")),
		)
	)
		throw new Error("无法辨认原专项验证");
	return [web ? "integration-web-tests" : "integration-root-tests"];
}

export function checkRecords(
	dir: string,
	sessionId: string,
	taskId: string,
	root: string,
	prior: PriorFull,
	work = false,
	supplement = false,
) {
	if (artifactExists(join(dir, "handback", `${prior.planSha256}.plan.revoked`))) throw new Error("历史全量资格已撤销");
	const original = verifiedPlan.parse(
		readArtifact(join(dir, "handback", `${prior.planSha256}.plan.json`), prior.planSha256),
	);
	const { candidateBinding: binding, taskValidation: tested, validationScope: scope } = original;
	if (!work && (scope !== "full" || original.requiredExecutorCapabilities[0] !== TASK_VALIDATION_CAPABILITY))
		throw new Error("旧协议仅识别原全量计划");
	// 不能把只验证了增量的局部补验提升为下一轮主证明，否则多次补丁会洗掉累计变更。
	const v2 = original.requiredExecutorCapabilities[0] === WORK_VALIDATION_CAPABILITY;
	const obligations = original.obligations;
	const registered = v2
		? z
				.object({ validationRecords: z.array(z.object({ path: z.string(), sha256: sha })) })
				.parse(readArtifact(join(dir, "operation-state.json"))).validationRecords
		: [];
	if (v2 && (!obligations || !tested.work || obligations.role !== (supplement ? "supplement" : "primary")))
		throw new Error("局部补验不能替代原工作版本");
	if ((!v2 && (supplement || scope === "targeted")) || (supplement && scope !== "targeted"))
		throw new Error("原件不支持所需的验证范围");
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
	const tests = new Set<string>();
	const deferred = new Set<string>();
	let packagedCliSha256: string | undefined;
	for (const [index, entry] of prior.records.entries()) {
		const commands = join(dir, "commands", entry.commandId);
		const file = join(commands, "current-tree-validation.json");
		if (v2 && !registered.some((item) => item.path === file && item.sha256 === entry.sha256))
			throw new Error("原操作未登记对应验证记录");
		const raw = readArtifact(file, entry.sha256);
		const record = recordSchema.parse(raw);
		if (v2) {
			z.object({
				operationId: z.literal(prior.operationId),
				planSha256: z.literal(prior.planSha256),
				candidateHeadSha: z.literal(tested.snapshot.candidate),
				fixedBaseTip: z.literal(tested.snapshot.base),
			}).parse(raw);
		}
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
				completionObservation: z
					.object({
						contentStable: z.literal(true),
						tests: z.array(z.string()).optional(),
						deferred: z.array(z.string()).optional(),
						packagedCliSha256: sha.optional(),
					})
					.optional(),
				argv: z.array(z.string()),
			})
			.parse(readArtifact(path, record.sourceCommandRecordSha256));
		if (v2) {
			const originalCommand = z
				.object({ validationBinding: z.record(z.string(), z.unknown()) })
				.parse(readArtifact(path, record.sourceCommandRecordSha256));
			if (
				Object.entries(originalCommand.validationBinding).some(
					([key, value]) => !isDeepStrictEqual(value, (raw as Record<string, unknown>)[key]),
				)
			)
				throw new Error("原命令与派生回执的固定输入不符");
		}
		const planned = original.commands[index];
		if (v2 && !command.completionObservation) throw new Error("原件缺少命令结束时的快照");
		if (command.completionObservation?.packagedCliSha256)
			packagedCliSha256 = command.completionObservation.packagedCliSha256;
		if (
			JSON.stringify(command.argv) !== JSON.stringify(record.argv) ||
			!["npm", "npm.cmd"].includes(basename(command.argv[0] ?? "")) ||
			(scope === "full" && command.argv[1] !== "run" && !tested.recovery) ||
			JSON.stringify(planned.argv) !== JSON.stringify(record.argv) ||
			JSON.stringify([...planned.coverage].sort()) !== JSON.stringify([...record.coverage].sort())
		)
			throw new Error("历史验证命令与原件不符");
		if (scope !== "full" || (tested.recovery && (command.argv[1] === "test" || command.argv[2] === "web:test"))) {
			const required = limitedCoverage(command.argv, tested.snapshot.base, record.coverage);
			const selected = new Set(command.completionObservation?.tests);
			for (const file of command.completionObservation?.deferred ?? []) deferred.add(file);
			const explicit = required.includes("integration-root-tests")
				? command.argv.slice(3)
				: required.includes("integration-web-tests")
					? command.argv.slice(4).map((file) => `web-ui/${file}`)
					: [];
			if (v2 && explicit.some((file) => !selected.has(file))) throw new Error("专项没有对应的实跑记录");
			for (const file of explicit) tests.add(file);
			if (v2 && required.includes("affected-tests")) {
				if (
					required.includes("contract-fast-gate-guards") &&
					(!obligations?.selection.guards.length ||
						obligations.selection.guards.some((path) => !selected.has(path)))
				)
					throw new Error("契约护栏缺少实跑依据");
				for (const test of selected) tests.add(test);
			}
			if (required.length !== record.coverage.length || required.some((name) => !record.coverage.includes(name)))
				throw new Error("原检查未证明相应覆盖");
			for (const name of required) coverage.add(name);
			manifests.add(record.contentManifestSha256);
			continue;
		}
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
	if (
		manifests.size !== 1 ||
		(scope === "full" && !coverage.has("root-full-tests") && !coverage.has("root-full-tests-incremental")) ||
		(scope === "affected" && !coverage.has("affected-tests")) ||
		(scope === "targeted" &&
			!supplement &&
			!coverage.has("integration-root-tests") &&
			!coverage.has("integration-web-tests"))
	)
		throw new Error("没有同一内容的完整主验证");
	if (tested.recovery && tested.retryTests?.some((file) => !tests.has(file) || deferred.has(file)))
		throw new Error("原失败用例的复验存在缺失或跳过");
	if (
		v2 &&
		(!obligations ||
			!isDeepStrictEqual([...coverage].sort(), [...obligations.required].sort()) ||
			!isDeepStrictEqual(
				Object.keys(obligations.inputs).sort(),
				[...tests].filter((file) => scope === "targeted" || obligations.inputs[file]).sort(),
			) ||
			Object.entries(obligations.inputs).some(([test, paths]) => !paths.includes(test)))
	)
		throw new Error("原件未绑定实跑范围或专项输入");
	return {
		coverage,
		tested,
		scope,
		inputs: obligations?.inputs ?? {},
		tests: [...tests],
		deferred: [...deferred],
		packagedCliSha256,
		historical: { tree: tested.snapshot.tree, manifest: [...manifests][0], commit: tested.snapshot.candidate },
	};
}
