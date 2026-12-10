import { describe, expect, it } from "vitest";
import {
	fingerprintBacklogTaskStartReadinessInput,
	fingerprintBacklogTaskUnconditionedDirectStartInput,
} from "../../../src/backlog-task-start-readiness/backlog-task-start-readiness-evidence";
import type { RuntimeBoardCard } from "../../../src/core/api-contract";

function card(overrides: Partial<RuntimeBoardCard> = {}): RuntimeBoardCard {
	return {
		id: "task-a",
		title: "Task",
		prompt: "Prompt",
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

describe("backlog readiness execution metadata", () => {
	it("置顶 revisit 与 Initiative 归属不会改变启动输入指纹", () => {
		const original = card();
		const decorated = card({
			pinnedToTaskPinboardAt: 1,
			taskPinboardPinReason: "watch",
			taskPinboardPinRevisitWithinMs: 259_200_000,
			taskInitiativeId: "11111111-1111-4111-8111-111111111111",
		});
		expect(fingerprintBacklogTaskStartReadinessInput(decorated)).toBe(
			fingerprintBacklogTaskStartReadinessInput(original),
		);
		expect(fingerprintBacklogTaskUnconditionedDirectStartInput(decorated)).toBe(
			fingerprintBacklogTaskUnconditionedDirectStartInput(original),
		);
	});
});
