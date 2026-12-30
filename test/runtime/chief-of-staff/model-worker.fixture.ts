// 使用真正的父子进程管道，不连接外部模型服务。
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { modelRequest } from "../../../src/chief-of-staff/model-protocol";

if (
	Object.keys(process.env).some(
		(k) => k.startsWith("KANBAN_") && k !== "KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT",
	)
)
	throw new Error("子进程继承了看板环境");
const attempts = new Map<string, number>();
let waitingForStop: string | undefined;
process.on("message", (raw) => {
	const item = modelRequest.parse(raw);
	if ("cancel" in item) {
		if (waitingForStop === item.cancel) {
			waitingForStop = undefined;
			process.send?.({ id: item.cancel, value: null });
		}
		return;
	}
	const { id, request } = item;
	if ("text" in request && request.text === "断开") {
		process.disconnect?.();
		return;
	}
	switch (request.kind) {
		case "pick": {
			const records = request.catalog.split("\n").map((line) => JSON.parse(line) as string[]);
			if (request.question.includes("合成海报")) {
				const ids = records.filter((row) => row[0] === "原话").map((row) => row[1]);
				process.send?.({
					id,
					value: JSON.stringify({
						answer: "不可显示的回复。用量已达47%。",
						ids: [...ids, "W404", "/private/test"],
						quotes: [],
					}),
				});
				return;
			}
			const matched = records.find((row) => row[0] === "原话" && row.at(-1)?.includes("目录"));
			const text = matched?.at(-1);
			const decision = records.find((row) => row[0] === "决定" && row[2] === "已撤回")?.[1];
			const value =
				text && matched
					? {
							answer: `当时说的是「${text}」这次查到了原文。`,
							ids: decision ? [matched[1], decision] : [matched[1]],
							quotes: [{ id: matched[1], text }],
						}
					: { answer: "没有找到匹配的原话。记录可能不完整。", ids: [], quotes: [] };
			process.send?.({ id, value: JSON.stringify(value) });
			return;
		}
		case "choose":
			process.send?.({ id, value: { route: "main", id: "", label: "", correctPrevious: false } });
			return;
		case "interpret": {
			// 模拟同一句分别收到三种原生判读。lookup 没有附问字段。
			if (
				/^(?:把封面改成蓝色，目录|转告：请重新检查，另外|转告：之后再发布|把封面改成蓝色，我只是举例|继续处理这项任务，|昨天说过台账备份|上次说把封面|不用改封面|要不要把封面)/u.test(
					request.text,
				)
			) {
				const attempt = attempts.get(request.text) ?? 0;
				attempts.set(request.text, attempt + 1);
				process.send?.({
					id,
					value:
						attempt % 3 === 0
							? { kind: "lookup", terms: [] }
							: { kind: attempt % 3 === 1 ? "unrelated" : "clarify", question: request.text.split("，")[1] },
				});
				return;
			}
			if (/^(?:我记得语音那块|我刚到家，顺便查一下备份)/u.test(request.text)) {
				process.send?.({ id, value: { kind: "unrelated", question: request.text.split("，")[1] } });
				return;
			}
			if (request.text.includes("试读") || request.text.includes("试排")) {
				const count = existsSync("read-attempts") ? Number(readFileSync("read-attempts", "utf8")) : 0;
				writeFileSync("read-attempts", String(count + 1));
				if (!count || request.text.includes("试排")) {
					process.send?.({ id, failed: true });
					return;
				}
			}
			if (request.subject && request.text.endsWith("还能查到上一版吗？")) {
				process.send?.({ id, value: { kind: "revise", quote: request.text, question: "还能查到上一版吗？" } });
				return;
			}
			if (request.subject && request.text === "页眉或页脚也加一个吧。进度如何？") {
				process.send?.({
					id,
					value: { kind: "clarify", proposal: "校对目录和页眉。", question: "进度如何？", asksProgress: true },
				});
				return;
			}
			if (request.subject && request.text.startsWith("封面也算")) {
				process.send?.({ id, value: { kind: "clarify", proposal: "校对目录和封面。", question: "校完了没有？" } });
				return;
			}
			if (
				request.text === "改为只核对标题。" &&
				request.subject &&
				request.context.includes("只核对目录。") &&
				!existsSync("retry")
			) {
				writeFileSync("retry", "1");
				process.send?.({ id, failed: true });
				return;
			}
			if (request.text.includes("以前") || request.text.includes("做完了吗")) {
				process.send?.({ id, value: { kind: "lookup", terms: ["目录"] } });
				return;
			}
			if (request.subject === null) {
				const changes = new Map([
					["把纸换成白色。", "revise"],
					["撤回封底的加印。", "withdraw"],
					["这一处改一下。", "clarify"],
					["说个笑话。", "unrelated"],
					["等待停止。", "unrelated"],
				]);
				const kind = changes.get(request.text);
				if (kind) {
					process.send?.({
						id,
						value: kind === "clarify" || kind === "unrelated" ? { kind } : { kind, quote: request.text },
					});
					return;
				}
				if (request.text.endsWith("另查一下目录原文。") || request.text.endsWith("目录原来在哪里？")) {
					const question = request.text.split("，")[1];
					process.send?.({ id, value: { kind: "issue", quote: request.text, question, terms: ["目录"] } });
					return;
				}
				process.send?.({ id, value: { kind: "issue", quote: request.text } });
				return;
			}
			if (request.text.startsWith("撤回")) {
				process.send?.({ id, value: { kind: "withdraw", quote: request.text } });
				return;
			}
			if (request.text.startsWith("改为只查")) {
				process.send?.({ id, value: { kind: "revise", quote: "只查" } });
				return;
			}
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
		}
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
			if (request.text === "等待停止。") waitingForStop = id;
			else process.send?.({ id, value: "收到" });
		}
	}
});
process.send?.({ ready: true });
