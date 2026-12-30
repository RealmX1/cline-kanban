import { describe, expect, it } from "vitest";
import { choose, edit, type Item, type LocalItem, receive } from "../../../src/provider-sync/merge";

type Value = string | null;
type Local = LocalItem<Value>;
function publish({ id, value, pending, accepted }: Local): Item<Value> {
	return { id, value, pending, accepted };
}
describe("两机按项合并", () => {
	it("对方只上传成功不能充当确认，未见到中间版本也不会吞掉删除", () => {
		const a = edit<Value>(undefined, "one");
		const b = edit(receive(undefined, publish(a)), "two");
		const deleted = edit(a, null);
		const conflict = receive(deleted, publish(b));
		expect(conflict.conflict?.id).toBe(b.id);
		expect(() => choose(conflict, "stale", "peer")).toThrow("冲突已变化");
		const resolved = choose(conflict, b.id, "local");
		expect(receive(b, publish(resolved))).toMatchObject({ value: null, pending: false, accepted: resolved.id });
	});
	it("穷举双机编辑、删除、单独收发、选择和持久状态重启，收敛或双边冲突", () => {
		let count = 0;
		const exercise = (steps: string) => {
			type Device = { item: Local | undefined; file: Item<Value> | undefined };
			const machines: Device[] = [
				{ item: undefined, file: undefined },
				{ item: undefined, file: undefined },
			];
			const history = new Map<string, (string | undefined)[]>();
			let n = 0;
			function step(side: number, action: string) {
				const me = machines[side],
					peer = machines[1 - side];
				const local = me.item;
				if (action === "u") {
					if (local) me.file = publish(local);
				} else if (action === "d") {
					if (peer.file) me.item = receive(local, peer.file);
				} else if (action === "r") {
					if (local) me.item = JSON.parse(JSON.stringify(local));
				} else {
					const resolve = action === "l" || action === "p";
					if (resolve && !local?.conflict) return;
					const id = String(++n);
					history.set(id, [local?.id, local?.accepted, resolve ? local?.conflict?.id : undefined]);
					me.item =
						resolve && local?.conflict
							? choose(local, local.conflict.id, action === "p" ? "peer" : "local", id)
							: edit<Value>(local, action === "x" ? null : id, id);
				}
			}
			for (const symbol of steps) step(symbol === symbol.toLowerCase() ? 0 : 1, symbol.toLowerCase());
			for (let i = 0; i < 4; i++) {
				step(0, "u");
				step(1, "u");
				step(0, "d");
				step(1, "d");
			}
			count++;
			const [a, b] = machines.map((d) => d.item);
			if (a?.conflict && b?.conflict) return;
			if (a?.conflict || b?.conflict || a?.value !== b?.value) throw new Error(`未收敛 ${steps}`);
			const seen = new Set<string>();
			const stack = [a?.id, a?.accepted, b?.id, b?.accepted];
			while (stack.length) {
				const id = stack.pop();
				if (id && !seen.has(id)) {
					seen.add(id);
					stack.push(...(history.get(id) ?? []));
				}
			}
			if (seen.size !== history.size) throw new Error(`静默丢失 ${steps}`);
		};
		function run(prefix: string, remaining: number, actions: string) {
			if (!remaining) {
				exercise(prefix);
				return;
			}
			for (const action of actions) run(prefix + action, remaining - 1, actions);
		}
		run("e", 5, "exudEXUD");
		run("eEuUdD", 4, "lpudrLPUDR");
		run("eEuUdD", 4, "exlpudrEXLPUDR");
		expect(count).toBe(81184);
	});
});
