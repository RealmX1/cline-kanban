// 设备本地派发状态只在同一 git common dir 内共享，不写入协调仓。先持久化请求，再调用 CLI。
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { lockedFileSystem } from "../fs/locked-file-system";
import { runGit } from "../workspace/git-utils";
import { CROSS_DEVICE_SYNC_GIT_CONFIG_SECTION, readCrossDeviceSyncConfig } from "./config";
import { checkDeploymentAuthorization } from "./configuration-requirements";
import { readFollowHistory } from "./deploy-follow-history";
import { resolveRepositoryGitIdentity } from "./git-refs";
import { digest } from "./public-first";

export const followAuthorizationSource = `${CROSS_DEVICE_SYNC_GIT_CONFIG_SECTION}.autoDeployAuthorizationQuote`;
const commit = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);
const time = z.number().int().nonnegative();
const stateSchema = z.strictObject({
	schemaVersion: z.literal(1),
	pendingOid: commit.nullable(),
	blockedReason: z.string().nullable(),
	lastStartedAt: time.nullable(),
	cooldownUntil: time.nullable(),
	lastRequest: z
		.strictObject({
			requestId: z.uuid().nullable(),
			workspaceId: z.string().nullable(),
			taskId: z.string().nullable(),
			target: commit,
			predecessor: commit.nullable(),
			authorizationDigest: z.string().nullable(),
			requestedAt: time,
			firstMissingAt: time.optional(),
			startedAt: time.nullable(),
			outcome: z.enum([
				"creating",
				"create_uncertain",
				"create_failed",
				"missing",
				"created",
				"start_failed",
				"started",
				"paused",
				"execution_failed",
				"switched",
				"accepted",
				"legacy",
			]),
		})
		.nullable(),
});
export type DeployFollowStateRecord = z.infer<typeof stateSchema>;

async function filePath(repoPath: string) {
	const identity = await resolveRepositoryGitIdentity(repoPath);
	if (!identity) throw new Error("无法核对自动部署仓库归属");
	return join(identity.commonDirectory, "kanban-deploy-follow.json");
}

export async function readDeployFollowState(repoPath: string): Promise<DeployFollowStateRecord | null> {
	const path = await filePath(repoPath);
	try {
		return stateSchema.parse(JSON.parse(await readFile(path, "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return null;
	}
}

export async function updateDeployFollowState<T>(
	repoPath: string,
	operation: (state: DeployFollowStateRecord, save: () => Promise<void>) => Promise<T>,
) {
	const path = await filePath(repoPath);
	let compromised: Error | undefined;
	return lockedFileSystem.withLock(
		{
			type: "file",
			path,
			onCompromised: (error) => {
				compromised = error;
			},
		},
		async () => {
			let state = await readDeployFollowState(repoPath);
			if (!state) {
				const legacy = await runGit(repoPath, [
					"config",
					"--local",
					"--get",
					`${CROSS_DEVICE_SYNC_GIT_CONFIG_SECTION}.lastDeployFollowDispatchedFor`,
				]);
				if (!legacy.ok && legacy.exitCode !== 1) throw new Error("无法核对历史派发游标");
				state = {
					schemaVersion: 1,
					pendingOid: null,
					blockedReason: null,
					lastStartedAt: null,
					cooldownUntil: null,
					lastRequest: legacy.stdout
						? {
								requestId: null,
								workspaceId: null,
								taskId: null,
								target: commit.parse(legacy.stdout),
								predecessor: null,
								authorizationDigest: null,
								requestedAt: 0,
								startedAt: null,
								outcome: "legacy",
							}
						: null,
				};
			}
			let persisted = JSON.stringify(state);
			const save = async () => {
				if (compromised) throw compromised;
				const next = JSON.stringify(state);
				if (next === persisted) return;
				await lockedFileSystem.writeJsonFileAtomic(path, stateSchema.parse(state), {
					lock: null,
					durable: true,
					fileMode: 0o600,
				});
				persisted = next;
			};
			const value = await operation(state, save);
			await save();
			return value;
		},
	);
}

export class DeployFollowAuthorizationChanged extends Error {
	static readonly reason = "自动跟进授权、派发任务、目标或部署前驱已变化，请重新核对派发记录。";
	constructor() {
		super(DeployFollowAuthorizationChanged.reason);
	}
}
export async function assertDeployFollowAuthorization(input: {
	repoPath: string;
	taskId: string;
	workspaceId: string;
	candidateOid: string;
	deployedOid: string | null;
	sourceReference: string;
	userRequestQuote: string;
}): Promise<boolean> {
	const request = (await readDeployFollowState(input.repoPath))?.lastRequest;
	const claimed = input.sourceReference === followAuthorizationSource;
	const bound = request?.taskId === input.taskId && request.workspaceId === input.workspaceId;
	if (!claimed && !bound) return false;
	// start 的响应可能丢失。发布前直接从已提交快照恢复主会话启动事实，无需等下一次定时巡检。
	if (bound && request && (!request.startedAt || !request.authorizationDigest)) {
		const record = (await readFollowHistory([{ workspaceId: input.workspaceId, repoPath: input.repoPath }])).find(
			(item) =>
				item.taskId === input.taskId &&
				item.workspaceId === input.workspaceId &&
				item.requestId === request.requestId &&
				item.target === request.target &&
				item.predecessor === request.predecessor,
		);
		if (record?.startedAt && !record.paused && !record.closed) {
			request.startedAt = record.startedAt;
			if (!request.requestId) request.authorizationDigest = record.authorizationDigest ?? null;
		}
	}
	const config = await readCrossDeviceSyncConfig(input.repoPath);
	if (
		(!claimed && request?.requestId !== null) ||
		!bound ||
		!request?.startedAt ||
		request.target !== input.candidateOid ||
		request.predecessor !== input.deployedOid ||
		request.authorizationDigest !== digest(input.userRequestQuote) ||
		config.autoDeployAuthorizationQuote !== input.userRequestQuote ||
		(await checkDeploymentAuthorization(input.repoPath, true)).status !== "verified"
	) {
		throw new DeployFollowAuthorizationChanged();
	}
	return true;
}
