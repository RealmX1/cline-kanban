import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as loginSession from "../../../src/agent-session-pty-host/host-process/macos-login-session";
import {
	createAgentSessionPtyHostDiagnosticsReport,
	persistAgentSessionPtyHostDiagnostics,
	queryAgentSessionPtyHostDiagnosticsWithoutRuntime,
	queryCurrentRuntimeAgentSessionPtyHostDiagnostics,
} from "../../../src/agent-session-pty-host/runtime-client/agent-session-pty-host-runtime-diagnostics";
import { startAgentSessionPtyHostRuntimeFacadeWhenEnabled } from "../../../src/agent-session-pty-host/runtime-client/agent-session-pty-host-runtime-startup";
import * as generationDiscovery from "../../../src/agent-session-pty-host/runtime-client/agent-session-pty-host-socket-path-for-runtime-identity";
import * as readOnlyHostQueries from "../../../src/agent-session-pty-host/runtime-client/hosted-session-cli-client-requests-to-agent-session-pty-host";
import { createTempDir } from "../../utilities/temp-dir";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

describe.skipIf(process.platform === "win32")("不支持的启动方式保留既有 hosted 会话", () => {
	it.each(["settings_readable", "interaction_not_allowed", "unknown"] as const)(
		"Background 下的运行时照常启动，钥匙串状态 %s 仅明确拒绝时告警",
		async (loginKeychain) => {
			const directory = createTempDir("kanban-background-startup-");
			try {
				vi.stubEnv("HOME", directory.path);
				const observed = { manager: "Background" as const, loginKeychain };
				vi.spyOn(loginSession, "readMacOSLoginSession").mockResolvedValue(observed);
				vi.spyOn(generationDiscovery, "listAgentSessionPtyHostGenerationSocketPaths").mockReturnValue([]);
				const warn = vi.fn();
				await expect(
					startAgentSessionPtyHostRuntimeFacadeWhenEnabled({ runtimePortWasAutoSelected: true, warn }),
				).resolves.toBeNull();
				const report = await queryCurrentRuntimeAgentSessionPtyHostDiagnostics();
				expect(report.runtimeProcessStatus).toBe("running");
				expect(report.macOSLoginSession).toEqual(observed);
				const warnings = warn.mock.calls.flat().filter((message) => message.includes("钥匙串"));
				if (loginKeychain === "interaction_not_allowed") expect(warnings[0]).toContain("登录钥匙串不允许交互");
				else expect(warnings).toEqual([]);
			} finally {
				directory.cleanup();
			}
		},
	);

	it("离线诊断不把旧快照或 CLI 所在的图形会话当作运行时状态", async () => {
		const directory = createTempDir("kanban-offline-login-session-");
		try {
			vi.stubEnv("HOME", directory.path);
			const runtimeIdentity = { runtimeHomeDirectoryPath: directory.path, runtimePort: 34567 };
			await persistAgentSessionPtyHostDiagnostics({
				...createAgentSessionPtyHostDiagnosticsReport({ runtimeIdentity, startupDecision: null }),
				macOSLoginSession: { manager: "Aqua", loginKeychain: "settings_readable" },
			});
			const report = await queryAgentSessionPtyHostDiagnosticsWithoutRuntime(runtimeIdentity);
			expect(report.macOSLoginSession).toBeUndefined();
			expect(report.configurationReadError).toBeNull();
		} finally {
			directory.cleanup();
		}
	});

	it("Electron 不接管存量，但也不能静默当作不存在；原会话自然退出后可继续启动", async () => {
		const directory = createTempDir("kanban-unsupported-hosted-startup-");
		try {
			vi.stubEnv("HOME", directory.path);
			vi.stubEnv("KANBAN_DESKTOP", "1");
			const runtimeHome = join(directory.path, ".cline", "kanban");
			await mkdir(runtimeHome, { recursive: true });
			await writeFile(join(runtimeHome, "config.json"), JSON.stringify({ selectedAgentId: "codex" }));
			vi.spyOn(generationDiscovery, "listAgentSessionPtyHostGenerationSocketPaths").mockReturnValue([
				"/isolated-host.sock",
			]);
			const query = vi.spyOn(readOnlyHostQueries, "queryAgentSessionPtyHostReadOnlyStatus").mockResolvedValue({
				hostProcessId: 123,
				hostStartedAtEpochMs: 100,
				hostProcessInstanceId: "isolated-host-instance",
				hostBuildIdentity: "isolated-host-build",
				hostLifecycleState: "serving",
				controllerProcessId: null,
				hostedSessions: [
					{
						hostedSessionKey: "original-key",
						workspaceId: "isolated-workspace",
						conversationSessionId: "original-session",
						hostedSessionKind: "task_agent_session",
						processId: 124,
						processStartedAtEpochMs: 101,
						exited: false,
						adoptionRecordPresent: true,
						outputEndByteOffset: 1,
					},
				],
			});
			await expect(
				startAgentSessionPtyHostRuntimeFacadeWhenEnabled({ runtimePortWasAutoSelected: false, warn: () => {} }),
			).rejects.toThrow("等待原会话自然结束");
			query.mockResolvedValue({
				kind: "agent_session_pty_host_unreachable",
				failureMessage: "原 host 已退出",
				noHostIsListening: true,
			});
			await expect(
				startAgentSessionPtyHostRuntimeFacadeWhenEnabled({ runtimePortWasAutoSelected: false, warn: () => {} }),
			).resolves.toBeNull();
		} finally {
			directory.cleanup();
		}
	});
});
