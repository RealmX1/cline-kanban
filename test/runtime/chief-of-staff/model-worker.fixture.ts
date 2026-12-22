// 使用真正的父子进程管道，不连接外部模型服务。
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { modelRequest } from "../../../src/chief-of-staff/model-protocol";

if (
	Object.keys(process.env).some(
		(k) => k.startsWith("KANBAN_") && k !== "KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT",
	)
)
	throw new Error("子进程继承了看板环境");
process.on("message", (raw) => {
	const item = modelRequest.parse(raw);
	if ("cancel" in item) return;
	const { id, request } = item;
	if ("text" in request && request.text === "断开") {
		process.disconnect?.();
		return;
	}
	switch (request.kind) {
		case "choose":
			process.send?.({ id, value: { route: "main", id: "", label: "", correctPrevious: false } });
			return;
		case "interpret":
			if (request.text.includes("说不清")) {
				process.send?.({ id, value: { kind: "clarify" } });
				return;
			}
			process.send?.({
				id,
				value: request.text.startsWith("改为")
					? { kind: "revise", quote: request.text }
					: request.cancelled.length
						? { kind: "continue" }
						: { kind: "unrelated" },
			});
			return;
		case "read": {
			const { text, threadId, turnId } = JSON.parse(readFileSync("receipt", "utf8"));
			process.send?.({ id, value: request.threadId === threadId && request.text === text ? turnId : null });
			return;
		}
		case "seed":
			process.send?.({ id, value: randomUUID() });
			return;
		case "turn": {
			const threadId = request.threadId ?? randomUUID(),
				turnId = randomUUID();
			if (request.text.startsWith("程序回报")) {
				writeFileSync("receipt", JSON.stringify({ threadId, turnId, text: request.text }));
				if (request.text.includes("落盘前中断")) {
					process.disconnect?.();
					return;
				}
			}
			process.send?.({ id, threadId, turnId });
			process.send?.({ id, value: "收到" });
		}
	}
});
process.send?.({ ready: true });
