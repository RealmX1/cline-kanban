import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { readPersistentKanbanInstanceIdentityIfAlreadyCreated } from "../peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import {
	createGitHubCliJsonOutputEnvironment,
	parseGitHubRepositorySlugFromRemoteUrl,
} from "../workspace/git-private-backup-mirror";
import { runGit } from "../workspace/git-utils";
import { CROSS_DEVICE_SYNC_GIT_CONFIG_SECTION } from "./config";
import { publicDestination, publicMainRef } from "./public-first";

const execute = promisify(execFile);
export const policyKey = `${CROSS_DEVICE_SYNC_GIT_CONFIG_SECTION}.configurationPolicy`;
export const remoteKey = `${CROSS_DEVICE_SYNC_GIT_CONFIG_SECTION}.coordinationRemote`;

// 只接受目标机、本仓的显式登记。未登记的既有单机仓不因升级被迫接入协调服务。
const policySchema = z.strictObject({
	instanceId: z.string().min(1),
	originFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
	coordination: z
		.strictObject({
			remote: z
				.string()
				.regex(/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/)
				.optional(),
			repositoryId: z.string().min(1).optional(),
			// 仅允许该次版本补缺。后续版本、其他设备及创建远端均不继承。
			repairCommit: z
				.string()
				.regex(/^[a-f0-9]{40,64}$/)
				.optional(),
		})
		.optional(),
	requestAutoDeploy: z.boolean().optional(),
});
export type ConfigurationPolicy = z.infer<typeof policySchema>;

export async function configValues(repo: string, key: string, local = false) {
	const result = await runGit(repo, ["config", ...(local ? ["--local"] : []), "--null", "--get-all", key], {
		trimStdout: false,
	});
	if (!result.ok) {
		if (result.exitCode === 1 && !result.stderr && !result.stdout) return [];
		throw new Error("无法读取 Git 配置");
	}
	if (!result.stdout.endsWith("\0")) throw new Error("配置读取不完整");
	return result.stdout.slice(0, -1).split("\0");
}

// 适用性随代码交付，不能依赖待补的私仓配置本身。其他公开仓不会自动参加试点。
export async function isCoordinationPilot(repo: string) {
	const ref = await publicMainRef(repo);
	if (!ref) return false;
	const { url } = await publicDestination(repo, ref);
	return parseGitHubRepositorySlugFromRemoteUrl(url)?.toLowerCase() === "realmx1/cline-kanban";
}
export async function readConfigurationPolicy(repo: string): Promise<ConfigurationPolicy | null> {
	const values = await configValues(repo, policyKey, true);
	if (!values.length) return null;
	const invalid = new Error("设备配置要求登记无效或与当前设备、项目不匹配");
	if (values.length !== 1) throw invalid;
	let policy: ConfigurationPolicy;
	try {
		policy = policySchema.parse(JSON.parse(values[0] ?? ""));
	} catch {
		throw invalid;
	}
	const instance = await readPersistentKanbanInstanceIdentityIfAlreadyCreated();
	if (
		!instance ||
		instance.persistentKanbanInstanceId !== policy.instanceId ||
		(await publicDestination(repo)).fingerprint !== policy.originFingerprint
	)
		throw invalid;
	return policy;
}

export class ConfigurationProbeUnavailable extends Error {}

export async function verifyExpectedRepository(repo: string, remote: string, fetchUrl: string) {
	const policy = await readConfigurationPolicy(repo);
	const expected = policy?.coordination;
	// 存量试点仓只沿用本仓唯一显式绑定，仍逐次核对实际地址与在线私有性。不得借此新增或改绑。
	if (!expected) {
		if (policy || !(await isCoordinationPilot(repo))) return false;
		const local = await configValues(repo, remoteKey, true);
		if (local.length !== 1 || local[0] !== remote) throw new Error("试点项目需先登记目标私仓身份");
	}
	const slug = parseGitHubRepositorySlugFromRemoteUrl(fetchUrl);
	if (
		(expected && (expected.remote !== remote || !expected.repositoryId)) ||
		!slug ||
		!/^[\w.-]+\/[\w.-]+$/.test(slug)
	)
		throw new Error("缺少已批准的私仓绑定或现有远端不匹配");
	const result = await execute(
		"gh",
		["repo", "view", `github.com/${slug}`, "--json", "nameWithOwner,id,isPrivate,visibility"],
		{
			cwd: repo,
			env: createGitHubCliJsonOutputEnvironment({ ...process.env, GH_PROMPT_DISABLED: "1" }),
			timeout: 10000,
		},
	).catch(() => null);
	if (!result) throw new ConfigurationProbeUnavailable("无法在线确认私仓身份");
	let raw: unknown;
	try {
		raw = JSON.parse(result.stdout);
	} catch {
		throw new ConfigurationProbeUnavailable("无法读取私仓核验结果");
	}
	const data = z
		.object({
			nameWithOwner: z.string(),
			id: z.string(),
			isPrivate: z.literal(true),
			visibility: z.literal("PRIVATE"),
		})
		.safeParse(raw);
	if (
		!data.success ||
		(expected && data.data.id !== expected.repositoryId) ||
		data.data.nameWithOwner.toLowerCase() !== slug.toLowerCase()
	)
		throw new Error("私仓身份或私有性不符");
	return true;
}
