import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { RuntimeTaskWorkspaceGitStatusBaseRefComparisonTargetKind } from "../core/api-contract";
import { publicMainRef } from "../cross-device-sync/public-first";
import { workspaceMetadataGitSpawnConcurrencyLimiter } from "./git-concurrency";
import { runGit } from "./git-utils";

async function resolveCommonGitDirectoryPath(workspacePath: string): Promise<string | null> {
	const dotGitPath = join(workspacePath, ".git");
	try {
		const stats = await stat(dotGitPath);
		if (stats.isDirectory()) {
			return dotGitPath;
		}
		if (stats.isFile()) {
			const content = (await readFile(dotGitPath, "utf8")).trim();
			if (content.startsWith("gitdir:")) {
				const gitDir = resolve(workspacePath, content.slice("gitdir:".length).trim());
				try {
					const commonDirContent = (await readFile(join(gitDir, "commondir"), "utf8")).trim();
					if (commonDirContent) {
						return resolve(gitDir, commonDirContent);
					}
				} catch {
					// 普通 submodule/独立 gitdir 无 commondir 文件，gitDir 本身即公共目录。
				}
				return gitDir;
			}
		}
	} catch {
		try {
			await stat(join(workspacePath, "HEAD"));
			return workspacePath;
		} catch {
			return null;
		}
	}
	return null;
}

// 仅供列表/对比解析复用 git config --local 的结果。远端 tip 仍逐批读取，写入与发布准入不使用此缓存。
const publicRefByConfig = new Map<string, { version: string; ref: string | null }>();

async function readPublicMainRefForQuery(workspacePath: string): Promise<string | null> {
	const directory = await resolveCommonGitDirectoryPath(workspacePath);
	if (!directory) return publicMainRef(workspacePath);
	const configPath = join(directory, "config");
	const version = async () => {
		const info = await stat(configPath, { bigint: true }).catch(() => null);
		return info ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":") : null;
	};
	const before = await version();
	const cached = publicRefByConfig.get(configPath);
	if (cached && before === cached.version) return cached.ref;
	const ref = await publicMainRef(workspacePath);
	if (before && before === (await version())) {
		publicRefByConfig.set(configPath, { version: before, ref });
		if (publicRefByConfig.size > 256) {
			const oldest = publicRefByConfig.keys().next().value;
			if (oldest !== undefined) publicRefByConfig.delete(oldest);
		}
	}
	return ref;
}

/**
 * 直接从文件系统读取 `refs/remotes/origin/HEAD` 符号引用（symref 永不进入 packed-refs），
 * 避免在常规 `main` 工作区的每轮刷新/查询热路径上多派生一次 `git symbolic-ref` 子进程。
 */
async function readOriginHeadLocalBranchNameWithoutSpawningGit(workspacePath: string): Promise<string | null> {
	const commonGitDir = await resolveCommonGitDirectoryPath(workspacePath);
	if (!commonGitDir) {
		return null;
	}
	try {
		const raw = (await readFile(join(commonGitDir, "refs", "remotes", "origin", "HEAD"), "utf8")).trim();
		const prefix = "ref: refs/remotes/origin/";
		if (!raw.startsWith(prefix)) {
			return null;
		}
		const branchName = raw.slice(prefix.length).trim();
		return branchName || null;
	} catch {
		return null;
	}
}

export type GitCommitAncestryResult = "ancestor" | "not_ancestor" | "git_error";

export interface EffectiveTaskBaseRefResolution {
	/** 卡片上声明的原始 baseRef（已去首尾空白）。 */
	declaredBaseRef: string;
	/** 卡片声明的 baseRef 当前 tip（分支已删除或不可解析时为 null）。 */
	declaredBaseRefTipCommit: string | null;
	/** 实际用于计算 ahead/behind、fork-point 与已集成提交的有效对比基准。 */
	effectiveBaseRef: string;
	/** 有效对比基准的当前 tip commit。 */
	effectiveBaseRefTipCommit: string | null;
	/** 仓库默认本地分支名（仅基于 origin/HEAD、main、master，不猜测任意分支）。 */
	repositoryDefaultBranch: string | null;
	/** 仓库默认本地分支的当前 tip commit。 */
	repositoryDefaultBranchTipCommit: string | null;
	baseRefComparisonTargetKind: RuntimeTaskWorkspaceGitStatusBaseRefComparisonTargetKind;
	/** 有效对比基准是否就是仓库默认分支（用于前端决定是否在卡面显式标出非默认分支名）。 */
	isEffectiveBaseRefRepositoryDefaultBranch: boolean;
}

