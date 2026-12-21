import { mock } from "node:test";
import { parentPort, workerData } from "node:worker_threads";

// 测试进程的 vi.useFakeTimers 无法跨线程。保留真实 SQLite 和业务消息，只在专用线程预加载此时钟。
mock.timers.enable({ apis: ["setTimeout"] });
workerData.clock.on("message", (elapsedMs) => {
	mock.timers.tick(elapsedMs);
	parentPort.postMessage({ elapsedMs });
});
