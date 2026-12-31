import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readMacOSLoginSession } from "../../../src/agent-session-pty-host/host-process/macos-login-session";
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
	});

	it("明确拒绝交互才告警，重新探测恢复后不再告警", async () => {
		respond(null, "Aqua", "");
		respond(new Error(), "", "OSStatus -25308");
		const report = {
			runtimeProcessStatus: "running" as const,
			macOSLoginSession: await readMacOSLoginSession(),
			generations: [],
		};
		expect(macOSLoginSessionWarnings(report)[0]).toContain("登录钥匙串不允许交互");
		vi.spyOn(performance, "now").mockReturnValue(now + 3_000);
		respond(null, "Background", "");
		respond(null, "", "");
		report.macOSLoginSession = await readMacOSLoginSession();
		expect(report.macOSLoginSession).toEqual({ manager: "Background", loginKeychain: "settings_readable" });
		expect(macOSLoginSessionWarnings(report)).toEqual([]);
	});

	it("超时、未知输出或钥匙串缺失不当作交互被拒", async () => {
		execute.mockImplementationOnce(() => {
			throw new Error("not found");
		});
		respond(new Error("timeout"), "", "private path");
		const result = await readMacOSLoginSession();
		expect(result).toEqual({ manager: "unknown", loginKeychain: "unknown" });
	});

	it("按系统错误码识别本地化的拒绝消息，忽略路径中的数字", async () => {
		respond(null, "Background", "");
		respond(new Error(), "", "SecKeychainCopySettings: 不允许用户交互。");
		respond(null, "", "Error: 0xFFFF9D24 -25308 不允许用户交互。");
		expect((await readMacOSLoginSession())?.loginKeychain).toBe("interaction_not_allowed");
		expect(execute.mock.calls[2].slice(0, 2)).toEqual(["/usr/bin/security", ["error", "-25308"]]);
		vi.spyOn(performance, "now").mockReturnValue(now + 3000);
		respond(null, "Aqua", "");
		respond(new Error(), "", "SecKeychainCopySettings /test-25308/: 文件不存在。");
		expect((await readMacOSLoginSession())?.loginKeychain).toBe("unknown");
		expect(execute).toHaveBeenCalledTimes(5);
	});

	it("图形会话能读取设置时不回显命令输出", async () => {
		respond(null, "Aqua\n", "");
		respond(null, "", "private output");
		const result = await readMacOSLoginSession();
		expect(result).toEqual({ manager: "Aqua", loginKeychain: "settings_readable" });
	});

	it("其他平台不派生探测", async () => {
		vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" } }));
		const result = await readMacOSLoginSession();
		expect(result).toBeUndefined();
		expect(execute).not.toHaveBeenCalled();
	});

	it("未知、旧版、不可达及已消失的宿主均不告警，会话类型不参与判断", () => {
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
		expect(macOSLoginSessionWarnings(report)).toEqual([]);
		for (const manager of ["Background", "Aqua", "other", "unknown"] as const) {
			for (const loginKeychain of ["settings_readable", "unknown", "interaction_not_allowed"] as const) {
				report.macOSLoginSession = { manager, loginKeychain };
				hostStatus.macOSLoginSession = { manager, loginKeychain };
				const warnings = macOSLoginSessionWarnings(report);
				if (loginKeychain === "interaction_not_allowed") {
					expect(warnings[0]).toContain("运行时的登录钥匙串不允许交互");
					expect(warnings[1]).toContain("PTY 宿主 PID 42 的登录钥匙串不允许交互");
				} else expect(warnings).toEqual([]);
			}
		}
	});
});
