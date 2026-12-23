import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { LocalDeploymentExecutionManifest } from "./local-deployment-execution-contract";
import {
	acceptLocalDeploymentActiveRelease,
	localDeploymentActiveReleaseSchema,
	readLocalDeploymentAcceptedRelease,
	readLocalDeploymentActiveRelease,
	sealLocalDeploymentRelease,
	switchLocalDeploymentActiveRelease,
	verifyLocalDeploymentRelease,
	verifyLocalDeploymentReleasePublished,
} from "./local-deployment-release";
import {
	verifyLocalDeploymentInstalledReleaseLaunchers,
	verifyLocalDeploymentStableReleaseLauncher,
} from "./local-deployment-release-launcher";
import {
	assertLocalRedeploymentNotRevoked,
	assertLocalRedeploymentOwnerStillEligible,
	type FrozenLocalRedeploymentRequest,
	LocalRedeploymentIdentityMismatch,
	readLocalRedeploymentJson,
	writeLocalRedeploymentJson,
} from "./local-redeployment-preparation";
import { queryLocalRedeploymentRuntime } from "./local-redeployment-state-preservation";
import { localRedeploymentStorageReleaseSchema } from "./local-redeployment-storage-compatibility";

const preparedReleaseFilename = "prepared-versioned-release.json";
const preparedReleaseSchema = z.strictObject({
	requestSha256: z.string().regex(/^[a-f0-9]{64}$/u),
	previousPointer: localDeploymentActiveReleaseSchema,
	releaseId: z.string().regex(/^[a-f0-9]{64}$/u),
});

function versionedReleaseRoot(frozen: FrozenLocalRedeploymentRequest) {
	const versioned = frozen.request.versionedRelease;
	if (!versioned) throw new Error("执行未绑定版本化发布目录");
	return versioned.releaseRootDirectoryPath;
}

export async function verifyBoundVersionedReleaseLauncher(
	frozen: FrozenLocalRedeploymentRequest,
	checkInstalledCli = false,
) {
	const request = frozen.request;
	const launcher = request.serviceLaunch.command[1];
	if (!launcher || request.serviceLaunch.command[0] !== request.deploymentNodeBinaryPath)
		throw new LocalRedeploymentIdentityMismatch("版本化发布必须绑定已安装的稳定服务入口");
	const binding = {
		releaseRootDirectoryPath: versionedReleaseRoot(frozen),
		launcherDirectoryPath: dirname(launcher),
		deploymentNodeBinaryPath: request.deploymentNodeBinaryPath,
		legacyEntrypointPath: join(request.distributionDirectoryPath, "cli.js"),
	};
	const receipt = checkInstalledCli
		? await verifyLocalDeploymentInstalledReleaseLaunchers(binding, request.serviceLaunch.command)
		: await verifyLocalDeploymentStableReleaseLauncher(binding);
	if (receipt.serviceCommandPrefix.some((arg, index) => arg !== request.serviceLaunch.command[index]))
		throw new LocalRedeploymentIdentityMismatch("实际服务命令与稳定发布入口不匹配");
	return receipt;
}

export async function prepareBoundVersionedRelease(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	manifest: LocalDeploymentExecutionManifest,
) {
	const root = versionedReleaseRoot(frozen);
	await verifyBoundVersionedReleaseLauncher(frozen, true);
	const receiptPath = join(directory, preparedReleaseFilename);
	if ((await readLocalRedeploymentJson(receiptPath)) !== null)
		return readBoundVersionedRelease(directory, frozen, manifest);
	const [active, accepted] = await Promise.all([
		readLocalDeploymentActiveRelease(root),
		readLocalDeploymentAcceptedRelease(root),
	]);
	if (!active || active.revision !== accepted?.revision || active.releaseId !== accepted.releaseId)
		throw new LocalRedeploymentIdentityMismatch("版本化快路径需要已验收且可启动的上一完整版本");
	await verifyLocalDeploymentRelease(root, active.releaseId);
	await assertLocalRedeploymentOwnerStillEligible(directory, frozen);
	assertLocalRedeploymentNotRevoked(directory);
	const release = await sealLocalDeploymentRelease({
		releaseRootDirectoryPath: root,
		candidateCheckoutPath: manifest.sourceCheckoutPath,
		candidateSourceCommit: manifest.candidateSourceCommit,
		candidateDistributionSha256: manifest.candidateDistributionSha256,
		deploymentNodeBinaryPath: manifest.deploymentNodeBinaryPath,
		npmCliEntrypointPath: frozen.npmCliEntrypointPath,
	});
	if (release.releaseId === active.releaseId)
		throw new LocalRedeploymentIdentityMismatch("活动版本与候选相同，需要核对既有完整发布回执");
	const receipt = { requestSha256: frozen.requestSha256, previousPointer: active, releaseId: release.releaseId };
	assertLocalRedeploymentNotRevoked(directory);
	await writeLocalRedeploymentJson(receiptPath, receipt);
	return readBoundVersionedRelease(directory, frozen, manifest);
}

