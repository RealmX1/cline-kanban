import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { readPersistentKanbanInstanceIdentityIfAlreadyCreated } from "../peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { createRecordsStorage, resolveUserIntentRecordsRootDirectory } from "../user-intent-records/records-storage";
import { loadUtteranceIndex } from "../user-intent-records/utterance-index";
import { LocalRedeploymentIdentityMismatch, type LocalRedeploymentRequest } from "./local-redeployment-preparation";

const permission = z.strictObject({
	action: z.literal("authorize_emergency_deployment"),
	instanceId: z.string().min(1),
	workspaceId: z.string().min(1),
	taskId: z.string().min(1),
	executionId: z.uuid(),
	candidateSourceCommit: z.string().regex(/^[a-f0-9]{40}$/u),
	category: z.enum(["repairs_full_validation", "user_declared_emergency"]),
	reason: z.string().trim().min(1),
	// 当前执行器只允许延后根项目全量。浏览器、构建和核心检查仍然必须前置。
	missingChecks: z.tuple([z.literal("runtime-tests")]),
	expiresAtEpochMs: z.number().int().positive(),
});

type PublicationBinding = {
	executionDirectory: string;
	requestSha256: string;
	candidateDistributionSha256: string;
};

const consumptionPath = (root: string, executionId: string) =>
	join(root, "emergency-deployment-authorizations", `${executionId}.json`);

export async function readEmergencyConsumption(request: LocalRedeploymentRequest) {
	if (!request.emergencyAuthorizationUtteranceId) return null;
	const root = await realpath(getRuntimeHomePath());
	if ((await realpath(request.runtimeIdentity.runtimeHomeDirectoryPath)) !== root)
		throw new Error("紧急发布设备身份不符");
	try {
		return z
			.object({
				executionDirectory: z.string(),
				requestSha256: z.string(),
				candidateDistributionSha256: z.string(),
				grant: permission,
				reference: z.string(),
				consumedAtEpochMs: z.number().int().positive(),
			})
			.parse(JSON.parse(await readFile(consumptionPath(root, request.executionId), "utf8")));
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
		throw error;
	}
}

export async function readLocalBrowserDeploymentGrant(request: LocalRedeploymentRequest, reference: string) {
	const root = await realpath(getRuntimeHomePath());
	const instance = await readPersistentKanbanInstanceIdentityIfAlreadyCreated();
	if (!instance || (await realpath(request.runtimeIdentity.runtimeHomeDirectoryPath)) !== root)
		throw new Error("紧急发布设备身份不符");
	const index = await loadUtteranceIndex(createRecordsStorage(resolveUserIntentRecordsRootDirectory()));
	const message = index.utterances.find((item) => item.utteranceId === reference);
	if (
		index.unreadableLineCount ||
		!message ||
		message.agent !== "browser" ||
		message.channel !== "kanban_page_message" ||
		message.device !== instance.persistentKanbanInstanceId ||
		!message.utteredAt ||
		!Number.isFinite(Date.parse(message.utteredAt)) ||
		Date.parse(message.utteredAt) > Date.now()
	)
		throw new Error("未找到本机有效的一次性人工紧急发布授权，或原话已撤销");

	return { root, message };
}

/** 原话须为本机已验证浏览器提交的完整授权，不能用自动部署引文或截取的条件句替代。 */
export async function verifyEmergencyDeploymentAuthorization(
	request: LocalRedeploymentRequest,
	consume?: PublicationBinding,
) {
	try {
		const reference = request.emergencyAuthorizationUtteranceId;
		if (!reference) return;
		const { root, message } = await readLocalBrowserDeploymentGrant(request, reference);
		const grant = permission.parse(JSON.parse(message.text));
		if (
			grant.instanceId !== message.device ||
			grant.workspaceId !== request.workspaceId ||
			grant.taskId !== request.taskId ||
			grant.executionId !== request.executionId ||
			grant.candidateSourceCommit !== request.candidateSourceCommit ||
			Date.now() >= grant.expiresAtEpochMs
		)
			throw new Error("紧急授权已过期或与设备、任务、候选和执行不匹配");
		if (await readEmergencyConsumption(request)) throw new Error("紧急授权已消费，不得再次切版");
		if (!consume) return;
		// 在最后一次发布资格核对时原子消费。写入后崩溃也不能自动重复使用同一授权。
		const directory = join(root, "emergency-deployment-authorizations");
		await mkdir(directory, { recursive: true, mode: 0o700 });
		await writeFile(
			consumptionPath(root, grant.executionId),
			JSON.stringify({
				...consume,
				executionDirectory: await realpath(consume.executionDirectory),
				reference,
				grant,
				consumedAtEpochMs: Date.now(),
			}),
			{ flag: "wx", mode: 0o600, flush: true },
		);
	} catch (error) {
		throw new LocalRedeploymentIdentityMismatch(
			error instanceof Error && "code" in error && error.code === "EEXIST"
				? "紧急授权已消费，不得再次切版"
				: error instanceof Error
					? error.message
					: "紧急授权身份未知",
		);
	}
}
