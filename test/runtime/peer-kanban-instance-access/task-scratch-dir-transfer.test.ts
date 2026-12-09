import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writePortableFileSetArchive } from "../../../src/peer-kanban-instance-access/peer-task-native-conversation/portable-file-set-archive";
import {
	computePeerTaskScratchDirContentFingerprint,
	exportPeerTaskScratchDirArchive,
	importPeerTaskScratchDirArchive,
	inspectPeerTaskScratchDirArchivePolicyCompliance,
	PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL,
} from "../../../src/peer-kanban-instance-access/peer-task-side-stores/peer-task-scratch-dir-transfer";
import {
	buildKanbanTaskAgentSessionWorkUnitIdentityEnvironment,
	scrubInheritedWorkUnitIdentityEnvironmentVariablesFromKanbanRuntimeProcess,
} from "../../../src/terminal/kanban-task-agent-session-work-unit-identity-environment";
import {
	ensureTaskScratchDirectory,
	KANBAN_TASK_SCRATCH_DIR_ENV,
	migrateTaskScratchDirectoryBetweenWorkspaces,
	removeTaskScratchDirectory,
	removeWorkspaceTaskScratchDirectory,
	resolveTaskScratchDirectoryPath,
	resolveTaskScratchRootDirectoryPath,
	resolveWorkspaceTaskScratchRootDirectoryPath,
} from "../../../src/workspace/task-scratch-directory";

const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "kanban-scratch-dir-test-"));
	tempDirs.push(dir);
	vi.stubEnv("HOME", dir);
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(dir, "isolated-ledger"));
	return dir;
}

