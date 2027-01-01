import { describe, expect, it } from "vitest";
import type { RuntimeBoardData } from "../../../src/core/api-contract";
import { updateTask } from "../../../src/core/task-board-mutations";
import { preserveTaskNameVersionsAgainstIncomingBoardSnapshot } from "../../../src/core/task-name-version";

const board = (): RuntimeBoardData => ({
	columns: [
		{
			id: "backlog",
			title: "待办",
			cards: [
				{
					id: "abcde",
					startInPlanMode: false,
					title: "原名称",
					prompt: "正文",
					baseRef: "main",
					createdAt: 1,
					updatedAt: 1,
					taskNameVersion: 2,
				},
			],
		},
	],
});
describe("任务名称版本保护", () => {
	it("副标题单独修改或清空均阻止旧命名请求回填，未传和未改变时保留", () => {
		const fields = { prompt: "正文", baseRef: "main", title: "原名称" };
		const set = updateTask(board(), "abcde", { ...fields, taskSubtitle: "  发现  " });
		expect(set.task).toMatchObject({ title: "原名称", taskSubtitle: "发现", taskNameVersion: 3 });
		const keep = updateTask(set.board, "abcde", fields);
		expect(keep.task?.taskSubtitle).toBe("发现");
		expect(updateTask(keep.board, "abcde", { ...fields, taskSubtitle: "发现" }).task?.taskNameVersion).toBe(3);
		const clear = updateTask(keep.board, "abcde", { ...fields, taskSubtitle: null });
		expect(clear.task?.taskNameVersion).toBe(4);
		expect(clear.task?.taskSubtitle).toBeUndefined();
		expect(clear.task?.prompt).toBe("正文");
	});
	it("改名后再改回原名仍递增版本，旧页面整板保存不能倒退", () => {
		const original = board();
		const renamed = updateTask(original, "abcde", { prompt: "正文", baseRef: "main", title: "人工名称" }).board;
		const restored = updateTask(renamed, "abcde", { prompt: "正文", baseRef: "main", title: "原名称" }).board;
		expect(restored.columns[0]?.cards[0]?.taskNameVersion).toBe(4);
		const merged = preserveTaskNameVersionsAgainstIncomingBoardSnapshot(restored, original);
		expect(merged.columns[0]?.cards[0]?.taskNameVersion).toBe(4);
	});
	it("旧页面实际改名推进版本，同 ID 新 incarnation 不借用旧版本", () => {
		const original = board();
		const incoming = board();
		const card = incoming.columns[0]?.cards[0];
		if (!card) throw new Error("缺少测试卡片");
		card.title = "新名称";
		card.taskNameVersion = undefined;
		expect(
			preserveTaskNameVersionsAgainstIncomingBoardSnapshot(original, incoming).columns[0]?.cards[0]?.taskNameVersion,
		).toBe(3);
		card.createdAt = 2;
		expect(
			preserveTaskNameVersionsAgainstIncomingBoardSnapshot(original, incoming).columns[0]?.cards[0]?.taskNameVersion,
		).toBeUndefined();
	});
	it("前后 taskNameVersion 均为 undefined 且标题未变时保持缺键，不物化 0", () => {
		const original = board();
		const incoming = board();
		const persistedCard = original.columns[0]?.cards[0];
		const incomingCard = incoming.columns[0]?.cards[0];
		if (!persistedCard || !incomingCard) throw new Error("缺少测试卡片");
		delete persistedCard.taskNameVersion;
		delete incomingCard.taskNameVersion;
		const merged = preserveTaskNameVersionsAgainstIncomingBoardSnapshot(original, incoming);
		const mergedCard = merged.columns[0]?.cards[0];
		expect(mergedCard).toBe(incomingCard);
		expect(mergedCard?.taskNameVersion).toBeUndefined();
		expect(mergedCard ? "taskNameVersion" in mergedCard : true).toBe(false);
	});
});
