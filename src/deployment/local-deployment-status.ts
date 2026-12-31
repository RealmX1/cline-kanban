import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import packageJson from "../../package.json" with { type: "json" };
import type { LocalDeploymentComparisonRequest, LocalDeploymentStatusSnapshot } from "../core/api-contract";
import { createNonInteractiveGitEnv, readRefOid, resolveRepositoryGitIdentity } from "../cross-device-sync/git-refs";
import { digest, PUBLIC_REF_PREFIX, publicMainRef } from "../cross-device-sync/public-first";
import { effectiveTrainWatermark } from "../mainline-test-train/effective-train-watermark";
import { readPlatformMainlineTrainStateDetailed } from "../mainline-test-train/mainline-test-train-watermark-store";
import {
	RUNTIME_LOADED_ENTRYPOINT_PATH,
	RUNTIME_LOADED_ENTRYPOINT_SHA256,
	RUNTIME_LOADED_WEB_INDEX_SHA256,
} from "../state/runtime-loaded-entrypoint-identity";
import { validationPlatformKey } from "../validation-cache/shared-validation-receipt-store";
import { parseGitHubRepositorySlugFromRemoteUrl } from "../workspace/git-private-backup-mirror";
import { filterLocalExistingGitCommitOids, runGit } from "../workspace/git-utils";
import { readDeployMarker } from "./deploy-marker";
import { LOCAL_DEPLOYMENT_RELEASES_SUBDIRECTORY, readLoadedReleaseCommit } from "./local-deployment-release";
import {
	findActiveDeploymentGroupOfWorkspace,
	readPostDeployVerificationStateSnapshot,
} from "./post-deploy-verification-state";

type Scope = { workspacePath: string; workspaceId: string };
const baseRef = "main";
const platformKey = validationPlatformKey();
const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

// 版本化发布以实际加载的发布目录为准。旧布局则核对登记的检出、CLI 和网页入口，不能仅凭包版本推断。
let verifiedLegacyDeployment: string | undefined;
async function loadedDeployment({ workspaceId }: Scope) {
	const entry = RUNTIME_LOADED_ENTRYPOINT_PATH;
	const hash = RUNTIME_LOADED_ENTRYPOINT_SHA256;
	if (!entry || !hash) return null;
	const group = findActiveDeploymentGroupOfWorkspace(await readPostDeployVerificationStateSnapshot(), workspaceId);
	if (!group || !commitPattern.test(group.deployedSourceCommit)) return null;
	const deployment = { commit: group.deployedSourceCommit, deployedAtIso: group.deployedAtIso };
	const installation = dirname(dirname(entry));
	if (basename(dirname(installation)) === LOCAL_DEPLOYMENT_RELEASES_SUBDIRECTORY) {
		return (await readLoadedReleaseCommit(entry, hash)) === deployment.commit ? deployment : null;
	}
	const key = JSON.stringify([workspaceId, group.deploymentId, deployment.commit]);
	if (verifiedLegacyDeployment === key) return deployment;
	const marker = await readDeployMarker({ requireValid: true });
	if (
		!marker ||
		marker.deploymentId !== group.deploymentId ||
		marker.deployedSourceCommit !== deployment.commit ||
		!RUNTIME_LOADED_WEB_INDEX_SHA256
	)
		return null;
	if ((await readRefOid(marker.sourceCheckoutPath, "HEAD")) !== deployment.commit) return null;
	const fingerprint = async (file: string) =>
		createHash("sha256")
			.update(await readFile(join(marker.sourceCheckoutPath, "dist", file)))
			.digest("hex");
	if (
		(await fingerprint("web-ui/index.html")) !== RUNTIME_LOADED_WEB_INDEX_SHA256 ||
		(await fingerprint("cli.js")) !== hash
	)
		return null;
	verifiedLegacyDeployment = key;
	return deployment;
}

type OriginObservation = NonNullable<LocalDeploymentStatusSnapshot["originMain"]>;
const observations = new Map<string, OriginObservation>();

// 只核对实际读取地址。独立的 push URL、发布开关不影响读取。
async function originSource(repo: string) {
	const ref = await publicMainRef(repo);
	const result = await runGit(repo, ["remote", "get-url", "--all", "origin"], { trimStdout: false });
	const url = result.stdout.replace(/\n$/u, "");
	if (
		!result.ok ||
		/[\r\n]/u.test(url) ||
		parseGitHubRepositorySlugFromRemoteUrl(url)?.toLowerCase() !== "realmx1/cline-kanban"
	)
		return null;
	const key = digest(url);
	if (ref && ref !== PUBLIC_REF_PREFIX + key + "/origin/main") return null;
	return { key, ref };
}
async function observeOrigin(repo: string, key: string) {
	const result = await runGit(repo, ["ls-remote", "--refs", "origin", "refs/heads/main"], {
		env: createNonInteractiveGitEnv(),
		timeoutMs: 5000,
	}).catch(() => null);
	const commit = result?.ok ? /^([a-f0-9]+)\s+refs\/heads\/main$/u.exec(result.stdout)?.[1] : null;
	if (!commit || !commitPattern.test(commit)) {
		const previous = observations.get(key);
		return previous ? { ...previous, stale: true } : null;
	}
	const observed = { commit, observedAtIso: new Date().toISOString(), stale: false };
	if (observations.size >= 16) observations.delete(observations.keys().next().value ?? "");
	observations.set(key, observed);
	return observed;
}

