import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import type { MacOSLoginSession } from "../wire-protocol/agent-session-pty-host-wire-protocol-messages";

// 在被诊断的进程内调用。不要从 SSH 环境变量、父进程或另一端的诊断推断 launchd 会话。
// 只检查登录钥匙串的设置，不查询条目。命令原文、输出和异常都不能进入诊断或日志。
function probe(binary: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		execFile(
			binary,
			args,
			{ env: { LC_ALL: "C" }, encoding: "utf8", timeout: 500, killSignal: "SIGKILL", maxBuffer: 4096 },
			(error, stdout, stderr) => resolve({ ok: !error, stdout, stderr }),
		).stdin?.end();
	});
}

async function inspectLoginSession(): Promise<MacOSLoginSession> {
	const [manager, settings] = await Promise.all([
		probe("/bin/launchctl", ["managername"]).catch(() => null),
		probe("/usr/bin/security", ["show-keychain-info", join(homedir(), "Library/Keychains/login.keychain-db")]).catch(
			() => null,
		),
	]);
	const name = manager?.ok ? manager.stdout.trim() : "";
	return {
		manager: name === "Aqua" || name === "Background" ? name : name ? "other" : "unknown",
		loginKeychain: settings?.ok
			? "settings_readable"
			: /User interaction is not allowed|errSecInteractionNotAllowed|-25308\b/iu.test(settings?.stderr ?? "")
				? "interaction_not_allowed"
				: "unknown",
	};
}

// 诊断快照、只读 socket 和启动检查会密集重入，同一进程合并探测，避免每次查询派生进程。
let cached: { until: number; result: Promise<MacOSLoginSession> } | undefined;
let lastObservation: MacOSLoginSession | undefined;
export async function readMacOSLoginSession(): Promise<MacOSLoginSession | undefined> {
	if (process.platform !== "darwin") return undefined;
	if (!cached || performance.now() >= cached.until) {
		const result = inspectLoginSession().catch(
			(): MacOSLoginSession => ({ manager: "unknown", loginKeychain: "unknown" }),
		);
		const entry = { until: performance.now() + 30_000, result };
		cached = entry;
		void result.then((session) => {
			if (cached !== entry) return;
			lastObservation = session;
			if (session.manager === "unknown" || session.loginKeychain !== "settings_readable")
				entry.until = performance.now() + 2000;
		});
	}
	return cached.result;
}

// 宿主已在监听前完成初查，后续由派生前的只读状态查询刷新。控制帧仍须同步按序处理。
export function assertHostedPtyLoginSession(): void {
	assertMacOSGraphicalSession(lastObservation, "派生新 PTY");
}

export function assertMacOSGraphicalSession(session: MacOSLoginSession | undefined, action = "启动或部署"): void {
	if (!session || (session.manager === "Aqua" && session.loginKeychain !== "interaction_not_allowed")) return;
	const reason =
		session.manager === "Background"
			? "处于 Background 后台会话"
			: session.manager !== "Aqua"
				? "未确认处于 Aqua 图形会话"
				: "登录钥匙串不允许交互";
	throw new Error(
		`macOS ${reason}，拒绝${action}。请在已登录的图形桌面终端或 gui 域 LaunchAgent 中启动，避免复用 SSH 创建的 tmux 服务。已有 PTY 宿主需单独核对并等待会话自然结束。`,
	);
}
