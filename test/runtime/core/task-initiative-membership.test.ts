import { describe, expect, it } from "vitest";
import type { RuntimeBoardCard, RuntimeBoardData } from "../../../src/core/api-contract";
import {
	preservePersistedTaskInitiativeMembershipAgainstIncomingBoardSnapshot,
	setTaskInitiativeMembership,
} from "../../../src/core/task-initiative-membership";

const initiativeId = "11111111-1111-4111-8111-111111111111";

function card(overrides: Partial<RuntimeBoardCard> = {}): RuntimeBoardCard {
	return {
		id: "task-a",
		title: "Task",
		prompt: "Prompt",
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 10,
		updatedAt: 20,
		...overrides,
	};
}

function board(cards: RuntimeBoardCard[]): RuntimeBoardData {
	return { columns: [{ id: "review", title: "Review", cards }] };
}

describe("task initiative membership", () => {
	it("分配与清除为单父归属，幂等且不推进内容时间", () => {
		const original = board([card()]);
		const assigned = setTaskInitiativeMembership(original, "task-a", initiativeId);
		expect(assigned.updated).toBe(true);
		expect(assigned.board.columns[0]?.cards[0]).toMatchObject({ taskInitiativeId: initiativeId, updatedAt: 20 });
		expect(setTaskInitiativeMembership(assigned.board, "task-a", initiativeId).board).toBe(assigned.board);
		const cleared = setTaskInitiativeMembership(assigned.board, "task-a", null);
		expect(cleared.board.columns[0]?.cards[0]).not.toHaveProperty("taskInitiativeId");
	});

	it("旧整板快照只覆盖同 incarnation 的归属，不影响同号新卡", () => {
		const persisted = board([card({ taskInitiativeId: initiativeId })]);
		const staleIncoming = board([card()]);
		expect(
			preservePersistedTaskInitiativeMembershipAgainstIncomingBoardSnapshot(persisted, staleIncoming).columns[0]
				?.cards[0]?.taskInitiativeId,
		).toBe(initiativeId);
		const newIncarnation = board([card({ createdAt: 11 })]);
		expect(
			preservePersistedTaskInitiativeMembershipAgainstIncomingBoardSnapshot(persisted, newIncarnation).columns[0]
				?.cards[0],
		).not.toHaveProperty("taskInitiativeId");
	});
});
