import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { vi } from "vitest";
import { loadDecisionLedger } from "../../../src/user-intent-records/decision-ledger";
import {
	appendRecordLines,
	createRecordsStorage,
	recordsPaths,
	USER_INTENT_RECORDS_STORAGE_ROOT_ENVIRONMENT_VARIABLE,
} from "../../../src/user-intent-records/records-storage";
import {
	answerDecisionChange,
	declareTaskDecisionDependencies,
} from "../../../src/user-intent-records/task-decision-dependencies";

export const syntheticTask = { workspaceId: "isolated", taskId: "work1", taskCreatedAt: 100 };
export const syntheticDecision = "D-test";
export const privateText = "synthetic-private-body";
export const beforeAnswer = "2025-01-01T01:00:00Z";
export const afterAnswer = "2025-01-01T03:00:00Z";

export async function changedDecision(home: string) {
	const root = join(home, "records");
	vi.stubEnv(USER_INTENT_RECORDS_STORAGE_ROOT_ENVIRONMENT_VARIABLE, root);
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(home, "ledger"));
	const storage = createRecordsStorage(root, () => new Date("2025-01-01T02:00:00Z"));
	const directory = join(home, ".cline", "kanban", "workspaces", syntheticTask.workspaceId);
	await mkdir(directory, { recursive: true });
	await writeFile(
		join(directory, "board.json"),
		JSON.stringify({
			columns: [{ id: "done", cards: [{ id: syntheticTask.taskId, createdAt: syntheticTask.taskCreatedAt }] }],
		}),
	);
	const issue = (version: number) =>
		appendRecordLines(recordsPaths.decisionChanges(root), [
			{
				v: 1,
				recordType: "decision_version",
				decisionId: syntheticDecision,
				version,
				content: privateText,
				strength: "stated_on_its_own",
				quotes: [{ source: "utterance_index", utteranceId: "fixture", quoteText: privateText }],
				reason: version === 1 ? "first_issue" : "user_changed_decision",
				recordedBy: null,
				recordedAt: beforeAnswer,
			},
		]);
	const ledger = () => loadDecisionLedger(storage, []);
	await issue(1);
	await declareTaskDecisionDependencies(storage, ledger, syntheticTask, [`${syntheticDecision}@1`]);
	// 直接写入改口，不运行通知或巡检。
	await issue(2);
	const answer = (answer: "adapted" | "not_affected", version = 2) =>
		answerDecisionChange(storage, ledger, {
			task: syntheticTask,
			decisionId: syntheticDecision,
			answering: { kind: "version", reference: `${syntheticDecision}@${version}` },
			answer,
			explanation: privateText,
		});
	return { root, storage, directory, answer, issue };
}
