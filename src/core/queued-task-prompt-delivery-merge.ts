// 排队 prompt 的「合并成一次投递」与预览截断——两个纯函数，零 IO、零依赖运行时状态。
//
// 单列一个模块而不是塞进 store：出队引擎、推流投影、前端预览三处都要用同一份口径，而 store 是
// Node-only（碰 fs）。放这里让它跟着 @runtime-contract 那条纯契约链路走。

import { hasProgramNotificationHeader } from "../user-intent-records/program-notification-header";
import {
	type MessageProvenance,
	QUEUED_TASK_PROMPT_DELIVERY_TEXT_PREVIEW_MAX_LENGTH,
	type QueuedTaskPromptDeliveryEntry,
} from "./api-contract";

// 从 head 开始，沿 deliverTogetherWithNextQueuedEntry 收一条**连续**的链。
//
// 「连续」是硬要求：链条只在数组相邻位上成立。默认没人打开合并开关 ⇒ 每次都只收到 head 一条 ⇒
// 就是用户选定的「一轮一条」。
//
// 最后一条的开关值被忽略（它没有「下一条」可合并）——这不是漏判：用户把队尾那条也点亮，语义只能是
// 「等下一条排进来时跟它一起发」，而那一条此刻还不存在，本次投递里没有任何东西可拼。
//
// 程序化条目（programmaticInjectionLedgerReceiptLink 非空，例：RVF 决策点边界标记）**永远独占一次投递**：
// 它在队首时链长恒为 1，它前一条的开关点亮了链也在它前面断开。调用方按正文 hash 认这条消息，拼进别的话
// 就是另一条消息了；反过来，把人写的话拼进一条机器标记里，等于替人把话塞进了一个不属于他的回合。
export function collectQueuedTaskPromptDeliveryChainFromHead(
	entriesInDeliveryOrder: readonly QueuedTaskPromptDeliveryEntry[],
): QueuedTaskPromptDeliveryEntry[] {
	const head = entriesInDeliveryOrder[0];
	if (!head) return [];
	const chain: QueuedTaskPromptDeliveryEntry[] = [head];
	if (head.programmaticInjectionLedgerReceiptLink != null) {
		return chain;
	}
	for (let index = 1; index < entriesInDeliveryOrder.length; index += 1) {
		const next = entriesInDeliveryOrder[index];
		if (!chain.at(-1)?.deliverTogetherWithNextQueuedEntry || !next || next.programmaticInjectionLedgerReceiptLink)
			break;
		chain.push(next);
	}
	return chain;
}

// 人工重排会解除原注入账本关联，但仍保留通知的作者和首行。不能仅从正文推断来源。
export function runtimeRevisionNoticeId(text: string, origin: MessageProvenance | undefined): string | undefined {
	if (origin?.evidence !== "runtime" || origin.author !== "programmatic") return;
	return /^【改口通知 (N-[a-f0-9]{10})】\r?\n/u.exec(text)?.[1];
}

// 把一条链拼成一条投递正文。
//
// 普通人工合并不加任何标记。若链中有 Agent 或程序来信，保留各段的来源行，并标出后续真人段的起点。
//
// 用空行连接（而不是单个换行）是 markdown 语义下的最小正确做法：单换行会把上一条末尾的列表项 /
// 代码围栏与下一条的开头黏成同一个块。各段先去掉首尾空白，于是「用户自己末尾多敲了两个回车」
// 不会让拼出来的正文出现三四个空行。
export function queuedDeliveryTextParts(chain: readonly QueuedTaskPromptDeliveryEntry[]) {
	let tagged = false;
	return chain.flatMap((entry) => {
		const text = chain.length === 1 && entry.programmaticInjectionLedgerReceiptLink ? entry.text : entry.text.trim();
		if (!text) return [];
		// 远端、程序通知与会话回报已有独立声明，不重复标记，但必须为后续真人输入结束它的作者范围。
		const embedded =
			entry.provenance?.evidence === "forwarded" ||
			(entry.provenance?.author === "programmatic" && hasProgramNotificationHeader(text)) ||
			(entry.provenance?.author === "agent" &&
				text.startsWith("来自会话 ") &&
				text.includes("的 Agent 回报（程序化消息，不代表真人批准）："));
		const prefix =
			entry.contextPrefix ??
			(tagged && !embedded ? (entry.provenance?.author === "human" ? "[Human]\n" : "[Unknown]\n") : "");
		if (prefix || embedded) tagged = true;
		return [{ entry, prefix, text }];
	});
}

export function buildMergedQueuedTaskPromptDeliveryText(chain: readonly QueuedTaskPromptDeliveryEntry[]): string {
	return queuedDeliveryTextParts(chain)
		.map(({ prefix, text }) => prefix + text)
		.join("\n\n");
}

// 推流投影用的截断预览。正文是易膨胀数据，不上热广播链路（理由同 board.json 的裁定）。
//
// 截断后补省略号而不是硬切：UI 上「刚好停在 200 字」与「后面还有 8000 字」必须一眼可分，
// 否则用户会以为自己排的就是这么短一条。真实长度另由 textLength 如实上报。
export function buildQueuedTaskPromptDeliveryTextPreview(text: string): string {
	const normalized = text.trim();
	if (normalized.length <= QUEUED_TASK_PROMPT_DELIVERY_TEXT_PREVIEW_MAX_LENGTH) {
		return normalized;
	}
	return `${normalized.slice(0, QUEUED_TASK_PROMPT_DELIVERY_TEXT_PREVIEW_MAX_LENGTH)}…`;
}
