// 部署影响：程序化分类 + 收尾声明（git notes）+ 一批待部署提交的部署计划。
//
// 类别（一次改动可同时命中多类）：
// - none：只改文档、测试、计划等不进入运行时的文件，以及只影响静态页面的 web-ui 源码；
// - restart-only：运行时代码有改动，需要重启，但没有协议或 schema 变化；
// - dependencies：依赖清单或 lockfile 变了，部署前要装依赖；
// - session-continuity：PTY host 线协议版本、hook 协议或 CLI 入口变了，部署可能打断活会话；
// - state-migration：磁盘 schema/index/table 等版本常量变了，状态迁移后不可直接回退；
// - peer-protocol：跨实例协议版本变了，设备间版本错位时互访会出问题；
// - other：不属于以上任何一类、由 agent 在声明里用文字说明的影响（程序不会判出这一类）。
// 前三类允许「分批越过」，后四类不允许，且需要 agent 复核后再部署。
//
// 每个提交的有效类别取「声明」与「分类器」的并集（只收紧不放宽）；二者不一致时记为分歧，供改进分类器与收尾提示。

import { basename } from "node:path";
import { z } from "zod";
import { runGit } from "../workspace/git-utils";
import { appendNoteLine, DEPLOY_IMPACT_NOTES_REF, GREEN_ATTESTATION_NOTES_REF, readNoteRecords } from "./notes";

export const DEPLOY_IMPACT_CATEGORIES = [
	"none",
	"restart-only",
	"dependencies",
	"session-continuity",
	"state-migration",
	"peer-protocol",
	"other",
] as const;
export const deployImpactCategorySchema = z.enum(DEPLOY_IMPACT_CATEGORIES);
export type DeployImpactCategory = z.infer<typeof deployImpactCategorySchema>;

/** 可以被自动分批部署越过、不需要 agent 复核的类别。 */
export const SPLIT_CROSSABLE_DEPLOY_IMPACT_CATEGORIES: ReadonlySet<DeployImpactCategory> = new Set([
	"none",
	"restart-only",
	"dependencies",
]);

const DEPENDENCY_MANIFEST_FILE_NAMES = new Set([
	"package.json",
	"package-lock.json",
	"npm-shrinkwrap.json",
	"pnpm-lock.yaml",
	"yarn.lock",
	"bun.lockb",
]);
/** 不进入运行时构建产物的路径前缀与文件后缀。 */
const NON_RUNTIME_PATH_PREFIXES = ["docs/", "test/", ".plan/", ".github/", ".claude/", ".codex/", ".clinerules/"];
const NON_RUNTIME_FILE_SUFFIXES = [".md", ".test.ts", ".test.tsx", ".spec.ts"];
/** hook 协议与 CLI 入口：活会话里的 agent 与 hook 会调用它们，变化可能打断正在运行的会话。 */
const SESSION_CONTINUITY_PATH_PREFIXES = [
	"src/commands/hook-events/",
	"src/commands/hooks.ts",
	"src/kanban-agent-hook-cli.ts",
	"src/cli.ts",
];
/**
 * 版本常量只认声明形式（`[export] const|let|var NAME[: T] = …`）的增删行，避免把比较语句或正则文本误判为版本变化。
 * 捕获组是常量名。
 */
const VERSION_CONSTANT_DECLARATION_PATTERN =
	/^[+-]\s*(?:export\s+)?(?:const|let|var)\s+([A-Z][A-Z0-9_]*_VERSION)\s*(?::[^=]*)?=(?!=)/u;
const SESSION_CONTINUITY_VERSION_CONSTANT_NAME_PATTERN = /(?:PTY_HOST_WIRE_PROTOCOL|WIRE_PROTOCOL)_VERSION$/u;
const PEER_PROTOCOL_VERSION_CONSTANT_NAME_PATTERN = /^PEER_[A-Z0-9_]*PROTOCOL_VERSION$/u;
const STATE_VERSION_CONSTANT_NAME_PATTERN = /(?:SCHEMA|INDEX|TABLE|STORAGE|FORMAT|LEDGER|STATE)_VERSION$/u;

export interface DeployImpactClassification {
	categories: DeployImpactCategory[];
	evidence: string[];
}

function sortCategories(categories: Iterable<DeployImpactCategory>): DeployImpactCategory[] {
	const set = new Set(categories);
	return DEPLOY_IMPACT_CATEGORIES.filter((category) => set.has(category));
}

/** 去掉 none：与其他类别并存时 none 没有意义。 */
function normalizeCategorySet(categories: Iterable<DeployImpactCategory>): DeployImpactCategory[] {
	const sorted = sortCategories(categories);
	return sorted.length > 1 ? sorted.filter((category) => category !== "none") : sorted;
}

