import { afterEach, describe, expect, it } from "vitest";
import {
	activatePeerInstanceTaskTargetFromCommandOptions,
	expectedTaskIncarnationFieldForActivePeerInstanceTaskTarget,
	getActivePeerInstanceTaskTarget,
	resetActivePeerInstanceTaskTargetForTest,
} from "../../../src/commands/peer-instance-task-target";
import type { PairedPeerKanbanInstanceSummary } from "../../../src/core/peer-kanban-instance-access-contract";

const peers = [
	{ persistentKanbanInstanceId: "bbbbbbbbbbbb", displayName: "ws-b" },
] as unknown as PairedPeerKanbanInstanceSummary[];

afterEach(() => resetActivePeerInstanceTaskTargetForTest());

const activate = (
	taskSubcommandPath: string,
	options: { instance?: string; project?: string; expectTaskIncarnation?: string },
	extra: { subcommandLocalProjectPath?: string; subcommandTaskIdOptionValueSource?: string } = {},
) =>
	activatePeerInstanceTaskTargetFromCommandOptions({
		options,
		taskSubcommandPath,
		listPairedPeers: async () => peers,
		...extra,
	});

describe("kanban task --instance 的目标解析", () => {
	it("--project-path 与 --instance 同给时拒绝，不悄悄忽略其中一个", async () => {
		await expect(
			activate("message", { instance: "ws-b", project: "p" }, { subcommandLocalProjectPath: "/repo" }),
		).rejects.toThrow("--project-path");
		expect(getActivePeerInstanceTaskTarget()).toBeNull();
	});

	it("conversation-session 的 --task-id 取了缺省值（本机当前任务）时拒绝；显式给出时放行", async () => {
		for (const source of ["default", "env"]) {
			await expect(
				activate(
					"conversation-session list",
					{ instance: "ws-b", project: "p" },
					{ subcommandTaskIdOptionValueSource: source },
				),
				source,
			).rejects.toThrow("--task-id");
		}
		await activate(
			"conversation-session list",
			{ instance: "ws-b", project: "p" },
			{ subcommandTaskIdOptionValueSource: "cli" },
		);
		expect(getActivePeerInstanceTaskTarget()?.qualifiedWorkspaceId).toBe("bbbbbbbbbbbb~p");
	});

	it("--expect-task-incarnation：只用于写一张卡的命令，值必须是正整数毫秒时间戳", async () => {
		await activate("update", { instance: "ws-b", project: "p", expectTaskIncarnation: "1764201600000" });
		expect(expectedTaskIncarnationFieldForActivePeerInstanceTaskTarget()).toEqual({
			expectedTaskIncarnationCreatedAtEpochMs: 1764201600000,
		});
		resetActivePeerInstanceTaskTargetForTest();
		await expect(
			activate("list", { instance: "ws-b", project: "p", expectTaskIncarnation: "1764201600000" }),
		).rejects.toThrow("只用于改变一张卡的命令");
		await expect(
			activate("message", { instance: "ws-b", project: "p", expectTaskIncarnation: "abc" }),
		).rejects.toThrow("创建时间");
		await expect(activate("message", { expectTaskIncarnation: "1764201600000" })).rejects.toThrow(
			"只与 --instance 一起使用",
		);
		// 不带 --instance 时什么都不做，本机命令行为不变。
		await activate("message", {});
		expect(getActivePeerInstanceTaskTarget()).toBeNull();
		expect(expectedTaskIncarnationFieldForActivePeerInstanceTaskTarget()).toEqual({});
	});

	it("不支持 --instance 的子命令被拒绝", async () => {
		await expect(activate("message-cancel", { instance: "ws-b", project: "p" })).rejects.toThrow(
			"暂不支持 --instance",
		);
	});
});
