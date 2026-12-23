import { randomUUID } from "node:crypto";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { fingerprintLocalDeploymentDistribution } from "../../../src/deployment/local-deployment-distribution-manifest";
import type { LocalDeploymentExecutionManifest } from "../../../src/deployment/local-deployment-execution-contract";
import { verifyEmergencyDeploymentAuthorization } from "../../../src/deployment/local-redeployment-emergency-authorization";
import { emergencyPublicationAlreadyApplied } from "../../../src/deployment/local-redeployment-emergency-recovery";
import type {
	FrozenLocalRedeploymentRequest,
	LocalRedeploymentRequest,
} from "../../../src/deployment/local-redeployment-preparation";
import { collectBrowserRecord, readBrowserUtterances } from "../../../src/user-intent-records/browser-records";
import {
	createRecordsStorage,
	USER_INTENT_RECORDS_STORAGE_ROOT_ENVIRONMENT_VARIABLE,
} from "../../../src/user-intent-records/records-storage";
import { retractUtterance } from "../../../src/user-intent-records/utterance-index";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

const runtime = vi.hoisted(() => ({ home: "", id: "abcdefghijkl" }));
vi.mock("../../../src/state/runtime-home-path", () => ({ getRuntimeHomePath: () => runtime.home }));
vi.mock("../../../src/peer-kanban-instance-access/persistent-kanban-instance-identity-store", () => ({
	readPersistentKanbanInstanceIdentityIfAlreadyCreated: async () => ({ persistentKanbanInstanceId: runtime.id }),
}));
afterEach(() => vi.unstubAllEnvs());

it("只消费本机浏览器本人确认的单次紧急授权，拒绝过期、撤销、换候选和重复使用", async () => {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	onTestFinished(fixture.cleanup);
	runtime.home = fixture.isolatedHomeDirectoryPath;
	const storage = createRecordsStorage(join(runtime.home, "records"));
	vi.stubEnv(USER_INTENT_RECORDS_STORAGE_ROOT_ENVIRONMENT_VARIABLE, storage.rootDirectory);
	const request: LocalRedeploymentRequest = {
		schemaVersion: 1,
		executionId: randomUUID(),
		workspaceId: "workspace",
		taskId: "task",
		candidateSourceCommit: "a".repeat(40),
		deploymentNodeBinaryPath: process.execPath,
		sourceCheckoutPath: runtime.home,
		originatingTaskWorktreePath: runtime.home,
		distributionDirectoryPath: join(runtime.home, "dist"),
		serviceLaunch: { command: [process.execPath] },
		runtimeIdentity: { runtimeHomeDirectoryPath: runtime.home, runtimeHost: "localhost", runtimePort: 3484 },
		authorization: { sourceReference: "auto", userRequestQuote: "日常部署" },
		sourceValidationProfile: "fast_then_background",
		emergencyAuthorizationUtteranceId: "browser:missing",
	};
	await expect(verifyEmergencyDeploymentAuthorization(request)).rejects.toThrow("一次性人工");
	const authorize = async (expiresAtEpochMs: number) => {
		const grant = {
			action: "authorize_emergency_deployment",
			instanceId: runtime.id,
			workspaceId: request.workspaceId,
			taskId: request.taskId,
			executionId: request.executionId,
			candidateSourceCommit: request.candidateSourceCommit,
			category: "user_declared_emergency",
			reason: "隔离测试的紧急故障",
			missingChecks: ["runtime-tests"],
			expiresAtEpochMs,
		};
		await collectBrowserRecord(
			storage,
			{
				v: 3,
				recordId: randomUUID(),
				instanceId: runtime.id,
				browserSessionId: "verified",
				recordedAt: Date.now(),
				channel: "conversation",
				kind: "message",
				entries: [{ text: JSON.stringify(grant), composed: true }],
			},
			{ actor: "verified_browser", sessionId: "verified", rejectText: () => false },
		);
		const message = (await readBrowserUtterances(storage)).utterances.at(-1);
		if (!message) throw new Error("缺少隔离原话");
		request.emergencyAuthorizationUtteranceId = message.utteranceId;
		return message.utteranceId;
	};
	await authorize(1);
	await expect(verifyEmergencyDeploymentAuthorization(request)).rejects.toThrow("过期");
	const revoked = await authorize(Date.now() + 60_000);
	await retractUtterance(storage, revoked, "撤销");
	await expect(verifyEmergencyDeploymentAuthorization(request)).rejects.toThrow("撤销");
	await authorize(Date.now() + 60_000);
	await expect(
		verifyEmergencyDeploymentAuthorization({ ...request, candidateSourceCommit: "b".repeat(40) }),
	).rejects.toThrow("不匹配");
	await verifyEmergencyDeploymentAuthorization(request);
	const directory = runtime.home;
	const alias = join(fixture.fixtureRootDirectoryPath, "home-alias");
	await symlink(directory, alias, "dir");
	runtime.home = alias;
	const dist = join(directory, "candidate-source-checkout", "dist");
	await mkdir(dist, { recursive: true });
	await mkdir(request.distributionDirectoryPath);
	await writeFile(join(dist, "cli.js"), "current", { mode: 0o755 });
	await writeFile(join(request.distributionDirectoryPath, "cli.js"), "previous", { mode: 0o755 });
	const { candidateDistributionSha256 } = await fingerprintLocalDeploymentDistribution(dist);
	const binding = { executionDirectory: directory, requestSha256: "b".repeat(64), candidateDistributionSha256 };
	await verifyEmergencyDeploymentAuthorization(request, binding);
	await expect(verifyEmergencyDeploymentAuthorization(request)).rejects.toThrow("已消费");
	await expect(verifyEmergencyDeploymentAuthorization(request, binding)).rejects.toThrow("已消费");
	const frozen = { request, requestSha256: binding.requestSha256 } as FrozenLocalRedeploymentRequest;
	const manifest = {
		schemaVersion: 2,
		executionId: request.executionId,
		redeploymentRequestSha256: frozen.requestSha256,
		candidateSourceCommit: request.candidateSourceCommit,
		candidateDistributionSha256,
		candidateDistributionDirectoryPath: dist,
		distributionDirectoryPath: request.distributionDirectoryPath,
	} as LocalDeploymentExecutionManifest;
	const promoted = join(directory, "standard-command-originals", "promote-bound-candidate-one");
	await mkdir(promoted, { recursive: true });
	const recover = () => emergencyPublicationAlreadyApplied(directory, frozen, manifest);
	await expect(recover()).rejects.toThrow("禁止重放");
	await writeFile(join(request.distributionDirectoryPath, "cli.js"), "current");
	await expect(recover()).rejects.toThrow("禁止重放");
	await writeFile(
		join(promoted, "intent.json"),
		JSON.stringify({
			requestSha256: frozen.requestSha256,
			startedAtEpochMs: Date.now(),
			command: ["--distribution-directory", request.distributionDirectoryPath],
		}),
	);
	await expect(recover()).resolves.toBe(true);
	await expect(emergencyPublicationAlreadyApplied(dist, frozen, manifest)).rejects.toThrow("禁止重放");
});
