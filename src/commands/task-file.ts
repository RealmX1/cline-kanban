import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import type { TRPCClient } from "@trpc/client";
import type { Command } from "commander";
import { workspaceInboxModeSchema } from "../file-exchange/file-exchange-contract";
import type { RuntimeAppRouter } from "../trpc/app-router";
import { assertNoActivePeerInstanceTaskTarget, getActivePeerInstanceTaskTarget } from "./peer-instance-task-target";

// 大文件打包与跨实例流式传输专用超时（10 分钟），避免沿用普通 CLI 28s 短超时提前误报失败。
const FILE_EXCHANGE_TRANSFER_TRPC_TIMEOUT_MS = 10 * 60 * 1000;

export interface TaskFileCommandDependencies {
	resolveWorkspace(projectPath: string | undefined): Promise<string>;
	createClient(
		workspaceId: string,
		clientOptions?: { retryWhileKanbanRuntimeRestarts?: boolean; requestTimeoutMs?: number },
	): TRPCClient<RuntimeAppRouter>;
	run(handler: () => Promise<Record<string, unknown>>): Promise<void>;
}

function resolveDefaultTaskIdFromEnvironment(): string | undefined {
	const raw = process.env.KANBAN_TASK_ID?.trim() || process.env.CLINE_KANBAN_TASK_ID?.trim();
	return raw || undefined;
}

function resolveOptionalTaskIncarnation(raw: string | undefined): number | undefined {
	if (raw === undefined) return undefined;
	const trimmed = raw.trim();
	const parsed = trimmed ? Number(trimmed) : Number.NaN;
	if (!Number.isSafeInteger(parsed) || parsed <= 0) {
		throw new Error("--expect-task-incarnation 必须是正安全整数（见 task get 输出的 createdAt）。");
	}
	return parsed;
}

function resolveAbsoluteSourcePaths(paths: readonly string[]): string[] {
	if (paths.length === 0) {
		throw new Error("必须提供至少一个来源文件或目录路径。");
	}
	const cwd = process.cwd();
	return paths.map((entry) => {
		const trimmed = entry.trim();
		if (!trimmed) {
			throw new Error("来源路径不能为空。");
		}
		return isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd, trimmed);
	});
}

