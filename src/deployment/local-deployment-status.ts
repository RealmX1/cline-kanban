import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import packageJson from "../../package.json" with { type: "json" };
import type { LocalDeploymentStatusSnapshot } from "../core/api-contract";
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
import { runGit } from "../workspace/git-utils";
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
	const [distance, greenDistance] = await Promise.all([
		deployment && green ? deploymentDistance(repo, deployment.commit, green.commit).catch(() => null) : null,
		originMain && green ? deploymentDistance(repo, green.commit, originMain.commit).catch(() => null) : null,
	]);
	return { packageVersion: packageJson.version, platformKey, deployment, green, distance, originMain, greenDistance };
}

// 同一工作区的并发刷新共享一次读取。打开详情只跳过已完成的缓存。
const cache = new Map<string, { expires: number; result: Promise<LocalDeploymentStatusSnapshot> }>();
export function readLocalDeploymentStatus(scope: Scope, refresh = false) {
	const key = JSON.stringify([scope.workspaceId, scope.workspacePath]);
	const previous = cache.get(key);
	if (previous && (previous.expires === Infinity || (!refresh && previous.expires > Date.now())))
		return previous.result;
	const entry = { expires: Infinity, result: inspect(scope) };
	if (cache.size >= 16) cache.delete(cache.keys().next().value ?? "");
	cache.set(key, entry);
	void entry.result.then(
		() => {
			entry.expires = Date.now() + 15000;
		},
		() => {
			if (cache.get(key) === entry) cache.delete(key);
		},
	);
	return entry.result;
}
