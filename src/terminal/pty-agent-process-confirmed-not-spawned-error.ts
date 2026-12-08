export class PtyAgentProcessConfirmedNotSpawnedError extends Error {}

// 调用方 `beforeAgentProcessLaunch` 启动前门禁主动拦截且 100% 确认未 spawn 子进程。
// 与真实 OS/PTY/ACP spawn 失败分开处理，避免套用 `Failed to launch "<bin>":` 或将从未起过的会话标成 failed/error。
export class PreLaunchGateRejectedError extends PtyAgentProcessConfirmedNotSpawnedError {
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "PreLaunchGateRejectedError";
	}
}
