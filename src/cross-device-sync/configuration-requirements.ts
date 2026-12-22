import { lstat, open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { runGit } from "../workspace/git-utils";
import { readCrossDeviceSyncConfig } from "./config";
import {
	type ConfigurationPolicy,
	ConfigurationProbeUnavailable,
	configValues,
	isCoordinationPilot,
	readConfigurationPolicy,
	remoteKey,
	verifyExpectedRepository,
} from "./configuration-policy";
import { coordinationEndpoint } from "./coordination";
import { createNonInteractiveGitEnv } from "./git-refs";
import { DEPLOY_IMPACT_NOTES_REF } from "./notes";

// 要求跟随执行它的候选产物。修订变更使旧回执失效，声明中不存设备现场值。
export const configurationRequirements = {
	coordination: {
		revision: 1,
		source: "83358",
		title: "私有协调仓",
		impact: "未取得认领前暂停跨机自动派修",
		verify: "核对目标私仓、读写地址、在线读取和 notes 规则",
		repair: "仅补已批准的绑定与 notes 规则",
	},
	autoDeploy: {
		revision: 1,
		source: "83358",
		title: "自动跟进部署授权",
		impact: "不派发自动跟进部署，保留手动部署",
		verify: "核对本机开关和授权登记，实际派发仍走原门禁",
		repair: "仅用户登记",
	},
} as const;
export type Requirement = keyof typeof configurationRequirements;
export const observationSchema = z.object({
	status: z.enum(["verified", "pending", "unreachable", "not_applicable"]),
	reason: z.string(),
	deferred: z.boolean().optional(),
});
export type Observation = z.infer<typeof observationSchema>;
const pending = (reason: string): Observation => ({ status: "pending", reason });
const unavailable = (reason: string): Observation => ({ status: "unreachable", reason });
const notesKey = "notes.rewriteRef";

export async function checkDeploymentAuthorization(repo: string, requested: boolean): Promise<Observation> {
	const config = await readCrossDeviceSyncConfig(repo);
	if (!requested && !config.autoDeploy) return { status: "not_applicable", reason: "未要求自动部署" };
	if (!config.autoDeploy) return pending("等待用户在本设备启用自动部署");
	if (!config.autoDeployAuthorizationQuote) return pending("缺少本机用户授权登记");
	const key = "kanban.crossDeviceSync.autoDeployAuthorizationQuote";
	const local = await configValues(repo, key, true);
	const enabled = await configValues(repo, "kanban.crossDeviceSync.autoDeploy", true);
	if (
		enabled.length !== 1 ||
		!/^(true|yes|1|on)$/i.test(enabled[0]?.trim() ?? "") ||
		(await configValues(repo, key)).length !== 1
	)
		return pending("开关或授权缺少唯一的本机登记");
	if (local.length !== 1 || local[0]?.trim() !== config.autoDeployAuthorizationQuote)
		return pending("授权来源不明确，需核对本仓登记");
	return { status: "verified", reason: "已回读本机开关和授权登记，尚须逐次核对部署资格" };
}

async function missingBindings(repo: string, remote: string) {
	const current = await configValues(repo, remoteKey);
	if (current.length > 1 || (current.length === 1 && current[0] !== remote)) throw new Error("已有自定义值或重复配置");
	const add: [string, string][] = [];
	if (!current.length) add.push([remoteKey, remote]);
	if (!(await configValues(repo, notesKey)).includes(DEPLOY_IMPACT_NOTES_REF))
		add.push([notesKey, DEPLOY_IMPACT_NOTES_REF]);
	return add;
}

export interface RepairContext {
	commonDirectory: string;
	commit: string;
	stillCurrent: () => Promise<boolean>;
}

// 与普通 Git 写者共用 config.lock，锁内只做本地复核。两个缺项一次发布，失败保留原文件。
async function installMissingBindings(
	repo: string,
	policy: ConfigurationPolicy,
	remote: string,
	url: string,
	context: RepairContext,
) {
	const path = join(context.commonDirectory, "config");
	const lock = `${path}.lock`;
	const file = await open(lock, "wx", 0o600);
	let installed = false;
	try {
		const stat = await lstat(path);
		if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.()) throw new Error("无法安全补齐配置");
		const original = await readFile(path);
		const add = await missingBindings(repo, remote);
		if (!add.length) return [];
		await file.writeFile(original);
		for (const [key, value] of add) {
			if (!(await runGit(repo, ["config", "--file", lock, "--add", key, value])).ok) throw new Error("准备补缺失败");
		}
		const prepared = await open(lock, "r+");
		try {
			await prepared.chmod(stat.mode & 0o777);
			await prepared.sync();
		} finally {
			await prepared.close();
		}
		if (
			JSON.stringify(await readConfigurationPolicy(repo)) !== JSON.stringify(policy) ||
			(await coordinationEndpoint(repo, remote)).fetchUrl !== url ||
			!(await context.stillCurrent()) ||
			!original.equals(await readFile(path))
		)
			throw new Error("现场已改变");
		await rename(lock, path);
		installed = true;
		return add.map(([key]) => key);
	} finally {
		await file.close();
		if (!installed) await unlink(lock).catch(() => undefined);
	}
}

