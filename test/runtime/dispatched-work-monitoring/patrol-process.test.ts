import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { runPatrolProcess } from "../../../src/dispatched-work-monitoring/patrol-process";
import { createTempDir } from "../../utilities/temp-dir";
import { HOUR, MINUTE, NOW } from "./monitoring-test-fixtures";

const spawn = vi.hoisted(() =>
	vi.fn<
		(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; detached: boolean }) => void
	>(),
);
vi.mock("node:child_process", async (original) => ({ ...(await original<object>()), spawn }));

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	spawn.mockReset();
});

async function launch(agent: "codex" | "antigravity", prompt = "巡查内容") {
	const controller = new AbortController();
	const child = Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		pid: 987654,
		unref: vi.fn(),
	});
	const kill = vi.spyOn(process, "kill").mockReturnValue(true);
	const ready = once(child.stdin, "finish");
	spawn.mockImplementationOnce(() => child);
	const pending = runPatrolProcess({ agent, timeoutMs: 1000 }, prompt, controller.signal);
	await ready;
	const [command, args, options] = spawn.mock.calls[0];
	const input = child.stdin.read().toString("utf8");
	return { command, args, options, input, controller, child, kill, pending };
}

describe("一次性巡查进程", () => {
	it.each(["timeout", "abort"])("进程组外的后代一直占用输出管道，%s 不依赖 close", async (operation) => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { controller, child, kill, pending, options } = await launch("codex");
		expect(options.detached).toBe(true);
		if (operation === "abort") controller.abort();
		else vi.advanceTimersByTime(1000);
		await expect(pending).resolves.toEqual({ status: operation === "abort" ? "failed" : "timeout", raw: "" });
		expect(kill).toHaveBeenCalledWith(-child.pid, "SIGKILL");
		expect(child.stdout.destroyed).toBe(true);
		expect(child.unref).toHaveBeenCalledOnce();
		expect(existsSync(options.cwd)).toBe(false);
		child.emit("close", 0);
		expect(kill).toHaveBeenCalledOnce();
	});

	it("Codex 默认模型只接收标准输入，不继承看板身份，输出超过 64 KiB 即终止", async () => {
		vi.stubEnv("KANBAN_TASK_ID", "test-task");
		vi.stubEnv("http_proxy", "http://localhost:1");
		const { command, args, options, input, child, pending, kill } = await launch("codex");
		expect(command).toBe("codex");
		expect(input).toBe("巡查内容");
		expect(args).toEqual(
			expect.arrayContaining(["--ephemeral", "--ignore-user-config", "read-only", "shell_tool", "-"]),
		);
		expect(args).not.toContain("--model");
		expect(args).not.toContain(input);
		expect(options.env.KANBAN_TASK_ID).toBeUndefined();
		expect(options.env.http_proxy).toBe("http://localhost:1");
		child.stdout.write(Buffer.alloc(64 * 1024));
		expect(kill).not.toHaveBeenCalled();
		child.stdout.write("文");
		await expect(pending).resolves.toEqual({ status: "overflow", raw: "" });
		expect(kill).toHaveBeenCalledWith(-child.pid, "SIGKILL");
	});

	it("agy 用一行标准输入发送多行材料，只返回最终回答", async () => {
		const prompt = "第一行\n第二行";
		const { command, args, input, child, pending } = await launch("antigravity", prompt);
		expect(command).toBe("agy");
		expect(args).toEqual(expect.arrayContaining(["--sandbox", "--no-server", "--input-format", "--output-format"]));
		expect(args).not.toContain(prompt);
		expect(input.trim().split("\n")).toHaveLength(1);
		expect(JSON.parse(input)).toEqual({ event: "user", message: { role: "user", content: prompt } });
		child.stdout.write('{"event":"step_update","data":"额度"}\n');
		child.stdout.write('{"event":"result","result":{"status":"SUCCESS","response":"原始回答"}}\n');
		child.emit("close", 0);
		await expect(pending).resolves.toEqual({ status: "ok", raw: "原始回答" });
	});

	it.each([
		["unsafe", "用量"],
		["overflow", "文".repeat(22_000)],
	])("agy 最终回答不符合要求时丢弃原件（%s）", async (status, response) => {
		const { child, pending } = await launch("antigravity");
		child.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response } }));
		child.emit("close", 0);
		await expect(pending).resolves.toEqual({ status, raw: "" });
	});
});

interface Check {
	checkedAt: number;
	alertedAt: number | null;
	graceUntil: number;
	alert: boolean;
}
const { inspectHeartbeat, readOfficialHeartbeat } = createRequire(import.meta.url)(
	"../../../scripts/dispatched-work-watchdog.mjs",
) as {
	inspectHeartbeat(beat: unknown, previous: Partial<Check> | null, now: number): Check;
	readOfficialHeartbeat(home: string): unknown;
};

describe("正式实例外部心跳检查", () => {
	const stale = { formatVersion: 1, lastTickAt: NOW - HOUR };
	const prior = { checkedAt: NOW - MINUTE, graceUntil: NOW - MINUTE };
	it("宽限状态损坏时重建，缺失心跳持续五分钟才报警，每小时最多一次", () => {
		let check = inspectHeartbeat(null, { checkedAt: NOW }, NOW);
		expect(check.alert).toBe(false);
		expect(check.graceUntil).toBe(NOW + 5 * MINUTE);
		for (let n = 1; n <= 65; n++) {
			check = inspectHeartbeat(null, check, NOW + n * MINUTE);
			expect(check.alert).toBe(n === 5 || n === 65);
		}
	});

	it("休眠、正常停机和轻微时钟回拨保留宽限，远未来心跳无效，恢复后清除限频", () => {
		expect(inspectHeartbeat(stale, prior, NOW + HOUR).graceUntil).toBe(NOW + HOUR + 5 * MINUTE);
		expect(inspectHeartbeat({ ...stale, gracefullyStoppedAt: NOW - 9 * MINUTE }, prior, NOW).alert).toBe(false);
		expect(inspectHeartbeat({ ...stale, gracefullyStoppedAt: NOW - 10 * MINUTE }, prior, NOW).alert).toBe(true);
		expect(inspectHeartbeat({ ...stale, lastTickAt: NOW + HOUR }, prior, NOW).alert).toBe(true);
		const recent = inspectHeartbeat({ ...stale, lastTickAt: NOW + 1 }, { ...prior, alertedAt: NOW - MINUTE }, NOW);
		expect(recent.alert).toBe(false);
		expect(recent.alertedAt).toBeNull();
	});

	it("允许 .cline 整体迁移，拒绝从正式心跳软链跳转至隔离副本", () => {
		const tmp = createTempDir();
		onTestFinished(tmp.cleanup);
		const dir = join(tmp.path, "state", "kanban", "dispatched-work-monitoring");
		mkdirSync(dir, { recursive: true });
		symlinkSync(join(tmp.path, "state"), join(tmp.path, ".cline"));
		const path = join(dir, "heartbeat.json");
		writeFileSync(path, JSON.stringify(stale));
		expect(readOfficialHeartbeat(tmp.path)).toEqual(stale);
		unlinkSync(path);
		const isolated = join(tmp.path, "isolated.json");
		writeFileSync(isolated, JSON.stringify(stale));
		symlinkSync(isolated, path);
		expect(readOfficialHeartbeat(tmp.path)).toBeNull();
	});
});