// null 是确认未启用 Remote-first，undefined 表示来源核对失败，只能展示本机绿证。
async function readGreen(repositoryPath: string, origin: OriginObservation | null, ref: string | null | undefined) {
	const identity = await resolveRepositoryGitIdentity(repositoryPath);
	if (!identity) return null;
	const state = await readPlatformMainlineTrainStateDetailed({
		gitCommonDirectory: identity.commonDirectory,
		baseRef,
		platformKey,
	});
	if (state.corruptedReason) return null;
	const watermark = state.slot.kind === "valid" ? state.slot.value.watermark : null;
	const targetCommitSha =
		origin &&
		!origin.stale &&
		(
			await runGit(repositoryPath, ["--no-replace-objects", "cat-file", "-e", origin.commit + "^{commit}"], {
				env: createNonInteractiveGitEnv({ GIT_NO_LAZY_FETCH: "1" }),
				timeoutMs: 3000,
			})
		).ok
			? origin.commit
			: ref === undefined
				? null
				: await readRefOid(repositoryPath, ref ?? "refs/heads/main");
	const green = targetCommitSha
		? await effectiveTrainWatermark({
				repositoryPath,
				baseRef,
				platformKey,
				targetCommitSha,
				watermark,
				latestRun: state.latestRun?.kind === "valid" ? state.latestRun.value : null,
				cachedOnly: true,
			})
		: watermark;
	return green && commitPattern.test(green.lastGreenCommitSha)
		? { commit: green.lastGreenCommitSha, verifiedAtIso: green.verifiedAtIso }
		: null;
}

export async function deploymentDistance(repo: string, deployed: string, green: string) {
	if (!commitPattern.test(deployed) || !commitPattern.test(green)) return null;
	if (deployed === green) return { ahead: 0, behind: 0 };
	const shallow = await runGit(repo, ["rev-parse", "--is-shallow-repository"], { timeoutMs: 3000 });
	if (!shallow.ok || shallow.stdout !== "false") return null;
	const result = await runGit(
		repo,
		["--no-replace-objects", "rev-list", "--left-right", "--count", `${deployed}...${green}`, "--"],
		{ timeoutMs: 5000, env: createNonInteractiveGitEnv({ GIT_NO_LAZY_FETCH: "1" }) },
	);
	if (!result.ok || !/^\d+\s+\d+$/u.test(result.stdout)) return null;
	const [ahead, behind] = result.stdout.split(/\s+/u).map(Number);
	return ahead === undefined || behind === undefined ? null : { ahead, behind };
}

