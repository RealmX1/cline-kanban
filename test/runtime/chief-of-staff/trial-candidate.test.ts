import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { creationTime, inspectCandidate, matchesTrialReceipt } from "../../../src/chair/trial-candidate";
import { previewStorage } from "../../../src/chief-of-staff/board-port";
import { loadDecisionLedger, reviseDecision } from "../../../src/user-intent-records/decision-ledger";
import { createRecordsStorage, writeJsonFileAtomic } from "../../../src/user-intent-records/records-storage";
import {
	answerDecisionChange,
	declareTaskDecisionDependencies,
} from "../../../src/user-intent-records/task-decision-dependencies";
import { writeGateMode } from "../../../src/user-intent-records/tool-call-gate";
import { loadUtteranceIndex } from "../../../src/user-intent-records/utterance-index";
import { CORE_COMMIT_VALIDATION_SUITES } from "../../../src/validation-cache/core-commit-validation-suite-catalog";
import {
	findActiveOptInRootTestEnvironmentVariables,
	recordSharedValidationReceipt,
	SHARED_VALIDATION_RECEIPT_STORE_DIR_ENV_VAR,
} from "../../../src/validation-cache/shared-validation-receipt-store";
import * as provenance from "../../../src/workspace/task-commit-integration-provenance";
import * as worktrees from "../../../src/workspace/task-worktree";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestWorkspaceFixture,
} from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

let fixture: IsolatedGitTestWorkspaceFixture | undefined;
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fixture?.cleanup();
	fixture = undefined;
});

it("按原创建记录取证，回到同一提交保留原时刻，整秒不明或只有重写记录时保持未知", () => {
	const sha = "a".repeat(40);
	const entry = (at: number, action: string) => [sha, `HEAD@{${at}}`, action].join("\0");
	const history = [entry(40, "checkout: moving"), entry(30, "reset: current"), entry(20, "commit: start")].join("\n");
	expect(creationTime(history, sha, 19_999, 41_000)).toBe(20_000);
	expect(creationTime(history, sha, 20_001, 41_000)).toBeNull();
	expect(creationTime(history, sha, 20_000, 41_000)).toBeNull();
	expect(creationTime(history, "b".repeat(40), 0, 41_000)).toBeNull();
	for (const reason of [
		"checkout: returning",
		"cherry-pick: picked",
		"rebase (finish): reset",
		"commit (initial): first",
	]) {
		expect(creationTime(entry(20, reason), sha, 10_000, 41_000)).toBeNull();
	}
});

it("清单、提交、树、时间和结论必须同时对应，不能把同树其他提交的结果拿来展示", () => {
	const date = (ms: number) => new Date(ms).toISOString();
	const snapshot = { commitSha: "a".repeat(40), treeOid: "b".repeat(40), contentManifestSha256: "c".repeat(64) };
	const valid = {
		...snapshot,
		status: "passed" as const,
		exitCode: 0,
		startedAtIso: date(10),
		concludedAtIso: date(20),
	};
	expect(matchesTrialReceipt(valid, snapshot, 9, 21)).toBe(true);
	for (const changed of [
		{ commitSha: "d".repeat(40) },
		{ treeOid: "e".repeat(40) },
		{ contentManifestSha256: "f".repeat(64) },
		{ exitCode: 1 },
		{ status: "failed" as const },
		{ startedAtIso: date(8) },
		{ concludedAtIso: date(22) },
	]) {
		expect(matchesTrialReceipt({ ...valid, ...changed }, snapshot, 9, 21)).toBe(false);
	}
});

