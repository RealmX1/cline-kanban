import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { buildKanbanCommandParts } from "../core/kanban-command";
import type { TaskCommandExecutionStartRequest } from "../core/task-command-execution-contract";
import {
	confirmRevocation,
	delegationId,
	directory,
	executePrepared,
	get,
	interrupt,
	isPrepared,
	prepare,
	prepareContinuation,
	type RecordData,
	type Request,
	recover,
	save,
} from "./engine";

type Start = (input: TaskCommandExecutionStartRequest) => Promise<unknown>;

export async function startManaged(request: Request, start: Start) {
	if (!request.taskId || request.access === "peer" || request.access === "discussion")
		throw new Error("仅支持原任务按次委派");
	const record = await prepare(request);
	if (record.status === "failed" && !isPrepared(record.id)) throw new Error(record.error);
	return ensureManaged(record, start);
}
export async function resumeManaged(record: RecordData, prompt: string, guard: () => Promise<void>, start: Start) {
	if (!record.taskId || !["read", "isolated-write"].includes(record.access ?? "")) throw new Error("无效的托管记录");
	return ensureManaged(await prepareContinuation(record, prompt, guard), start);
}
function resultPath(id: string, turn: number) {
	return join(directory(id), turn === 1 ? "result.json" : `result-${turn}.json`);
}
export async function ensureManaged(record: RecordData, start: Start) {
	const { id, taskId } = record;
	if (!taskId || !["read", "isolated-write"].includes(record.access ?? "") || !isPrepared(id)) return { id };
	const turn = record.history.length;
	const args = ["--id", id, "--turn", String(turn)];
	const command = buildKanbanCommandParts(["delegate", "worker", ...args]);
	const pending = join(directory(id), `turn-${turn}.unconfirmed`);
	try {
		const execution = await start({
			taskId,
			idempotencyKey: `delegate-${id}-${turn}`,
			specification: {
				command,
				resumeCommand: command,
				resumeCommandPreservesBusinessSingleFlight: true,

				producerExecutionRevocationFile: join(directory(id), `turn-${turn}.cancel`),
				workingDirectory: record.cwd,
				resultFile: resultPath(id, turn),
				materialSha256: delegationId(JSON.stringify([id, record.snapshot, turn, record.history.at(-1)?.prompt])),
				label: `外部委派 ${record.agent} · ${record.executionInstance}`,
			},
		});
		rmSync(pending, { force: true });
		return { id, execution };
	} catch (error) {
		if (isPrepared(id)) save(pending, true);
		throw error;
	}
}

export async function worker(id: string, turn = 1) {
	const marker = process.env.KANBAN_COMMAND_EXECUTION_REVOCATION_FILE;
	const revoked = () => !!marker && existsSync(marker);
	const guard = async () => {
		if (revoked()) {
			confirmRevocation(id, turn);
			throw new Error("托管执行已撤销");
		}
	};
	const stop = () => (revoked() ? confirmRevocation(id, turn) : interrupt(id));
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	try {
		const record = get(id);
		if (
			record.access === "peer" ||
			record.access === "discussion" ||
			!record.taskId ||
			record.history.length !== turn
		)
			throw new Error("托管执行不匹配");
		let result = await executePrepared(id, guard, undefined, undefined, turn);
		if (result.status === "running") throw new Error("已有委派进程，禁止重放");
		if (!revoked() && result.status === "failed" && result.failure === "interrupted")
			result = await recover(id, turn, revoked);
		if (revoked()) {
			confirmRevocation(id, turn);
			result = get(id);
		}
		const file = resultPath(id, turn);
		if (!existsSync(file))
			save(file, {
				...result,
				disposition:
					result.status === "cancelled"
						? "cancelled"
						: result.status === "completed"
							? "agent_review_ready"
							: "agent_judgment_required",
			});
		return result;
	} finally {
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
	}
}
