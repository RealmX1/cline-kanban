import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	assertHostedPtyLoginSession,
	assertMacOSGraphicalSession,
	readMacOSLoginSession,
} from "../../../src/agent-session-pty-host/host-process/macos-login-session";
import {
	type AgentSessionPtyHostDiagnostics,
	agentSessionPtyHostReadOnlyHostStatusSchema,
	macOSLoginSessionWarnings,
} from "../../../src/core/agent-session-pty-host-diagnostics-contract";

const execute = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: execute }));
let now = 0;
beforeEach(() => {
	vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
	now += 60_000;
	vi.spyOn(performance, "now").mockReturnValue(now);
	execute.mockReset();
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

function respond(error: Error | null, stdout: string, stderr: string) {
	execute.mockImplementationOnce((_file, _args, _options, callback) => {
		callback(error, stdout, stderr);
		return {};
	});
}

describe("macOS 登录会话只读诊断", () => {
	it("不依赖 SSH 变量，合并并发查询，仅保留明确拒绝交互和 Background 两个枚举", async () => {
		respond(null, "Background\n", "");
		respond(new Error("private error"), "", "SecKeychainCopySettings private path: User interaction is not allowed.");
		const [status, same] = await Promise.all([readMacOSLoginSession(), readMacOSLoginSession()]);
		expect(status).toEqual({ manager: "Background", loginKeychain: "interaction_not_allowed" });
		expect(same).toBe(status);
		expect(execute).toHaveBeenCalledTimes(2);
		expect(execute.mock.calls[0].slice(0, 2)).toEqual(["/bin/launchctl", ["managername"]]);
		expect(execute.mock.calls[1].slice(0, 2)).toEqual([
			"/usr/bin/security",
			["show-keychain-info", expect.stringMatching(/\/Library\/Keychains\/login\.keychain-db$/u)],
		]);
		expect(execute.mock.calls[1][2]).toMatchObject({ timeout: 500, env: { LC_ALL: "C" } });
		expect(() => assertMacOSGraphicalSession(status)).toThrow(/Background.*图形桌面.*tmux/u);
	});

	it("Aqua 不能抵消交互被拒，读取设置成功也不能抵消后台会话", async () => {
		respond(null, "Aqua", "");
		respond(new Error(), "", "OSStatus -25308");
		expect(() => assertMacOSGraphicalSession({ manager: "Background", loginKeychain: "settings_readable" })).toThrow(
			"Background",
		);
		const result = await readMacOSLoginSession();
		expect(() => assertMacOSGraphicalSession(result)).toThrow("钥匙串不允许交互");
		expect(assertHostedPtyLoginSession).toThrow("派生新 PTY");
		vi.spyOn(performance, "now").mockReturnValue(now + 3_000);
		respond(null, "Aqua", "");
		respond(null, "", "");
		await readMacOSLoginSession();
		expect(assertHostedPtyLoginSession).not.toThrow();
	});

	it("超时、未知输出或钥匙串缺失不当作交互被拒，无法确认图形会话时阻止新启动", async () => {
		execute.mockImplementationOnce(() => {
			throw new Error("not found");
		});
		respond(new Error("timeout"), "", "private path");
		const result = await readMacOSLoginSession();
		expect(result).toEqual({ manager: "unknown", loginKeychain: "unknown" });
		expect(() => assertMacOSGraphicalSession(result)).toThrow("未确认");
		expect(() => assertMacOSGraphicalSession({ manager: "Aqua", loginKeychain: "unknown" })).not.toThrow();
	});

	it("图形会话能读取设置时放行，不回显命令输出", async () => {
		respond(null, "Aqua\n", "");
		respond(null, "", "private output");
		const result = await readMacOSLoginSession();
		expect(result).toEqual({ manager: "Aqua", loginKeychain: "settings_readable" });
		expect(() => assertMacOSGraphicalSession(result)).not.toThrow();
	});

	it("其他平台不派生探测", async () => {
		vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" } }));
		const result = await readMacOSLoginSession();
		expect(result).toBeUndefined();
		expect(() => assertMacOSGraphicalSession(result)).not.toThrow();
		expect(execute).not.toHaveBeenCalled();
	});

	it("旧宿主和不可达宿主不能沿用运行时的正常状态，已消失的 socket 不告警", () => {
		const hostStatus = agentSessionPtyHostReadOnlyHostStatusSchema.parse({
			hostProcessId: 42,
			hostStartedAtEpochMs: 1,
			hostProcessInstanceId: null,
			hostBuildIdentity: "legacy",
			hostLifecycleState: "retiring_when_drained",
			controllerProcessId: null,
			hostedSessions: [],
		});
		const report = {
			runtimeProcessStatus: "running",
			macOSLoginSession: { manager: "Aqua", loginKeychain: "settings_readable" },
			generations: [
				{ readiness: "ready", hostStatus },
				{ readiness: "unknown", hostStatus: null },
				{ readiness: "not_listening", hostStatus: null },
			],
		} as AgentSessionPtyHostDiagnostics;
		const warnings = macOSLoginSessionWarnings(report);
		expect(warnings).toHaveLength(3);
		expect(warnings[0]).toMatch(/PID 42.*未知/u);
		expect(warnings[1]).toContain("未响应");
		expect(macOSLoginSessionWarnings({ ...report, generations: [] })).toEqual([]);
		expect(
			macOSLoginSessionWarnings({
				...report,
				runtimeProcessStatus: "unknown",
				macOSLoginSession: undefined,
				generations: [],
			})[0],
		).toContain("未知");
	});
});
