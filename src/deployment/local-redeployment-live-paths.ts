import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { RuntimeBoardCard } from "../core/api-contract";
import { isHomeAgentSessionId, isHomeAgentSessionIdForWorkspace } from "../core/home-agent-session";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";
import {
	getRuntimeHomePath,
	getWorkspaceStateSnapshotReadFingerprintById,
	loadPersistedWorkspaceSessionsById,
	loadPersistedWorkspaceStateById,
	resolveRegisteredWorkspaceScopeByIdWithoutGitProbe,
} from "../state/workspace-state";
import {
	readTaskClosureSourceWorktreeRemoval,
	readTaskWorktreePhysicalIdentity,
	sameTaskWorktreePhysicalIdentity,
	taskWorktreePathIsDefinitelyAbsent,
	taskWorktreePhysicalIdentitySchema,
} from "../task-closure/task-worktree-removal-evidence";
import { getTaskWorkspacePathInfo } from "../workspace/task-worktree";
import {
	assertLocalRedeploymentNotRevoked,
	type LocalRedeploymentRequest,
	writeLocalRedeploymentJson,
} from "./local-redeployment-preparation";

const scopedId = z
	.string()
	.regex(/^[a-zA-Z0-9_.-]+$/u)
	.refine((id) => id !== "." && id !== "..");
export const localRedeploymentAffectedTaskIdentitySchema = z.strictObject({
	workspaceId: scopedId,
	taskId: z.string().min(1),
	taskIncarnationCreatedAtEpochMs: z.number().finite(),
});
type AffectedTaskIdentity = z.infer<typeof localRedeploymentAffectedTaskIdentitySchema>;
const generation = z.strictObject({
	conversationSessionId: z.string().min(1),
	runtimeSessionIncarnationId: z.string().min(1),
	nativeConversationSessionId: z.string().min(1),
});
const liveRole = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("source_checkout") }),
	z.strictObject({ kind: z.literal("originating_worktree") }),
	z.strictObject({ kind: z.literal("workspace_shell"), workspaceId: scopedId, conversationSessionId: z.string() }),
	z.strictObject({ kind: z.literal("home_agent"), workspaceId: scopedId, session: generation }),
	z.strictObject({
		kind: z.literal("active_task"),
		task: localRedeploymentAffectedTaskIdentitySchema,
		session: generation,
	}),
	z.strictObject({ kind: z.literal("affected_task"), task: localRedeploymentAffectedTaskIdentitySchema }),
]);

export const localRedeploymentLivePathInventorySchema = z.strictObject({
	schemaVersion: z.literal(1),
	executionId: z.uuid(),
	requestSha256: z.string().regex(/^[a-f0-9]{64}$/u),
	label: z.enum(["before-publication", "after-runtime-validation"]),
	paths: z.array(z.strictObject({ identity: taskWorktreePhysicalIdentitySchema, roles: z.array(liveRole).min(1) })),
	unresolved: z.array(z.strictObject({ role: liveRole, reason: z.string() })),
});

type LiveRole = z.infer<typeof liveRole>;
type LivePath = z.infer<typeof localRedeploymentLivePathInventorySchema>["paths"][number];
export type LocalRedeploymentLivePathInventory = z.infer<typeof localRedeploymentLivePathInventorySchema>;

export type LocalRedeploymentLiveSessionBinding =
	| ({ kind: "task"; workspaceId: string } & z.infer<typeof generation>)
	| { kind: "workspace_shell"; workspaceId: string; conversationSessionId: string; verifiedWorkspacePath: string };

export type LocalRedeploymentAffectedTaskBinding = AffectedTaskIdentity & { expectedWorktreePath: string };

export type LocalRedeploymentVerifiedPathRemoval = AffectedTaskIdentity & {
	path: string;
	evidenceSha256: string;
	eventType: "archived" | "deleted";
};

async function readLivePathWorkspace(workspaceId: string) {
	const scope = await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(scopedId.parse(workspaceId));
	if (!scope || scope.workspaceId !== workspaceId) throw new Error("活路径工作区缺少原注册归属");
	for (let attempt = 0; attempt < 3; attempt += 1) {
		const before = await getWorkspaceStateSnapshotReadFingerprintById(workspaceId);
		const [state, sessions] = await Promise.all([
			loadPersistedWorkspaceStateById(workspaceId),
			loadPersistedWorkspaceSessionsById(workspaceId, { requireCompleteRead: true }),
		]);
		if (before === (await getWorkspaceStateSnapshotReadFingerprintById(workspaceId)))
			return { cards: state.board.columns.flatMap((column) => column.cards), sessions, repoPath: scope.repoPath };
	}
	throw new Error("工作区在活路径绑定采样期间持续变化");
}