afterEach(async () => {
	vi.unstubAllEnvs();
	for (const dir of tempDirs.splice(0).reverse()) {
		await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
});

describe("KANBAN_TASK_SCRATCH_DIR 生命周期、软上限与凭据硬排除", () => {
	it("按 64 MiB 软上限确定性保留最新文件，并在导出与导入双端硬排除凭据、依赖与软链", async () => {
		const home = await makeTempHome();
		const scratchDir = await ensureTaskScratchDirectory({ workspaceId: "ws-src", taskId: "task-1" });
		expect(scratchDir).toBe(resolveTaskScratchDirectoryPath({ workspaceId: "ws-src", taskId: "task-1" }));
		expect(scratchDir).toContain("task-scratch");
		expect(scratchDir).not.toContain("workspaces");

		// 合法产物：新旧两个文件 + 安全模板 + 正当依赖锁文件
		const oldFile = join(scratchDir, "old-analysis.txt");
		const newFile = join(scratchDir, "nested", "new-report.md");
		const safeEnvTemplate = join(scratchDir, ".env.example");
		const cargoLock = join(scratchDir, "Cargo.lock");
		await mkdir(join(scratchDir, "nested"), { recursive: true });
		await writeFile(oldFile, "A".repeat(700), "utf8");
		await writeFile(newFile, "B".repeat(600), "utf8");
		await writeFile(safeEnvTemplate, "API_URL=https://example.com\n", "utf8");
		await writeFile(cargoLock, "version = 3\n", "utf8");
		await utimes(oldFile, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
		await utimes(safeEnvTemplate, new Date(1_700_000_050_000), new Date(1_700_000_050_000));
		await utimes(cargoLock, new Date(1_700_000_060_000), new Date(1_700_000_060_000));
		await utimes(newFile, new Date(1_700_000_100_000), new Date(1_700_000_100_000));

		// 应被硬排除的敏感文件、可重建目录与软链
		await writeFile(join(scratchDir, ".env"), "SECRET=top-secret\n", "utf8");
		await writeFile(join(scratchDir, ".env.local"), "TOKEN=local-secret\n", "utf8");
		await writeFile(join(scratchDir, "id_ed25519"), "PRIVATE KEY", "utf8");
		await writeFile(join(scratchDir, "secret.pem"), "PEM", "utf8");
		await writeFile(join(scratchDir, "auth.json"), '{"token":"x"}', "utf8");
		await mkdir(join(scratchDir, "node_modules", "pkg"), { recursive: true });
		await writeFile(join(scratchDir, "node_modules", "pkg", "index.js"), "module.exports = 1;", "utf8");
		const outsideFile = join(home, "outside.txt");
		await writeFile(outsideFile, "outside-secret", "utf8");
		await symlink(outsideFile, join(scratchDir, "escape-link.txt"));

		const archivePath = join(home, "scratch.archive");
		const exported = await exportPeerTaskScratchDirArchive({
			workspaceId: "ws-src",
			taskId: "task-1",
			outputPath: archivePath,
			// 软上限设为 900 B：保留 newFile (600) + cargoLock (12) + safeEnvTemplate (28) = 640 <= 900，跳过 oldFile (700)
			softLimitBytes: 900,
		});

		expect(exported.exported).toBe(true);
		expect(exported.includedFileCount).toBe(3);
		expect(exported.overflowSkippedFileCount).toBe(1);
		expect(exported.excludedFileCount).toBeGreaterThanOrEqual(7);
		expect(exported.notices.map((n) => n.code)).toContain("task_scratch_dir_excluded_files");
		expect(exported.notices.map((n) => n.code)).toContain("task_scratch_dir_soft_limit_exceeded");

		// 指纹计算与归档导出保持一致
		const fingerprint = await computePeerTaskScratchDirContentFingerprint({
			workspaceId: "ws-src",
			taskId: "task-1",
			softLimitBytes: 900,
		});
		expect(fingerprint).toBe(exported.contentFingerprintSha256);

		// 正常导入到目标任务
		const imported = await importPeerTaskScratchDirArchive({
			archivePath,
			targetWorkspaceId: "ws-dst",
			targetTaskId: "task-2",
		});
		expect(imported.writtenFileCount).toBe(3);
		expect(imported.rejectedByPolicyRelativePaths).toEqual([]);
		expect(await readFile(join(imported.targetScratchDirectoryPath, "nested", "new-report.md"), "utf8")).toBe(
			"B".repeat(600),
		);
		expect(await readFile(join(imported.targetScratchDirectoryPath, ".env.example"), "utf8")).toContain("API_URL=");
		expect(existsSync(join(imported.targetScratchDirectoryPath, ".env"))).toBe(false);
		expect(existsSync(join(imported.targetScratchDirectoryPath, "old-analysis.txt"))).toBe(false);
		expect(existsSync(join(imported.targetScratchDirectoryPath, "escape-link.txt"))).toBe(false);

		// 纵深防御：模拟恶意/篡改归档强塞 .env 与 secret.key，接收端必须拦截且不落盘
		const maliciousSrc = join(home, "malicious-src");
		await mkdir(maliciousSrc, { recursive: true });
		await writeFile(join(maliciousSrc, "ok.txt"), "safe", "utf8");
		await writeFile(join(maliciousSrc, ".env"), "LEAK=1", "utf8");
		await writeFile(join(maliciousSrc, "private.key"), "KEY", "utf8");
		const maliciousArchive = join(home, "malicious.archive");
		await writePortableFileSetArchive({
			outputPath: maliciousArchive,
			archiveFormatVersion: 2,
			metadata: {
				schemaVersion: 1,
				kind: "kanban_task_scratch_dir",
				sourceWorkspaceId: "ws-bad",
				sourceTaskId: "task-bad",
				softLimitBytes: 1024,
			},
			files: [
				{ sourcePath: join(maliciousSrc, "ok.txt"), relativePath: "ok.txt" },
				{ sourcePath: join(maliciousSrc, ".env"), relativePath: ".env" },
				{ sourcePath: join(maliciousSrc, "private.key"), relativePath: "private.key" },
			],
		});
		const compliance = await inspectPeerTaskScratchDirArchivePolicyCompliance(maliciousArchive);
		expect(compliance.excludedEntries.map((entry) => entry.relativePath).sort()).toEqual([".env", "private.key"]);

		const maliciousImport = await importPeerTaskScratchDirArchive({
			archivePath: maliciousArchive,
			targetWorkspaceId: "ws-dst",
			targetTaskId: "task-3",
		});
		expect(maliciousImport.writtenFileCount).toBe(1);
		expect(maliciousImport.rejectedByPolicyRelativePaths).toEqual([".env", "private.key"]);
		expect(maliciousImport.notices.map((n) => n.code)).toContain("task_scratch_dir_import_excluded_files");
		expect(existsSync(join(maliciousImport.targetScratchDirectoryPath, "ok.txt"))).toBe(true);
		expect(existsSync(join(maliciousImport.targetScratchDirectoryPath, ".env"))).toBe(false);
		expect(existsSync(join(maliciousImport.targetScratchDirectoryPath, "private.key"))).toBe(false);
		expect(PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL).toBe("task_scratch_dir");
	});

	it("env 注入、启动擦除、重复项目合并迁移与永久删除清理行为正确", async () => {
		await makeTempHome();
		const env = buildKanbanTaskAgentSessionWorkUnitIdentityEnvironment({
			workspaceTaskId: "t100",
			kanbanTaskConversationSessionId: "t100",
			workspaceId: "ws-a",
			workspaceRepositoryPath: "/tmp/repo-a",
		});
		expect(env[KANBAN_TASK_SCRATCH_DIR_ENV]).toBe(
			resolveTaskScratchDirectoryPath({ workspaceId: "ws-a", taskId: "t100" }),
		);

		const runtimeProcessEnv: Record<string, string | undefined> = { ...env, KEEP_ME: "1" };
		const scrubbed = scrubInheritedWorkUnitIdentityEnvironmentVariablesFromKanbanRuntimeProcess(runtimeProcessEnv);
		expect(scrubbed).toContain(KANBAN_TASK_SCRATCH_DIR_ENV);
		expect(runtimeProcessEnv[KANBAN_TASK_SCRATCH_DIR_ENV]).toBeUndefined();
		expect(runtimeProcessEnv.KEEP_ME).toBe("1");

		// 重复项目合并迁移：幂等且不覆盖目标已有不同内容的文件
		const srcDir = await ensureTaskScratchDirectory({ workspaceId: "ws-old", taskId: "t1" });
		const dstDir = await ensureTaskScratchDirectory({ workspaceId: "ws-new", taskId: "t1" });
		await writeFile(join(srcDir, "draft.md"), "from-old", "utf8");
		await writeFile(join(srcDir, "conflict.txt"), "old-version", "utf8");
		await writeFile(join(dstDir, "conflict.txt"), "new-version", "utf8");

		const copied = await migrateTaskScratchDirectoryBetweenWorkspaces({
			sourceWorkspaceId: "ws-old",
			targetWorkspaceId: "ws-new",
			tasks: [{ taskId: "t1" }],
		});
		expect(copied).toBe(1);
		expect(await readFile(join(dstDir, "draft.md"), "utf8")).toBe("from-old");
		expect(await readFile(join(dstDir, "conflict.txt"), "utf8")).toBe("new-version");

		// 永久删卡清理 & 永久删项目清理
		await removeTaskScratchDirectory({ workspaceId: "ws-new", taskId: "t1" });
		expect(existsSync(dstDir)).toBe(false);
		await removeWorkspaceTaskScratchDirectory("ws-old");
		expect(existsSync(srcDir)).toBe(false);
	});

	it("父级项目桶被替换为符号链接时，清理与导出必须拒绝越界删除或读取外部目录（RVF F06）", async () => {
		const home = await makeTempHome();
		const outsideDir = join(home, "outside-victim");
		await mkdir(join(outsideDir, "t-victim"), { recursive: true });
		await writeFile(join(outsideDir, "t-victim", "precious.txt"), "must-not-delete", "utf8");

		await mkdir(resolveTaskScratchRootDirectoryPath(), { recursive: true });
		const symlinkedBucket = resolveWorkspaceTaskScratchRootDirectoryPath("ws-symlink");
		await symlink(outsideDir, symlinkedBucket);

		await expect(removeTaskScratchDirectory({ workspaceId: "ws-symlink", taskId: "t-victim" })).rejects.toThrow(
			/符号链接/,
		);
		expect(existsSync(join(outsideDir, "t-victim", "precious.txt"))).toBe(true);

		await expect(
			exportPeerTaskScratchDirArchive({
				workspaceId: "ws-symlink",
				taskId: "t-victim",
				outputPath: join(home, "escape.archive"),
			}),
		).rejects.toThrow(/符号链接/);
	});
});
