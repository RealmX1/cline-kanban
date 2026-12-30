import { runSnapshotFileBatch } from "../independent-task-creation/git-working-state-file-batch";

export async function fingerprintTaskClosureArchivePayload(archiveDirectory: string, signal?: AbortSignal) {
	return runSnapshotFileBatch({ kind: "fingerprint", root: archiveDirectory }, signal);
}
