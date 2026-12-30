import type { BatchResult, SnapshotFileBatch } from "./git-working-state-file-batch";
export function processFileBatch<Job extends SnapshotFileBatch>(
	job: Job,
	cancelled?: Int32Array,
): BatchResult<Job> | Promise<BatchResult<Job>>;
