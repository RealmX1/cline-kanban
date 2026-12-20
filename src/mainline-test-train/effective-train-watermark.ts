import { readVerifiedRemoteTrainGreen } from "../cross-device-sync/train-integration";
import { tryRunGit } from "../validation-cache/validation-cache-io";
import type { MainlineTrainRunRecord, PlatformGreenWatermark } from "./mainline-test-train-watermark-store";

export { matchesRemoteWebEvidence } from "../cross-device-sync/train-proofs";

/** 远端只补充尚未覆盖的基线。本地真实失败、分叉或较新的本地绿证均优先保留。 */
export async function effectiveTrainWatermark(options: {
	repositoryPath: string;
	baseRef: string;
	platformKey: string;
	targetCommitSha: string;
	watermark: PlatformGreenWatermark | null;
	latestRun: MainlineTrainRunRecord | null;
	env?: NodeJS.ProcessEnv;
	cachedOnly?: boolean;
}): Promise<PlatformGreenWatermark | null> {
	const { repositoryPath, watermark, latestRun, env } = options;
	if (latestRun?.status === "failed") return watermark;
	const remote = await readVerifiedRemoteTrainGreen({ ...options, repoPath: repositoryPath });
	if (!remote || !watermark) return remote ?? watermark;
	if (watermark.lastGreenCommitSha === remote.lastGreenCommitSha) {
		if (
			watermark.lastGreenTreeOid !== remote.lastGreenTreeOid ||
			watermark.lastGreenContentManifestSha256 !== remote.lastGreenContentManifestSha256 ||
			(watermark.environmentKeySha256 === remote.environmentKeySha256 &&
				Date.parse(watermark.verifiedAtIso) > Date.parse(remote.verifiedAtIso))
		)
			return watermark;
		return remote;
	}
	return tryRunGit(
		repositoryPath,
		["--no-replace-objects", "merge-base", "--is-ancestor", watermark.lastGreenCommitSha, remote.lastGreenCommitSha],
		env,
	) === null
		? watermark
		: remote;
}