async function inspect(scope: Scope): Promise<LocalDeploymentStatusSnapshot> {
	const repo = scope.workspacePath;
	const origin = await runGit(repo, ["config", "--get", "remote.origin.url"]);
	if (!origin.ok || parseGitHubRepositorySlugFromRemoteUrl(origin.stdout)?.toLowerCase() !== "realmx1/cline-kanban")
		return { packageVersion: packageJson.version, platformKey, deployment: null, green: null, distance: null };
	const source = await originSource(repo).catch(() => null);
	const [deployment, originMain] = await Promise.all([
		loadedDeployment(scope).catch(() => null),
		source ? observeOrigin(repo, source.key).catch(() => null) : null,
	]);
	const green = await readGreen(repo, originMain, source?.ref).catch(() => null);
	const existing = await filterLocalExistingGitCommitOids(
		repo,
		[deployment?.commit, green?.commit, originMain?.commit].filter((sha): sha is string => !!sha),
	);
	const commitTimes: Record<string, string> = {};
	if (existing.length) {
		const dates = await runGit(
			repo,
			["--no-replace-objects", "log", "--no-walk", "--format=%H %ct", ...existing, "--"],
			localOptions(),
		);
		if (dates.ok)
			for (const line of dates.stdout.split("\n")) {
				const [sha, seconds] = line.split(" ");
				const date = new Date(Number(seconds) * 1000);
				if (sha && Number.isFinite(date.getTime())) commitTimes[sha] = date.toISOString();
			}
	}
	const shallow = await runGit(repo, ["rev-parse", "--is-shallow-repository"], localOptions());
	const pairs = [
		["deploymentGreen", deployment, green],
		["greenOrigin", green, originMain],
		["deploymentOrigin", deployment, originMain],
	] as const;
	const results = await Promise.all(
		pairs.map(async ([pair, left, right]) => {
			if (!left || !right) return null;
			const range = { pair, left: left.commit, right: right.commit };
			const history =
				left.commit === right.commit
					? emptyHistory()
					: shallow.ok &&
							shallow.stdout === "false" &&
							existing.includes(left.commit) &&
							existing.includes(right.commit)
						? await readDeploymentHistory(repo, range)
						: null;
			const raw = history?.raw ?? null;
			const relation: NonNullable<LocalDeploymentStatusSnapshot["comparisons"]>[number]["relation"] = !raw
				? "unknown"
				: raw.ahead && raw.behind
					? "diverged"
					: raw.ahead
						? "ahead"
						: raw.behind
							? "behind"
							: "same";
			return {
				raw,
				comparison: {
					...range,
					relation,
					effective: history ? { ahead: history.left.length, behind: history.right.length } : null,
				},
			} as const;
		}),
	);
	return {
		packageVersion: packageJson.version,
		platformKey,
		deployment,
		green,
		originMain,
		commitTimes,
		distance: results[0]?.raw ?? null,
		greenDistance: results[1]?.raw ?? null,
		comparisons: results.flatMap((r) => (r ? [r.comparison] : [])),
	};
}

// 同一工作区的并发刷新共享一次读取。打开详情只跳过已完成的缓存。
const cache = new Map<
	string,
	{ expires: number; result: Promise<LocalDeploymentStatusSnapshot>; published?: LocalDeploymentStatusSnapshot }
>();
export function readLocalDeploymentStatus(scope: Scope, refresh = false) {
	const key = JSON.stringify([scope.workspaceId, scope.workspacePath]);
	const previous = cache.get(key);
	if (previous && (previous.expires === Infinity || (!refresh && previous.expires > Date.now())))
		return previous.result;
	const entry = { expires: Infinity, result: inspect(scope), published: previous?.published };
	if (cache.size >= 16) cache.delete(cache.keys().next().value ?? "");
	cache.set(key, entry);
	void entry.result.then(
		(snapshot) => {
			entry.published = snapshot;
			entry.expires = Date.now() + 15000;
		},
		() => {
			if (cache.get(key) === entry) cache.delete(key);
		},
	);
	return entry.result;
}

function localOptions() {
	return { timeoutMs: 5000, env: createNonInteractiveGitEnv({ GIT_NO_LAZY_FETCH: "1" }) };
}
function emptyHistory() {
	return { raw: { ahead: 0, behind: 0 }, left: [] as string[], right: [] as string[] };
}
// --raw 的每条文件变化以冒号开头，路径中的换行由 Git 转义。合并节点只参加拓扑判定。
export async function readDeploymentHistory(
	repo: string,
	{ left, right }: Pick<LocalDeploymentComparisonRequest, "left" | "right">,
) {
	if (!commitPattern.test(left) || !commitPattern.test(right)) return null;
	const log = await runGit(
		repo,
		[
			"--no-replace-objects",
			"log",
			"--left-right",
			"--raw",
			"--root",
			"--no-renames",
			"--diff-merges=off",
			"--no-color",
			"--no-ext-diff",
			"--no-textconv",
			"--format=%m%H %P",
			left + "..." + right,
			"--",
		],
		localOptions(),
	);
	if (!log.ok) return null;
	const result = emptyHistory();
	let current: string | undefined;
	let side = result.left;
	for (const line of log.stdout.split("\n")) {
		if (!line) continue;
		if (line.startsWith(":")) {
			if (current) side.push(current);
			current = undefined;
			continue;
		}
		const [sha, ...parents] = line.slice(1).trim().split(" ");
		if (!sha || !commitPattern.test(sha) || !["<", ">"].includes(line[0] ?? "")) return null;
		const ahead = line.startsWith("<");
		result.raw[ahead ? "ahead" : "behind"]++;
		side = ahead ? result.left : result.right;
		current = parents.length < 2 ? sha : undefined;
	}
	return result;
}

// 区间查询不能触发远端观测，更不能根据请求构造任意 revision。
export function currentDeploymentComparison(scope: Scope, input: LocalDeploymentComparisonRequest) {
	const entry = cache.get(JSON.stringify([scope.workspaceId, scope.workspacePath]));
	const status = entry?.published;
	return status?.comparisons?.find(
		(c) => c.pair === input.pair && c.left === input.left && c.right === input.right && c.effective,
	);
}
