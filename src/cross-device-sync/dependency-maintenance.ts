import { readFile, realpath, rm } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { readTrainOutage, readTrainSupervision } from "../mainline-test-train/train-supervision";
import { probeMissingHostTools } from "../validation-cache/full-test-suite-host-tool-preflight";
import { validationPlatformKey } from "../validation-cache/shared-validation-receipt-store";
import { writeJsonAtomically } from "../validation-cache/validation-cache-io";
import { runGit } from "../workspace/git-utils";
import { isCrossDeviceAutoRefreshDisabledByEnvironment, readCrossDeviceSyncConfig } from "./config";
import { configurationDeployment } from "./configuration-delivery";
import { configValues } from "./configuration-policy";
import { configurationTarget } from "./configuration-status";
import {
	differences,
	inspectProject,
	install,
	nativeSnapshot,
	type Project,
	packageLabel,
	projects,
	unsafeCheckout,
} from "./dependency-installation";
import { hasUnmanagedInstaller, withIdleDependencies } from "./dependency-maintenance-gate";
import { digest } from "./public-first";

export interface MaintenanceIssue {
	state: string;
	headline: string;
	command: string;
}
export type MaintenanceSnapshot = Record<"root" | "web-ui" | "train", MaintenanceIssue | null | undefined>;
const failureSchema = z.object({
	state: z.string(),
	reason: z.string(),
	packages: z.string(),
	native: z.string().optional(),
	attemptedState: z.string().optional(),
});

function manualInstall(project: Project) {
	return `node scripts/use-dependencies.mjs write ${project ? "npm --prefix web-ui install" : "npm install"}`;
}

function warning(project: Project, state: string, packages: string, reason: string): MaintenanceIssue {
	const command = manualInstall(project);
	return {
		state: digest(JSON.stringify([state, reason])),
		headline: `主仓${project || "根目录"}依赖不一致（${packages}），${reason}，影响测试与构建`,
		command,
	};
}

async function readFailure(path: string) {
	return readFile(path, "utf8")
		.then((text) => failureSchema.parse(JSON.parse(text)))
		.catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return null;
			throw error;
		});
}

async function autoInstallEnabled(repo: string) {
	const values = await configValues(repo, "kanban.crossDeviceSync.autoInstallDependencies");
	return !values.length || /^(?:true|yes|on|1)$/iu.test(values[values.length - 1]);
}

type Target = {
	repo: string;
	commonDirectory: string;
	stillCurrent: () => Promise<boolean>;
	unmanagedBusy: () => Promise<boolean>;
};

async function reconcile(target: Target, project: Project, paths: string[]) {
	const { repo, commonDirectory, stillCurrent } = target;
	const file = join(commonDirectory, `kanban-dependency-install-${project || "root"}.json`);
	const previous = await readFailure(file);
	if (!paths.length && !previous) return null;
	const observed = inspectProject(repo, project, paths);
	if (
		previous &&
		((paths.length && previous.attemptedState === observed.state) ||
			(previous.state === observed.state &&
				(paths.length || !previous.native || previous.native === (await nativeSnapshot(repo)))))
	)
		return warning(project, previous.state, previous.packages, previous.reason);
	if (paths.length && observed.reason) return warning(project, observed.state, packageLabel(paths), observed.reason);
	if (paths.length && !(await autoInstallEnabled(repo)))
		return warning(project, observed.state, packageLabel(paths), "自动补装已关闭");
	const result = await withIdleDependencies(
		repo,
		commonDirectory,
		async () => {
			if (!(await stillCurrent()) || !(await readCrossDeviceSyncConfig(repo, { requireReadable: true })).autoRefresh)
				return;
			const current = differences(repo).get(project) ?? [];
			const before = inspectProject(repo, project, current);
			if (before.state !== observed.state) return;
			if (!current.length) {
				await rm(file, { force: true });
				return { issue: null };
			}
			const packages = packageLabel(current);
			const failed = await readFailure(file);
			if (failed && (failed.state === before.state || failed.attemptedState === before.state))
				return { issue: warning(project, failed.state, failed.packages, failed.reason) };
			const reason = before.reason ?? (await unsafeCheckout(repo, project, before.lock));
			if (reason) return { issue: warning(project, before.state, packages, reason) };
			const native = await nativeSnapshot(repo);
			if (!(await autoInstallEnabled(repo)) || !(await stillCurrent())) return;
			// 先记意图。异常退出也不能在同一状态上反复运行 npm。
			await writeJsonAtomically(file, { state: before.state, packages, reason: "上次安装中断，可能残留部分文件" });
			let failure: string | null = null;
			try {
				await install(join(repo, project));
			} catch {
				failure = "安装失败，可能残留部分文件";
			}
			const remaining = differences(repo).get(project) ?? [];
			const after = inspectProject(repo, project, remaining);
			const afterNative = await nativeSnapshot(repo);
			if (after.lock !== before.lock) failure = "安装改写了锁文件，请先核对并恢复";
			else if (afterNative !== native) failure = "运行时原生包被改动，请先核对";
			else if (remaining.length) failure ??= "安装后仍有差异";
			if (!failure) {
				await rm(file, { force: true });
				return { issue: null };
			}
			const residue = remaining.length ? packageLabel(remaining) : packages;
			await writeJsonAtomically(file, {
				state: after.state,
				attemptedState: before.state,
				packages: residue,
				reason: failure,
				native: afterNative !== native ? afterNative : undefined,
			});
			return { issue: warning(project, after.state, residue, failure) };
		},
		target.unmanagedBusy,
	);
	return result?.issue;
}

