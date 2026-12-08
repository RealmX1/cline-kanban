// `kanban backup …`：外部 Git 备份私有仓硬门禁镜像与正负覆盖策略导出。
// 只执行本地 Git/可见性核验或只读策略输出，不直接写看板状态或关系账本。

import { resolve } from "node:path";
import type { Command } from "commander";
import { exportMigrationCoverageExclusionPolicyDocument } from "../peer-kanban-instance-access/migration-coverage-exclusion-policy";
import { runPrivateGitBackupMirror } from "../workspace/git-private-backup-mirror";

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
}
