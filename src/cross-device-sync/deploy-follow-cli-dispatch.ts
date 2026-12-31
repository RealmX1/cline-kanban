// 用 Kanban CLI 创建并启动「跟进部署」任务（与测试列车派修复卡同一套 CLI 解析与子进程执行）。

import { delimiter, dirname } from "node:path";
import {
	defaultKanbanCliCommandRunner,
	type KanbanCliCommandRunner,
	resolveKanbanCliInvocation,
	sanitizeKanbanCliChildEnvironment,
} from "../mainline-test-train/kanban-cli-invocation";
import { buildDeployFollowTaskPrompt, type DeployFollowTaskDispatcher } from "./deploy-follow";

const CLI_TIMEOUT_MS = 45_000;

function parseJsonObject(stdout: string): Record<string, unknown> | null {
	const start = stdout.indexOf("{");
	if (start < 0) return null;
	try {
		const parsed = JSON.parse(stdout.slice(start)) as unknown;
		return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

type CliOptions = { runCli?: KanbanCliCommandRunner; env?: NodeJS.ProcessEnv };
interface FollowTask {
	repoPath: string;
	title: string;
	description: string;
	baseRef: string;
	prompt: string;
	startInPlanMode: boolean;
	start?: boolean;
	beforeCreate?: () => Promise<void>;
	onCreated?: (taskId: string) => Promise<void>;
}

export async function dispatchFollowTask(
	request: FollowTask,
	deps: CliOptions = {},
): ReturnType<DeployFollowTaskDispatcher> {
	const env = deps.env ?? process.env;
	const resolution = resolveKanbanCliInvocation({ canonicalRepositoryPath: request.repoPath, env });
	if (!resolution.ok) return { ok: false, definitelyNotCreated: true, detail: resolution.reason };
	const runCli = deps.runCli ?? defaultKanbanCliCommandRunner;
	const sanitizedEnv = sanitizeKanbanCliChildEnvironment(env);
	// 用主仓打包的 dist/cli.js 时，让子进程优先用同目录的已验证 Node（与测试列车派修复卡一致）。
	const childEnv =
		resolution.spec.source === "canonical_repo_dist_cli"
			? {
					...sanitizedEnv,
					PATH: [dirname(resolution.spec.command), sanitizedEnv.PATH].filter(Boolean).join(delimiter),
				}
			: sanitizedEnv;
	const run = (args: string[]) =>
		runCli({
			command: resolution.spec.command,
			args: [...resolution.spec.prefixArgs, ...args],
			cwd: request.repoPath,
			env: childEnv,
			timeoutMs: CLI_TIMEOUT_MS,
		});
	const args = [
		"task",
		"create",
		"--project-path",
		request.repoPath,
		"--title",
		request.title,
		"--description",
		request.description,
		"--base-ref",
		request.baseRef,
		"--start-in-plan-mode",
		String(request.startInPlanMode),
		"--prompt",
		request.prompt,
	];
	if (request.beforeCreate) {
		const preview = await run([...args, "--preview"]);
		const result =
			preview.exitCode === 0 && !preview.timedOut && !preview.spawnError ? parseJsonObject(preview.stdout) : null;
		const fingerprint = result?.resolvedSettingsFingerprint;
		if (result?.ok !== true || typeof fingerprint !== "string" || !fingerprint.trim())
			return { ok: false, definitelyNotCreated: true, detail: "任务创建预览未通过" };
		await request.beforeCreate();
		args.push("--expect-resolved-settings-fingerprint", fingerprint);
	}
	const created = await run(args);
	const createdObject = parseJsonObject(created.stdout);
	const task = createdObject?.task as { id?: unknown } | undefined;
	const taskId =
		created.exitCode === 0 &&
		createdObject?.ok === true &&
		!created.timedOut &&
		!created.spawnError &&
		typeof task?.id === "string"
			? task.id
			: null;
	if (!taskId) {
		const reason = created.spawnError
			? `无法启动 CLI：${created.spawnError}`
			: created.timedOut
				? `超时（${CLI_TIMEOUT_MS}ms）`
				: `exit ${created.exitCode}：${(created.stderr || created.stdout).slice(0, 500)}`;
		return {
			ok: false,
			definitelyNotCreated:
				!!created.spawnError ||
				(!created.timedOut &&
					!created.signal &&
					createdObject?.ok === false &&
					createdObject.taskCreated === false),
			detail: `task create 失败，${reason}`,
		};
	}
	// 启动失败也算已派发（卡已存在，避免下一轮再建重复的卡），但如实报告未启动，由调用方告警。
	await request.onCreated?.(taskId);
	if (request.start === false) return { ok: true, taskId, started: false };
	const started = await run(["task", "start", "--project-path", request.repoPath, "--task-id", taskId]);
	const startedObject = started.exitCode === 0 ? parseJsonObject(started.stdout) : null;
	// 服务端可能 exit 0 + ok:true 却未启动（例如 Backlog 启动就绪复核拦截时 started:false）。
	const taskRecord = startedObject?.task as { id?: unknown; column?: unknown } | undefined;
	// 本机 task start 成功时只带 task，启动复核拦截时明确返回 started:false。
	const confirmed =
		startedObject?.ok === true &&
		(startedObject.started === true ||
			(startedObject.started === undefined && taskRecord?.id === taskId && taskRecord.column === "in_progress"));
	return { ok: true, taskId, started: confirmed };
}

export function createKanbanCliDeployFollowTaskDispatcher(deps: CliOptions = {}): DeployFollowTaskDispatcher {
	return (request) =>
		dispatchFollowTask(
			{
				repoPath: request.repoPath,
				baseRef: request.baseRef,
				onCreated: request.onCreated,
				title: `[OPS,DEPLOY]跟进 deploy-ready ${request.deployReadyOid.slice(0, 12)}（agent 先分析后部署并监控）`,
				description: `跨设备同步：deploy-ready 从当前部署 ${request.deployedOid.slice(0, 12)} 前进到 ${request.deployReadyOid.slice(0, 12)}，由 agent 读部署计划、按中断类别处理后经 local deploy 部署并监控。`,
				startInPlanMode: false,
				prompt: buildDeployFollowTaskPrompt(request),
			},
			deps,
		);
}
