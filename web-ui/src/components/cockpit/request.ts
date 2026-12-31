import type { CockpitAction, CockpitItem, CockpitReceipt } from "@runtime-contract";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { cockpitClient, SessionExpired } from "./entry";

export type OnChange = (reason?: "accessLost" | "conflict", target?: Target) => void;

function errorCode(error: unknown) {
	const data = error instanceof Error && "data" in error ? error.data : null;
	return data && typeof data === "object" && "code" in data ? data.code : undefined;
}

function httpStatus(error: unknown) {
	const meta = error instanceof Error && "meta" in error ? error.meta : null;
	const response = meta && typeof meta === "object" && "response" in meta ? meta.response : null;
	return response instanceof Response ? response.status : undefined;
}

// 口令失效直接拒绝。403 还可能是本机运行时重启后原浏览器会话已不再绑定。
function mayNeedRenewal(error: unknown) {
	return errorCode(error) === "FORBIDDEN" || httpStatus(error) === 403;
}

export function accessLost(error: unknown) {
	return (
		error instanceof SessionExpired ||
		errorCode(error) === "UNAUTHORIZED" ||
		httpStatus(error) === 401 ||
		mayNeedRenewal(error)
	);
}

type Client = Awaited<ReturnType<typeof cockpitClient>>;
export async function readCockpit<T>(
	read: (client: Omit<Client, "saveDraft" | "handleItem">) => Promise<T>,
	renew = false,
	owner?: string,
) {
	try {
		return await read(await cockpitClient(renew, owner));
	} catch (error) {
		if (renew || !mayNeedRenewal(error)) throw error;
		return read(await cockpitClient(true, owner));
	}
}

// 写入被拒后只用只读接口确认会话能否恢复，不重放写入。
export async function confirmAccess(error: unknown, changed: OnChange) {
	if (mayNeedRenewal(error)) {
		try {
			await readCockpit((client) => client.getInboxBadgeSummary.mutate(), true);
			changed();
			return;
		} catch (reason) {
			if (!accessLost(reason)) {
				changed();
				return;
			}
		}
	}
	changed("accessLost");
}

type State = { busy: boolean; pending?: string; notice: string | CockpitReceipt };
const idle: State = { busy: false, notice: "" };
const states = new Map<string, State>();
const listeners = new Map<string, Set<() => void>>();

const pendingListeners = new Set<() => void>();
let pendingVersion = 0;
function subscribePending(notify: () => void) {
	pendingListeners.add(notify);
	return () => pendingListeners.delete(notify);
}
export function usePendingPeerCount(owner: string) {
	useSyncExternalStore(subscribePending, () => pendingVersion);
	return pendingPeerRequests(owner).length;
}

// 按事项、发生、所见修订共享请求；评论另占一位。落盘只存待核对的原请求号。
function update(key: string, next: State) {
	if (!next.busy && !listeners.has(key)) states.delete(key);
	else states.set(key, next);
	for (const notify of listeners.get(key) ?? []) notify();
	if (key.startsWith("cockpit.peer.")) {
		pendingVersion++;
		for (const notify of pendingListeners) notify();
	}
}
function observe(key: string, notify: () => void) {
	const subscribers = listeners.get(key) ?? new Set();
	subscribers.add(notify);
	listeners.set(key, subscribers);
	return () => {
		subscribers.delete(notify);
		if (subscribers.size === 0) {
			listeners.delete(key);
			if (!states.get(key)?.busy) states.delete(key);
		}
	};
}

type Target = Pick<CockpitItem, "itemId" | "occurrenceId" | "revision"> & { owner?: string };
export function requestKey(item: Target) {
	if (item.owner) return `cockpit.peer.${JSON.stringify([item.owner, item.itemId, item.occurrenceId, item.revision])}`;
	return `cockpit.request.${item.itemId}.${item.occurrenceId}.${item.revision}`;
}

