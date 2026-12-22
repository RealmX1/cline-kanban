import type { CockpitAction, CockpitItem, CockpitReceipt } from "@runtime-contract";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { cockpitClient } from "./entry";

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
		state?.busy ||
		state?.pending ||
		(typeof state?.notice === "object" && state.notice.kind === "answer" && state.notice.result !== "cancelled")
	);
}
export function useRequest(item: Target, comment: boolean, enabled: boolean, changed: () => void) {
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
			const receipt = await (await cockpitClient()).getHandlingResult.mutate({ itemId, requestId: id });
			if (receipt) {
				sessionStorage.removeItem(key);
				update(key, { busy: false, notice: receipt });
				return receipt;
			}
			update(key, { busy: false, pending: id, notice: "没有找到回执，请核对或取消未受理的请求。" });
		} catch {
			update(key, { busy: false, pending: id, notice: "暂时无法核对，原请求已保留。" });
		}
	}, [key, itemId]);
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
			const data = error instanceof Error && "data" in error ? error.data : null;
			if (
				!cancel &&
				data &&
				typeof data === "object" &&
				"code" in data &&
				["CONFLICT", "FORBIDDEN", "BAD_REQUEST"].includes(String(data.code))
			) {
				sessionStorage.removeItem(key);
				update(key, {
					busy: false,
					notice:
						data.code === "BAD_REQUEST"
							? "内容或格式暂不支持，请核对后再提交。"
							: "事项已变化或操作不可用，请核对最新版。",
				});
				changed();
			} else
				update(key, {
					busy: false,
					pending: id,
					notice: cancel ? "仍待核对，不能取消已经受理的操作。" : "提交结果未知，请核对回执。",
				});
		}
	}
	return { ...state, check, send };
}
