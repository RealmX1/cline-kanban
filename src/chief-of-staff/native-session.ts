import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { CodexAppServerRequestPort } from "./board-port";

export type NativeNotice = (method: string, params: Record<string, unknown>) => void;
type Connect = <T>(
	home: string,
	cwd: string,
	operation: (port: CodexAppServerRequestPort) => Promise<T>,
	onNotification: NativeNotice,
	signal: AbortSignal,
	onClosed?: () => void,
) => Promise<T>;
type Resident = {
	port?: CodexAppServerRequestPort;
	lifetime: AbortController;
	threads: Map<string, NativeNotice>;
	persistent?: Promise<void>;
};
const sessions = new Map<string, Resident>();

/** 连接由模型宿主独占。只有主动停止才撤销登记，断管之后的请求不得另拉一个进程接管。 */
export async function startSession(root: string, onDisconnect: () => void, connect: Connect) {
	const home = resolve(root, "native");
	if (sessions.has(home)) throw new Error("试用模型已经启动");
	const lifetime = new AbortController();
	const session: Resident = { lifetime, threads: new Map() };
	sessions.set(home, session);
	let ready!: () => void;
	const opened = new Promise<void>((resolve) => {
		ready = resolve;
	});
	const stop = () => lifetime.abort();
	const lost = () => {
		if (lifetime.signal.aborted) return;
		stop();
		if (session.port) onDisconnect();
	};
	// 启动期间 IPC 也可能中断，不能等到握手完毕才开始接管清理。
	process.once("disconnect", stop);
	const running = connect(
		home,
		join(root, "workspace"),
		async (port) => {
			lifetime.signal.throwIfAborted();
			session.port = port;
			ready();
			await new Promise<void>((resolve) =>
				lifetime.signal.addEventListener("abort", () => resolve(), { once: true }),
			);
		},
		(method, params) => {
			if (typeof params.threadId === "string") session.threads.get(params.threadId)?.(method, params);
		},
		lifetime.signal,
		lost,
	);
	// 同时覆盖进程启动失败、socket 失联和连接回调异常退出。
	void running.then(lost, lost);
	const close = async () => {
		stop();
		try {
			await running;
		} finally {
			process.removeListener("disconnect", stop);
			if (sessions.get(home) === session) sessions.delete(home);
		}
	};
	try {
		await Promise.race([opened, running]);
		if (!session.port || lifetime.signal.aborted) throw new Error("试用模型连接未建立");
		return close;
	} catch (error) {
		await close().catch(() => {});
		throw error;
	}
}

/** 每个请求只拥有自己的订阅和停止信号，按线程号分发；只在所属线程完成后释放。 */
export async function useSession<T>(
	connect: Connect,
	home: string,
	cwd: string,
	temporary: boolean,
	operation: (port: CodexAppServerRequestPort, claim: (threadId: string) => void) => Promise<T>,
	notice: NativeNotice,
	signal: AbortSignal,
	onClosed?: () => void,
) {
	signal.throwIfAborted();
	const session = sessions.get(resolve(home));
	if (!session) {
		// 独立体验和一次性工具仍使用短连接，探测线程的资料随目录销毁。
		const dir = temporary ? await mkdtemp(join(tmpdir(), "chief-inference-")) : home;
		try {
			return await connect(dir, cwd, (port) => operation(port, () => {}), notice, signal, onClosed);
		} finally {
			if (temporary) await rm(dir, { recursive: true, force: true });
		}
	}
	const { port, threads, lifetime } = session;
	if (!port || lifetime.signal.aborted) throw new Error("试用模型未连接");
	const run = async () => {
		signal.throwIfAborted();
		lifetime.signal.throwIfAborted();
		let claimed: string | undefined;
		if (onClosed) lifetime.signal.addEventListener("abort", onClosed, { once: true });
		try {
			return await operation(port, (id) => {
				if (claimed || threads.has(id)) throw new Error("原生线程已被占用");
				// thread/start 可能迟于取消才返回。先登记订阅供 finally 精确清理，绝不再发 turn/start。
				claimed = id;
				signal.throwIfAborted();
				lifetime.signal.throwIfAborted();
				threads.set(id, notice);
			});
		} finally {
			if (onClosed) lifetime.signal.removeEventListener("abort", onClosed);
			if (claimed) {
				threads.delete(claimed);
				if (!lifetime.signal.aborted)
					await port.request("thread/unsubscribe", { threadId: claimed }).catch(() => {});
			}
		}
	};
	// 持久回读提前返回后，下一次恢复须等旧订阅释放，避免旧请求退订新回合。
	// 不同临时线程互不等待，也不占用持久线程的写入顺序。
	const task = !temporary && session.persistent ? session.persistent.then(run) : run();
	if (!temporary)
		session.persistent = task.then(
			() => {},
			() => {},
		);
	// 只取消这一方的等待。未完成的控制面请求仍然接收迟到的回执并执行清理。
	return new Promise<T>((resolve, reject) => {
		const cancel = () => reject(signal.reason);
		if (signal.aborted) cancel();
		else signal.addEventListener("abort", cancel, { once: true });
		void task.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
	});
}