export interface ResolveEffectiveTaskBaseRefOptions {
	/**
	 * 当 declaredBaseRef 已被删除时，用于核验该任务是否可安全回落到仓库默认分支的锚点提交集合
	 * （例如最后已知的旧 baseRef tip 与创建锚点；所有锚点均须可证位于默认分支历史内）。
	 */
	fallbackAnchorCommitsForDeletedDeclaredBaseRef?: readonly string[];
}

export type EffectiveTaskBaseRefResolver = (
	declaredBaseRef: string,
	options?: ResolveEffectiveTaskBaseRefOptions,
) => Promise<EffectiveTaskBaseRefResolution>;

const RAW_GIT_OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

function normalizeLocalBranchRefName(refName: string): string {
	return refName.startsWith("refs/heads/") ? refName.slice("refs/heads/".length) : refName;
}

function isEligibleLocalBranchNameForDefaultBranchPromotion(declaredBaseRef: string): boolean {
	if (!declaredBaseRef || declaredBaseRef === "HEAD") {
		return false;
	}
	if (
		declaredBaseRef.startsWith("origin/") ||
		declaredBaseRef.startsWith("refs/remotes/") ||
		declaredBaseRef.startsWith("refs/tags/") ||
		RAW_GIT_OBJECT_ID_PATTERN.test(declaredBaseRef)
	) {
		return false;
	}
	return true;
}

export async function readBaseRefTipCommit(workspacePath: string, baseRef: string): Promise<string | null> {
	const result = await runGit(workspacePath, ["rev-parse", "--verify", `${baseRef}^{commit}`]);
	return result.ok && result.stdout ? result.stdout : null;
}

/**
 * 区分「确为祖先」(exit 0)、「确非祖先」(exit 1) 与「Git 执行/对象故障」(其他 exitCode)，
 * 避免瞬时 Git 故障被折叠成 false 而误判历史无关或误删 provenance。
 */
export async function checkGitCommitAncestry(
	workspacePath: string,
	ancestorCommit: string,
	descendantCommit: string,
): Promise<GitCommitAncestryResult> {
	if (ancestorCommit === descendantCommit) {
		return "ancestor";
	}
	const result = await runGit(workspacePath, ["merge-base", "--is-ancestor", ancestorCommit, descendantCommit]);
	if (result.ok) {
		return "ancestor";
	}
	if (result.exitCode === 1) {
		return "not_ancestor";
	}
	return "git_error";
}

/**
 * 解析一个任务当前用于对比的有效 baseRef，并按工作区单周期去重缓存：
 * - 常规任务（declaredBaseRef === 仓库默认分支，如 main）直接读文件检查 `origin/HEAD` 符号引用，
 *   每工作区每周期仅派生 1 次 `git rev-parse --verify main^{commit}`，开销与任务数无关；
 * - 仅对本地分支（`refs/heads/<name>`）启用自动升格，排除 tag、远端跟踪分支与裸 commit SHA；
 * - 原本地分支已合入仓库默认分支且严格落后于它时，自动升格为 `promoted_to_repository_default_branch`；
 * - 原本地分支已删除且任务已知锚点均在默认分支内时，回落为 `fallback_to_repository_default_branch_after_declared_base_ref_missing`；
 * - 未合入的独立特性/发布分支，或刚从默认分支切出且 tip 与默认分支相同的分支，保持原 declaredBaseRef 不变。
 */