export async function readBoundVersionedRelease(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	manifest: LocalDeploymentExecutionManifest,
) {
	const root = versionedReleaseRoot(frozen);
	const receipt = preparedReleaseSchema.parse(
		await readLocalRedeploymentJson(join(directory, preparedReleaseFilename)),
	);
	if (receipt.requestSha256 !== frozen.requestSha256)
		throw new LocalRedeploymentIdentityMismatch("快路径发布单元与原部署请求不匹配");
	const [candidate, previous] = await Promise.all([
		verifyLocalDeploymentRelease(root, receipt.releaseId),
		verifyLocalDeploymentRelease(root, receipt.previousPointer.releaseId),
	]);
	if (
		candidate.sourceCommit !== manifest.candidateSourceCommit ||
		candidate.distributionSha256 !== manifest.candidateDistributionSha256 ||
		candidate.nodeBinaryPath !== (await realpath(manifest.deploymentNodeBinaryPath))
	)
		throw new LocalRedeploymentIdentityMismatch("快路径发布单元与本次冻结候选不匹配");
	return { ...receipt, root, candidate, previous };
}

type BoundVersionedRelease = Awaited<ReturnType<typeof readBoundVersionedRelease>>;

export function versionedReleaseStorageIdentity(release: BoundVersionedRelease["candidate"]) {
	return localRedeploymentStorageReleaseSchema.parse({
		releaseId: release.releaseId,
		sourceCommit: release.sourceCommit,
		releaseDirectoryPath: release.releaseDirectoryPath,
		distributionDirectoryPath: release.distributionDirectoryPath,
		distributionSha256: release.distributionSha256,
	});
}

export async function readVerifiedVersionedRuntime(
	frozen: FrozenLocalRedeploymentRequest,
	release: BoundVersionedRelease["candidate"],
	expectedProcessId: number,
) {
	const launcher = await verifyBoundVersionedReleaseLauncher(frozen);
	const diagnostic = z
		.object({
			runtimeProcessId: z.number().int().positive(),
			runtimeIdentity: z.object({ runtimeHomeDirectoryPath: z.string(), runtimePort: z.number() }),
			runtimeLoadedEntrypointPath: z.string(),
			runtimeLoadedEntrypointSha256: z.string(),
			runtimeNodeBinaryPath: z.string(),
			runtimeReleaseLauncherPath: z.string(),
		})
		.parse(await queryLocalRedeploymentRuntime(frozen.request, "runtime.getAgentSessionPtyHostDiagnostics"));
	if (
		diagnostic.runtimeProcessId !== expectedProcessId ||
		diagnostic.runtimeIdentity.runtimeHomeDirectoryPath !== frozen.request.runtimeIdentity.runtimeHomeDirectoryPath ||
		diagnostic.runtimeIdentity.runtimePort !== frozen.request.runtimeIdentity.runtimePort ||
		diagnostic.runtimeLoadedEntrypointPath !== join(release.distributionDirectoryPath, "cli.js") ||
		diagnostic.runtimeLoadedEntrypointSha256 !== release.entrypointSha256 ||
		diagnostic.runtimeNodeBinaryPath !== release.nodeBinaryPath ||
		diagnostic.runtimeReleaseLauncherPath !== launcher.launcherPath
	)
		throw new LocalRedeploymentIdentityMismatch("实际监听进程未加载绑定的版本、Node 和稳定入口");
	return diagnostic;
}

export async function publishBoundVersionedRelease(input: {
	directory: string;
	release: BoundVersionedRelease;
	assertMayWrite: (switching?: boolean) => Promise<void>;
	guardPublication: (write: () => Promise<void>) => Promise<void>;
}) {
	return switchLocalDeploymentActiveRelease({
		executionDirectory: input.directory,
		releaseRootDirectoryPath: input.release.root,
		expected: input.release.previousPointer,
		releaseId: input.release.releaseId,
		assertMayWrite: input.assertMayWrite,
		guardPublication: input.guardPublication,
	});
}

export async function acceptBoundVersionedRelease(input: {
	directory: string;
	frozen: FrozenLocalRedeploymentRequest;
	release: BoundVersionedRelease;
	expectedProcessId: number;
	assertMayWrite: () => Promise<void>;
}) {
	const pointer = await verifyLocalDeploymentReleasePublished({
		executionDirectory: input.directory,
		releaseRootDirectoryPath: input.release.root,
		releaseId: input.release.releaseId,
	});
	if (!pointer) throw new LocalRedeploymentIdentityMismatch("活动指针不再属于本次部署");
	const diagnostic = await readVerifiedVersionedRuntime(
		input.frozen,
		input.release.candidate,
		input.expectedProcessId,
	);
	await acceptLocalDeploymentActiveRelease({
		releaseRootDirectoryPath: input.release.root,
		expected: pointer,
		observedEntrypointPath: diagnostic.runtimeLoadedEntrypointPath,
		observedEntrypointSha256: diagnostic.runtimeLoadedEntrypointSha256,
		observedNodeBinaryPath: diagnostic.runtimeNodeBinaryPath,
		assertMayWrite: input.assertMayWrite,
	});
	return diagnostic;
}
