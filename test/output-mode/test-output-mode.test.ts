import { describe, expect, it } from "vitest";
import { resolveTestOutputMode } from "./test-output-mode.js";

const kanbanTaskContext = {
	KANBAN_TASK_ID: "task",
	KANBAN_TASK_CONVERSATION_SESSION_ID: "conversation",
	KANBAN_PROJECT_PATH: "/project",
};

describe("resolveTestOutputMode", () => {
	it("keeps the tool default for CI or a shell without a complete Kanban task context", () => {
		expect(resolveTestOutputMode({ CI: "1", KANBAN_TEST_OUTPUT: "other" })).toBeUndefined();
		expect(resolveTestOutputMode({ ...kanbanTaskContext, KANBAN_TASK_CONVERSATION_SESSION_ID: " " })).toBeUndefined();
	});

	it("uses compact output for a Kanban task conversation", () => {
		expect(resolveTestOutputMode(kanbanTaskContext)).toBe("compact");
	});

	it("honors explicit modes inside or outside a task conversation", () => {
		expect(resolveTestOutputMode({ KANBAN_TEST_OUTPUT: "compact" })).toBe("compact");
		expect(resolveTestOutputMode({ ...kanbanTaskContext, KANBAN_TEST_OUTPUT: "full" })).toBe("full");
	});
});
