import { describe, expect, it } from "vitest";
import {
	evaluateMigrationCoverageExclusion,
	exportMigrationCoverageExclusionPolicyDocument,
	isFilePathIncompressible,
	isMaterialBlobKindIncompressible,
	isPathExcludedByMigrationCoveragePolicy,
	MIGRATION_COVERAGE_EXCLUSION_POLICY_SCHEMA_VERSION,
} from "../../../src/peer-kanban-instance-access/migration-coverage-exclusion-policy";

describe("migration-coverage-exclusion-policy", () => {
	it("拦截凭据、可重建依赖、宿主运行时瞬态锁与系统临时垃圾", () => {
		expect(evaluateMigrationCoverageExclusion("/Users/alice/.claude/.credentials.json")).toMatchObject({
			excluded: true,
			category: "credentials_and_secrets",
		});
		expect(evaluateMigrationCoverageExclusion("/Users/alice/.codex/auth.json")).toMatchObject({
			excluded: true,
			category: "credentials_and_secrets",
		});
		expect(evaluateMigrationCoverageExclusion("/Users/alice/.ssh/id_ed25519")).toMatchObject({
			excluded: true,
			category: "credentials_and_secrets",
		});
		expect(evaluateMigrationCoverageExclusion(".env")).toMatchObject({
			excluded: true,
			category: "credentials_and_secrets",
			matchedRule: "env_file_pattern:.env*",
		});
		expect(evaluateMigrationCoverageExclusion("apps/web/.env.local")).toMatchObject({
			excluded: true,
			category: "credentials_and_secrets",
		});
		expect(evaluateMigrationCoverageExclusion(".env.production")).toMatchObject({
			excluded: true,
			category: "credentials_and_secrets",
		});
		expect(evaluateMigrationCoverageExclusion("/repo/web-ui/node_modules/react/index.js")).toMatchObject({
			excluded: true,
			category: "rebuildable_dependencies_and_build_caches",
		});
		expect(
			evaluateMigrationCoverageExclusion(
				"/Users/alice/.cline/kanban/filesystem-kernel-write-locks/lock-0001.sqlite",
			),
		).toMatchObject({
			excluded: true,
			category: "host_runtime_transient_and_locks",
		});
		expect(
			evaluateMigrationCoverageExclusion("/Users/alice/.cline/kanban/agent-session-pty-host/a.sock"),
		).toMatchObject({
			excluded: true,
			category: "host_runtime_transient_and_locks",
		});
		expect(evaluateMigrationCoverageExclusion("/private/tmp/claude-502/spill-123.txt")).toMatchObject({
			excluded: true,
			category: "external_os_temp_and_harness_spill",
		});
		expect(evaluateMigrationCoverageExclusion("/private/var/folders/jv/abc/T/tmpfile")).toMatchObject({
			excluded: true,
			category: "external_os_temp_and_harness_spill",
		});
	});

	it("放行正当源码、计划文件与原生会话转录", () => {
		expect(isPathExcludedByMigrationCoveragePolicy("/Users/alice/.claude/plans/bubbly-plan.md")).toBe(false);
		expect(isPathExcludedByMigrationCoveragePolicy("/repo/.plan/migration-design.md")).toBe(false);
		expect(isPathExcludedByMigrationCoveragePolicy("src/workspace/git-utils.ts")).toBe(false);
		expect(isPathExcludedByMigrationCoveragePolicy("sessions/2026/12/rollout-123.jsonl")).toBe(false);
		expect(isPathExcludedByMigrationCoveragePolicy(".env.example")).toBe(false);
		expect(isPathExcludedByMigrationCoveragePolicy("config/.env.sample")).toBe(false);
		expect(isPathExcludedByMigrationCoveragePolicy(".env.template")).toBe(false);
		expect(isPathExcludedByMigrationCoveragePolicy("Cargo.lock")).toBe(false);
	});

	it("按文件扩展名与材料种类准确区分不可二次压缩对象", () => {
		expect(isFilePathIncompressible("screenshot.png")).toBe(true);
		expect(isFilePathIncompressible("archive.tar.gz")).toBe(true);
		expect(isFilePathIncompressible("rollout.jsonl.zst")).toBe(true);
		expect(isFilePathIncompressible("rollout.jsonl")).toBe(false);
		expect(isFilePathIncompressible("state_5.sqlite")).toBe(false);
		expect(isFilePathIncompressible("implementation_plan.md")).toBe(false);

		expect(isMaterialBlobKindIncompressible("git_bundle")).toBe(true);
		expect(isMaterialBlobKindIncompressible("native_conversation_archive")).toBe(false);
		expect(isMaterialBlobKindIncompressible("side_store_snapshot")).toBe(false);
	});

	it("导出供外部增量备份消费的结构化策略文档", () => {
		const doc = exportMigrationCoverageExclusionPolicyDocument();
		expect(doc.schemaVersion).toBe(MIGRATION_COVERAGE_EXCLUSION_POLICY_SCHEMA_VERSION);
		expect(doc.credentialsAndSecrets.fileNames).toContain(".credentials.json");
		expect(doc.credentialsAndSecrets.fileNames).toContain("auth.json");
		expect(doc.credentialsAndSecrets.knownSafeEnvTemplateFileNames).toContain(".env.example");
		expect(doc.credentialsAndSecrets.envFilePrefixRegexSource).toBe("^\\.env(?:\\..+)?$");
		expect(doc.rebuildableDependenciesAndBuildCaches.directoryNames).toContain("node_modules");
		expect(doc.hostRuntimeTransientAndLocks.directoryNames).toContain("filesystem-kernel-write-locks");
		expect(doc.hostRuntimeTransientAndLocks.knownDependencyLockfileNames).toContain("cargo.lock");
		expect(doc.incompressibleMaterialBlobKinds).toContain("git_bundle");
	});
});
