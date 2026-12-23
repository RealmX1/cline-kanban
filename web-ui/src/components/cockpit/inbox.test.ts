import type { CockpitList, CockpitRow } from "@runtime-contract";
import { expect, it } from "vitest";
import { mergeInbox } from "./inbox";
import { requestKey } from "./request";

function source(id: string, parity: number, length: number) {
	const rows = Array.from(
		{ length },
		(_, index): CockpitRow => ({
			itemId: String(index),
			occurrenceId: "first",
			revision: "original",
			handlingVersion: "one",
			section: "pending",
			source: "native",
			workspaceId: "books",
			taskId: "cover",
			taskCreatedAt: 1,
			conversationSessionId: "main",
			headline: "选择纸张",
			waitingOn: null,
			deliveryOutcome: "not_applicable",
			askedAt: 2 * index + parity,
			detectedAt: null,
			revisitAt: null,
			href: "?view=cockpit",
		}),
	);
	const page: CockpitList = {
		projects: ["books"],
		sources: [],
		complete: true,
		counts: { pending: length, notice: 0, review: 0, decisions: 0, handled: 0, materials: 0, held: 0, conflicts: 0 },
		section: "pending",
		generation: "one",
		version: "one",
		protocol: 1,
		offset: 0,
		nextOffset: null,
		rows,
	};
	return { id, label: id || "本机", page };
}

it("同名项目与同号事项按所属分开，跨页按提问时间排列", () => {
	const sources = [source("", 1, 51), source("other", 0, 23)];
	const first = mergeInbox(sources, {}, null);
	const second = mergeInbox(sources, { offset: 50 }, null);
	expect(first?.counts.pending).toBe(74);
	expect(first?.nextOffset).toBe(50);
	expect(second?.nextOffset).toBeNull();
	const rows = [...(first?.rows ?? []), ...(second?.rows ?? [])];
	expect(rows.map((r) => r.askedAt)).toEqual([...rows.map((r) => r.askedAt)].sort((a, b) => Number(a) - Number(b)));
	expect(new Set(rows.map(requestKey)).size).toBe(74);
	expect(mergeInbox(sources, { workspaceId: "other~books" }, null)?.counts.pending).toBe(23);
	expect(mergeInbox(sources, { workspaceId: "books" }, null)?.counts.pending).toBe(51);
	expect(mergeInbox(sources, {}, { owner: undefined, itemId: "42" })?.offset).toBe(50);
});

it("对端缺失时保留本机数据与不完整标记", () => {
	const page = mergeInbox([source("", 0, 1), { id: "other", label: "画室", error: "连接中断" }], {}, null);
	expect(page).toMatchObject({
		complete: false,
		counts: { pending: 1 },
		sources: [{ source: "项目目录", status: "unavailable" }],
	});
});
