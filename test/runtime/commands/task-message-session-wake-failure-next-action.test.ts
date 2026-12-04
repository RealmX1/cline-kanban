import { describe, expect, it } from "vitest";

import { describeTaskMessageSessionWakeFailureNextAction } from "../../../src/commands/task";

// 731ea：程序化消息因目标会话不在运行而投递失败时，CLI 必须说明原因与当前产品里走得通的下一步，
// 不能只回 no_active_terminal_session（e3357 / 61b2b 那次编排 agent 就卡在这里）。
describe("describeTaskMessageSessionWakeFailureNextAction", () => {
	it("唤醒成功或会话本来在跑：不给下一步", () => {
		for (const outcome of ["woken", "already_live"] as const)
			expect(
				describeTaskMessageSessionWakeFailureNextAction({
					sessionWake: { outcome },
					taskId: "task-1",
					projectPath: undefined,
					sideSession: null,
				}),
			).toBeUndefined();
		expect(
			describeTaskMessageSessionWakeFailureNextAction({
				sessionWake: undefined,
				taskId: "task-1",
				projectPath: undefined,
				sideSession: null,
			}),
		).toBeUndefined();
	});

	it("主会话没有可证明无害的回收记录：指向同一项目的 task resume，并提醒换新 key 重发", () => {
		const nextAction = describeTaskMessageSessionWakeFailureNextAction({
			sessionWake: { outcome: "ineligible", reason: "no_reclamation_record_for_current_incarnation" },
			taskId: "task-1",
			projectPath: "/isolated/project",
			sideSession: null,
		});
		expect(nextAction).toContain('kanban task resume --task-id task-1 --project-path "/isolated/project"');
		expect(nextAction).toContain("新的 idempotency key");
	});

	it("唤醒失败的侧会话给出可直接执行的侧会话 resume 命令", () => {
		expect(
			describeTaskMessageSessionWakeFailureNextAction({
				sessionWake: { outcome: "failed", error: "spawn exploded" },
				taskId: "task-1",
				projectPath: "/isolated/project",
				sideSession: { sessionId: "side-1", taskIncarnationCreatedAtEpochMs: 1234 },
			}),
		).toContain(
			'kanban task conversation-session resume --task-id task-1 --task-incarnation 1234 --session-id side-1 --project-path "/isolated/project"',
		);
	});

	it.each([
		["explicitly_stopped", "显式 Stop"],
		["awaiting_modal_user_decision", "等待用户作答"],
		["task_execution_prohibited", "不可执行"],
	])("%s 不建议程序化续接", (reason, phrase) => {
		const nextAction = describeTaskMessageSessionWakeFailureNextAction({
			sessionWake: { outcome: "ineligible", reason },
			taskId: "task-1",
			projectPath: undefined,
			sideSession: null,
		});
		expect(nextAction).toContain(phrase);
		expect(nextAction).not.toContain("task resume");
	});
});
