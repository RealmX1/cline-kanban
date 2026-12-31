import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import type { Command } from "commander";
import { z } from "zod";
import { scanOutboundWorkingAgentPromptForQuotaLeakage } from "../core/quota-blind-prompt-egress-firewall";
import {
	cancel,
	configure,
	defaultTarget,
	delegationId,
	directory,
	discover,
	executePrepared,
	get,
	prepare,
	preview,
	type Request,
	release,
	resume,
	targets,
} from "../external-delegation/engine";
import { executeReadOnlyTurn, waitForReadOnlyTurn } from "../external-delegation/foreground";
import { agents } from "../external-delegation/hosts";
import { worker } from "../external-delegation/managed";
import { createRuntimeTrpcClient, resolveRuntimeWorkspace } from "./task";

function outbound(text: string) {
	if (!scanOutboundWorkingAgentPromptForQuotaLeakage(text).allowed)
		throw new Error("出站文本包含禁止转发的订阅配额信息");
	return text;
}
type InvocationIdentity = { id?: string; agent?: string; requestedExecutionInstance?: string; notStarted?: boolean };
async function json(fn: (identity: InvocationIdentity) => Promise<unknown>) {
	const identity: InvocationIdentity = {};
	try {
		const value = await fn(identity);
		await new Promise<void>((resolve, reject) =>
			process.stdout.write(`${JSON.stringify(value)}\n`, (error) => (error ? reject(error) : resolve())),
		);
	} catch (error) {
		process.exitCode = 1;
		if (identity.notStarted && identity.id && existsSync(join(directory(identity.id), "record.json")))
			delete identity.notStarted;
		process.stdout.write(
			`${JSON.stringify({ version: 1, ...identity, status: "failed", failure: /不可用|未开启|未声明|离线|配对|超时|unavailable|ECONNREFUSED/i.test(String(error)) ? "unavailable" : "execution", error: error instanceof Error ? error.message : String(error) })}\n`,
		);
	}
}

async function interactive(action: "default" | "trust" | "revoke", target: string) {
	if (process.env.KANBAN_TASK_ID || !process.stdin.isTTY || !process.stderr.isTTY)
		throw new Error("请由本人在发起设备的独立终端配置");
	const device = (await targets()).find(
		(item) => item.id === target || item.name.toLowerCase() === target.toLowerCase(),
	);
	if (!device && !(target === "local" && action === "default")) throw new Error("请指定配对设备 ID");
	const id = device?.id ?? "local";
	const terminal = createInterface({ input: process.stdin, output: process.stderr });
	try {
		const what = {
			default: "设置 Claude 默认目标",
			trust: "允许远程 Peer 修改原工作树，命令仍需逐条确认",
			revoke: "撤销 Peer 写权限",
		}[action];
		if ((await terminal.question(`${what} ${device?.name ?? "本机"}。输入 ${id} 确认 > `)) !== id)
			throw new Error("配置未更改");
		return { version: 1, ...(await configure(id, action)) };
	} finally {
		terminal.close();
	}
}

async function dispatch(request: Request) {
	const taskId = process.env.KANBAN_TASK_ID;
	const creator = process.env.KANBAN_TASK_CONVERSATION_SESSION_ID;
	const project = process.env.KANBAN_PROJECT_PATH;
	if (!taskId || !creator || !project || (request.taskId && request.taskId !== taskId))
		throw new Error("需要原卡会话绑定");
	const workspace = await resolveRuntimeWorkspace(project, process.cwd());
	const client = createRuntimeTrpcClient(workspace.workspaceId, { requestTimeoutMs: 180000 });
	const result = await client.runtime.updateExternalDelegation.mutate({
		action: "create",
		expectedCwd: request.cwd,
		taskId,
		creator,
		key: request.key,
		executionInstance: request.executionInstance ?? "local",
		role: request.access === "isolated-write" ? "isolated-write" : "read",
		plan: false,
		context: "fresh",
		prompt: request.prompt,
		model: request.model,
		agent: request.agent,
		materials: request.materials,
	});
	return { version: 1, ...result };
}

