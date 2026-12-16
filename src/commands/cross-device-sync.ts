// `kanban cross-device-sync …`：跨设备 git 同步的查看、立即拉取与按仓库配置（见 src/cross-device-sync/）。
// 只操作目标仓库的 git refs 与 git config，不写看板状态。

import { resolve } from "node:path";
import type { Command } from "commander";
import { CROSS_DEVICE_SYNC_GIT_CONFIG_SECTION, readCrossDeviceSyncConfig } from "../cross-device-sync/config";
import { inspectLocalBaseAgainstPublicRemote, refreshLocalBaseFromPublicRemote } from "../cross-device-sync/refresh";
import { listWorkspaceIndexEntries } from "../state/workspace-state";
import {
	assertGitBackupTargetVisibilityAllowed,
	inspectGitBackupRemoteVisibility,
} from "../workspace/git-private-backup-mirror";
import { runGit } from "../workspace/git-utils";

async function runCrossDeviceSyncCommand(run: () => Promise<unknown>): Promise<void> {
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

async function resolveTargetRepositoryPaths(options: { repo?: string; allProjects?: boolean }): Promise<string[]> {
	if (options.allProjects) {
		return (await listWorkspaceIndexEntries()).map((entry) => entry.repoPath);
	}
	return [resolve(options.repo ?? process.cwd())];
}

function parseBooleanOption(raw: string | undefined, optionName: string): boolean | undefined {
	if (raw === undefined) return undefined;
	if (raw === "true") return true;
	if (raw === "false") return false;
	throw new Error(`${optionName} 只接受 true 或 false。`);
}

export function registerCrossDeviceSyncCommand(program: Command): void {
	const command = program
		.command("cross-device-sync")
		.description(
			"跨设备 git 同步：公开远端发布 main、各设备 ff-only 拉取；私有伴生仓承载协调数据。配置存于目标仓库 git config 的 kanban.crossDeviceSync.*。",
		);

	command
		.command("status")
		.description("只读查看本机 base 与上次 fetch 到的公开远端的关系及同步配置（不联网）。")
		.option("--repo <path>", "目标仓库目录，默认当前目录。")
		.option("--all-projects", "查看本机全部已登记项目。", false)
		.option("--base-ref <name>", "要查看的本地分支，默认取仓库当前检出的分支。")
		.action(async (options: { repo?: string; allProjects?: boolean; baseRef?: string }) =>
			runCrossDeviceSyncCommand(async () => {
				const repositories = [];
				for (const repoPath of await resolveTargetRepositoryPaths(options)) {
					try {
						repositories.push({
							config: await readCrossDeviceSyncConfig(repoPath),
							...(await inspectLocalBaseAgainstPublicRemote({ repoPath, baseRef: options.baseRef })),
						});
					} catch (error) {
						repositories.push({ repoPath, error: error instanceof Error ? error.message : String(error) });
					}
				}
				return { repositories };
			}),
		);

	command
		.command("refresh")
		.description("立即把本机 base ff-only 追到公开远端；本地领先、分叉、工作树不干净或锁被占用时只报告不改动。")
		.option("--repo <path>", "目标仓库目录，默认当前目录。")
		.option("--all-projects", "对本机全部已登记项目执行（按仓库配置的 autoRefresh 过滤）。", false)
		.option("--base-ref <name>", "要追的本地分支，默认取仓库当前检出的分支。")
		.action(async (options: { repo?: string; allProjects?: boolean; baseRef?: string }) =>
			runCrossDeviceSyncCommand(async () => {
				const results = [];
				for (const repoPath of await resolveTargetRepositoryPaths(options)) {
					if (options.allProjects && !(await readCrossDeviceSyncConfig(repoPath)).autoRefresh) continue;
					results.push(
						await refreshLocalBaseFromPublicRemote({
							repoPath,
							baseRef: options.baseRef,
							ownerLabel: "cli-refresh",
						}),
					);
				}
				return { results };
			}),
		);

	command
		.command("setup")
		.description(
			"按仓库写入跨设备同步配置（git config，仅本机生效）。设置协调远端前硬核验其为私有仓库或本机路径（fail-closed）。",
		)
		.option("--repo <path>", "目标仓库目录，默认当前目录。")
		.option("--public-remote <name>", "发布 main 的公开远端名（默认 origin）。")
		.option("--coordination-remote <name>", "私有伴生仓的远端名（须已 git remote add）。")
		.option("--auto-refresh <true|false>", "是否允许 runtime 自动 ff-only 拉取。")
		.option("--publish-base-on-landing <true|false>", "base-branch-sync 落地时是否先条件推送公开远端。")
		.action(
			async (options: {
				repo?: string;
				publicRemote?: string;
				coordinationRemote?: string;
				autoRefresh?: string;
				publishBaseOnLanding?: string;
			}) =>
				runCrossDeviceSyncCommand(async () => {
					const repoPath = resolve(options.repo ?? process.cwd());
					const autoRefresh = parseBooleanOption(options.autoRefresh, "--auto-refresh");
					const publishBaseOnLanding = parseBooleanOption(
						options.publishBaseOnLanding,
						"--publish-base-on-landing",
					);
					const updates: Array<[string, string]> = [];
					for (const [flag, remoteName] of [
						["--public-remote", options.publicRemote],
						["--coordination-remote", options.coordinationRemote],
					] as const) {
						if (remoteName === undefined) continue;
						if (!(await runGit(repoPath, ["remote", "get-url", "--", remoteName])).ok) {
							throw new Error(`${flag} 指定的远端 ${remoteName} 不存在，先 git remote add。`);
						}
					}
					let coordinationRemoteVisibility = null;
					if (options.coordinationRemote !== undefined) {
						const inspection = await inspectGitBackupRemoteVisibility({
							repoPath,
							remote: options.coordinationRemote,
						});
						assertGitBackupTargetVisibilityAllowed(inspection);
						coordinationRemoteVisibility = { visibility: inspection.visibility, reason: inspection.reason };
						updates.push(["coordinationRemote", options.coordinationRemote]);
					}
					if (options.publicRemote !== undefined) updates.push(["publicRemote", options.publicRemote]);
					if (autoRefresh !== undefined) updates.push(["autoRefresh", String(autoRefresh)]);
					if (publishBaseOnLanding !== undefined) {
						updates.push(["publishBaseOnLanding", String(publishBaseOnLanding)]);
					}
					for (const [key, value] of updates) {
						const written = await runGit(repoPath, [
							"config",
							"--local",
							`${CROSS_DEVICE_SYNC_GIT_CONFIG_SECTION}.${key}`,
							value,
						]);
						if (!written.ok) throw new Error(written.error ?? `写入 ${key} 失败`);
					}
					return {
						repoPath,
						updatedKeys: updates.map(([key]) => key),
						coordinationRemoteVisibility,
						config: await readCrossDeviceSyncConfig(repoPath),
					};
				}),
		);
}
