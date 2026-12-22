import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import type { HandbackPlan, Observations } from "../../../src/mainline-test-train/handback-assessment";
import {
	evidenceDigest,
	type FileEvidence,
	type HandbackSegment,
} from "../../../src/mainline-test-train/handback-evidence";
import { findActiveOptInRootTestEnvironmentVariables } from "../../../src/validation-cache/shared-validation-receipt-store";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

export function createHandbackWorkspace() {
	// Git 夹具创建时就会复制环境，须先清掉部署构建目录、Vitest 禁用跨设备自动拉取等非标准开关。
	for (const key of findActiveOptInRootTestEnvironmentVariables()) vi.stubEnv(key, undefined);
	const ws = createIsolatedGitTestWorkspaceFixture();
	const ledger = join(ws.fixtureRootDirectoryPath, "ledger");
	// 列车状态也按默认路径落在隔离 HOME 下。
	vi.stubEnv("HOME", ws.isolatedHomeDirectoryPath);
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", ledger);
	return { ws, ledger };
}

export const file = "web-ui/src/utils/format-compact-elapsed.test.ts";
export const guard = "test/runtime/example.test.ts";
export const now = 10000;
export function fixture() {
	const plan: HandbackPlan = {
		binding: {
			baseRef: "main",
			fixedBaseCommitSha: "a".repeat(40),
			candidateHeadSha: "b".repeat(40),
			candidateTreeOid: "c".repeat(40),
			policySha256: "d".repeat(64),
			dirtyPaths: [],
			worktreeDirty: false,
		},
		scope: {
			requiredAffectedTests: [guard],
			allWebTests: [file],
			changedFiles: ["src/example.ts"],
			blockers: [],
			unknownReasons: [],
		},
		platformKey: "mac",
		rootEnvironment: "e".repeat(64),
		webEnvironment: "f".repeat(64),
		baseTree: "d".repeat(40),
		manifest: "a".repeat(64),
		rootFiles: [guard],
		webFiles: [file],
		packaged: false,
	};
	const red: FileEvidence = {
		file,
		passed: 1,
		total: 2,
		failures: [
			{
				line: 14,
				column: 2,
				test: "f".repeat(64),
				error: "c".repeat(64),
				source: createHash("sha256").update(readFileSync(file)).digest("hex"),
			},
		],
	};
	const segment = (f: FileEvidence): HandbackSegment => ({
		name: "web:test",
		exitCode: Number(!!f.failures.length),
		signal: null,
		files: [structuredClone(f)],
	});
	const pass = () => segment({ ...red, passed: 2, failures: [] });
	const evidence: Observations = {
		schemaVersion: 1,
		kind: "handback-observations",
		planDigest: evidenceDigest(plan),
		startedAtMs: now - 1,
		exitCode: 1,
		segments: [
			...["lint", "typecheck", "web:typecheck", "test:policy"].map((name) => ({
				name,
				exitCode: 0,
				signal: null,
				files: [],
			})),
			segment(red),
			{
				name: "precommit-safe",
				exitCode: 0,
				signal: null,
				files: [{ file: guard, total: 1, passed: 1, failures: [] }],
			},
		],
		probes: [{ file, candidate: [pass(), pass()], baseline: [pass(), segment(red)] }],
		advice: { severity: "warning", recommendation: "accept_disjoint" },
	};
	return { plan, evidence, red, pass, fail: () => segment(red) };
}

export function withTrain(plan: HandbackPlan) {
	plan.train = {
		schemaVersion: 2,
		requiredExecutorCapabilities: ["train_conditional_acceptance_v1"],
		candidateBinding: plan.binding,
		preLandMainlineHealthGate: {
			mode: "train_conditional_acceptance_v1",
			platformKey: plan.platformKey,
			requiredAffectedTests: [guard],
			decision: {
				runId: "train-x",
				targetCommitSha: "a".repeat(40),
				targetTreeOid: plan.baseTree,
				rootEnvironmentKeySha256: plan.rootEnvironment,
				webEnvironmentKeySha256: plan.webEnvironment,
				failureFingerprint: "b".repeat(64),
				failedTestFiles: [file],
				severity: "error",
				issuedAtMs: now - 100,
				expiresAtMs: now + 100,
				revoked: false,
			},
		},
	};
}