it("只投影独立工作树已核实的成果，改口后即使已答复也不能复用旧成果", async () => {
	fixture = createIsolatedGitTestWorkspaceFixture({ fixtureRootDirectoryNamePrefix: "trial-candidate" });
	const root = fixture.fixtureRootDirectoryPath;
	vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(root, "relations"));
	const storeRootDirectory = join(root, "receipts");
	vi.stubEnv(SHARED_VALIDATION_RECEIPT_STORE_DIR_ENV_VAR, storeRootDirectory);
	// 测试进程的专用开关不属于夹具模拟的正常运行环境。
	for (const name of findActiveOptInRootTestEnvironmentVariables()) vi.stubEnv(name, undefined);
	const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "sample" });
	const workspacePath = repo.repositoryPath;
	const when = (ms: number) => new Date(Date.now() - ms).toISOString();
	await mkdir(join(workspacePath, "web-ui", "src"), { recursive: true });
	await writeFile(join(workspacePath, "package.json"), JSON.stringify({ name: "sample", version: "1.0.0" }));
	await writeFile(join(workspacePath, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {} }));
	await writeFile(join(workspacePath, "web-ui", "src", "view.ts"), "export const a=1;");
	const floor = repo.commitAllRepositoryFilesAtDate({ message: "start", authorAndCommitterIsoDate: when(60000) });
	const { worktreePath } = repo.createLinkedWorktree({ worktreeDirectoryName: "work", branchName: "accepted" });
	await writeFile(join(worktreePath, "web-ui", "src", "view.ts"), "export const a=2;");
	const sha = repo.commitAllRepositoryFilesAtDate({
		workingDirectoryPath: worktreePath,
		message: "change",
		authorAndCommitterIsoDate: when(25000),
	});
	const task = { workspaceId: "demo", taskId: "current", taskCreatedAt: 1 };
	vi.spyOn(worktrees, "getTaskWorktreePath").mockReturnValue(worktreePath);
	const owned = [{ commitSha: sha, stablePatchId: null }];
	vi.spyOn(provenance, "readRetainedTaskCommitCoverageInputsByTaskId").mockResolvedValue(
		new Map([[task.taskId, { knownTaskCommits: owned, provenanceFloorCommits: [floor] }]]),
	);
	const others = vi
		.spyOn(provenance, "readObservedTaskCommitsAcrossIncarnationsByTaskId")
		.mockResolvedValue(new Map([[task.taskId, owned]]));
	const intentRoot = join(root, "intent");
	const storage = createRecordsStorage(intentRoot);
	const { board } = await previewStorage(root);
	const { utterances } = await loadUtteranceIndex(storage);
	const ledger = await loadDecisionLedger(storage, utterances);
	const decision = ledger.decisions[0];
	const reference = decision.versions[0].reference;
	const target = {
		...task,
		reference,
		instanceId: "test",
		delegationId: randomUUID(),
		root,
		workspacePath,
		intentRoot,
		activatedAt: Date.now() - 50000,
	};
	await declareTaskDecisionDependencies(storage, ledger, task, [reference]);
	const journal = {
		instanceId: target.instanceId,
		inputs: [],
		work: [{ id: target.delegationId, decision: reference, task }],
	};
	await writeJsonFileAtomic(join(root, "local-delegations.json"), journal);
	expect((await inspectCandidate(target, worktreePath, null))?.ready).toBe(false);
	for (const suite of CORE_COMMIT_VALIDATION_SUITES) {
		await recordSharedValidationReceipt({
			repositoryPath: worktreePath,
			storeRootDirectory,
			...suite,
			status: "passed",
			exitCode: 0,
			stdoutContent: "passed",
			stderrContent: "",
			startedAtIso: when(5000),
			concludedAtIso: when(1000),
			producerKind: "manual-check",
		});
	}
	const prior = await inspectCandidate(target, worktreePath, null);
	expect(prior).toMatchObject({ ready: true });
	expect(prior?.receipts).toHaveLength(CORE_COMMIT_VALIDATION_SUITES.length);
	others.mockResolvedValueOnce(new Map([["other", owned]]));
	expect((await inspectCandidate(target, worktreePath, prior))?.ready).toBe(false);
	await writeGateMode(intentRoot, "record_only", { taskId: null, reason: "测试" }, new Date());
	expect((await inspectCandidate(target, worktreePath, prior))?.ready).toBe(false);
	await writeGateMode(intentRoot, "block", { taskId: null, reason: "测试" }, new Date());
	const text = "调整为书签。";
	const inputId = randomUUID();
	await board.record({
		text,
		inputId,
		browserSessionId: "sample",
		composed: false,
		inputStatus: "received",
		recordedAt: Date.now(),
	});
	const index = await loadUtteranceIndex(storage);
	const quote = index.utterances.find((u) => u.text === text);
	if (!quote) throw new Error("未收录");
	await reviseDecision(storage, index.utterances, {
		decisionId: decision.decisionId,
		reason: "user_changed_decision",
		content: text,
		strength: "stated_on_its_own",
		recordedBy: null,
		quotes: [{ source: "utterance_index", utteranceId: quote.utteranceId, quoteText: text }],
	});
	expect((await inspectCandidate(target, worktreePath, prior))?.ready).toBe(false);
	await answerDecisionChange(storage, () => loadDecisionLedger(storage, index.utterances), {
		task,
		decisionId: decision.decisionId,
		answering: { kind: "version", reference: `${decision.decisionId}@2` },
		answer: "adapted",
		explanation: "按新要求调整",
	});
	expect(await inspectCandidate(target, worktreePath, null)).toBeNull();
});