// 即使原事项已离开清单，仍可按所属端和原请求号核对。只读取本标签页存下的定位信息。
export function pendingPeerRequests(owner: string) {
	const entries = [];
	for (let index = 0; index < sessionStorage.length; index++) {
		const key = sessionStorage.key(index);
		if (!key?.startsWith("cockpit.peer.") || states.get(key)?.busy) continue;
		const requestId = sessionStorage.getItem(key);
		if (!requestId) continue;
		try {
			const target = JSON.parse(key.slice("cockpit.peer.".length).replace(/\.comment$/, ""));
			if (Array.isArray(target) && target[0] === owner && typeof target[1] === "string")
				entries.push({
					key,
					itemId: String(target[1]),
					requestId,
					href:
						"?" +
						new URLSearchParams({ view: "cockpit", owner, item: target[1], occ: target[2], rev: target[3] }),
				});
		} catch {
			/* 不根据损坏的标识猜测所属。 */
		}
	}
	return entries;
}
// 页面、回执面板与详情可能同时核对同一个请求，共用在途读取。
const checking = new Map<string, Promise<CockpitReceipt | null>>();
export function lookupReceipt(owner: string | undefined, itemId: string, requestId: string) {
	const id = JSON.stringify([owner, itemId, requestId]);
	let promise = checking.get(id);
	if (!promise) {
		promise = readCockpit((c) => c.getHandlingResult.mutate({ itemId, requestId }), false, owner).finally(() =>
			checking.delete(id),
		);
		checking.set(id, promise);
	}
	return promise;
}
export function confirmPendingPeerRequest(key: string, receipt: CockpitReceipt) {
	if (sessionStorage.getItem(key) !== receipt.requestId) return;
	sessionStorage.removeItem(key);
	update(key, { busy: false, notice: receipt });
}

export function hasPendingSubmission(key: string) {
	const state = states.get(key);
	return !!(
		sessionStorage.getItem(key) ||
		state?.busy ||
		state?.pending ||
		(typeof state?.notice === "object" &&
			["answer", "returnQuestion", "noOpinion"].includes(state.notice.kind) &&
			state.notice.result !== "cancelled")
	);
}
export function useRequest(item: Target, comment: boolean, enabled: boolean, changed: OnChange) {
	const key = requestKey(item) + (comment ? ".comment" : "");
	const { itemId, owner } = item;
	const subscribe = useCallback((notify: () => void) => observe(key, notify), [key]);
	const state = useSyncExternalStore(subscribe, () => states.get(key) ?? idle);
	const check = useCallback(async () => {
		if (states.get(key)?.busy) return;
		const id = sessionStorage.getItem(key);
		if (!id) return;
		update(key, { busy: true, pending: id, notice: "正在核对上次提交" });
		try {
			const receipt = await lookupReceipt(owner, itemId, id);
			if (receipt) {
				sessionStorage.removeItem(key);
				update(key, { busy: false, notice: receipt });
				return receipt;
			}
			update(key, {
				busy: false,
				pending: id,
				notice: owner ? "结果未知，尚未找到回执。" : "没有找到回执，请核对或取消未受理的请求。",
			});
		} catch (error) {
			update(key, {
				busy: false,
				pending: id,
				notice: owner ? "结果未知，原请求已保留。" : "暂时无法核对，原请求已保留。",
			});
			if (accessLost(error)) changed("accessLost");
		}
	}, [key, itemId, changed, owner]);
	useEffect(() => {
		if (!enabled || states.has(key)) return;
		void check().then((receipt) => {
			if (receipt) changed();
		});
	}, [enabled, key, check, changed]);
	async function send(action: CockpitAction) {
		const id = action.requestId;
		const cancel = action.kind === "cancelUnreceived";
		const previous = sessionStorage.getItem(key);
		if (states.get(key)?.busy || (cancel ? previous !== id : !!previous)) return;
		update(key, { busy: true, pending: id, notice: cancel ? "正在取消未受理的请求" : "正在提交" });
		try {
			if (!cancel) sessionStorage.setItem(key, id);
			const receipt = await (await cockpitClient(false, owner)).handleItem.mutate(action);
			sessionStorage.removeItem(key);
			update(key, { busy: false, notice: receipt });
			return receipt;
		} catch (error) {
			const code = errorCode(error);
			if (accessLost(error)) {
				if (!cancel) sessionStorage.removeItem(key);
				update(key, {
					busy: false,
					pending: cancel ? id : undefined,
					notice: cancel ? "取消未确认，请核对原回执。" : "本次未受理，请核对连接后再提交。",
				});
				await confirmAccess(error, changed);
			} else if (!cancel && (code === "CONFLICT" || code === "BAD_REQUEST")) {
				sessionStorage.removeItem(key);
				update(key, {
					busy: false,
					notice:
						code === "BAD_REQUEST"
							? "内容或格式暂不支持，请核对后再提交。"
							: "事项已变化或操作不可用，请核对最新版。",
				});
				if (code === "CONFLICT") changed("conflict", item);
				else changed();
			} else {
				// 取消冲突不代表原请求已受理，也没有封住可能迟到的原请求。
				update(key, {
					busy: false,
					pending: id,
					notice: cancel ? "取消未确认，请核对原回执和最新事项。" : "提交结果未知，请核对回执。",
				});
				if (cancel && code === "CONFLICT") changed();
			}
		}
	}
	return { ...state, check, send };
}
