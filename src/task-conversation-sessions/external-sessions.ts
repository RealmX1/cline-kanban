import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import type { z } from "zod";
import {
	materializeSessionProgressiveContextBundleFromSummary,
	removeReadOnlyProgressiveContextBundleDirectory,
} from "../agent-session-history/session-progressive-context-bundle";
import type {
	externalSessionAction,
	externalSessionQuery,
	externalSessionLaunch as launch,
	externalSessionOwner as owner,
} from "../core/api-contract";
import {
	approve,
	cancel,
	defaultTarget,
	delegationId,
	discover,
	executePrepared,
	isPrepared,
	list,
	prepare,
	preview,
	type RecordData,
	type Request,
	release,
	targets,
} from "../external-delegation/engine";
import { ensureManaged, resumeManaged, startManaged } from "../external-delegation/managed";
import type { RuntimeTrpcContext } from "../trpc/app-router";
import { getTaskWorktreePath } from "../workspace/task-worktree";
import {
	createTaskConversationSessionOperationStore,
	type TaskConversationSessionWorkspaceScope,
} from "./task-conversation-session-operation-store";
import { assertTaskAllowsExecution, resolveCreatorSessionId } from "./task-conversation-session-service";

type Context = RuntimeTrpcContext & { workspaceScope: TaskConversationSessionWorkspaceScope };
type Query = z.infer<typeof externalSessionQuery>;
type Action = z.infer<typeof externalSessionAction>;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const operations = createTaskConversationSessionOperationStore();

export function resolveExternalAccess(input: z.infer<typeof launch>, ownerPermission?: string): Request["access"] {
	if (input.executionInstance !== "local" && input.agent !== "claude") throw new Error("远程执行仅支持 Claude。");
	if (input.role === "read") return "read";
	if (input.role === "isolated-write") {
		if (input.executionInstance !== "local") throw new Error("跨机写入仅允许使用可写 Peer。");
		if (input.plan || input.permission === "ask_for_every_tool_use" || ownerPermission === "ask_for_every_tool_use")
			throw new Error("当前权限不允许隔离写入。");
		return "isolated-write";
	}
	if (input.executionInstance === "local") throw new Error("本机会话请使用普通会话入口。");
	return input.role === "by_the_way" ||
		input.plan ||
		input.permission === "ask_for_every_tool_use" ||
		ownerPermission === "ask_for_every_tool_use"
		? "discussion"
		: "peer";
}

const historyPrefix = (workspace: string, taskId: string, createdAt: number) =>
	`session:${digest([workspace, taskId, createdAt])}:`;
function worktreeFor(project: string, card: { id: string; worktreeMode?: "inplace" | "branch" }) {
	return card.worktreeMode === "inplace" ? project : getTaskWorktreePath(project, card.id);
}
async function readHistory(ctx: Context, input: z.infer<typeof owner>) {
	const scope = ctx.workspaceScope;
	const state = await ctx.workspaceApi.loadState(scope);
	const card = state.board.columns.flatMap((c) => c.cards).find((c) => c.id === input.taskId);
	if (!card || (input.incarnation !== undefined && card.createdAt !== input.incarnation))
		throw new Error("任务不存在或已换代。");
	const path = worktreeFor(scope.workspacePath, card);
	const cwd = state.sessions[card.mainTaskConversationSessionId ?? card.id]?.workspacePath ?? path;
	const prefix = historyPrefix(scope.workspaceId, card.id, card.createdAt);
	const records = list(card.id)
		.filter((r) => r.key.startsWith(prefix))
		.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
	return { action: "list" as const, records, cwd };
}
async function bind(ctx: Context, input: z.infer<typeof owner>) {
	const scope = ctx.workspaceScope;
	const state = await ctx.workspaceApi.loadState(scope);
	const card = assertTaskAllowsExecution(state.board, input.taskId, input.incarnation);
	const main = card.mainTaskConversationSessionId ?? card.id;
	const worktree = worktreeFor(scope.workspacePath, card);
	if ((await lstat(worktree)).isSymbolicLink()) throw new Error("工作树不能是符号链接。");
	const cwd = await realpath(worktree);
	const ownerPath = state.sessions[main]?.workspacePath;
	if (ownerPath && (await realpath(ownerPath)) !== cwd) throw new Error("工作树与任务记录不一致。");
	const info = await stat(cwd);
	if (!info.isDirectory()) throw new Error("任务工作树不可用。");
	const prefix =
		historyPrefix(scope.workspaceId, card.id, card.createdAt) +
		digest([cwd, info.dev, info.ino, info.birthtimeMs]) +
		":";
	const records = () => list(card.id, cwd).filter((r) => r.key.startsWith(prefix));
	return { state, card, main, cwd, prefix, records };
}

