// 用 Kanban CLI 创建并启动「跟进部署」任务（与测试列车派修复卡同一套 CLI 解析与子进程执行）。

import {
	defaultKanbanCliCommandRunner,
	type KanbanCliCommandRunner,
	resolveKanbanCliInvocation,
	sanitizeKanbanCliChildEnvironment,
} from "../mainline-test-train/mainline-train-alert-remediation-dispatcher";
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

export function createKanbanCliDeployFollowTaskDispatcher(
	deps: { runCli?: KanbanCliCommandRunner; env?: NodeJS.ProcessEnv } = {},
): DeployFollowTaskDispatcher {
	return async (request) => {
		const env = deps.env ?? process.env;
		const resolution = resolveKanbanCliInvocation({ canonicalRepositoryPath: request.repoPath, env });
		if (!resolution.ok) return { ok: false, detail: resolution.reason };
		const runCli = deps.runCli ?? defaultKanbanCliCommandRunner;
		const run = (args: string[]) =>
			runCli({
				command: resolution.spec.command,
				args: [...resolution.spec.prefixArgs, ...args],
				cwd: request.repoPath,
				env: sanitizeKanbanCliChildEnvironment(env),
				timeoutMs: CLI_TIMEOUT_MS,
			});
		const created = await run([
			"task",
			"create",
			"--project-path",
			request.repoPath,
			"--title",
			`[OPS,DEPLOY]跟进 deploy-ready ${request.deployReadyOid.slice(0, 12)}（agent 先分析后部署并监控）`,
			"--description",
			`跨设备同步：deploy-ready 从当前部署 ${request.deployedOid.slice(0, 12)} 前进到 ${request.deployReadyOid.slice(0, 12)}，由 agent 读部署计划、按中断类别处理后经 local deploy 部署并监控。`,
			"--base-ref",
			request.baseRef,
			"--start-in-plan-mode",
			"false",
			"--prompt",
			buildDeployFollowTaskPrompt(request),
		]);
		const createdObject = created.exitCode === 0 ? parseJsonObject(created.stdout) : null;
		const task = createdObject?.task as { id?: unknown } | undefined;
		const taskId = typeof task?.id === "string" ? task.id : null;
		if (!taskId) {
			return { ok: false, detail: `task create 失败：${(created.stderr || created.stdout).slice(0, 500)}` };
		}
		// 启动失败也算已派发：卡已存在（留在 Backlog 由用户处理），避免下一轮再建一张重复的卡。
		await run(["task", "start", "--project-path", request.repoPath, "--task-id", taskId]);
		return { ok: true, taskId };
	};
}
