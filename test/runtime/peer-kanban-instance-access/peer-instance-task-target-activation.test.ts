import { afterEach, describe, expect, it } from "vitest";
import {
	activatePeerInstanceTaskTargetFromCommandOptions,
	expectedTaskIncarnationFieldForActivePeerInstanceTaskTarget,
	getActivePeerInstanceTaskTarget,
	resetActivePeerInstanceTaskTargetForTest,
} from "../../../src/commands/peer-instance-task-target";
import {
	describeTaskCliCommandForSameTarget,
	resolveClosureSuccessorWorkspaceIdForTarget,
} from "../../../src/commands/task";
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
	it("只有列表确实缺少目标才记未配对，列表故障和重名直接报错", async () => {
		const missing: string[] = [];
		const call = (listPairedPeers: () => Promise<PairedPeerKanbanInstanceSummary[]>) =>
			activatePeerInstanceTaskTargetFromCommandOptions({
				options: { instance: "ws-b", project: "p" },
				taskSubcommandPath: "message",
				listPairedPeers,
				onUnpairedMessage: ({ instance }) => missing.push(instance),
			});
		await expect(
			call(async () => {
				throw new Error("unavailable");
			}),
		).rejects.toThrow("unavailable");
		await expect(call(async () => [...peers, ...peers])).rejects.toThrow("改用实例 ID");
		expect(missing).toEqual([]);
		await call(async () => []);
		expect(missing).toEqual(["ws-b"]);
	});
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
		await expect(activate("trash", { instance: "ws-b", project: "p", expectTaskIncarnation: "" })).rejects.toThrow(
			"创建时间",
		);
		await expect(activate("trash", { instance: "ws-b", project: "p", expectTaskIncarnation: "   " })).rejects.toThrow(
			"创建时间",
		);
		await expect(activate("message", { expectTaskIncarnation: "" })).rejects.toThrow("只与 --instance 一起使用");
		await expect(activate("message", { expectTaskIncarnation: "1764201600000" })).rejects.toThrow(
			"只与 --instance 一起使用",
		);
		// 不带 --instance 时什么都不做，本机命令行为不变。
		await activate("message", {});
		expect(getActivePeerInstanceTaskTarget()).toBeNull();
		expect(expectedTaskIncarnationFieldForActivePeerInstanceTaskTarget()).toEqual({});
	});

	it("delete 接受 --instance 与 --expect-task-incarnation", async () => {
		await activate("delete", { instance: "ws-b", project: "p", expectTaskIncarnation: "1764201600000" });
		expect(getActivePeerInstanceTaskTarget()?.qualifiedWorkspaceId).toBe("bbbbbbbbbbbb~p");
		expect(expectedTaskIncarnationFieldForActivePeerInstanceTaskTarget()).toEqual({
			expectedTaskIncarnationCreatedAtEpochMs: 1764201600000,
		});
	});

	it("trash（含 done / close 别名）接受 --instance 与 --expect-task-incarnation，并校验承接项目归属", async () => {
		await activate("trash", { instance: "ws-b", project: "p", expectTaskIncarnation: "1764201600000" });
		const target = getActivePeerInstanceTaskTarget();
		expect(target?.qualifiedWorkspaceId).toBe("bbbbbbbbbbbb~p");
		expect(expectedTaskIncarnationFieldForActivePeerInstanceTaskTarget()).toEqual({
			expectedTaskIncarnationCreatedAtEpochMs: 1764201600000,
		});
		expect(resolveClosureSuccessorWorkspaceIdForTarget(undefined, "bbbbbbbbbbbb~p", target)).toBe("bbbbbbbbbbbb~p");
		expect(resolveClosureSuccessorWorkspaceIdForTarget("other-proj", "bbbbbbbbbbbb~p", target)).toBe(
			"bbbbbbbbbbbb~other-proj",
		);
		expect(resolveClosureSuccessorWorkspaceIdForTarget("bbbbbbbbbbbb~other-proj", "bbbbbbbbbbbb~p", target)).toBe(
			"bbbbbbbbbbbb~other-proj",
		);
		expect(() =>
			resolveClosureSuccessorWorkspaceIdForTarget("cccccccccccc~other-proj", "bbbbbbbbbbbb~p", target),
		).toThrow("同一个所属实例");
		expect(() => resolveClosureSuccessorWorkspaceIdForTarget("bbbbbbbbbbbb~p", "local-proj", null)).toThrow(
			"不能指向其他设备上的项目",
		);
	});

	it("不支持 --instance 的子命令被拒绝", async () => {
		await expect(activate("message-cancel", { instance: "ws-b", project: "p" })).rejects.toThrow(
			"暂不支持 --instance",
		);
	});
});

describe("跨实例目标下 start / resume 的 next_action（731ea）", () => {
	it("resume 接受 --instance 与 --expect-task-incarnation；同目标命令带上所属实例、项目与代次", async () => {
		await activate("resume", { instance: "ws-b", project: "p", expectTaskIncarnation: "1764201600000" });
		expect(describeTaskCliCommandForSameTarget("resume", "abc12", undefined)).toBe(
			'kanban task --instance bbbbbbbbbbbb --project "p" --expect-task-incarnation 1764201600000 resume --task-id abc12',
		);
		resetActivePeerInstanceTaskTargetForTest();
		expect(describeTaskCliCommandForSameTarget("start", "abc12", "/isolated/repo")).toBe(
			'kanban task start --task-id abc12 --project-path "/isolated/repo"',
		);
	});
});
