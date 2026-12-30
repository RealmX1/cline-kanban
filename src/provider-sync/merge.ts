import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

/** 每台只与固定的另一台交换。上传成功不改变 pending。 */
export interface Item<T> {
	value: T;
	id: string;
	pending: boolean;
	accepted?: string;
}
export interface LocalItem<T> extends Item<T> {
	conflict?: Item<T>;
}

export function edit<T>(previous: LocalItem<T> | undefined, value: T, id: string = randomUUID()): LocalItem<T> {
	return {
		value,
		id,
		pending: true,
		...(previous?.accepted && { accepted: previous.accepted }),
		...(previous?.conflict && { conflict: previous.conflict }),
	};
}

export function receive<T>(local: LocalItem<T> | undefined, remote: Item<T>): LocalItem<T> {
	if (!local) return { value: remote.value, id: remote.id, pending: false, accepted: remote.id };
	const acknowledged = remote.accepted === local.id;
	const next = acknowledged ? { ...local, pending: false, conflict: undefined } : local;
	if (!remote.pending || remote.id === next.id || remote.id === next.accepted) return next;
	if (!next.pending) return { value: remote.value, id: remote.id, pending: false, accepted: remote.id };
	if (isDeepStrictEqual(next.value, remote.value)) return { ...next, accepted: remote.id, conflict: undefined };
	return { ...next, conflict: remote };
}

/** 保留本机值也要发布一次选择，让对方能区分选择和普通重传。 */
export function choose<T>(
	item: LocalItem<T>,
	candidate: string,
	side: "local" | "peer",
	id: string = randomUUID(),
): LocalItem<T> {
	const other = item.conflict;
	if (!other || candidate !== other.id) throw new Error("冲突已变化，请刷新后重新选择");
	return { id, pending: true, accepted: other.id, value: side === "peer" ? other.value : item.value };
}