function isNonRuntimePath(path: string): boolean {
	if (NON_RUNTIME_PATH_PREFIXES.some((prefix) => path.startsWith(prefix))) return true;
	if (NON_RUNTIME_FILE_SUFFIXES.some((suffix) => path.endsWith(suffix))) return true;
	// web-ui 源码只影响构建出的静态页面，不影响 runtime 进程与活会话。
	return path.startsWith("web-ui/") && !DEPENDENCY_MANIFEST_FILE_NAMES.has(basename(path));
}

/** 程序化分类 `fromOid..toOid` 的整体改动（按路径与版本常量所在行的增删）。 */
export async function classifyDeployImpact(input: {
	repoPath: string;
	fromOid: string;
	toOid: string;
}): Promise<DeployImpactClassification> {
	const categories = new Set<DeployImpactCategory>();
	const evidence: string[] = [];
	const names = await runGit(input.repoPath, ["diff", "--name-only", "--no-renames", input.fromOid, input.toOid]);
	if (!names.ok) throw new Error(names.error ?? "读取改动文件失败");
	const paths = names.stdout
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	for (const path of paths) {
		if (DEPENDENCY_MANIFEST_FILE_NAMES.has(basename(path))) {
			categories.add("dependencies");
			evidence.push(`dependencies: ${path}`);
		} else if (SESSION_CONTINUITY_PATH_PREFIXES.some((prefix) => path.startsWith(prefix))) {
			categories.add("session-continuity");
			evidence.push(`session-continuity: ${path}`);
		} else if (!isNonRuntimePath(path)) {
			categories.add("restart-only");
		}
	}
	const runtimeSourcePaths = paths.filter(
		(path) => (path.startsWith("src/") || path.startsWith("packages/")) && !isNonRuntimePath(path),
	);
	if (runtimeSourcePaths.length > 0) {
		const diff = await runGit(input.repoPath, [
			"diff",
			"-U0",
			"--no-renames",
			"--no-color",
			input.fromOid,
			input.toOid,
			"--",
			...runtimeSourcePaths,
		]);
		if (!diff.ok) throw new Error(diff.error ?? "读取改动内容失败");
		let currentPath = "";
		for (const line of diff.stdout.split("\n")) {
			if (line.startsWith("--- ")) {
				const oldPath = line.replace(/^--- (a\/)?/u, "");
				if (oldPath !== "/dev/null") currentPath = oldPath;
				continue;
			}
			if (line.startsWith("+++ ")) {
				const newPath = line.replace(/^\+\+\+ (b\/)?/u, "");
				if (newPath !== "/dev/null") currentPath = newPath;
				continue;
			}
			const constantName = VERSION_CONSTANT_DECLARATION_PATTERN.exec(line)?.[1];
			if (!constantName) continue;
			if (SESSION_CONTINUITY_VERSION_CONSTANT_NAME_PATTERN.test(constantName)) {
				categories.add("session-continuity");
				evidence.push(`session-continuity: ${currentPath} ${constantName} 变化`);
			} else if (PEER_PROTOCOL_VERSION_CONSTANT_NAME_PATTERN.test(constantName)) {
				categories.add("peer-protocol");
				evidence.push(`peer-protocol: ${currentPath} ${constantName} 变化`);
			} else if (STATE_VERSION_CONSTANT_NAME_PATTERN.test(constantName)) {
				categories.add("state-migration");
				evidence.push(`state-migration: ${currentPath} ${constantName} 变化`);
			}
		}
	}
	if (categories.size === 0) categories.add("none");
	return { categories: normalizeCategorySet(categories), evidence: [...new Set(evidence)] };
}

// ---------------------------------------------------------------------------------------------------------------
// 收尾声明

export const deployImpactDeclarationSchema = z.strictObject({
	kind: z.literal("deploy-impact-declaration"),
	schemaVersion: z.literal(1),
	categories: z.array(deployImpactCategorySchema).min(1),
	otherDescription: z.string().nullable(),
	reason: z.string().nullable(),
	declaredByInstanceId: z.string().nullable(),
	declaredByTaskId: z.string().nullable(),
	declaredAtEpochMs: z.number().int().nonnegative(),
});
export type DeployImpactDeclaration = z.infer<typeof deployImpactDeclarationSchema>;

