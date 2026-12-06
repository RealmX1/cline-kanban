import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { getRuntimeFetch } from "../core/runtime-endpoint";
import { localDeploymentGlobalCliLinkMatchesPublishedEntrypoint } from "./local-deployment-distribution-manifest";
import type { LocalDeploymentExecutionManifest } from "./local-deployment-execution-contract";
import {
	localDeploymentNativeProcessIdentitySchema,
	readLocalDeploymentNativeProcessIdentity,
} from "./local-deployment-process-identity";
import { readLocalRedeploymentJson } from "./local-redeployment-preparation";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const runtimeGenerationSchema = z.object({
	processId: z.number().int().positive(),
	nativeIdentity: localDeploymentNativeProcessIdentitySchema.optional(),
	processStartTimeText: z.string().min(1),
	entrypointSha256: digest,
	entrypointPath: z.string().optional(),
	nodeBinaryPath: z.string().optional(),
});
const receiptSchema = z.object({
	requestSha256: digest,
	candidateDistributionSha256: digest,
	runtimeGeneration: runtimeGenerationSchema,
});

export async function assertLegacyDeploymentRollbackRestored(
	executionDirectory: string,
	manifest: LocalDeploymentExecutionManifest,
): Promise<void> {
	const previous = join(await realpath(executionDirectory), "preserved-previous-distribution");
	const receipt = z
		.object({ previousBuild: z.string(), previousEntrypointSha256: digest })
		.parse(await readLocalRedeploymentJson(join(executionDirectory, "previous-distribution-backup.json")));
	const readEntrypointDigest = async (directory: string) =>
		createHash("sha256")
			.update(await readFile(join(directory, "cli.js")))
			.digest("hex");
	if (receipt.previousBuild !== previous || (await realpath(previous)) !== previous)
		throw new Error("旧版恢复原件与本次部署保全不匹配");
	const [retained, actual, candidate, linked] = await Promise.all([
		readEntrypointDigest(previous),
		readEntrypointDigest(manifest.distributionDirectoryPath),
		readEntrypointDigest(manifest.candidateDistributionDirectoryPath),
		localDeploymentGlobalCliLinkMatchesPublishedEntrypoint(
			manifest.deploymentNodeBinaryPath,
			manifest.distributionDirectoryPath,
		),
	]);
	if (retained !== receipt.previousEntrypointSha256 || actual !== retained || actual === candidate || !linked)
		throw new Error("实际分发和全局 CLI 仍未证明恢复到本次保全的上一构建");
	const { runtimeHost, runtimePort, runtimeHomeDirectoryPath } = manifest.runtimeIdentity;
	const host = runtimeHost === "::1" ? "[::1]" : runtimeHost;
	const origin = `http://${host}:${runtimePort}`;
	const fetch = await getRuntimeFetch();
	const [homepage, diagnostics] = await Promise.all([
		fetch(origin, { signal: AbortSignal.timeout(5_000) }),
		fetch(`${origin}/api/trpc/runtime.getAgentSessionPtyHostDiagnostics`, { signal: AbortSignal.timeout(5_000) }),
	]);
	if (!homepage.ok || !diagnostics.ok || !/<html[\s>]/iu.test(await homepage.text()))
		throw new Error("恢复后的实例未通过实际健康检查");
	const loaded = z
		.object({
			result: z.object({
				data: z.object({
					runtimeIdentity: z.object({ runtimeHomeDirectoryPath: z.string(), runtimePort: z.number() }),
					runtimeProcessId: z.number().int().positive(),
					runtimeLoadedEntrypointSha256: digest,
				}),
			}),
		})
		.parse(await diagnostics.json()).result.data;
	if (
		loaded.runtimeIdentity.runtimeHomeDirectoryPath !== runtimeHomeDirectoryPath ||
		loaded.runtimeIdentity.runtimePort !== runtimePort ||
		loaded.runtimeLoadedEntrypointSha256 !== retained ||
		!(await readLocalDeploymentNativeProcessIdentity(loaded.runtimeProcessId))
	)
		throw new Error("实际监听进程未证明已载入本次保全的上一构建");
}

export async function assertRecordedDeploymentRuntimeGeneration(
	executionDirectory: string,
	manifest: LocalDeploymentExecutionManifest,
): Promise<void> {
	if (manifest.schemaVersion !== 2 || manifest.previousDeploymentId === undefined) return;
	const receipt = receiptSchema.parse(
		await readLocalRedeploymentJson(join(executionDirectory, "runtime-validation-receipt.json")),
	);
	if (
		receipt.requestSha256 !== manifest.redeploymentRequestSha256 ||
		receipt.candidateDistributionSha256 !== manifest.candidateDistributionSha256
	)
		throw new Error("当前运行验收回执与冻结候选不一致");
	const expected = receipt.runtimeGeneration;
	const { runtimeHost, runtimePort, runtimeHomeDirectoryPath } = manifest.runtimeIdentity;
	const host = runtimeHost === "::1" ? "[::1]" : runtimeHost;
	const diagnosis = z.object({
		result: z.object({
			data: z.object({
				runtimeIdentity: z.object({ runtimeHomeDirectoryPath: z.string(), runtimePort: z.number() }),
				runtimeProcessId: z.number().int().positive(),
				runtimeProcessStartTimeText: z.string(),
				runtimeLoadedEntrypointSha256: digest,
				runtimeLoadedEntrypointPath: z.string().nullable().optional(),
				runtimeNodeBinaryPath: z.string().nullable().optional(),
			}),
		}),
	});
	const response = await (await getRuntimeFetch())(
		`http://${host}:${runtimePort}/api/trpc/runtime.getAgentSessionPtyHostDiagnostics`,
		{ signal: AbortSignal.timeout(2_000) },
	);
	if (!response.ok) throw new Error("登记前无法确认当前监听实例");
	const live = diagnosis.parse(await response.json()).result.data;
	if (
		live.runtimeIdentity.runtimeHomeDirectoryPath !== runtimeHomeDirectoryPath ||
		live.runtimeIdentity.runtimePort !== runtimePort ||
		live.runtimeProcessId !== expected.processId ||
		live.runtimeLoadedEntrypointSha256 !== expected.entrypointSha256 ||
		(expected.entrypointPath !== undefined && expected.entrypointPath !== live.runtimeLoadedEntrypointPath) ||
		(expected.nodeBinaryPath !== undefined && expected.nodeBinaryPath !== live.runtimeNodeBinaryPath)
	)
		throw new Error("登记前实例或加载产物代际已变化");
	if (expected.nativeIdentity) {
		const native = await readLocalDeploymentNativeProcessIdentity(live.runtimeProcessId);
		if (
			native?.nativeProcessGenerationIdentity !== expected.nativeIdentity.nativeProcessGenerationIdentity ||
			native.systemBootIdentity !== expected.nativeIdentity.systemBootIdentity
		)
			throw new Error("登记前运行进程的原生代际已变化或无法核验");
	} else if (expected.processStartTimeText !== live.runtimeProcessStartTimeText) {
		throw new Error("登记前运行进程的启动身份已变化");
	}
}