export function registerTaskFileCommands(task: Command, deps: TaskFileCommandDependencies): void {
	const fileCmd = task
		.command("file")
		.description("任务间与工作区受管安全文件交换（显式 Outbox 发布、只读隔离 Inbox 投递与拉取）。");

	fileCmd
		.command("publish")
		.description("将指定文件或目录打包发布到当前任务的不可变 Outbox（双端凭据硬拦截、自动跳过构建缓存）。")
		.argument("<paths...>", "要发布的本机文件或目录路径（可传多个）。")
		.option("--task-id <id>", "来源任务 ID；省略时取当前会话绑定的 KANBAN_TASK_ID。")
		.option("--project-path <path>", "来源项目主仓库路径。")
		.option("--label <label>", "简短包标签（如 phase0-facts）。")
		.option("--note <note>", "给接收方的说明备注。")
		.option("--strict-no-skip", "严格模式：目录含软链或可重建缓存时不自动跳过而报错。")
		.option("--pinned", "置顶该 Outbox 包，免受默认 TTL/配额自动 GC 清理。")
		.action(
			async (
				paths: string[],
				options: {
					taskId?: string;
					projectPath?: string;
					label?: string;
					note?: string;
					strictNoSkip?: boolean;
					pinned?: boolean;
				},
			) => {
				await deps.run(async () => {
					assertNoActivePeerInstanceTaskTarget();
					const taskId = options.taskId?.trim() || resolveDefaultTaskIdFromEnvironment();
					if (!taskId) {
						throw new Error("必须提供 --task-id，或在绑定了 KANBAN_TASK_ID 的任务会话中运行。");
					}
					const workspaceId = await deps.resolveWorkspace(options.projectPath);
					const client = deps.createClient(workspaceId, {
						requestTimeoutMs: FILE_EXCHANGE_TRANSFER_TRPC_TIMEOUT_MS,
					});
					return await client.fileExchange.publish.mutate({
						taskId,
						sourcePaths: resolveAbsoluteSourcePaths(paths),
						label: options.label,
						note: options.note,
						strictNoSkip: options.strictNoSkip,
						pinned: options.pinned,
					});
				});
			},
		);

	fileCmd
		.command("send")
		.description(
			"将指定文件或目录投递到本机或对端实例目标任务的只读隔离 Inbox 或项目 Workspace Inbox（绝不直写工作树）。",
		)
		.argument("<paths...>", "要发送的本机文件或目录路径（可传多个）。")
		.option("--from-task <id>", "来源任务 ID；省略时自动取当前会话绑定的 KANBAN_TASK_ID。")
		.option("--from-project-path <path>", "来源项目主仓库路径。")
		.option("--to-instance <nameOrId>", "目标已配对看板实例名称或 ID（跨实例流式推送）。")
		.option("--to-project <workspaceId>", "目标实例上的项目 workspaceId（与 --to-instance 配套使用）。")
		.option("--to-task <id>", "目标任务 ID（投递到该任务的隔离 Inbox）。")
		.option("--to-workspace-inbox", "投递到目标项目的 Workspace Inbox（与 --to-task 互斥）。")
		.option("--to-project-path <path>", "本机目标项目主仓库路径；省略时默认与来源项目相同。")
		.option("--expect-task-incarnation <createdAtEpochMs>", "目标任务创建时间核对，防止同名重建串卡。")
		.option("--expect-target-task-incarnation <createdAtEpochMs>", "同 --expect-task-incarnation（显式别名）。")
		.option("--label <label>", "简短传输标签。")
		.option("--note <note>", "给接收方的说明备注。")
		.option("--idempotency-key <key>", "幂等键：重试时直接返回原投递回执而不重复落盘。")
		.option("--strict-no-skip", "严格模式：目录含软链或可重建缓存时不自动跳过而报错。")
		.option("--pinned", "置顶该入站批次，免受默认 TTL/配额自动 GC 清理。")
		.option("--notify", "投递到 task_inbox 成功后，自动复用消息通道通知目标任务（含路径与 SHA-256）。")
		.action(
			async (
				paths: string[],
				options: {
					fromTask?: string;
					fromProjectPath?: string;
					toInstance?: string;
					toProject?: string;
					toTask?: string;
					toWorkspaceInbox?: boolean;
					toProjectPath?: string;
					expectTaskIncarnation?: string;
					expectTargetTaskIncarnation?: string;
					label?: string;
					note?: string;
					idempotencyKey?: string;
					strictNoSkip?: boolean;
					pinned?: boolean;
					notify?: boolean;
				},
			) => {
				await deps.run(async () => {
					assertNoActivePeerInstanceTaskTarget();
					const toTask = options.toTask?.trim();
					const toWorkspaceInbox = Boolean(options.toWorkspaceInbox);
					if (toTask && toWorkspaceInbox) {
						throw new Error("--to-task 与 --to-workspace-inbox 不能同时使用。");
					}
					if (!toTask && !toWorkspaceInbox) {
						throw new Error("必须指定目标：--to-task <id> 或 --to-workspace-inbox。");
					}
					const sourceWorkspaceId = await deps.resolveWorkspace(options.fromProjectPath);
					const sourceTaskId = options.fromTask?.trim() || resolveDefaultTaskIdFromEnvironment();
					const toInstance = options.toInstance?.trim();
					const toProject = options.toProject?.trim();
					const rawIncarnation =
						options.expectTargetTaskIncarnation ??
						options.expectTaskIncarnation ??
						task.opts<{ expectTaskIncarnation?: string }>().expectTaskIncarnation;
					const expectedTargetTaskIncarnationCreatedAtEpochMs = resolveOptionalTaskIncarnation(rawIncarnation);
					if (toInstance) {
						if (!toProject) {
							throw new Error("使用 --to-instance 时必须同时提供 --to-project <workspaceId>。");
						}
						if (options.toProjectPath !== undefined) {
							throw new Error("--to-project-path 仅用于本机目标项目，不能与 --to-instance 同用。");
						}
						const client = deps.createClient(sourceWorkspaceId, {
							requestTimeoutMs: FILE_EXCHANGE_TRANSFER_TRPC_TIMEOUT_MS,
							retryWhileKanbanRuntimeRestarts: false,
						});
						return await client.fileExchange.sendToPeer.mutate({
							sourceTaskId,
							sourcePaths: resolveAbsoluteSourcePaths(paths),
							targetInstance: toInstance,
							targetWorkspaceId: toProject,
							targetKind: toWorkspaceInbox ? "workspace_inbox" : "task_inbox",
							targetTaskId: toTask,
							expectedTargetTaskIncarnationCreatedAtEpochMs,
							label: options.label,
							note: options.note,
							idempotencyKey: options.idempotencyKey,
							strictNoSkip: options.strictNoSkip,
							pinned: options.pinned,
							notify: Boolean(options.notify),
						});
					}
					if (toProject) {
						throw new Error("--to-project 仅与 --to-instance 配套使用；本机目标项目请使用 --to-project-path。");
					}
					const targetWorkspaceId =
						options.toProjectPath !== undefined
							? await deps.resolveWorkspace(options.toProjectPath)
							: sourceWorkspaceId;
					const client = deps.createClient(sourceWorkspaceId, {
						requestTimeoutMs: FILE_EXCHANGE_TRANSFER_TRPC_TIMEOUT_MS,
					});
					const result = await client.fileExchange.sendLocal.mutate({
						targetKind: toWorkspaceInbox ? "workspace_inbox" : "task_inbox",
						targetWorkspaceId,
						targetTaskId: toTask,
						expectedTargetTaskIncarnationCreatedAtEpochMs,
						sourceTaskId,
						sourcePaths: resolveAbsoluteSourcePaths(paths),
						label: options.label,
						note: options.note,
						idempotencyKey: options.idempotencyKey,
						strictNoSkip: options.strictNoSkip,
						pinned: options.pinned,
					});
					if (options.notify && !toWorkspaceInbox && toTask) {
						const m = result.manifest;
						const notifyText = [
							`已收到来自其他任务的只读文件交换批次（transferId=${m.transferId}）：`,
							`- 只读落盘目录：${m.landedDirectoryPath}`,
							`- 文件数：${m.fileCount}，总大小：${m.totalBytes} 字节，SHA-256：${m.payloadSha256}`,
							...(m.note ? [`- 备注：${m.note}`] : []),
						].join("\n");
						const notifyPromptSha256 = createHash("sha256").update(notifyText, "utf8").digest("hex");
						try {
							const targetClient = deps.createClient(targetWorkspaceId);
							const notifyRes = await targetClient.runtime.sendTaskChatMessage.mutate({
								taskId: toTask,
								text: notifyText,
								// 显式标明程序化消息来源与幂等键：绝不伪装为真人消息，也不会意外唤醒显式停止的会话。
								source: sourceTaskId ? `file-exchange:task:${sourceTaskId}` : "file-exchange",
								idempotencyKey: `file-exchange-notify:${m.transferId}`,
								promptSha256: notifyPromptSha256,
							});
							return {
								...result,
								notified: Boolean(notifyRes.ok),
								notificationError: notifyRes.ok ? null : (notifyRes.error ?? "目标任务未受理自动通知消息。"),
							};
						} catch (notifyErr) {
							return {
								...result,
								notified: false,
								notificationError: notifyErr instanceof Error ? notifyErr.message : String(notifyErr),
							};
						}
					}
					return result;
				});
			},
		);

	fileCmd
		.command("pull")
		.description("从本机或对端实例来源任务的 Outbox 拉取不可变包并落入本机任务 Inbox 或 Workspace Inbox。")
		.requiredOption("--from-task <id>", "来源任务 ID。")
		.requiredOption("--package <packageId>", "来源任务 Outbox 产出的 packageId。")
		.option(
			"--from-instance <nameOrId>",
			"来源已配对看板实例名称或 ID（跨实例流式拉取，支持 read 档与 Range 续传）。",
		)
		.option("--from-project <workspaceId>", "来源实例上的项目 workspaceId（与 --from-instance 配套使用）。")
		.option("--from-project-path <path>", "本机来源项目主仓库路径；省略时默认与目标项目相同。")
		.option("--to-task <id>", "目标任务 ID；省略时取当前会话绑定的 KANBAN_TASK_ID。")
		.option("--to-workspace-inbox", "拉取到目标项目的 Workspace Inbox（与 --to-task 互斥）。")
		.option("--to-project-path <path>", "目标项目主仓库路径。")
		.option("--expect-task-incarnation <createdAtEpochMs>", "目标任务创建时间核对。")
		.option("--expect-target-task-incarnation <createdAtEpochMs>", "同 --expect-task-incarnation（显式别名）。")
		.option("--note <note>", "覆盖或补充入站备注。")
		.option("--idempotency-key <key>", "幂等键。")
		.option("--pinned", "置顶该入站批次。")
		.action(
			async (options: {
				fromTask: string;
				package: string;
				fromInstance?: string;
				fromProject?: string;
				fromProjectPath?: string;
				toTask?: string;
				toWorkspaceInbox?: boolean;
				toProjectPath?: string;
				expectTaskIncarnation?: string;
				expectTargetTaskIncarnation?: string;
				note?: string;
				idempotencyKey?: string;
				pinned?: boolean;
			}) => {
				await deps.run(async () => {
					assertNoActivePeerInstanceTaskTarget();
					const toWorkspaceInbox = Boolean(options.toWorkspaceInbox);
					const toTask =
						options.toTask?.trim() || (toWorkspaceInbox ? undefined : resolveDefaultTaskIdFromEnvironment());
					if (options.toTask?.trim() && toWorkspaceInbox) {
						throw new Error("--to-task 与 --to-workspace-inbox 不能同时使用。");
					}
					if (!toWorkspaceInbox && !toTask) {
						throw new Error("必须提供 --to-task <id>（或在任务会话中运行），或指定 --to-workspace-inbox。");
					}
					const targetWorkspaceId = await deps.resolveWorkspace(options.toProjectPath);
					const fromInstance = options.fromInstance?.trim();
					const fromProject = options.fromProject?.trim();
					const rawPullIncarnation =
						options.expectTargetTaskIncarnation ??
						options.expectTaskIncarnation ??
						task.opts<{ expectTaskIncarnation?: string }>().expectTaskIncarnation;
					const expectedTargetTaskIncarnationCreatedAtEpochMs = resolveOptionalTaskIncarnation(rawPullIncarnation);
					if (fromInstance) {
						if (!fromProject) {
							throw new Error("使用 --from-instance 时必须同时提供 --from-project <workspaceId>。");
						}
						if (options.fromProjectPath !== undefined) {
							throw new Error("--from-project-path 仅用于本机来源项目，不能与 --from-instance 同用。");
						}
						const client = deps.createClient(targetWorkspaceId, {
							requestTimeoutMs: FILE_EXCHANGE_TRANSFER_TRPC_TIMEOUT_MS,
							retryWhileKanbanRuntimeRestarts: false,
						});
						return await client.fileExchange.pullFromPeer.mutate({
							sourceInstance: fromInstance,
							sourceWorkspaceId: fromProject,
							sourceTaskId: options.fromTask.trim(),
							packageId: options.package.trim(),
							targetKind: toWorkspaceInbox ? "workspace_inbox" : "task_inbox",
							targetTaskId: toTask,
							expectedTargetTaskIncarnationCreatedAtEpochMs,
							note: options.note,
							idempotencyKey: options.idempotencyKey,
							pinned: options.pinned,
						});
					}
					if (fromProject) {
						throw new Error(
							"--from-project 仅与 --from-instance 配套使用；本机来源项目请使用 --from-project-path。",
						);
					}
					const sourceWorkspaceId =
						options.fromProjectPath !== undefined
							? await deps.resolveWorkspace(options.fromProjectPath)
							: targetWorkspaceId;
					const client = deps.createClient(targetWorkspaceId, {
						requestTimeoutMs: FILE_EXCHANGE_TRANSFER_TRPC_TIMEOUT_MS,
					});
					return await client.fileExchange.pullLocal.mutate({
						sourceWorkspaceId,
						sourceTaskId: options.fromTask.trim(),
						packageId: options.package.trim(),
						targetKind: toWorkspaceInbox ? "workspace_inbox" : "task_inbox",
						targetTaskId: toTask,
						expectedTargetTaskIncarnationCreatedAtEpochMs,
						idempotencyKey: options.idempotencyKey,
						pinned: options.pinned,
					});
				});
			},
		);

	fileCmd
		.command("list")
		.description(
			"列出任务 Inbox、任务 Outbox 与项目 Workspace Inbox 中的受管文件交换记录（支持 task --instance 跨实例查询）。",
		)
		.option("--task-id <id>", "任务 ID；省略时取当前会话绑定的 KANBAN_TASK_ID（跨实例查询时不默认取本机任务）。")
		.option("--project-path <path>", "项目主仓库路径。")
		.option("--scope <scope>", "查询范围：task | workspace | all（默认 all）。", "all")
		.action(async (options: { taskId?: string; projectPath?: string; scope: string }) => {
			await deps.run(async () => {
				if (options.scope !== "task" && options.scope !== "workspace" && options.scope !== "all") {
					throw new Error("--scope 必须是 task、workspace 或 all。");
				}
				const peerTarget = getActivePeerInstanceTaskTarget();
				const workspaceId = peerTarget
					? peerTarget.qualifiedWorkspaceId
					: await deps.resolveWorkspace(options.projectPath);
				const taskId = options.taskId?.trim() || (peerTarget ? undefined : resolveDefaultTaskIdFromEnvironment());
				const client = deps.createClient(workspaceId);
				return await client.fileExchange.list.query({
					scope: options.scope,
					taskId,
				});
			});
		});

	fileCmd
		.command("inspect")
		.description(
			"查看单条 Inbox 批次或 Outbox 包的完整元数据、来源归因、文件列表与 SHA-256（支持 task --instance 跨实例查询）。",
		)
		.argument("<entryId>", "transferId 或 packageId。")
		.option("--task-id <id>", "任务 ID；省略时取当前会话绑定的 KANBAN_TASK_ID（跨实例查询时不默认取本机任务）。")
		.option("--project-path <path>", "项目主仓库路径。")
		.action(async (entryId: string, options: { taskId?: string; projectPath?: string }) => {
			await deps.run(async () => {
				const peerTarget = getActivePeerInstanceTaskTarget();
				const workspaceId = peerTarget
					? peerTarget.qualifiedWorkspaceId
					: await deps.resolveWorkspace(options.projectPath);
				const taskId = options.taskId?.trim() || (peerTarget ? undefined : resolveDefaultTaskIdFromEnvironment());
				const client = deps.createClient(workspaceId);
				return await client.fileExchange.inspect.query({
					entryId: entryId.trim(),
					taskId,
				});
			});
		});

	fileCmd
		.command("workspace-inbox-config")
		.description("查询或更新当前项目的 Workspace Inbox 落盘策略（公开仓 fail-closed 禁止 repo_subdir）。")
		.option("--project-path <path>", "项目主仓库路径。")
		.option("--mode <mode>", "落盘模式：disabled | runtime_home_only | repo_subdir。")
		.option("--repo-dir <relativeDir>", "repo_subdir 模式下仓库内相对目录（默认 .kanban-inbox）。")
		.action(async (options: { projectPath?: string; mode?: string; repoDir?: string }) => {
			await deps.run(async () => {
				assertNoActivePeerInstanceTaskTarget();
				const workspaceId = await deps.resolveWorkspace(options.projectPath);
				const client = deps.createClient(workspaceId);
				if (options.mode === undefined && options.repoDir === undefined) {
					return await client.fileExchange.getWorkspaceInboxSettings.query();
				}
				const mode = options.mode !== undefined ? workspaceInboxModeSchema.parse(options.mode.trim()) : undefined;
				return await client.fileExchange.setWorkspaceInboxSettings.mutate({
					mode,
					repoRelativeDir: options.repoDir,
				});
			});
		});
}