function guardFor(ctx: Context, binding: Awaited<ReturnType<typeof bind>>, creator: string, access: Request["access"]) {
	return async () => {
		const { card, prefix, state } = await bind(ctx, { taskId: binding.card.id, incarnation: binding.card.createdAt });
		if (await ctx.isManagedTask?.(ctx.workspaceScope.workspaceId, card.id))
			throw new Error("全局 Agent 已托管此任务。");
		const stops = (await operations.read(ctx.workspaceScope)).explicitlyStoppedSessionIds;
		if (
			prefix !== binding.prefix ||
			(!state.sessions[creator] && (creator !== binding.main || Boolean(binding.state.sessions[creator]))) ||
			stops.includes(creator) ||
			stops.includes(card.id)
		)
			throw new Error("工作树或创建会话已变化，或任务已停止。");
		if (
			(access === "peer" || access === "isolated-write") &&
			(state.sessions[creator]?.taskConversationSessionMetadata?.taskConversationSessionRole === "by_the_way" ||
				card.taskAgentPermissionMode === "ask_for_every_tool_use" ||
				state.sessions[creator]?.taskConversationSessionMetadata?.taskConversationSessionLaunchSettings
					?.taskAgentPermissionMode === "ask_for_every_tool_use")
		)
			throw new Error("任务已收回写权限。");
	};
}

