import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { type IncomingWorkItem, incomingWorkItemSchema } from "../core/task-indexing-support-contract";
import { lockedFileSystem } from "../fs/locked-file-system";
import { readPersistentKanbanInstanceIdentityIfAlreadyCreated } from "../peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import {
	configurationRequirements,
	type Observation,
	observationSchema,
	type Requirement,
} from "./configuration-requirements";
import { resolveRepositoryGitIdentity } from "./git-refs";
import { digest } from "./public-first";

const receiptSchema = z.object({
	key: z.string(),
	openedAt: z.number(),
	taskId: z.string().optional(),
	frozenItem: incomingWorkItemSchema.optional(),
	acceptance: z.object({ owner: z.string(), evidence: z.string(), nextCheck: z.string(), at: z.number() }).optional(),
});
const itemSchema = observationSchema.extend({
	revision: z.number(),
	gap: receiptSchema.optional(),
	lastVerifiedAt: z.number().optional(),
	consecutiveUnavailable: z.number().optional(),
	closed: receiptSchema.extend({ closedAt: z.number(), reason: z.string() }).optional(),
});
const stateSchema = z.object({
	instanceId: z.string(),
	project: z.string(),
	workspaceId: z.string(),
	checkedAt: z.number(),
	deploymentId: z.string().nullable(),
	commit: z.string().nullable(),
	coordination: itemSchema,
	autoDeploy: itemSchema,
	lastRepair: z
		.object({ commit: z.string(), deploymentId: z.string(), keys: z.array(z.string()), at: z.number() })
		.optional(),
});
type State = z.infer<typeof stateSchema>;

export async function configurationTarget(repo: string) {
	const identity = await resolveRepositoryGitIdentity(repo);
	const instance = await readPersistentKanbanInstanceIdentityIfAlreadyCreated();
	if (!identity || !instance) throw new Error("无法确认仓库或本机持久身份");
	const instanceId = instance.persistentKanbanInstanceId;
	const project = digest(JSON.stringify([instanceId, identity.commonDirectory]));
	return {
		...identity,
		instanceId,
		project,
		path: join(identity.commonDirectory, `kanban-configuration-${project}.json`),
	};
}
type Target = Awaited<ReturnType<typeof configurationTarget>>;

export async function readConfigurationStatus(target: Target): Promise<State | null> {
	const raw = await readFile(target.path, "utf8").catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (raw === null) return null;
	const state = stateSchema.parse(JSON.parse(raw));
	if (state.project !== target.project || state.instanceId !== target.instanceId) throw new Error("配置记录归属冲突");
	return state;
}

async function save(target: Target, state: State) {
	await lockedFileSystem.writeJsonFileAtomic(target.path, state, { lock: null, durable: true, fileMode: 0o600 });
}

export async function recordConfigurationCheck(
	target: Target,
	scope: { workspaceId: string; deploymentId: string | null; commit: string | null },
	check: (previous: State | null) => Promise<Record<Requirement, Observation> & { changes: string[] }>,
) {
	return lockedFileSystem.withLock({ path: `${target.path}.probe` }, async () => {
		const result = await check(await readConfigurationStatus(target));
		return lockedFileSystem.withLock({ path: target.path }, async () => {
			const previous = await readConfigurationStatus(target);

			const checkedAt = Date.now();
			function update(id: Requirement) {
				const observation = result[id];
				const revision = configurationRequirements[id].revision;
				const prior = previous?.[id];
				const active = prior?.revision === revision ? prior.gap : undefined;
				const consecutiveUnavailable =
					observation.status === "unreachable"
						? 1 + (prior?.revision === revision ? (prior.consecutiveUnavailable ?? 0) : 0)
						: 0;
				const open =
					(observation.status === "pending" && (!observation.deferred || !!active)) ||
					(observation.status === "unreachable" &&
						(!!active || prior?.revision !== revision || !prior.lastVerifiedAt || consecutiveUnavailable >= 2));
				const gap = open
					? (active ?? {
							key: `configuration-${target.project}-${id}-${revision}-${randomUUID()}`,
							openedAt: checkedAt,
						})
					: undefined;
				const closed =
					prior?.gap && !active
						? { ...prior.gap, closedAt: checkedAt, reason: "要求版本已替换" }
						: active && !open
							? { ...active, closedAt: checkedAt, reason: observation.reason }
							: prior?.closed;
				return {
					...observation,
					consecutiveUnavailable,
					revision,
					gap,
					closed,
					lastVerifiedAt:
						observation.status === "verified"
							? checkedAt
							: prior?.revision === revision
								? prior.lastVerifiedAt
								: undefined,
				};
			}
			const state: State = {
				...scope,
				instanceId: target.instanceId,
				project: target.project,
				checkedAt,
				coordination: update("coordination"),
				autoDeploy: update("autoDeploy"),
				lastRepair:
					result.changes.length && scope.commit && scope.deploymentId
						? { commit: scope.commit, deploymentId: scope.deploymentId, keys: result.changes, at: checkedAt }
						: previous?.lastRepair,
			};
			await save(target, state);
			return state;
		});
	});
}