export function createEffectiveTaskBaseRefResolver(
	workspacePath: string,
	options?: { useConcurrencyLimiter?: boolean },
): EffectiveTaskBaseRefResolver {
	const runLimited =
		options?.useConcurrencyLimiter === false
			? <T>(task: () => Promise<T>) => task()
			: <T>(task: () => Promise<T>) => workspaceMetadataGitSpawnConcurrencyLimiter(task);

	const tipByRef = new Map<string, Promise<string | null>>();
	const resolveRefTip = (refName: string): Promise<string | null> => {
		const cached = tipByRef.get(refName);
		if (cached) {
			return cached;
		}
		const pending = runLimited(() => readBaseRefTipCommit(workspacePath, refName));
		tipByRef.set(refName, pending);
		return pending;
	};

	const localBranchTipByName = new Map<string, Promise<string | null>>();
	const resolveLocalBranchTip = (branchName: string): Promise<string | null> => {
		const normalized = normalizeLocalBranchRefName(branchName);
		const cached = localBranchTipByName.get(normalized);
		if (cached) {
			return cached;
		}
		const pending = runLimited(() => readBaseRefTipCommit(workspacePath, `refs/heads/${normalized}`));
		localBranchTipByName.set(normalized, pending);
		return pending;
	};

	const ancestryByPair = new Map<string, Promise<GitCommitAncestryResult>>();
	const resolveAncestry = (ancestorCommit: string, descendantCommit: string): Promise<GitCommitAncestryResult> => {
		if (ancestorCommit === descendantCommit) {
			return Promise.resolve("ancestor");
		}
		const key = `${ancestorCommit}\0${descendantCommit}`;
		const cached = ancestryByPair.get(key);
		if (cached) {
			return cached;
		}
		const pending = runLimited(() => checkGitCommitAncestry(workspacePath, ancestorCommit, descendantCommit));
		ancestryByPair.set(key, pending);
		return pending;
	};

	let originHeadBranchNamePromise: Promise<string | null> | null = null;
	const resolveOriginHeadLocalBranchName = (): Promise<string | null> => {
		if (originHeadBranchNamePromise === null) {
			originHeadBranchNamePromise = readOriginHeadLocalBranchNameWithoutSpawningGit(workspacePath);
		}
		return originHeadBranchNamePromise;
	};

	let publicRefPromise: Promise<string | null> | undefined;
	let defaultBranchInfoPromise: Promise<{ branch: string | null; tipCommit: string | null }> | null = null;
	const resolveRepositoryDefaultBranch = (preferredDeclaredRefForDedupe?: {
		normalizedName: string;
		tipCommit: string | null;
	}): Promise<{ branch: string | null; tipCommit: string | null }> => {
		if (defaultBranchInfoPromise === null) {
			defaultBranchInfoPromise = (async () => {
				// 升格和已删分支回落同样需要远端证明，缓存缺失时不得借用本机分支。
				publicRefPromise ??= runLimited(() => readPublicMainRefForQuery(workspacePath));
				const remote = await publicRefPromise;
				if (remote) return { branch: remote, tipCommit: await resolveRefTip(remote) };
				const originHeadBranch = await resolveOriginHeadLocalBranchName();
				const candidates: string[] = [];
				if (originHeadBranch) {
					candidates.push(originHeadBranch);
				}
				if (!candidates.includes("main")) {
					candidates.push("main");
				}
				if (!candidates.includes("master")) {
					candidates.push("master");
				}
				for (const candidate of candidates) {
					// 常见快路径：卡片声明的正是候选默认分支（如 main）且已解析出 tip，直接复用避免额外 rev-parse。
					if (
						preferredDeclaredRefForDedupe &&
						preferredDeclaredRefForDedupe.normalizedName === candidate &&
						preferredDeclaredRefForDedupe.tipCommit !== null
					) {
						return { branch: candidate, tipCommit: preferredDeclaredRefForDedupe.tipCommit };
					}
					// 跨分支探测默认分支时严格限定 refs/heads/<candidate>，避免同名 tag 被误认作本地默认分支。
					const tipCommit = await resolveLocalBranchTip(candidate);
					if (tipCommit !== null) {
						return { branch: candidate, tipCommit };
					}
				}
				return { branch: null, tipCommit: null };
			})();
		}
		return defaultBranchInfoPromise;
	};

	const resolutionByKey = new Map<string, Promise<EffectiveTaskBaseRefResolution>>();

	return (rawDeclaredBaseRef: string, resolveOptions?: ResolveEffectiveTaskBaseRefOptions) => {
		const declaredBaseRef = rawDeclaredBaseRef.trim();
		const fallbackAnchors = [
			...new Set((resolveOptions?.fallbackAnchorCommitsForDeletedDeclaredBaseRef ?? []).filter(Boolean)),
		];
		const cacheKey = `${declaredBaseRef}\0${fallbackAnchors.join(",")}`;
		const cached = resolutionByKey.get(cacheKey);
		if (cached) {
			return cached;
		}
		const pending = (async (): Promise<EffectiveTaskBaseRefResolution> => {
			const normalizedDeclaredRef = normalizeLocalBranchRefName(declaredBaseRef);
			if (normalizedDeclaredRef === "main") {
				publicRefPromise ??= runLimited(() => readPublicMainRefForQuery(workspacePath));
				const remote = await publicRefPromise;
				if (remote) {
					const tip = await resolveRefTip(remote);
					return {
						declaredBaseRef,
						declaredBaseRefTipCommit: tip,
						effectiveBaseRef: remote,
						effectiveBaseRefTipCommit: tip,
						repositoryDefaultBranch: remote,
						repositoryDefaultBranchTipCommit: tip,
						baseRefComparisonTargetKind: "declared_base_ref",
						isEffectiveBaseRefRepositoryDefaultBranch: true,
					};
				}
			}
			const declaredBaseRefTipCommit = declaredBaseRef ? await resolveRefTip(declaredBaseRef) : null;
			const defaultBranchInfo = await resolveRepositoryDefaultBranch({
				normalizedName: normalizedDeclaredRef,
				tipCommit: declaredBaseRefTipCommit,
			});
			const repositoryDefaultBranch = defaultBranchInfo.branch;
			const repositoryDefaultBranchTipCommit = defaultBranchInfo.tipCommit;

			if (repositoryDefaultBranch !== null && normalizedDeclaredRef === repositoryDefaultBranch) {
				return {
					declaredBaseRef,
					declaredBaseRefTipCommit,
					effectiveBaseRef: declaredBaseRef,
					effectiveBaseRefTipCommit: declaredBaseRefTipCommit ?? repositoryDefaultBranchTipCommit,
					repositoryDefaultBranch,
					repositoryDefaultBranchTipCommit,
					baseRefComparisonTargetKind: "declared_base_ref",
					isEffectiveBaseRefRepositoryDefaultBranch: true,
				};
			}

			if (
				repositoryDefaultBranch !== null &&
				repositoryDefaultBranchTipCommit !== null &&
				isEligibleLocalBranchNameForDefaultBranchPromotion(declaredBaseRef)
			) {
				if (declaredBaseRefTipCommit !== null) {
					// 仅当 declaredBaseRef 确为本地分支（refs/heads/<name>）且严格落后于并已被合入默认分支时才自动升格；
					// tag、非 origin 远端分支、裸 SHA、刚切出的新分支（tip === defaultTip）与未合入分支均不升格。
					const localDeclaredBranchTip = await resolveLocalBranchTip(normalizedDeclaredRef);
					if (
						localDeclaredBranchTip !== null &&
						localDeclaredBranchTip !== repositoryDefaultBranchTipCommit &&
						(await resolveAncestry(localDeclaredBranchTip, repositoryDefaultBranchTipCommit)) === "ancestor"
					) {
						return {
							declaredBaseRef,
							declaredBaseRefTipCommit: localDeclaredBranchTip,
							effectiveBaseRef: repositoryDefaultBranch,
							effectiveBaseRefTipCommit: repositoryDefaultBranchTipCommit,
							repositoryDefaultBranch,
							repositoryDefaultBranchTipCommit,
							baseRefComparisonTargetKind: "promoted_to_repository_default_branch",
							isEffectiveBaseRefRepositoryDefaultBranch: true,
						};
					}
				} else if (fallbackAnchors.length > 0) {
					// 原本地分支已删除：只有该任务全部已知基准锚点（含最近已知的旧 base tip 与创建锚点）都确在默认分支历史内，
					// 才回落到默认分支，并诚实标记为 missing-branch fallback，不冒充「已证明原分支合入」。
					let allFallbackAnchorsInDefaultBranch = true;
					for (const anchorCommit of fallbackAnchors) {
						if ((await resolveAncestry(anchorCommit, repositoryDefaultBranchTipCommit)) !== "ancestor") {
							allFallbackAnchorsInDefaultBranch = false;
							break;
						}
					}
					if (allFallbackAnchorsInDefaultBranch) {
						return {
							declaredBaseRef,
							declaredBaseRefTipCommit: null,
							effectiveBaseRef: repositoryDefaultBranch,
							effectiveBaseRefTipCommit: repositoryDefaultBranchTipCommit,
							repositoryDefaultBranch,
							repositoryDefaultBranchTipCommit,
							baseRefComparisonTargetKind:
								"fallback_to_repository_default_branch_after_declared_base_ref_missing",
							isEffectiveBaseRefRepositoryDefaultBranch: true,
						};
					}
				}
			}

			return {
				declaredBaseRef,
				declaredBaseRefTipCommit,
				effectiveBaseRef: declaredBaseRef,
				effectiveBaseRefTipCommit: declaredBaseRefTipCommit,
				repositoryDefaultBranch,
				repositoryDefaultBranchTipCommit,
				baseRefComparisonTargetKind: "declared_base_ref",
				isEffectiveBaseRefRepositoryDefaultBranch:
					repositoryDefaultBranch !== null && normalizedDeclaredRef === repositoryDefaultBranch,
			};
		})();
		resolutionByKey.set(cacheKey, pending);
		return pending;
	};
}

export async function resolveEffectiveTaskBaseRef(
	workspacePath: string,
	declaredBaseRef: string,
	options?: ResolveEffectiveTaskBaseRefOptions,
): Promise<EffectiveTaskBaseRefResolution> {
	const resolver = createEffectiveTaskBaseRefResolver(workspacePath, { useConcurrencyLimiter: false });
	return await resolver(declaredBaseRef, options);
}