// 保持原设备所属及工作树实体绑定。恢复只认原记录，不接受客户端重发设备、权限或路径。
export async function externalSessions(
	ctx: Context,
	input: Query | Action,
	human: boolean,
	checkPrompt: (text: string) => void,
) {
	if (ctx.peerKanbanInstanceAccessorPrincipal || ctx.kanbanRequestOriginActorEvidence.peerKanbanInstanceRequestOrigin)
		throw new Error("请在任务所属设备操作。");
	if (input.action === "targets")
		return { action: input.action, targets: await targets(), defaultTarget: defaultTarget() };
	if (input.action === "hosts") return { action: input.action, hosts: await discover(input.executionInstance) };
	if (input.action === "list") return readHistory(ctx, input);
	const binding = await bind(ctx, input);
	const { card, main, cwd, prefix, records, state } = binding;

	if ("key" in input) {
		if (input.expectedCwd !== undefined && (await realpath(input.expectedCwd)) !== cwd)
			throw new Error("当前目录与任务工作树不一致。");
		const creator = resolveCreatorSessionId(
			{ taskId: card.id, creatorTaskConversationSessionId: input.creator },
			ctx.kanbanRequestOriginActorEvidence,
			state.sessions,
			main,
			ctx.workspaceScope.workspaceId,
		);
		if ((input.role === "read" || input.role === "isolated-write") && creator !== main)
			throw new Error("命令托管仅支持当前主会话发起的委派，请从主会话派发。");
		if (
			creator !== card.id &&
			creator !== main &&
			state.sessions[creator]?.taskConversationSessionMetadata?.workspaceTaskId !== card.id
		)
			throw new Error("创建者不属于当前任务。");
		const sourceId = input.context === "extracted_from_creator" ? creator : main;
		if (input.context !== "fresh" && input.source && input.source !== sourceId) throw new Error("来源会话已变化。");
		const source = state.sessions[sourceId];
		if (
			input.context !== "fresh" &&
			(!source || (sourceId !== card.id && source.taskConversationSessionMetadata?.workspaceTaskId !== card.id))
		)
			throw new Error("来源会话不属于当前任务。");
		const creatorPermission =
			state.sessions[creator]?.taskConversationSessionMetadata?.taskConversationSessionRole === "by_the_way"
				? "ask_for_every_tool_use"
				: state.sessions[creator]?.taskConversationSessionMetadata?.taskConversationSessionLaunchSettings
						?.taskAgentPermissionMode;
		const access = resolveExternalAccess(
			input,
			creatorPermission === "ask_for_every_tool_use" ? creatorPermission : card.taskAgentPermissionMode,
		);
		const key = `${prefix + encodeURIComponent(creator)}:${digest(input.key)}`;
		const id = delegationId(key);
		const previous = records().find((record) => record.id === id);
		if (input.action === "lookup") return { action: input.action, record: previous };
		const { executionInstance } = await preview({
			version: 1,
			key,
			agent: input.agent,
			model: input.model,
			executionInstance: input.executionInstance,
			cwd,
			taskId: card.id,
			access,
			materials: input.materials,
			prompt: input.prompt,
		});
		const guard = guardFor(ctx, binding, creator, access);
		await guard();
		if (previous) {
			if (
				previous.executionInstance !== executionInstance ||
				previous.agent !== input.agent ||
				previous.access !== access ||
				(input.context === "fresh"
					? previous.prompt !== input.prompt
					: !previous.prompt.startsWith(`${input.prompt}\n\n--- 已提取的上下文`)) ||
				previous.requestedModel !== input.model ||
				previous.name !== input.name ||
				digest(previous.materials ?? []) !== digest(input.materials ?? [])
			)
				throw new Error("幂等键已用于不同请求。");
			if (input.action === "create" && (access === "read" || access === "isolated-write")) {
				const api = ctx.taskCommandExecutionApi;
				if (!api) throw new Error("命令托管服务不可用。");
				await ensureManaged(previous, (body) => api.start(ctx.workspaceScope.workspaceId, body));
			} else if (input.action === "create" && isPrepared(id)) await start(id, guard);
			return { action: input.action, id, access, executionInstance };
		}
		if (input.action === "preview") {
			const host = (await discover(executionInstance, input.agent)).find((h) => h.agent === input.agent);
			if (!host?.available) throw new Error(host?.reason ?? "目标设备不可用。");
			if (input.model && input.agent !== "claude" && !host.models.includes(input.model))
				throw new Error("所选模型在目标设备不可用。");
		}
		if (input.action === "create") {
			let prompt = input.prompt;
			if (input.context !== "fresh") {
				if (!source) throw new Error("缺少上下文来源。");
				const bundle = await materializeSessionProgressiveContextBundleFromSummary({
					workspaceId: ctx.workspaceScope.workspaceId,
					taskId: card.id,
					taskCreatedAt: card.createdAt,
					sourceSummary: source,
					bundleId: randomUUID(),
				});
				try {
					prompt +=
						"\n\n--- 已提取的上下文（仅供参考） ---\n" +
						(await readFile(bundle.condensedContextFilePath, "utf8"));
				} finally {
					await removeReadOnlyProgressiveContextBundleDirectory(bundle.bundleDirectoryPath);
				}
			}
			checkPrompt(prompt);
			await guard();
			for (const material of input.materials ?? []) {
				const file = await realpath(`${cwd}/${material}`);
				if (
					material.startsWith("/") ||
					!file.startsWith(`${cwd}/`) ||
					file.startsWith(`${cwd}/.git/`) ||
					!(await stat(file)).isFile()
				)
					throw new Error("材料须为工作树内的文件。");
			}
			const request: Request = {
				name: input.name,
				version: 1,
				key,
				agent: input.agent,
				model: input.model,
				executionInstance,
				cwd,
				taskId: card.id,
				access,
				materials: input.materials,
				prompt,
			};
			if (access === "read" || access === "isolated-write") {
				const api = ctx.taskCommandExecutionApi;
				if (!api) throw new Error("命令托管服务不可用。");
				await startManaged(request, (body) => api.start(ctx.workspaceScope.workspaceId, body));
			} else {
				const entry = await prepare(request, guard);
				if (entry.status === "failed") throw new Error(entry.error ?? "会话准备失败。");
				await start(id, guard);
			}
		}
		return { action: input.action, id, access, executionInstance };
	}
	const record = records().find((r) => r.id === input.id);
	if (!record || (input.nativeId && record.nativeId !== input.nativeId)) throw new Error("会话身份或工作树已变化。");
	if (input.action === "report" && record.access !== "peer" && record.access !== "discussion")
		throw new Error("按次委派由命令托管投递报告。");
	const creator = decodeURIComponent(record.key.slice(prefix.length).split(":")[0] ?? "");

	const caller = resolveCreatorSessionId(
		{ taskId: card.id },
		ctx.kanbanRequestOriginActorEvidence,
		state.sessions,
		main,
		ctx.workspaceScope.workspaceId,
	);
	if (
		(record.access === "peer" ||
			record.access === "isolated-write" ||
			input.action === "cancel" ||
			input.action === "release") &&
		(state.sessions[caller]?.taskConversationSessionMetadata?.taskConversationSessionRole === "by_the_way" ||
			state.sessions[caller]?.taskConversationSessionMetadata?.taskConversationSessionLaunchSettings
				?.taskAgentPermissionMode === "ask_for_every_tool_use")
	)
		throw new Error("只读会话无权控制可写执行。");
	if (input.action === "cancel" || input.action === "release") {
		const claimed =
			ctx.kanbanRequestOriginActorEvidence.decodedCliActorClaimsRequestHeader.cliActorClaimsRequestHeaderStatus ===
			"present";
		if (!human && !claimed) throw new Error("需要本人或原卡会话身份。");
		if (input.action === "cancel") {
			if (!human && caller !== creator && caller !== main) throw new Error("只允许本人、创建者或主会话取消执行。");
			return { action: input.action, record: cancel(record.id, input.turn) };
		}
		if (!human && (caller !== main || creator !== main)) throw new Error("仅允许本人或原主会话释放快照。");
		if ((record.access !== "read" && record.access !== "isolated-write") || record.status === "running")
			throw new Error("只允许释放已结束的按次委派。");
		return { action: input.action, record: await release(record.id) };
	}
	if (
		input.action === "continue" &&
		(record.access === "read" || record.access === "isolated-write") &&
		(caller !== main || creator !== main)
	)
		throw new Error("按次委派仅允许原主会话续接。");
	const guard = guardFor(ctx, binding, creator, record.access);
	await guard();
	if (input.action === "approve") {
		if (!human || record.access !== "peer" || record.approval?.callId !== input.callId)
			throw new Error("须由原设备本人确认当前命令。");
		approve(record.id, input.callId, input.allow);
	} else if (input.action === "report") {
		if (record.access === "read" || record.access === "isolated-write")
			throw new Error("按次委派结果由命令托管自动投递。");
		const report =
			record.report ??
			record.history
				.slice()
				.reverse()
				.find((turn) => turn.report)?.report;
		if (!report) throw new Error("会话尚无报告。");
		const text = `[${record.agent} · ${record.executionInstance} · ${record.id}]\n${report}`;
		checkPrompt(text);
		const delivered = await ctx.runtimeApi.sendTaskChatMessage(
			ctx.workspaceScope,
			{
				taskId: card.id,
				targetTaskConversationSessionId: creator,
				text,
				source: "external_delegation",
				idempotencyKey: `external-${digest([record.id, text])}`,
				promptSha256: createHash("sha256").update(text).digest("hex"),
			},
			ctx.kanbanRequestOriginActorEvidence,
		);
		if (!delivered.ok) throw new Error(delivered.error ?? "报告未受理。");
	} else {
		if (!record.nativeId || record.released) throw new Error("原生身份缺失或执行快照已释放。");
		if (record.status === "running" && record.access !== "read" && record.access !== "isolated-write")
			throw new Error("需要已结束回合的原生身份。");
		checkPrompt(input.prompt);
		if (record.access === "read" || record.access === "isolated-write") {
			const api = ctx.taskCommandExecutionApi;
			if (!api) throw new Error("命令托管服务不可用。");
			if (isPrepared(record.id)) {
				if (record.history.length < 2 || record.history.at(-1)?.prompt !== input.prompt)
					throw new Error("已有待接管回合，请核对原消息。");
				await ensureManaged(record, (body) => api.start(ctx.workspaceScope.workspaceId, body));
			} else {
				if (record.status === "running") throw new Error("已有执行中的回合。");
				await resumeManaged(record, input.prompt, guard, (body) => api.start(ctx.workspaceScope.workspaceId, body));
			}
		} else await start(record.id, guard, input.prompt);
	}
	return { action: input.action, id: record.id };
}
const inFlight = new Map<string, Promise<RecordData>>();
async function start(id: string, guard: () => Promise<void>, prompt?: string) {
	if (inFlight.has(id)) throw new Error("本会话已有执行中的请求。");
	await new Promise<void>((resolve, reject) => {
		const turn = executePrepared(id, guard, prompt, resolve);
		inFlight.set(id, turn);
		void turn.then(
			() => inFlight.delete(id),
			(error) => {
				inFlight.delete(id);
				reject(error);
			},
		);
	});
}