// 显式操作才调用本机分诊。先固化原文，回执丢失可按原键重试；不得把投递成功当作承接。
export async function handleConfigurationGap(
	target: Target,
	workspaceId: string,
	id: Requirement,
	key: string,
	action:
		| { owner: string; evidence: string; nextCheck: string }
		| { triage: (item: IncomingWorkItem) => Promise<string> },
) {
	async function current() {
		const state = await readConfigurationStatus(target);
		const gap = state?.[id].gap;
		if (
			!state ||
			state.workspaceId !== workspaceId ||
			!gap ||
			gap.key !== key ||
			state[id].revision !== configurationRequirements[id].revision
		)
			throw new Error("缺口已关闭或归属不匹配，请刷新");
		return { state, gap };
	}
	if ("owner" in action)
		return lockedFileSystem.withLock({ path: target.path }, async () => {
			const { state, gap } = await current();
			if (![action.owner, action.evidence, action.nextCheck].every((value) => value.trim()))
				throw new Error("需明确负责人、接手依据和复查条件");
			if (gap.acceptance) {
				if (
					gap.acceptance.owner !== action.owner ||
					gap.acceptance.evidence !== action.evidence ||
					gap.acceptance.nextCheck !== action.nextCheck
				)
					throw new Error("已有不同接手回执，请先核对负责人");
				return gap;
			}
			gap.acceptance = { ...action, at: Date.now() };
			await save(target, state);
			return gap;
		});
	// 分诊串行，仅在冻结与核对回执时持有状态锁，允许中途复查、接手及消警。
	return lockedFileSystem.withLock({ path: `${target.path}.triage` }, async () => {
		const request = await lockedFileSystem.withLock({ path: target.path }, async () => {
			const { state, gap } = await current();
			if (gap.taskId) return gap;
			const rule = configurationRequirements[id];
			if (!gap.frozenItem) {
				gap.frozenItem = incomingWorkItemSchema.parse({
					schema_version: 1,
					work_item_key: key,
					title: `[SYNC]核对本机${rule.title}`,
					prompt: `配置缺口 ${key}。先用 cross-device-sync configuration-status 回读最新状态，已解除则停止。\n${state[id].reason}。\n${rule.repair}。验收要求为${rule.verify}。本卡不授予改配、写远端或部署权限。请单独确认接手。`,
					creation_settings: { start_in_plan_mode: true },
				});
				await save(target, state);
			}

			return gap;
		});
		if (request.taskId || !request.frozenItem) return request;
		const taskId = await action.triage(request.frozenItem);
		return lockedFileSystem.withLock({ path: target.path }, async () => {
			const state = await readConfigurationStatus(target);
			const gap = [state?.[id].gap, state?.[id].closed].find((entry) => entry?.key === key);
			if (!state || !gap || state.workspaceId !== workspaceId) throw new Error("请凭原分诊键对账");
			gap.taskId = taskId;
			await save(target, state);
			return gap;
		});
	});
}