export async function checkCoordination(
	repo: string,
	policy: ConfigurationPolicy | null,
	online: boolean,
	changes: string[],
	repair?: RepairContext,
): Promise<Observation> {
	const expected = policy?.coordination;
	const pilot = !policy && (await isCoordinationPilot(repo));
	if (!expected && !pilot) return { status: "not_applicable", reason: "未登记跨机派修要求，保留既有策略" };
	const remote = expected?.remote ?? (pilot ? (await readCrossDeviceSyncConfig(repo)).coordinationRemote : null);
	if (!remote || (expected && !expected.repositoryId)) return pending("等待本机确认预期私仓和远端");
	try {
		const missing = await missingBindings(repo, remote).catch(() => null);
		if (!missing) return pending("协调仓配置冲突或不可读，保留本机值");
		const { fetchUrl } = await coordinationEndpoint(repo, remote).catch(() => ({ fetchUrl: null }));
		if (!fetchUrl) return pending("远端缺失、地址不一致或未与主线仓隔离");
		if (!online)
			return missing.length
				? pending("存在缺项，等待在线核验后补齐")
				: { status: "pending", deferred: true, reason: "本地配置齐全，自动联网已关闭，可显式在线核验" };
		if (!(await verifyExpectedRepository(repo, remote, fetchUrl))) return pending("登记发生变化");
		const probe = await runGit(
			repo,
			["ls-remote", "--refs", fetchUrl, "refs/kanban-coordination/main/deploy-ready"],
			{ env: createNonInteractiveGitEnv(), timeoutMs: 10000 },
		);
		if (!probe.ok) return unavailable("无法读取私仓，请核对本机访问权限和连接");
		if (missing.length && repair && expected?.repairCommit === repair.commit && policy) {
			changes.push(...(await installMissingBindings(repo, policy, remote, fetchUrl, repair)));
		}
		const remaining = await missingBindings(repo, remote);
		if (remaining.length) return pending(`待补齐 ${remaining.map(([key]) => key).join("、")}`);
		if (
			(await coordinationEndpoint(repo)).fetchUrl !== fetchUrl ||
			JSON.stringify(await readConfigurationPolicy(repo)) !== JSON.stringify(policy)
		)
			return pending("核验期间配置发生变化");
		return { status: "verified", reason: "私仓身份、私有性、在线读取和本地规则通过，写操作仍须实时认领" };
	} catch (error) {
		if (error instanceof ConfigurationProbeUnavailable) return unavailable("私仓身份暂不可查");
		return pending("缺少远端、配置冲突、私仓核验拒绝或现场已变化，保留原值");
	}
}

export async function inspectRequirements(repo: string, online: boolean, repair?: RepairContext) {
	const changes: string[] = [];
	const invalid = pending("设备身份、项目绑定或配置不可读，等待本机核对");
	try {
		const policy = await readConfigurationPolicy(repo);
		const autoDeploy = await checkDeploymentAuthorization(repo, Boolean(policy?.requestAutoDeploy)).catch(
			() => invalid,
		);
		const coordination = await checkCoordination(repo, policy, online, changes, repair).catch(() => invalid);
		return { coordination, autoDeploy, changes };
	} catch {
		return {
			coordination: invalid,
			autoDeploy: await checkDeploymentAuthorization(repo, false).catch(() => invalid),
			changes,
		};
	}
}
