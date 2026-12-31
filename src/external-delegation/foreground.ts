import { spawn } from "node:child_process";
import { once } from "node:events";
import { buildKanbanCommandParts } from "../core/kanban-command";
import {
	executePrepared,
	failUnclaimedReadOnlyTurn,
	get,
	interrupt,
	isPrepared,
	prepareContinuation,
	type RecordData,
	recover,
} from "./engine";

function checkReadOnly(record: RecordData) {
	if (record.access !== "read" || record.taskId || record.key.startsWith("session:"))
		throw new Error("仅支持无托管任务的只读委派");
}

// 只接手已经冻结的指定回合。并发入口由 executePrepared 在原记录锁内裁决。
export async function executeReadOnlyTurn(id: string, turn: number) {
	const record = get(id);
	checkReadOnly(record);
	if (record.history.length !== turn) throw new Error("委派回合已变化");
	let interrupted = false;
	const stop = () => {
		interrupted = true;
		interrupt(id);
	};
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	try {
		const check = async () => {
			if (interrupted) throw new Error("执行进程已中断");
		};
		const result = await executePrepared(id, check, undefined, undefined, turn);
		if (
			result.status === "failed" &&
			result.failure === "interrupted" &&
			result.executionInstance !== "local" &&
			result.nativeId
		)
			return recover(id, turn, () => get(id).status === "cancelled");
		return result;
	} finally {
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
	}
}

// CLI 仍前台等待，但不持有宿主的输出管道。观察端超时或退出后，
// 独立进程仍能写完原回合，调用方通过同一 ID 查询。显式 cancel 由引擎观察。
export async function waitForReadOnlyTurn(previous: RecordData, prompt?: string) {
	checkReadOnly(previous);
	const record =
		prompt === undefined
			? previous
			: await prepareContinuation(previous, prompt, async () => checkReadOnly(get(previous.id)));
	const { id } = record;
	if (!isPrepared(id)) return get(id);
	const [command, ...args] = buildKanbanCommandParts([
		"delegate",
		"worker",
		"--foreground",
		"--id",
		id,
		"--turn",
		String(record.history.length),
	]);
	const env = { ...process.env };
	delete env.KANBAN_CLI_HARD_TIMEOUT_MS;
	delete env.KANBAN_CLI_TRPC_TIMEOUT_MS;
	try {
		const child = spawn(command, args, { detached: true, stdio: "ignore", env });
		const [code, signal] = await once(child, "close");
		if (code === 0) return get(id);
		return failUnclaimedReadOnlyTurn(id, record.history.length, `只读执行进程接手失败：${signal ?? code}`);
	} catch (error) {
		return failUnclaimedReadOnlyTurn(id, record.history.length, String(error));
	}
}