async function assertLivePathRuntimeHome(request: LocalRedeploymentRequest) {
	if ((await realpath(getRuntimeHomePath())) !== (await realpath(request.runtimeIdentity.runtimeHomeDirectoryPath)))
		throw new Error("活路径核验的运行状态根与冻结目标不同");
}

async function resolveAffectedTaskWorktree(
	state: Awaited<ReturnType<typeof readLivePathWorkspace>>,
	card: RuntimeBoardCard,
) {
	const persisted = state.sessions[resolveMainTaskConversationSessionId(card)]?.workspacePath;
	if (persisted) return persisted;
	const pathInfo = await getTaskWorkspacePathInfo({
		cwd: state.repoPath,
		taskId: card.id,
		baseRef: card.baseRef,
		worktreeMode: card.worktreeMode,
	});
	if (pathInfo.exists) return pathInfo.path;
	if (await taskWorktreePathIsDefinitelyAbsent(pathInfo.path)) return null;
	throw new Error("受影响任务的工作树已存在，但没有完成物化");
}

export async function resolveLocalRedeploymentAffectedTasks(
	request: LocalRedeploymentRequest,
	selectors: readonly AffectedTaskIdentity[],
) {
	await assertLivePathRuntimeHome(request);
	const workspaces = new Map<string, Awaited<ReturnType<typeof readLivePathWorkspace>>>();
	const bindings: LocalRedeploymentAffectedTaskBinding[] = [];
	const observedWithoutWorktree: AffectedTaskIdentity[] = [];
	const seen = new Set<string>();
	for (const value of selectors) {
		const selected = localRedeploymentAffectedTaskIdentitySchema.parse(value);
		const key = JSON.stringify(selected);
		if (seen.has(key)) continue;
		seen.add(key);
		const state = workspaces.get(selected.workspaceId) ?? (await readLivePathWorkspace(selected.workspaceId));
		workspaces.set(selected.workspaceId, state);
		const card = state.cards.find((item) => item.id === selected.taskId);
		if (!card || card.createdAt !== selected.taskIncarnationCreatedAtEpochMs)
			throw new Error(`受影响任务 ${selected.workspaceId}/${selected.taskId} 缺少原代际`);
		const path = await resolveAffectedTaskWorktree(state, card);
		if (path)
			bindings.push({ ...selected, expectedWorktreePath: (await readTaskWorktreePhysicalIdentity(path)).realPath });
		else observedWithoutWorktree.push(selected);
	}
	return { bindings, observedWithoutWorktree };
}

export function readLocalRedeploymentPriorAffectedTaskBindings(
	before: LocalRedeploymentLivePathInventory,
): LocalRedeploymentAffectedTaskBinding[] {
	return before.paths.flatMap(({ identity, roles }) =>
		roles.flatMap((role) =>
			role.kind === "affected_task" ? [{ ...role.task, expectedWorktreePath: identity.realPath }] : [],
		),
	);
}

export async function readLocalRedeploymentVerifiedPathRemovals(
	request: LocalRedeploymentRequest,
	before: LocalRedeploymentLivePathInventory,
): Promise<LocalRedeploymentVerifiedPathRemoval[]> {
	await assertLivePathRuntimeHome(request);
	if (before.executionId !== request.executionId || before.label !== "before-publication")
		throw new Error("待对账活路径清单与部署执行绑定不一致");
	const removals: LocalRedeploymentVerifiedPathRemoval[] = [];
	for (const { identity, roles } of before.paths) {
		if (!(await taskWorktreePathIsDefinitelyAbsent(identity.realPath))) continue;
		const seen = new Set<string>();
		for (const role of roles) {
			if (role.kind !== "active_task" && role.kind !== "affected_task") continue;
			const key = JSON.stringify(role.task);
			if (seen.has(key)) continue;
			seen.add(key);
			const receipt = await readTaskClosureSourceWorktreeRemoval({
				taskIdentity: role.task,
				removedWorktree: identity,
			});
			if (receipt) removals.push(receipt);
		}
	}
	return removals;
}

