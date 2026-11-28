import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	getUnreadablePersistedStatePreservationRootPath,
	preserveUnreadablePersistedJsonFileBeforeFailOpenFallback,
	UNREADABLE_PERSISTED_STATE_PRESERVATION_ROOT_ENV_VAR,
} from "../../../src/state/unreadable-persisted-json-file-preservation";
import { createTempDir } from "../../utilities/temp-dir";

describe("不可读持久文件在降级前另存原文", () => {
	let tempDir: { path: string; cleanup: () => void };

	beforeEach(() => {
		tempDir = createTempDir("kanban-unreadable-preservation-");
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		tempDir.cleanup();
	});

	it("复制而不是改名：原文件留在原处，另存一份逐字相同的副本，并留一行 stderr", async () => {
		const filePath = join(tempDir.path, "agent-session-reclamation-deadlines.json");
		await writeFile(filePath, '[{"recordId": "truncated');
		const preserved = await preserveUnreadablePersistedJsonFileBeforeFailOpenFallback({
			filePath,
			storeLabel: "test-store",
			reason: "Unexpected end of JSON input",
			nowEpochMs: Date.UTC(2026, 10, 28, 12, 0, 0),
		});
		// 副本不落在原文件所在目录（workspace 目录里多出不认识的文件会让重复项目合并拒绝）。
		expect(basename(preserved ?? "")).toBe(
			"agent-session-reclamation-deadlines.unreadable-2026-11-28T12-00-00-000Z.json",
		);
		expect(preserved?.startsWith(getUnreadablePersistedStatePreservationRootPath())).toBe(true);
		expect(await readdir(tempDir.path)).toEqual(["agent-session-reclamation-deadlines.json"]);
		expect(await readFile(filePath, "utf8")).toBe('[{"recordId": "truncated');
		expect(await readFile(preserved ?? "", "utf8")).toBe('[{"recordId": "truncated');
		expect(process.stderr.write).toHaveBeenCalledWith(
			expect.stringContaining("unreadable_file_preserved store=test-store"),
		);
	});

	it("同一份损坏内容只另存一次，内容变了才再存", async () => {
		const filePath = join(tempDir.path, "exploratory-findings.json");
		await writeFile(filePath, "{broken");
		const firstPreserved = await preserveUnreadablePersistedJsonFileBeforeFailOpenFallback({
			filePath,
			storeLabel: "s",
			reason: "x",
			nowEpochMs: 1,
		});
		const preservationDirectory = dirname(firstPreserved ?? "");
		await preserveUnreadablePersistedJsonFileBeforeFailOpenFallback({
			filePath,
			storeLabel: "s",
			reason: "x",
			nowEpochMs: 2,
		});
		expect(
			(await readdir(preservationDirectory)).filter((name) => name.startsWith("exploratory-findings.unreadable-")),
		).toHaveLength(1);
		await writeFile(filePath, "{broken differently and longer");
		await preserveUnreadablePersistedJsonFileBeforeFailOpenFallback({
			filePath,
			storeLabel: "s",
			reason: "x",
			nowEpochMs: 3,
		});
		expect(
			(await readdir(preservationDirectory)).filter((name) => name.startsWith("exploratory-findings.unreadable-")),
		).toHaveLength(2);
	});

	it("原文件在运行时数据根下时，副本按相对目录分层放进另存根", async () => {
		vi.stubEnv("HOME", tempDir.path);
		try {
			const workspaceDirectory = join(tempDir.path, ".cline", "kanban", "workspaces", "workspace-a");
			await mkdir(workspaceDirectory, { recursive: true });
			const filePath = join(workspaceDirectory, "agent-raised-pending-user-decisions.json");
			await writeFile(filePath, "{");
			const preserved = await preserveUnreadablePersistedJsonFileBeforeFailOpenFallback({
				filePath,
				storeLabel: "s",
				reason: "x",
				nowEpochMs: 5,
			});
			expect(dirname(preserved ?? "")).toBe(
				join(getUnreadablePersistedStatePreservationRootPath(), "workspaces", "workspace-a"),
			);
			expect(await readdir(workspaceDirectory)).toEqual(["agent-raised-pending-user-decisions.json"]);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("另存失败后下次仍会再试（不会因为失败过一次就永远跳过，留给后续写入覆盖唯一原件）", async () => {
		const filePath = join(tempDir.path, "task-commit-integration-provenance.json");
		await writeFile(filePath, "{bad");
		const blockingFile = join(tempDir.path, "not-a-directory");
		await writeFile(blockingFile, "");
		vi.stubEnv(UNREADABLE_PERSISTED_STATE_PRESERVATION_ROOT_ENV_VAR, join(blockingFile, "root"));
		await expect(
			preserveUnreadablePersistedJsonFileBeforeFailOpenFallback({
				filePath,
				storeLabel: "s",
				reason: "x",
				nowEpochMs: 1,
			}),
		).resolves.toBeNull();
		vi.unstubAllEnvs();
		const preserved = await preserveUnreadablePersistedJsonFileBeforeFailOpenFallback({
			filePath,
			storeLabel: "s",
			reason: "x",
			nowEpochMs: 2,
		});
		expect(preserved).not.toBeNull();
		expect(await readFile(preserved ?? "", "utf8")).toBe("{bad");
	});

	it("文件已不存在时不抛错，只留一行另存失败", async () => {
		await expect(
			preserveUnreadablePersistedJsonFileBeforeFailOpenFallback({
				filePath: join(tempDir.path, "missing.json"),
				storeLabel: "s",
				reason: "x",
			}),
		).resolves.toBeNull();
		expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining("unreadable_file_preservation_failed"));
	});
});
