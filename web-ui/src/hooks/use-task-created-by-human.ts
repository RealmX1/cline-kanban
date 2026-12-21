import {
	type GetTaskCreatorCategoriesRequest,
	getTaskCreatorCategoriesResponseSchema,
	TASK_CREATOR_CATEGORY_BATCH_LIMIT,
} from "@runtime-task-creation-origin-contract";
import { TRPCClientError } from "@trpc/client";
import { useEffect, useState } from "react";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";

type Card = GetTaskCreatorCategoriesRequest["tasks"][number];
type Pending = {
	key: string;
	card: Card;
	listeners: Set<() => void>;
	misses: number;
	retryAt: number;
};
type Workspace = {
	cards: Map<string, Pending>;
	busy: boolean;
	timer?: ReturnType<typeof setTimeout>;
};

const workspaces = new Map<string, Workspace>();
const cooldowns = new Map<string, { retryAt: number; delay: number }>();
// 同一代卡的创建者不随状态改变。历史缺证只短时记住，首次读时可能早于落账。
const results = new Map<string, boolean>();
const MISSING_RETRY_DELAYS = [1_000, 5_000, 30_000];
const MAX_COOLDOWN_MS = 5 * 60_000;

async function readBatch(workspaceId: string, workspace: Workspace, batch: Pending[]) {
	try {
		const response = await getRuntimeTrpcClient(workspaceId).workUnit.getTaskCreatorCategories.query(
			{ tasks: batch.map(({ card }) => card) },
			{ context: { sendAsIndependentHttpRequest: true } },
		);
		const categories = getTaskCreatorCategoriesResponseSchema.parse(response);
		if (categories.length !== batch.length) throw new Error("创建者类别数量不匹配");
		cooldowns.delete(workspaceId);
		batch.forEach((item, index) => {
			const category = categories[index];
			if (category == null) {
				// 原卡仍订阅，短时重试耗尽后不再轮询。冷却结束后若再挂副本，会为所有副本补证。
				const delay = MISSING_RETRY_DELAYS[item.misses++];
				item.retryAt = Date.now() + (delay ?? MAX_COOLDOWN_MS);
				return;
			}
			const human = category === "human_user";
			results.set(item.key, human);
			if (results.size > 2048) results.delete(results.keys().next().value ?? "");
			workspace.cards.delete(item.key);
			if (human) for (const notify of item.listeners) notify();
		});
	} catch (error) {
		// 旧实例不支持此查询，按项目冷却。瞬时传输失败短暂退避，不让悬浮副本反复重发。
		const unsupported = error instanceof TRPCClientError && error.data?.code === "NOT_FOUND";
		const delay = unsupported
			? MAX_COOLDOWN_MS
			: Math.min((cooldowns.get(workspaceId)?.delay ?? 500) * 2, MAX_COOLDOWN_MS);
		cooldowns.set(workspaceId, { retryAt: Date.now() + delay, delay });
		if (cooldowns.size > 256) cooldowns.delete(cooldowns.keys().next().value ?? "");
	} finally {
		workspace.busy = false;
		schedule(workspaceId, workspace);
	}
}

// 同一项目一个定时器和一个在途请求。普通卡、精简行、悬浮副本共用同一份未决读取。
function schedule(workspaceId: string, workspace: Workspace) {
	if (workspace.busy) return;
	workspace.busy = true;
	clearTimeout(workspace.timer);
	queueMicrotask(() => {
		const now = Date.now();
		const blockedUntil = cooldowns.get(workspaceId)?.retryAt ?? 0;
		let next = Number.POSITIVE_INFINITY;
		const batch: Pending[] = [];
		for (const item of workspace.cards.values()) {
			if (!item.listeners.size) {
				workspace.cards.delete(item.key);
				continue;
			}
			const due = Math.max(blockedUntil, item.retryAt);
			if (due <= now && batch.length < TASK_CREATOR_CATEGORY_BATCH_LIMIT) batch.push(item);
			else if (item.misses <= MISSING_RETRY_DELAYS.length || blockedUntil > now || due <= now)
				next = Math.min(next, due);
		}
		if (batch.length) {
			void readBatch(workspaceId, workspace, batch);
			return;
		}
		workspace.busy = false;
		if (!workspace.cards.size) {
			workspaces.delete(workspaceId);
			return;
		}
		if (Number.isFinite(next)) workspace.timer = setTimeout(() => schedule(workspaceId, workspace), next - now);
	});
}

export function useTaskCreatedByHuman(workspaceId: string | null, taskId: string, createdAt: number) {
	const key = JSON.stringify([workspaceId, taskId, createdAt]);
	const [manualKey, setManualKey] = useState<string | null>(null);
	useEffect(() => {
		if (!workspaceId) return;
		const cached = results.get(key);
		if (cached !== undefined) {
			if (cached) setManualKey(key);
			return;
		}
		const workspace = workspaces.get(workspaceId) ?? { cards: new Map<string, Pending>(), busy: false };
		workspaces.set(workspaceId, workspace);
		const item = workspace.cards.get(key) ?? {
			key,
			card: { taskId, createdAt },
			listeners: new Set<() => void>(),
			misses: 0,
			retryAt: 0,
		};
		workspace.cards.set(key, item);
		const notify = () => setManualKey(key);
		item.listeners.add(notify);
		schedule(workspaceId, workspace);
		return () => {
			item.listeners.delete(notify);
			if (!item.listeners.size && workspace.cards.has(key)) schedule(workspaceId, workspace);
		};
	}, [workspaceId, taskId, createdAt, key]);
	return workspaceId !== null && manualKey === key;
}