// Only a previously verified live session inventory is accepted here. Task worktree locations
// come from persistent session/card identities, including active paths outside the usual tree.
export async function captureLocalRedeploymentLivePaths(input: {
	request: LocalRedeploymentRequest;
	requestSha256: string;
	directory: string;
	label: LocalRedeploymentLivePathInventory["label"];
	liveSessions: readonly LocalRedeploymentLiveSessionBinding[];
	affectedTasks: readonly LocalRedeploymentAffectedTaskBinding[];
}): Promise<LocalRedeploymentLivePathInventory> {
	const { request, directory } = input;
	await assertLivePathRuntimeHome(request);
	assertLocalRedeploymentNotRevoked(directory);
	const byPath = new Map<string, LivePath>();
	const unresolved: LocalRedeploymentLivePathInventory["unresolved"] = [];
	const workspaces = new Map<string, Awaited<ReturnType<typeof readLivePathWorkspace>>>();
	const readWorkspace = async (workspaceId: string) => {
		const cached = workspaces.get(workspaceId);
		if (cached) return cached;
		const state = await readLivePathWorkspace(workspaceId);
		workspaces.set(workspaceId, state);
		return state;
	};
	const capture = async (role: LiveRole, path: string) => {
		try {
			const identity = await readTaskWorktreePhysicalIdentity(path);
			const found = byPath.get(identity.realPath);
			if (!found) byPath.set(identity.realPath, { identity, roles: [role] });
			else if (sameTaskWorktreePhysicalIdentity(found.identity, identity)) found.roles.push(role);
			else unresolved.push({ role, reason: "目录实体在活路径盘点期间变化" });
		} catch (error) {
			unresolved.push({ role, reason: String(error) });
		}
	};
	await capture({ kind: "source_checkout" }, request.sourceCheckoutPath);
	await capture({ kind: "originating_worktree" }, request.originatingTaskWorktreePath);
	for (const entry of input.liveSessions) {
		assertLocalRedeploymentNotRevoked(directory);
		if (entry.kind === "workspace_shell") {
			const scope = await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(scopedId.parse(entry.workspaceId));
			if (!scope || scope.workspaceId !== entry.workspaceId) throw new Error("活 Shell 所属工作区缺失");
			await capture(
				{
					kind: "workspace_shell",
					workspaceId: entry.workspaceId,
					conversationSessionId: entry.conversationSessionId,
				},
				entry.verifiedWorkspacePath,
			);
			continue;
		}
		const state = await readWorkspace(entry.workspaceId);
		const session = state.sessions[entry.conversationSessionId];
		if (
			!session?.workspacePath ||
			session.runtimeSessionIncarnationId !== entry.runtimeSessionIncarnationId ||
			session.agentNativeConversationSessionIdentity?.nativeSessionId !== entry.nativeConversationSessionId
		)
			throw new Error(`活会话 ${entry.workspaceId}/${entry.conversationSessionId} 缺少匹配的持久工作路径或会话身份`);
		const sessionIdentity = {
			conversationSessionId: entry.conversationSessionId,
			runtimeSessionIncarnationId: entry.runtimeSessionIncarnationId,
			nativeConversationSessionId: entry.nativeConversationSessionId,
		};
		if (isHomeAgentSessionId(entry.conversationSessionId)) {
			if (!isHomeAgentSessionIdForWorkspace(entry.conversationSessionId, entry.workspaceId))
				throw new Error("Home Agent 的持久会话身份属于其他工作区");
			await capture(
				{ kind: "home_agent", workspaceId: entry.workspaceId, session: sessionIdentity },
				session.workspacePath,
			);
			continue;
		}
		const recordedTaskId = session.taskConversationSessionMetadata?.workspaceTaskId;
		const card = state.cards.find((item) =>
			recordedTaskId
				? item.id === recordedTaskId
				: resolveMainTaskConversationSessionId(item) === entry.conversationSessionId,
		);
		if (!card) throw new Error(`活会话 ${entry.workspaceId}/${entry.conversationSessionId} 缺少匹配的持久任务`);
		await capture(
			{
				kind: "active_task",
				task: { workspaceId: entry.workspaceId, taskId: card.id, taskIncarnationCreatedAtEpochMs: card.createdAt },
				session: sessionIdentity,
			},
			session.workspacePath,
		);
	}
	for (const entry of input.affectedTasks) {
		assertLocalRedeploymentNotRevoked(directory);
		const state = await readWorkspace(entry.workspaceId);
		const card = state.cards.find((item) => item.id === entry.taskId);
		const role = {
			kind: "affected_task" as const,
			task: {
				workspaceId: entry.workspaceId,
				taskId: entry.taskId,
				taskIncarnationCreatedAtEpochMs: entry.taskIncarnationCreatedAtEpochMs,
			},
		};
		if (!card || card.createdAt !== entry.taskIncarnationCreatedAtEpochMs) {
			unresolved.push({ role, reason: "受影响任务的原代际缺失" });
			continue;
		}
		const mainPath = await resolveAffectedTaskWorktree(state, card);
		if (
			!mainPath ||
			(await realpath(mainPath).catch(() => null)) !== (await realpath(entry.expectedWorktreePath).catch(() => null))
		) {
			unresolved.push({ role, reason: "受影响任务的持久工作树归属与冻结路径不同" });
			continue;
		}
		await capture(role, entry.expectedWorktreePath);
	}
	const inventory = localRedeploymentLivePathInventorySchema.parse({
		schemaVersion: 1,
		executionId: request.executionId,
		requestSha256: input.requestSha256,
		label: input.label,
		paths: [...byPath.values()],
		unresolved,
	});
	assertLocalRedeploymentNotRevoked(directory);
	await writeLocalRedeploymentJson(join(directory, `${input.label}-live-paths.json`), inventory);
	return inventory;
}