/** 把同一份声明写到多个提交上（只写本机 notes；之后由 syncNotesWithCoordinationRemote 推送）。 */
export async function writeDeployImpactDeclaration(input: {
	repoPath: string;
	commitOids: readonly string[];
	categories: readonly DeployImpactCategory[];
	otherDescription?: string | null;
	reason?: string | null;
	declaredByInstanceId?: string | null;
	declaredByTaskId?: string | null;
	nowMs?: number;
}): Promise<DeployImpactDeclaration> {
	const categories = normalizeCategorySet(input.categories);
	const otherDescription = input.otherDescription?.trim() || null;
	if (categories.includes("other") && !otherDescription) {
		throw new Error("声明 other 类别时必须用文字说明具体影响。");
	}
	const declaration: DeployImpactDeclaration = deployImpactDeclarationSchema.parse({
		kind: "deploy-impact-declaration",
		schemaVersion: 1,
		categories,
		otherDescription,
		reason: input.reason?.trim() || null,
		declaredByInstanceId: input.declaredByInstanceId ?? null,
		declaredByTaskId: input.declaredByTaskId ?? null,
		declaredAtEpochMs: input.nowMs ?? Date.now(),
	});
	for (const commitOid of input.commitOids) {
		await appendNoteLine({
			repoPath: input.repoPath,
			notesRef: DEPLOY_IMPACT_NOTES_REF,
			commitOid,
			record: declaration,
		});
	}
	return declaration;
}

export async function readDeployImpactDeclarations(
	repoPath: string,
	commitOid: string,
): Promise<DeployImpactDeclaration[]> {
	const declarations: DeployImpactDeclaration[] = [];
	for (const record of await readNoteRecords(repoPath, DEPLOY_IMPACT_NOTES_REF, commitOid)) {
		const parsed = deployImpactDeclarationSchema.safeParse(record);
		if (parsed.success) declarations.push(parsed.data);
	}
	return declarations;
}

// ---------------------------------------------------------------------------------------------------------------
// 判绿证明（供「分界点已判绿」判断）

export const greenAttestationSchema = z.strictObject({
	kind: z.literal("green-attestation"),
	schemaVersion: z.literal(1),
	platformKey: z.string().min(1),
	trainRunId: z.string().nullable(),
	attestedByInstanceId: z.string().nullable(),
	verifiedAtIso: z.string().min(1),
});
export type GreenAttestation = z.infer<typeof greenAttestationSchema>;

export async function writeGreenAttestation(input: {
	repoPath: string;
	commitOid: string;
	attestation: Omit<GreenAttestation, "kind" | "schemaVersion">;
}): Promise<void> {
	await appendNoteLine({
		repoPath: input.repoPath,
		notesRef: GREEN_ATTESTATION_NOTES_REF,
		commitOid: input.commitOid,
		record: greenAttestationSchema.parse({ kind: "green-attestation", schemaVersion: 1, ...input.attestation }),
	});
}

export async function readGreenAttestedPlatformKeys(repoPath: string, commitOid: string): Promise<Set<string>> {
	const platformKeys = new Set<string>();
	for (const record of await readNoteRecords(repoPath, GREEN_ATTESTATION_NOTES_REF, commitOid)) {
		const parsed = greenAttestationSchema.safeParse(record);
		if (parsed.success) platformKeys.add(parsed.data.platformKey);
	}
	return platformKeys;
}

// ---------------------------------------------------------------------------------------------------------------
// 部署计划

export interface DeployPlanStep {
	/** first-parent 链上的一次落地。 */
	commitOid: string;
	parentOid: string;
	classified: DeployImpactClassification;
	declaredCategories: DeployImpactCategory[];
	otherDescriptions: string[];
	/** 有声明的提交数 / 本次落地带入的提交数。 */
	declaredCommitCount: number;
	landedCommitCount: number;
	effectiveCategories: DeployImpactCategory[];
	/** 分类器判出、但声明里没有的类别（声明存在时才计）。 */
	classifierOnlyCategories: DeployImpactCategory[];
	/** 声明里有、但分类器没判出的类别。 */
	declarationOnlyCategories: DeployImpactCategory[];
}

export interface DeployPlan {
	fromOid: string;
	toOid: string;
	steps: DeployPlanStep[];
	effectiveCategories: DeployImpactCategory[];
	/** 第一个含不可越过类别的落地在 steps 里的下标；没有时为 null。 */
	firstBlockingStepIndex: number | null;
	/** 可以不经 agent 复核直接部署到的提交：整批都可越过时为 toOid；否则为已判绿的分界点或 null。 */
	autoDeployableTargetOid: string | null;
	/** 分界点（第一个阻塞落地之前的提交）是否已在全部必需平台上判绿。 */
	splitBoundaryGreen: boolean | null;
	requiresAgentReview: boolean;
}

/**
 * 计划把运行实例从 `fromOid`（当前已部署）推进到 `toOid`（deploy-ready）。
 * `fromOid` 必须是 `toOid` 的祖先。分界点判绿要求它在 `requiredPlatformKeys` 的每个平台上都有判绿证明；
 * 未给出必需平台时，有任一平台的判绿证明即可。
 */
