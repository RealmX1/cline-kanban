import { mkdir, realpath, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { fingerprintLocalDeploymentDistribution } from "../../../src/deployment/local-deployment-distribution-manifest";
import {
	compareLocalRedeploymentLivePaths,
	type LocalRedeploymentLivePathInventory,
} from "../../../src/deployment/local-redeployment-live-paths";
import { localRedeploymentSha256 } from "../../../src/deployment/local-redeployment-preparation";
import {
	assessLocalRedeploymentStorageCompatibility,
	LOCAL_REDEPLOYMENT_STORAGE_CAPABILITIES_FILENAME,
	type LocalRedeploymentStorageCompatibilityBinding,
	type LocalRedeploymentStorageCompatibilityEvidence,
	type LocalRedeploymentStorageWriterSourceEvidence,
	localRedeploymentStorageFamilySchema,
	readLocalRedeploymentStorageWriterInventory,
} from "../../../src/deployment/local-redeployment-storage-compatibility";
import { createTempDir } from "../../utilities/temp-dir";

async function createFixture() {
	const temp = createTempDir("deployment-storage-test-");
	onTestFinished(temp.cleanup);
	const directory = await realpath(temp.path);
	async function makeRelease(releaseId: string, character: string) {
		const releaseDirectoryPath = join(directory, releaseId);
		const distributionDirectoryPath = join(releaseDirectoryPath, "dist");
		await mkdir(distributionDirectoryPath, { recursive: true });
		const sourceCommit = character.repeat(40);
		const capabilityFile = join(distributionDirectoryPath, LOCAL_REDEPLOYMENT_STORAGE_CAPABILITIES_FILENAME);
		const capabilityBytes = JSON.stringify({
			schemaVersion: 1,
			sourceCommit,
			families: localRedeploymentStorageFamilySchema.options.map((family) => ({
				family,
				readableVersions: [`${family}:1`],
				writtenVersions: [`${family}:1`],
				startup: { kind: "compatible_writes_only" },
			})),
		});
		await writeFile(capabilityFile, capabilityBytes);
		const distribution = await fingerprintLocalDeploymentDistribution(distributionDirectoryPath);
		return {
			identity: {
				releaseId,
				sourceCommit,
				releaseDirectoryPath,
				distributionDirectoryPath,
				distributionSha256: distribution.candidateDistributionSha256,
			},
			capabilityFile,
			capabilityDigest: localRedeploymentSha256(capabilityBytes),
		};
	}
	const previous = await makeRelease("previous", "a");
	const candidate = await makeRelease("candidate", "b");
	const binding: LocalRedeploymentStorageCompatibilityBinding = {
		target: { runtimeHomeDirectoryPath: directory, runtimeHost: "127.0.0.1", runtimePort: 39954 },
		previousRelease: previous.identity,
		candidateRelease: candidate.identity,
		runtimeGeneration: { bootIdentity: "test-boot", processId: 11, processGenerationIdentity: "test-start" },
	};
	const nativeOwner = { releaseId: binding.previousRelease.releaseId, generation: binding.runtimeGeneration };
	const sources: LocalRedeploymentStorageWriterSourceEvidence[] = [
		{
			source: "runtime",
			admissionEvidenceSha256: "1".repeat(64),
			owners: [
				{
					...nativeOwner,
					executablePath: process.execPath,
					nativeIdentityEvidenceSha256: "2".repeat(64),
					families: [...localRedeploymentStorageFamilySchema.options],
				},
			],
		},
		{ source: "host_and_hooks", admissionEvidenceSha256: "3".repeat(64), owners: [] },
		{ source: "cli_and_direct_writers", admissionEvidenceSha256: "4".repeat(64), owners: [] },
		{ source: "shared_runtime_home", admissionEvidenceSha256: "5".repeat(64), owners: [] },
	];
	const writerInventoryPath = join(directory, "writer-inventory.json");
	const writerInventoryBytes = JSON.stringify({
		schemaVersion: 1,
		target: binding.target,
		runtimeGeneration: binding.runtimeGeneration,
		sources,
	});
	await writeFile(writerInventoryPath, writerInventoryBytes);
	const writerInventorySha256 = localRedeploymentSha256(writerInventoryBytes);
	const evidence: LocalRedeploymentStorageCompatibilityEvidence = {
		...binding,
		schemaVersion: 1,
		previousCapabilitiesSha256: previous.capabilityDigest,
		candidateCapabilitiesSha256: candidate.capabilityDigest,
		writerInventoryPath,
		writerInventorySha256,
		families: localRedeploymentStorageFamilySchema.options.map((family) => ({
			family,
			observedVersions: [`${family}:1`],
			minimumReadableVersion: `${family}:1`,
			writers: [nativeOwner],
			verifiedBy: "protocol_fixture",
			verificationEvidenceSha256: "6".repeat(64),
			result: "bidirectional_passed",
		})),
	};
	async function freezeEvidence(body: LocalRedeploymentStorageCompatibilityEvidence) {
		const path = join(directory, "trusted-compatibility.json");
		const bytes = JSON.stringify(body);
		await writeFile(path, bytes);
		return { path, sha256: localRedeploymentSha256(bytes) };
	}
	const observe = (options: { omitDirectWriters?: boolean; replaceRuntime?: boolean } = {}) =>
		readLocalRedeploymentStorageWriterInventory({
			binding,
			reference: { path: writerInventoryPath, sha256: writerInventorySha256 },
			observeNativeSource: async (source) => {
				if (source === "cli_and_direct_writers" && options.omitDirectWriters) return null;
				const observation = sources.find((entry) => entry.source === source);
				if (!observation) return null;
				if (source === "runtime" && options.replaceRuntime)
					return {
						...observation,
						owners: observation.owners.map((entry) => ({
							...entry,
							generation: { ...entry.generation, processGenerationIdentity: "reused-pid" },
						})),
					};
				return observation;
			},
		});
	return { binding, candidate, evidence, freezeEvidence, observe };
}

it("对照精确发布单元、活目标写入者和所有持久域后签发兼容回执", async () => {
	const { binding, evidence, freezeEvidence, observe } = await createFixture();
	const trustedEvidence = await freezeEvidence(evidence);
	const observedWriterInventory = await observe();
	expect(observedWriterInventory).not.toBeNull();
	const request = {
		binding,
		executionId: "032609d8-7508-4bdc-b202-1d7bd7da8a14",
		requestSha256: "7".repeat(64),
		trustedEvidence,
		observedWriterInventory,
	};
	expect(await assessLocalRedeploymentStorageCompatibility(request)).toMatchObject({
		kind: "compatible",
		executionId: request.executionId,
		compatibilityEvidenceSha256: trustedEvidence.sha256,
	});
	expect(await observe({ omitDirectWriters: true })).toBeNull();
	expect(await observe({ replaceRuntime: true })).toBeNull();
	expect(
		await assessLocalRedeploymentStorageCompatibility({ ...request, observedWriterInventory: null }),
	).toMatchObject({ kind: "unknown" });
	const missingFamily = await freezeEvidence({ ...evidence, families: evidence.families.slice(1) });
	expect(
		await assessLocalRedeploymentStorageCompatibility({ ...request, trustedEvidence: missingFamily }),
	).toMatchObject({ kind: "unknown" });
});

it("已打包能力文件被更换时，旧隔离证明不能继续放行", async () => {
	const { binding, candidate, evidence, freezeEvidence, observe } = await createFixture();
	const trustedEvidence = await freezeEvidence(evidence);
	await writeFile(candidate.capabilityFile, "{}");
	expect(
		await assessLocalRedeploymentStorageCompatibility({
			binding,
			executionId: "032609d8-7508-4bdc-b202-1d7bd7da8a14",
			requestSha256: "7".repeat(64),
			trustedEvidence,
			observedWriterInventory: await observe(),
		}),
	).toMatchObject({ kind: "unknown" });
});

it("活路径必须保留原目录实体，只有对应任务代际的权威处置能解释路径消失", async () => {
	const temp = createTempDir("deployment-live-paths-test-");
	onTestFinished(temp.cleanup);
	const directory = await realpath(temp.path);
	const original = join(directory, "nonstandard-active-worktree");
	await mkdir(original);
	const stats = await stat(original);
	const identity = { realPath: original, device: stats.dev, inode: stats.ino, createdAtEpochMs: stats.birthtimeMs };
	const task = { workspaceId: "test", taskId: "test-task", taskIncarnationCreatedAtEpochMs: 17 };
	const before: LocalRedeploymentLivePathInventory = {
		schemaVersion: 1,
		executionId: "032609d8-7508-4bdc-b202-1d7bd7da8a14",
		requestSha256: "8".repeat(64),
		label: "before-publication",
		paths: [{ identity, roles: [{ kind: "affected_task", task }] }],
		unresolved: [],
	};
	const after = { ...before, label: "after-runtime-validation" as const, paths: [] };
	expect(await compareLocalRedeploymentLivePaths(before, after)).toMatchObject({ ok: true });
	await rename(original, join(directory, "verified-archived-worktree"));
	expect(await compareLocalRedeploymentLivePaths(before, after)).toMatchObject({ ok: false });
	const removal = { ...task, path: original, evidenceSha256: "9".repeat(64), eventType: "archived" as const };
	expect(await compareLocalRedeploymentLivePaths(before, after, [removal])).toMatchObject({ ok: true });
	await mkdir(original);
	expect(await compareLocalRedeploymentLivePaths(before, after, [removal])).toMatchObject({ ok: false });
});