// Verified removals come from the authoritative task operation, never inferred from ENOENT
// or from a missing row in the new runtime. They may explain only that task's former path.
export async function compareLocalRedeploymentLivePaths(
	before: LocalRedeploymentLivePathInventory,
	after: LocalRedeploymentLivePathInventory,
	authorizedDisappearances: readonly LocalRedeploymentVerifiedPathRemoval[] = [],
): Promise<{ ok: boolean; unresolved: string[] }> {
	if (
		before.executionId !== after.executionId ||
		before.requestSha256 !== after.requestSha256 ||
		before.label !== "before-publication" ||
		after.label !== "after-runtime-validation"
	)
		throw new Error("活路径前后证据与同一部署执行绑定不一致");
	const unresolved = before.unresolved.map((entry) => entry.reason);
	const authorizedRemoval = (role: LiveRole, path: string) => {
		if (role.kind !== "active_task" && role.kind !== "affected_task") return false;
		return authorizedDisappearances.some(
			(event) =>
				event.path === path &&
				event.workspaceId === role.task.workspaceId &&
				event.taskId === role.task.taskId &&
				event.taskIncarnationCreatedAtEpochMs === role.task.taskIncarnationCreatedAtEpochMs &&
				/^[a-f0-9]{64}$/u.test(event.evidenceSha256),
		);
	};
	for (const original of before.paths) {
		for (const role of original.roles) {
			const rebound = after.paths.some(
				(entry) =>
					entry.identity.realPath !== original.identity.realPath &&
					entry.roles.some((newRole) => JSON.stringify(newRole) === JSON.stringify(role)),
			);
			if (rebound) unresolved.push(`原活路径所属角色被绑定到其他目录：${original.identity.realPath}`);
		}
		const current = after.paths.find((entry) => entry.identity.realPath === original.identity.realPath);
		const identity =
			current?.identity ?? (await readTaskWorktreePhysicalIdentity(original.identity.realPath).catch(() => null));
		if (identity && sameTaskWorktreePhysicalIdentity(original.identity, identity)) continue;
		if (
			!identity &&
			(await taskWorktreePathIsDefinitelyAbsent(original.identity.realPath).catch(() => false)) &&
			original.roles.every((role) => authorizedRemoval(role, original.identity.realPath))
		)
			continue;
		unresolved.push(`原活路径丢失或目录实体变化：${original.identity.realPath}`);
	}
	for (const entry of after.unresolved) {
		const originalPath = before.paths.find((original) =>
			original.roles.some((role) => JSON.stringify(role) === JSON.stringify(entry.role)),
		)?.identity.realPath;
		if (!originalPath || !authorizedRemoval(entry.role, originalPath)) unresolved.push(entry.reason);
	}
	return { ok: unresolved.length === 0, unresolved };
}
