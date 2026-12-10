// `kanban backup …`：外部 Git 备份私有仓硬门禁镜像与正负覆盖策略导出。
// 只执行本地 Git/可见性核验或只读策略输出，不直接写看板状态或关系账本。

import { resolve } from "node:path";
import type { Command } from "commander";
import { exportMigrationCoverageExclusionPolicyDocument } from "../peer-kanban-instance-access/migration-coverage-exclusion-policy";
import { verifyTaskCapsuleSource } from "../peer-kanban-instance-access/task-capsule/task-capsule-verification";
import { runPrivateGitBackupMirror } from "../workspace/git-private-backup-mirror";
import { createRuntimeTrpcClient, resolveRuntimeWorkspace } from "./task";

async function runBackupCommand(run: () => Promise<unknown>): Promise<void> {
	try {
		const result = await run();
		process.stdout.write(`${JSON.stringify({ ok: true, ...(result as object) }, null, 2)}\n`);
	} catch (error) {
		process.stdout.write(
			`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })}\n`,
		);
		process.exitCode = 1;
	}
}

export function registerBackupCommand(program: Command): void {
	const backup = program
		.command("backup")
		.description("跨设备迁移与备份安全辅助：私有仓 Git 镜像门禁与权威覆盖排除策略导出。");

	backup
		.command("exclusion-policy")
		.description("输出迁移与外部实时增量备份共用的权威正负覆盖排除策略与免二次压缩清单（JSON）。")
		.action(async () =>
			runBackupCommand(async () => ({
				policy: exportMigrationCoverageExclusionPolicyDocument(),
			})),
		);

	backup
		.command("git-mirror")
		.description(
			"在硬核验目标 Git 仓库可见性为私有后，将上游镜像（refs/mirrors/origin/*）与任务备份（refs/backups/<ns>/*）隔离推送。",
		)
		.requiredOption("--remote <name-or-url>", "目标备份远端名或仓库地址。")
		.option("--repo <path>", "源 Git 仓库目录，默认当前目录。")
		.option("--backup-namespace <namespace>", "备份引用命名空间（位于 refs/backups/<namespace>/*）。", "manual")
		.option("--include-origin-mirror", "将 refs/remotes/origin/* 镜像到 refs/mirrors/origin/*。", false)
		.option("--include-local-heads", "将 refs/heads/* 备份到 refs/backups/<namespace>/heads/*。")
		.option("--no-include-local-heads", "跳过备份 refs/heads/*。")
		.option("--include-kanban-refs", "将 refs/kanban/* 备份到 refs/backups/<namespace>/kanban/*。")
		.option("--no-include-kanban-refs", "跳过备份 refs/kanban/*。")
		.option("--dry-run", "仅校验可见性与目标 refspec，不执行 git push。", false)
		.option("--allow-public-exposure-user-quote <quote>", "仅在用户明确授权向公开仓库暴露时提供的原话。")
		.option("--allow-public-exposure-source-reference <ref>", "用户公开暴露授权的来源引用。")
		.action(
			async (options: {
				remote: string;
				repo?: string;
				backupNamespace: string;
				includeOriginMirror?: boolean;
				includeLocalHeads?: boolean;
				includeKanbanRefs?: boolean;
				dryRun?: boolean;
				allowPublicExposureUserQuote?: string;
				allowPublicExposureSourceReference?: string;
			}) =>
				runBackupCommand(async () => {
					const hasQuote = Boolean(options.allowPublicExposureUserQuote?.trim());
					const hasSource = Boolean(options.allowPublicExposureSourceReference?.trim());
					if (hasQuote !== hasSource) {
						throw new Error(
							"--allow-public-exposure-user-quote 与 --allow-public-exposure-source-reference 必须同时提供。",
						);
					}
					const allowPublicExposureAuthorization =
						hasQuote && hasSource
							? {
									userQuote: options.allowPublicExposureUserQuote as string,
									sourceReference: options.allowPublicExposureSourceReference as string,
								}
							: null;
					return await runPrivateGitBackupMirror({
						repoPath: resolve(options.repo ?? process.cwd()),
						remote: options.remote,
						backupNamespace: options.backupNamespace,
						includeOriginMirror: options.includeOriginMirror,
						includeLocalHeads: options.includeLocalHeads ?? true,
						includeKanbanRefs: options.includeKanbanRefs ?? true,
						dryRun: options.dryRun,
						allowPublicExposureAuthorization,
					});
				}),
		);

	const collectValues = (value: string, previous: string[] = []) => [...previous, value];

	backup
		.command("capsule-export")
		.description("经本机运行时导出任务级一致性快照 Task Capsule v1（支持内容寻址目录或单文件 v2 归档）。")
		.requiredOption("--task-id <id>", "要导出的任务 ID。")
		.requiredOption("--output <path>", "输出目录或单文件归档路径。")
		.option("--project-path <path>", "项目主仓库路径；默认按当前目录解析。")
		.option("--format <format>", "输出载体格式：directory | archive（默认 directory）。", "directory")
		.option("--have-commit <sha>", "目标仓已有提交 OID（可重复传入，减小 bundle 体积）。", collectValues, [])
		.option("--no-allow-done", "拒绝导出已结案（Done）卡。")
		.action(
			async (options: {
				taskId: string;
				output: string;
				projectPath?: string;
				format: string;
				haveCommit: string[];
				allowDone?: boolean;
			}) =>
				runBackupCommand(async () => {
					if (options.format !== "directory" && options.format !== "archive") {
						throw new Error("--format 必须为 directory 或 archive。");
					}
					const workspace = await resolveRuntimeWorkspace(options.projectPath, process.cwd(), {
						autoCreateIfMissing: false,
					});
					const client = createRuntimeTrpcClient(null);
					return await client.peerTaskClaim.exportTaskCapsule.mutate({
						workspaceId: workspace.workspaceId,
						taskId: options.taskId,
						outputPath: resolve(options.output),
						carrierFormat: options.format,
						prerequisiteHaveCommits: options.haveCommit,
						allowDoneArchive: options.allowDone !== false,
					});
				}),
		);

	backup
		.command("capsule-verify")
		.description(
			"零落盘完整校验本地 Task Capsule v1（Schema / manifestSha256 / 全 Blob 哈希 / 2 GiB 上限 / 凭据排除 / git bundle）。",
		)
		.requiredOption("--capsule-path <path>", "待校验的 Task Capsule v1 目录或单文件归档路径。")
		.option("--expected-manifest-sha256 <sha>", "可选的外层 manifestSha256 期望值。")
		.option("--target-repo <path>", "可选的目标 Git 仓库路径，用于同时核验 bundle 前置提交。")
		.action(async (options: { capsulePath: string; expectedManifestSha256?: string; targetRepo?: string }) =>
			runBackupCommand(async () => {
				return await verifyTaskCapsuleSource({
					capsulePath: resolve(options.capsulePath),
					expectedManifestSha256: options.expectedManifestSha256,
					targetRepositoryPath: options.targetRepo ? resolve(options.targetRepo) : undefined,
				});
			}),
		);
}