export function registerDelegateCommand(program: Command) {
	const group = program.command("delegate").description("按次委派审查与独立工作，输出版本化 JSON。");
	group
		.command("discover")
		.option("--execution-instance <id>")
		.option("--agent <id>")
		.action((options) =>
			json(async () => {
				const agent = z
					.enum(agents)
					.optional()
					.parse(options.agent ?? program.opts().agent);
				const configured = defaultTarget();
				if (!options.executionInstance && !agent && configured) {
					const [remote, ...others] = await Promise.all([
						discover(configured, "claude"),
						...agents.filter((a) => a !== "claude").map((a) => discover("local", a)),
					]);
					return {
						version: 1,
						hosts: [
							...(remote ?? []).map((h) => ({ ...h, executionInstance: configured })),
							...others.flat().map((h) => ({ ...h, executionInstance: "local" })),
						],
					};
				}
				const target = options.executionInstance ?? (agent === "claude" ? configured : undefined) ?? "local";
				return { version: 1, hosts: await discover(target, agent), executionInstance: target };
			}),
		);
	group
		.command("devices")
		.action(() => json(async () => ({ version: 1, targets: await targets(), defaultTarget: defaultTarget() })));
	for (const action of ["default", "trust", "revoke"] as const)
		group
			.command(action)
			.requiredOption("--execution-instance <id>")
			.action((options) => json(() => interactive(action, options.executionInstance)));
	for (const action of ["preview", "run", "dispatch"] as const) {
		group
			.command(action)
			.description(
				{ preview: "核对版本、权限与目标能力", run: "前台等待报告，无需看板", dispatch: "原卡托管委派并投递报告" }[
					action
				],
			)
			.requiredOption("--file <path>")
			.action((options) =>
				json(async (identity) => {
					const input: Request = JSON.parse(await readFile(options.file, "utf8"));
					if (typeof input.key === "string") {
						identity.id = delegationId(input.key);
						identity.agent = input.agent;
						identity.requestedExecutionInstance = input.executionInstance;
						if (action === "run") identity.notStarted = true;
					}
					outbound(input.prompt);
					if (input.access === "discussion" || input.access === "peer" || input.key?.startsWith("session:"))
						throw new Error("侧会话请用 task conversation-session create");
					if (action === "run") {
						const foreground = !input.taskId && (input.access ?? "read") === "read";
						const prepared = await prepare(input);
						delete identity.notStarted;
						const result = foreground ? await waitForReadOnlyTurn(prepared) : await executePrepared(prepared.id);
						if (result.status !== "completed") process.exitCode = 1;
						return result;
					}
					const request = await preview(input);
					if (action === "dispatch") return dispatch(request);
					return {
						...request,
						id: delegationId(request.key),
						hosts: await discover(request.executionInstance, request.agent),
					};
				}),
			);
	}
	for (const action of ["get", "result", "cancel", "worker", "resume", "release"] as const) {
		const command = group.command(action, { hidden: action === "worker" }).requiredOption("--id <id>");
		if (action === "resume") command.option("--prompt <text>").option("--prompt-file <path>");
		if (action === "worker" || action === "cancel") command.option("--turn <number>", "执行回合", Number);
		if (action === "worker") command.option("--foreground", "无托管任务的只读委派");
		command.action((options) =>
			json(async (identity) => {
				const id = z
					.string()
					.regex(/^[a-f0-9]{64}$/)
					.parse(options.id);
				identity.id = id;

				if (action === "resume") {
					if (Boolean(options.prompt) === Boolean(options.promptFile))
						throw new Error("请指定 --prompt 或 --prompt-file");
					options.prompt = outbound(
						options.promptFile ? await readFile(options.promptFile, "utf8") : options.prompt,
					);
				}
				if (action === "worker") {
					if (options.foreground) {
						await executeReadOnlyTurn(id, options.turn);
						return { id };
					}
					if (!process.env.KANBAN_COMMAND_EXECUTION_ID || !process.env.KANBAN_COMMAND_EXECUTION_REVOCATION_FILE)
						throw new Error("缺少托管监督身份");
					return worker(id, options.turn);
				}
				const previous = get(id);
				identity.agent = previous.agent;
				identity.requestedExecutionInstance = previous.requestedExecutionInstance ?? previous.executionInstance;
				if (
					(action === "cancel" || action === "release" || action === "resume") &&
					previous.key.startsWith("session:")
				) {
					const project = process.env.KANBAN_PROJECT_PATH;
					if (!project || !previous.taskId || previous.taskId !== process.env.KANBAN_TASK_ID)
						throw new Error("须由原卡会话发起");
					const workspace = await resolveRuntimeWorkspace(project, process.cwd());
					await createRuntimeTrpcClient(workspace.workspaceId, {
						requestTimeoutMs: 180000,
					}).runtime.updateExternalDelegation.mutate({
						...(action === "resume"
							? { action: "continue" as const, prompt: options.prompt }
							: action === "cancel"
								? { action, turn: options.turn }
								: { action }),
						taskId: previous.taskId,
						id,
						nativeId: previous.nativeId,
					});
					return get(id);
				}
				if (action === "release") return release(id);
				if (action === "cancel") return cancel(id, options.turn);
				const result =
					action !== "resume"
						? previous
						: previous.access === "read" && !previous.taskId
							? await waitForReadOnlyTurn(previous, options.prompt)
							: await resume(id, options.prompt);
				if (action !== "get" && result.status !== "completed") process.exitCode = 1;
				return result;
			}),
		);
	}
}