export async function checkMainDependencies(target: Target): Promise<MaintenanceSnapshot> {
	const { repo, commonDirectory } = target;
	const snapshot: MaintenanceSnapshot = { root: undefined, "web-ui": undefined, train: undefined };
	const paths = differences(repo);
	for (const project of projects) {
		const current = paths.get(project) ?? [];
		try {
			snapshot[project || "root"] = await reconcile(target, project, current);
		} catch {
			snapshot[project || "root"] = warning(
				project,
				digest(JSON.stringify(current)),
				packageLabel(current),
				"依赖检查失败，先核对安装记录及清单",
			);
		}
	}
	const scope = {
		gitCommonDirectory: commonDirectory,
		baseRef: "main",
		platformKey: validationPlatformKey(),
	};
	const outage = await readTrainOutage(scope);
	if (outage === "environment_blocked") {
		const remaining = differences(repo);
		const projectsMissing = projects.filter((p) => remaining.has(p));
		const tools = await probeMissingHostTools(repo);
		const issue = (await readTrainSupervision(scope).catch(() => null))?.issue;
		const missing = [
			...tools,
			...projectsMissing.map((p) => `${p || "根目录"} ${packageLabel(remaining.get(p) ?? [])}`),
		].join("、");
		const command = [...projectsMissing.map(manualInstall), "npm run train:run"].join(" && ");
		snapshot.train = {
			state: digest(JSON.stringify([issue?.since, issue?.snapshot, tools])),
			headline: `测试列车因环境阻塞，无法验证主线，${missing ? `检查 ${missing}` : "检查控制器和宿主工具"}`,
			command,
		};
	} else if (outage !== "integrity") snapshot.train = null;
	return snapshot;
}

export function maintenanceDisabled() {
	return Boolean(
		isCrossDeviceAutoRefreshDisabledByEnvironment() ||
			process.env.KANBAN_DEPENDENCY_MAINTENANCE_DISABLED ||
			process.env.KANBAN_DISPATCHED_WORK_MONITORING_STORAGE_ROOT ||
			process.env.VITEST ||
			process.env.NODE_ENV === "development" ||
			process.env.NODE_ENV === "test",
	);
}

// autoRefresh 对没有任何配置的仓库也默认开启。只对当前实例实际部署过、且仍运行同一入口的主仓做维护。
export async function maintainDeployedRepository(
	path: string,
	groupIds: string[],
): Promise<MaintenanceSnapshot | undefined> {
	if (maintenanceDisabled() || (await realpath(homedir())) !== (await realpath(userInfo().homedir))) return;
	const target = await configurationTarget(path).catch(() => null);
	if (!target?.isMainWorktree) return;
	const { stillCurrent } = await configurationDeployment(target, groupIds);
	if (!(await stillCurrent())) return;
	const root = await runGit(path, ["rev-parse", "--show-toplevel"]);
	if (!root.ok) return;
	const repo = await realpath(root.stdout);
	return checkMainDependencies({
		repo,
		commonDirectory: target.commonDirectory,
		stillCurrent,
		unmanagedBusy: hasUnmanagedInstaller,
	});
}