export async function planDeployBatch(input: {
	repoPath: string;
	fromOid: string;
	toOid: string;
	/** null 表示平台配置无效：不分批（fail-closed）。 */
	requiredPlatformKeys?: readonly string[] | null;
}): Promise<DeployPlan> {
	const ancestor = await runGit(input.repoPath, ["merge-base", "--is-ancestor", input.fromOid, input.toOid]);
	if (!ancestor.ok)
		throw new Error(`当前部署 ${input.fromOid} 不是 deploy-ready ${input.toOid} 的祖先，不能按增量计划。`);
	const chain = await runGit(input.repoPath, [
		"rev-list",
		"--first-parent",
		"--reverse",
		"--parents",
		`${input.fromOid}..${input.toOid}`,
	]);
	if (!chain.ok) throw new Error(chain.error ?? "读取 first-parent 链失败");
	const steps: DeployPlanStep[] = [];
	for (const line of chain.stdout.split("\n").filter(Boolean)) {
		const [commitOid, parentOid] = line.split(" ");
		if (!commitOid || !parentOid) continue;
		const classified = await classifyDeployImpact({ repoPath: input.repoPath, fromOid: parentOid, toOid: commitOid });
		const landed = await runGit(input.repoPath, ["rev-list", `${parentOid}..${commitOid}`]);
		const landedCommits = landed.ok ? landed.stdout.split("\n").filter(Boolean) : [commitOid];
		const declared = new Set<DeployImpactCategory>();
		const otherDescriptions: string[] = [];
		let declaredCommitCount = 0;
		for (const landedCommit of landedCommits) {
			const declarations = await readDeployImpactDeclarations(input.repoPath, landedCommit);
			if (declarations.length > 0) declaredCommitCount += 1;
			for (const declaration of declarations) {
				for (const category of declaration.categories) declared.add(category);
				if (declaration.otherDescription) otherDescriptions.push(declaration.otherDescription);
			}
		}
		const declaredCategories = normalizeCategorySet(declared);
		const effectiveCategories = normalizeCategorySet([...classified.categories, ...declaredCategories]);
		const hasDeclaration = declaredCommitCount > 0;
		steps.push({
			commitOid,
			parentOid,
			classified,
			declaredCategories,
			otherDescriptions: [...new Set(otherDescriptions)],
			declaredCommitCount,
			landedCommitCount: landedCommits.length,
			effectiveCategories,
			classifierOnlyCategories: hasDeclaration
				? classified.categories.filter((category) => category !== "none" && !declared.has(category))
				: [],
			declarationOnlyCategories: hasDeclaration
				? declaredCategories.filter((category) => category !== "none" && !classified.categories.includes(category))
				: [],
		});
	}
	const firstBlockingStepIndex = steps.findIndex((step) =>
		step.effectiveCategories.some((category) => !SPLIT_CROSSABLE_DEPLOY_IMPACT_CATEGORIES.has(category)),
	);
	const plan: DeployPlan = {
		fromOid: input.fromOid,
		toOid: input.toOid,
		steps,
		effectiveCategories: normalizeCategorySet(steps.flatMap((step) => step.effectiveCategories)),
		firstBlockingStepIndex: firstBlockingStepIndex === -1 ? null : firstBlockingStepIndex,
		autoDeployableTargetOid: null,
		splitBoundaryGreen: null,
		requiresAgentReview: firstBlockingStepIndex !== -1,
	};
	if (steps.length === 0) return plan;
	if (plan.firstBlockingStepIndex === null) {
		plan.autoDeployableTargetOid = input.toOid;
		return plan;
	}
	const boundaryOid = steps[plan.firstBlockingStepIndex]?.parentOid ?? null;
	// 分界点必须包含当前部署（当前部署在第二父链上时，first-parent 链上的旧点会撤掉已上线的提交）。
	if (
		!boundaryOid ||
		boundaryOid === input.fromOid ||
		input.requiredPlatformKeys === null ||
		!(await runGit(input.repoPath, ["merge-base", "--is-ancestor", input.fromOid, boundaryOid])).ok
	) {
		plan.splitBoundaryGreen = false;
		return plan;
	}
	const attested = await readGreenAttestedPlatformKeys(input.repoPath, boundaryOid);
	const required = input.requiredPlatformKeys ?? [];
	plan.splitBoundaryGreen =
		required.length > 0 ? required.every((platformKey) => attested.has(platformKey)) : attested.size > 0;
	if (plan.splitBoundaryGreen) plan.autoDeployableTargetOid = boundaryOid;
	return plan;
}
