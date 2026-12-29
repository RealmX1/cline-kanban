import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { readDeployMarker } from "../deployment/deploy-marker";
import { lockedFileSystem } from "../fs/locked-file-system";
import { RUNTIME_LOADED_ENTRYPOINT_SHA256 } from "../state/runtime-loaded-entrypoint-identity";
import { readCrossDeviceSyncConfig } from "./config";
import { configValues, isCoordinationPilot, policyKey } from "./configuration-policy";
import { inspectRequirements } from "./configuration-requirements";
import { configurationTarget, readConfigurationStatus, recordConfigurationCheck } from "./configuration-status";

const receiptSchema = z.object({
	deploymentId: z.string(),
	workspaceId: z.string(),
	commit: z.string(),
	entrypoint: z.string(),
});
const receiptName = (project: string) => `kanban-configuration-deployment-${project}.json`;

// 已通过部署登记门禁的原件。仅由当前加载同一入口的 runtime 消费，不在短命登记 CLI 内联网。
export async function recordConfigurationDeployment(
	repo: string,
	workspaceId: string,
	deploymentId: string,
	commit: string,
	directory: string,
) {
	const target = await configurationTarget(repo).catch(() => null);
	if (!target) {
		if (
			!(await isCoordinationPilot(repo).catch(() => true)) &&
			!(await configValues(repo, policyKey, true)).length &&
			!(await readCrossDeviceSyncConfig(repo)).autoDeploy
		)
			return;
		throw new Error("缺少持久实例身份");
	}
	const marker = await readDeployMarker({ requireValid: true });
	if (marker?.deploymentId !== deploymentId || marker.deployedSourceCommit !== commit) return;
	const receipt = z
		.object({ runtimeGeneration: z.object({ entrypointSha256: z.string().regex(/^[a-f0-9]{64}$/) }) })
		.parse(JSON.parse(await readFile(join(directory, "runtime-validation-receipt.json"), "utf8")));
	await lockedFileSystem.writeJsonFileAtomic(
		join(target.commonDirectory, receiptName(target.project)),
		{ workspaceId, deploymentId, commit, entrypoint: receipt.runtimeGeneration.entrypointSha256 },
		{ durable: true, fileMode: 0o600 },
	);
}

export async function refreshConfiguration(
	repo: string,
	workspaceId: string,
	groupIds = [workspaceId],
	manual = false,
) {
	const config = await readCrossDeviceSyncConfig(repo);
	const registered = (await configValues(repo, policyKey, true)).length > 0;
	const target = await configurationTarget(repo).catch(() => null);
	if (!target) {
		if (!registered && !config.autoDeploy && !manual && !(await isCoordinationPilot(repo).catch(() => true)))
			return null;
		throw new Error("缺少持久实例身份");
	}
	const { receipt, stillCurrent } = await configurationDeployment(target, groupIds, manual);
	if (
		!manual &&
		!registered &&
		!config.autoDeploy &&
		!receipt &&
		!(await readConfigurationStatus(target)) &&
		!(await isCoordinationPilot(repo).catch(() => true))
	)
		return null;
	const active = receipt && (await stillCurrent()) ? receipt : null;
	return recordConfigurationCheck(
		target,
		{ workspaceId, deploymentId: active?.deploymentId ?? null, commit: active?.commit ?? null },
		async (previous) => {
			const repair =
				!manual && active && target.isMainWorktree && previous?.lastRepair?.deploymentId !== active.deploymentId
					? { commonDirectory: target.commonDirectory, commit: active.commit, stillCurrent }
					: undefined;
			return inspectRequirements(repo, manual || config.autoRefresh, repair);
		},
	);
}

export async function configurationDeployment(
	target: Awaited<ReturnType<typeof configurationTarget>>,
	groupIds: string[],
	manual = false,
) {
	const path = join(target.commonDirectory, receiptName(target.project));
	const receipt = await readFile(path, "utf8")
		.then((data) => receiptSchema.parse(JSON.parse(data)))
		.catch(() => null);
	const stillCurrent = async () => {
		const marker = await readDeployMarker({ requireValid: true }).catch(() => null);
		return Boolean(
			receipt &&
				marker &&
				groupIds.includes(receipt.workspaceId) &&
				marker.deploymentId === receipt.deploymentId &&
				marker.deployedSourceCommit === receipt.commit &&
				(manual || receipt.entrypoint === RUNTIME_LOADED_ENTRYPOINT_SHA256),
		);
	};
	return { receipt, stillCurrent };
}
