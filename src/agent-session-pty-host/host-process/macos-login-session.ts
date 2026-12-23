import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import type { MacOSLoginSession } from "../wire-protocol/agent-session-pty-host-wire-protocol-messages";

// 在被诊断的进程内调用。不要从 SSH 环境变量、父进程或另一端的诊断推断 launchd 会话。
// 只检查登录钥匙串的设置，不查询条目。命令原文、输出和异常都不能进入诊断或日志。
function probe(
	binary: string,
	args: string[],
	timeout = 500,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		execFile(
			binary,
			args,
			{ env: { LC_ALL: "C" }, encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 4096 },
			(error, stdout, stderr) => resolve({ ok: !error, stdout, stderr }),
		).stdin?.end();
	});
}

let localizedInteractionError: string | undefined;
// Security.framework 的错误可能使用系统语言。向同一工具查询错误码的对应文案，
// 只比对错误消息末尾，不能将路径里的数字或任意失败当成交互拒绝。
async function interactionWasDenied(stderr: string): Promise<boolean> {
	const message = stderr.trim();
	if (!message) return false;
	if (/(?:^|[\s:(])(?:User interaction is not allowed|errSecInteractionNotAllowed|-25308)[.)]?$/iu.test(message))
		return true;
	if (!localizedInteractionError) {
		const lookup = await probe("/usr/bin/security", ["error", "-25308"], 300).catch(() => null);
		if (!lookup?.ok) return false;
		localizedInteractionError = /-25308\s+([^\n]+)$/u.exec(lookup.stdout.trim() || lookup.stderr.trim())?.[1];
	}
	return (
		!!localizedInteractionError &&
		(message === localizedInteractionError || message.endsWith(`: ${localizedInteractionError}`))
	);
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
			: (await interactionWasDenied(settings?.stderr ?? ""))
				? "interaction_not_allowed"
				: "unknown",
	};
}

// 诊断快照、只读 socket 和启动检查会密集重入，同一进程合并探测，避免每次查询派生进程。
let cached: { until: number; result: Promise<MacOSLoginSession> } | undefined;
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
			if (session.loginKeychain !== "settings_readable") entry.until = performance.now() + 2000;
		});
	}
	return cached.result;
}
