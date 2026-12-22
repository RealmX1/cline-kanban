import type { CockpitAction, CockpitItem, CockpitReceipt } from "@runtime-contract";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { cockpitClient, SessionExpired } from "./entry";

export type OnChange = (reason?: "accessLost") => void;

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
) {
	try {
		return await read(await cockpitClient(renew));
	} catch (error) {
		if (renew || !mayNeedRenewal(error)) throw error;
		return read(await cockpitClient(true));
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

// 按事项、发生、所见修订共享请求；评论另占一位。落盘只存待核对的原请求号。
function update(key: string, next: State) {
	if (!next.busy && !listeners.has(key)) states.delete(key);
	else states.set(key, next);
	for (const notify of listeners.get(key) ?? []) notify();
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

type Target = Pick<CockpitItem, "itemId" | "occurrenceId" | "revision">;
export function requestKey(item: Target) {
	return `cockpit.request.${item.itemId}.${item.occurrenceId}.${item.revision}`;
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
	const { itemId } = item;
	const subscribe = useCallback((notify: () => void) => observe(key, notify), [key]);
	const state = useSyncExternalStore(subscribe, () => states.get(key) ?? idle);
	const check = useCallback(async () => {
		if (states.get(key)?.busy) return;
		const id = sessionStorage.getItem(key);
		if (!id) return;
		update(key, { busy: true, pending: id, notice: "正在核对上次提交" });
		try {
			const receipt = await readCockpit((client) => client.getHandlingResult.mutate({ itemId, requestId: id }));
			if (receipt) {
				sessionStorage.removeItem(key);
				update(key, { busy: false, notice: receipt });
				return receipt;
			}
			update(key, { busy: false, pending: id, notice: "没有找到回执，请核对或取消未受理的请求。" });
		} catch (error) {
			update(key, { busy: false, pending: id, notice: "暂时无法核对，原请求已保留。" });
			if (accessLost(error)) changed("accessLost");
		}
	}, [key, itemId, changed]);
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
			const receipt = await (await cockpitClient()).handleItem.mutate(action);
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
				changed();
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
