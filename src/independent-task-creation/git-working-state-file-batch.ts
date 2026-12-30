import { Worker } from "node:worker_threads";
import type { SourceGitWorkingStateSnapshot } from "./git-working-state-snapshot";

type Entries = SourceGitWorkingStateSnapshot["entries"];
export type SnapshotFileBatch = { root: string } & (
	| { kind: "inventory" | "selected" | "estimate"; paths: string[] }
	| { kind: "copy" | "restore"; entries: Entries; workingFiles: string; remainingBytes: number }
	| { kind: "verify"; phase: "capture" | "snapshot"; entries: Entries }
	| { kind: "fingerprint" }
	| { kind: "flush"; ancestor: string }
);
interface BatchResults {
	inventory: Entries;
	selected: string[];
	estimate: number;
	copy: number;
	restore: number;
	verify: number;
	fingerprint: { archivePayloadIntegritySha256: string; archivePayloadSizeBytes: number };
	flush: undefined;
}
export type BatchResult<Job extends SnapshotFileBatch> = BatchResults[Job["kind"]];

/** 工作线程只接受一次批处理。取消通过共享标记协作完成，等线程退出再释放上层卷锁。 */
export async function runSnapshotFileBatch<Job extends SnapshotFileBatch>(
	job: Job,
	signal?: AbortSignal,
): Promise<BatchResult<Job>> {
	signal?.throwIfAborted();
	const cancelled = new Int32Array(new SharedArrayBuffer(4));
	const abort = () => Atomics.store(cancelled, 0, 1);
	signal?.addEventListener("abort", abort, { once: true });
	try {
		return await new Promise<BatchResult<Job>>((resolve, reject) => {
			const worker = new Worker(new URL("./git-working-state-file-worker.mjs", import.meta.url), {
				workerData: { snapshotFileBatch: job, cancelled },
				execArgv: [],
			});
			let failure: Error | undefined;
			let result: { value: BatchResult<Job> } | undefined;
			worker.once("message", (response) => {
				if (response.error) failure = Object.assign(new Error(response.error.message), response.error);
				else result = response;
			});
			worker.once("error", (error) => {
				failure = error instanceof Error ? error : new Error(String(error));
			});
			worker.once("exit", (code) => {
				if (signal?.aborted) reject(signal.reason);
				else if (failure) reject(failure);
				else if (code !== 0 || !result) reject(new Error(`工作状态快照线程意外退出（${code}）。`));
				else resolve(result.value);
			});
		});
	} finally {
		signal?.removeEventListener("abort", abort);
	}
}
