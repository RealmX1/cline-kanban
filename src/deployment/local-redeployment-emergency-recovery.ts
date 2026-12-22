import { readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
	localDeploymentPublishedCliEntrypointIsExecutable,
	verifyLocalDeploymentPublishedFiles,
} from "./local-deployment-distribution-manifest";
import type { LocalDeploymentExecutionManifest } from "./local-deployment-execution-contract";
import { verifyLocalDeploymentReleasePublished } from "./local-deployment-release";
import { readEmergencyConsumption } from "./local-redeployment-emergency-authorization";
import {
	type FrozenLocalRedeploymentRequest,
	LocalRedeploymentIdentityMismatch,
	readLocalRedeploymentJson,
} from "./local-redeployment-preparation";
import { readBoundVersionedRelease } from "./local-redeployment-versioned-release";

/** 消费本身不代表切版。只有同一执行的指针代际、或发布命令意图加线上完整文件都吻合，才允许收尾。 */
export async function emergencyPublicationAlreadyApplied(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	manifest: LocalDeploymentExecutionManifest,
) {
	try {
		const { request } = frozen;
		const receipt = await readEmergencyConsumption(request);
		if (!receipt) return false;
		const mismatch = new LocalRedeploymentIdentityMismatch("紧急授权已消费，但无法确认本次执行的切版效果，禁止重放");
		if (
			receipt.reference !== request.emergencyAuthorizationUtteranceId ||
			receipt.executionDirectory !== (await realpath(directory)) ||
			receipt.requestSha256 !== frozen.requestSha256 ||
			receipt.candidateDistributionSha256 !== manifest.candidateDistributionSha256 ||
			receipt.grant.executionId !== request.executionId ||
			receipt.grant.candidateSourceCommit !== request.candidateSourceCommit ||
			manifest.executionId !== request.executionId ||
			manifest.candidateSourceCommit !== request.candidateSourceCommit ||
			manifest.schemaVersion !== 2 ||
			manifest.redeploymentRequestSha256 !== frozen.requestSha256
		)
			throw mismatch;
		if (request.versionedRelease) {
			const release = await readBoundVersionedRelease(directory, frozen, manifest);
			if (
				await verifyLocalDeploymentReleasePublished({
					executionDirectory: directory,
					releaseRootDirectoryPath: release.root,
					releaseId: release.releaseId,
				})
			)
				return true;
			throw mismatch;
		}
		if (
			request.distributionDirectoryPath !== manifest.distributionDirectoryPath ||
			!(await verifyLocalDeploymentPublishedFiles(manifest)) ||
			!(await localDeploymentPublishedCliEntrypointIsExecutable(request.distributionDirectoryPath))
		)
			throw mismatch;
		const originals = join(directory, "standard-command-originals");
		for (const name of await readdir(originals)) {
			if (!name.startsWith("promote-bound-candidate-")) continue;
			const intent = z
				.object({ requestSha256: z.string(), startedAtEpochMs: z.number(), command: z.array(z.string()) })
				.safeParse(await readLocalRedeploymentJson(join(originals, name, "intent.json")));
			if (
				intent.success &&
				intent.data.requestSha256 === frozen.requestSha256 &&
				intent.data.startedAtEpochMs >= receipt.consumedAtEpochMs &&
				intent.data.command.at(-2) === "--distribution-directory" &&
				intent.data.command.at(-1) === request.distributionDirectoryPath
			)
				return true;
		}
		throw mismatch;
	} catch (error) {
		if (error instanceof LocalRedeploymentIdentityMismatch) throw error;
		throw new LocalRedeploymentIdentityMismatch("无法核验紧急发布恢复证据，禁止重放");
	}
}
