import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { Command } from "commander";
import { resolveRepositoryGitIdentity } from "../cross-device-sync/git-refs";
import { confirmedRecipient, userTerminal, withRecoveryKey } from "../user-intent-backup/keys";
import { privateRemote, repository } from "../user-intent-backup/repository";
import {
	backupDirectory,
	backupStatus,
	formatStatus,
	initialize,
	runBackup,
	setRelay,
} from "../user-intent-backup/service";
import { requireAbsent, restoreSnapshot } from "../user-intent-backup/snapshot";
import { resolveUserIntentRecordsRootDirectory } from "../user-intent-records/records-storage";

function fail(message: string) {
	process.stderr.write(message + "\n");
	process.exitCode = 1;
}

// 不透传文件名、Git/SSH 输出、第三方异常或任何与密钥相关的值。
function guarded(message: string, action: () => Promise<void>, interactive = false) {
	return async () => {
		if (
			interactive &&
			(process.platform !== "darwin" ||
				!process.stdin.isTTY ||
				!process.stderr.isTTY ||
				!process.stdout.isTTY ||
				!userTerminal(process.env))
		) {
			fail("请本人在本机独立的 macOS 终端执行，禁止使用看板终端、agent、tmux、远程会话或重定向。");
			return;
		}
		try {
			await action();
		} catch {
			fail(message);
		}
	};
}

export function registerBackup(userIntent: Command) {
	const group = userIntent.command("backup").description("加密备份与异机恢复。私钥只经用户剪贴板。");
	const root = () => resolve(resolveUserIntentRecordsRootDirectory());
	async function run() {
		const status = await runBackup(root(), { manual: true });
		if (!status) return fail("尚未启用备份。");
		process.stdout.write(formatStatus(status) + "\n");
		if (status.errors.length) process.exitCode = 1;
	}
	group
		.command("init")
		.description("本人生成并确认密钥，启用定时备份并立即备份一次。")
		.option("--repo <path>", "已配置私有伴生仓的项目主仓", process.cwd())
		.action(({ repo }: { repo: string }) =>
			guarded(
				"未能初始化。请检查私有仓核验、剪贴板权限与密钥确认，运行 backup status 核实状态。",
				async () => {
					const status = await backupStatus(root());
					if (status.enabled || status.errors.length) return fail("已有备份配置或配置损坏，拒绝覆盖。");
					const identity = await resolveRepositoryGitIdentity(repo);
					if (!identity) return fail("无法定位项目主仓。");
					const main = dirname(identity.commonDirectory);
					await privateRemote(main);
					await initialize(root(), main, await confirmedRecipient());
					await run();
				},
				true,
			)(),
		);
	group
		.command("run")
		.description("有变化时立即备份，重试未完成的传输。")
		.action(guarded("备份失败，请检查配置或稍后重试。", run));
	group
		.command("enable-relay")
		.description("受限 SFTP 账号就绪后开始向中转机发送同一密文。")
		.action(
			guarded(
				"启用中转机失败，请核对备份配置。",
				async () => {
					await setRelay(root(), true);
					await run();
				},
				true,
			),
		);
	group
		.command("disable-relay")
		.description("停止后续中转机上传，保留历史。")
		.action(
			guarded(
				"未能关闭中转机上传，请检查备份配置或等当前传输结束再试。",
				async () => {
					await setRelay(root(), false);
					process.stdout.write("已停止中转机上传。\n");
				},
				true,
			),
		);
	group
		.command("status")
		.description("查看各端成功时间和失败状态。")
		.option("--json")
		.action(async (options: { json?: boolean }) => {
			const status = await backupStatus(root());
			process.stdout.write((options.json ? JSON.stringify(status) : formatStatus(status)) + "\n");
			if (status.errors.length) process.exitCode = 1;
		});
	group
		.command("list")
		.description("按新到旧列出私有仓的完整版本号和时间。")
		.option("--repo <path>", "已配置私有伴生仓的项目主仓", process.cwd())
		.action(({ repo }: { repo: string }) =>
			guarded("备份历史读取失败，请检查伴生仓和网络。", async () => {
				process.stdout.write(
					JSON.stringify(await repository(repo, backupDirectory(root())).history(), null, 2) + "\n",
				);
			})(),
		);
	group
		.command("restore")
		.description("本人从私有仓或中转机下载的密文恢复至不存在的目录。")
		.option("--repo <path>", "已配置私有伴生仓的项目主仓", process.cwd())
		.option("--version <oid>", "完整版本号，默认最新")
		.option("--file <path>", "已下载的 age 密文")
		.option("--to <path>", "恢复目标")
		.action((opts: { repo: string; version?: string; file?: string; to?: string }) =>
			guarded(
				"恢复失败。请核对备份来源、版本及私有仓权限。",
				async () => {
					if (opts.file && opts.version) return fail("--file 与 --version 不能同时使用。");
					const target = resolve(opts.to ?? root());
					try {
						await requireAbsent(target);
					} catch {
						return fail("恢复目录已存在或不可访问，请选择新目录。");
					}
					const data = opts.file
						? await readFile(opts.file, "utf8")
						: await repository(opts.repo, backupDirectory(root())).read(opts.version);
					try {
						await withRecoveryKey((key) => restoreSnapshot(data, key, target));
						process.stdout.write("恢复完成，全部文件已逐项核对。\n");
					} catch {
						fail("恢复失败，密钥错误、密文或清单损坏、目标已存在或不可写。未发布还原目录。");
					}
				},
				true,
			)(),
		);
}
