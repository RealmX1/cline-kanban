import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	CodexCrossInstanceConversationAlreadyPresentError,
	CodexCrossInstanceConversationDivergedError,
} from "../../../src/codex-conversation-storage/codex-conversation-storage-cross-instance-transfer";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import type { HarnessPortabilityAdapter } from "../../../src/peer-kanban-instance-access/harness-portability/harness-portability-adapter";
import {
	HarnessNativeConversationDivergedError,
	isHarnessNativeConversationDivergedError,
} from "../../../src/peer-kanban-instance-access/harness-portability/harness-portability-errors";
import { createHarnessPortabilityAdapterRegistry } from "../../../src/peer-kanban-instance-access/harness-portability/harness-portability-registry";
import {
	buildPeerTaskImportedSessionSummaries,
	exportPeerTaskNativeConversationArchive,
	forecastPeerTaskSessionContinuationWithAdapter,
	importPeerTaskNativeConversationArchive,
} from "../../../src/peer-kanban-instance-access/peer-task-native-conversation/peer-task-native-conversation-transfer";
import {
	extractPortableFileSetArchive,
	writePortableFileSetArchive,
} from "../../../src/peer-kanban-instance-access/peer-task-native-conversation/portable-file-set-archive";

const cleanupDirs: string[] = [];

afterEach(async () => {
	vi.unstubAllEnvs();
	for (const dir of cleanupDirs.splice(0).reverse()) {
		await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
});

function baseSummary(overrides: Partial<RuntimeTaskSessionSummary>): RuntimeTaskSessionSummary {
	return {
		taskId: "t-spi",
		state: "awaiting_review",
		mode: null,
		agentId: "claude",
		workspacePath: "/tmp/wt",
		pid: null,
		startedAt: 1,
		updatedAt: 2,
		lastOutputAt: null,
		reviewReason: "exit",
		exitCode: 0,
		lastHookAt: null,
		latestHookActivity: null,
		turnOwner: "user",
		liveness: "exited",
		userTurnKind: "review",
		...overrides,
	};
}

describe("HarnessPortabilityAdapter SPI (L0–L4) 框架与 Wave 2b 扩展插槽", () => {
	it("内建注册表精确声明 Claude(L4)、Codex(L3)、Fallback(L1) 与退役 Cline(L0) 能力与阻塞项", async () => {
		const registry = createHarnessPortabilityAdapterRegistry();

		const claude = registry.getAdapter("claude");
		expect(claude?.capabilities.tier).toBe("L4");
		expect(claude?.capabilities.supportsFileHistoryTransfer).toBe(true);
		expect(claude?.capabilities.supportsCanonicalPlanDualWrite).toBe(true);
		expect(claude?.auxiliaryArtifactSpecs?.map((s) => s.sideStoreLabel)).toContain("claude_file_history");
		expect(claude?.validateNativeSessionId(randomUUID())).toBe(true);
		expect(claude?.validateNativeSessionId("not-a-uuid")).toBe(false);

		const claudeForecast = forecastPeerTaskSessionContinuationWithAdapter(
			baseSummary({
				agentId: "claude",
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "claude",
					nativeSessionId: randomUUID(),
					transcriptPath: "/tmp/t.jsonl",
					observedAt: 10,
				},
			}),
			{ registry },
		);
		expect(claudeForecast.portabilityTier).toBe("L4");
		expect(claudeForecast.expectedContinuation).toBe("native_resume");

		const codex = registry.getAdapter("codex");
		expect(codex?.capabilities.tier).toBe("L3");
		expect(codex?.capabilities.supportsPrefixFastForwardMerge).toBe(true);
		expect(codex?.capabilities.supportsOnlineConsistentSnapshot).toBe(true);
		expect(codex?.capabilities.isolationScope).toBe("single_session_rollout_and_sqlite_family");

		const fallback = registry.getAdapter("cursor");
		expect(fallback?.capabilities.tier).toBe("L1");
		expect(fallback?.capabilities.degradationSummaryForLowerTier).toBeTruthy();
		const fallbackForecast = forecastPeerTaskSessionContinuationWithAdapter(
			baseSummary({
				agentId: "cursor",
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "cursor",
					nativeSessionId: "cursor-session-1",
					transcriptPath: null,
					observedAt: 10,
				},
			}),
			{ registry },
		);
		expect(fallbackForecast.portabilityTier).toBe("L1");
		expect(fallbackForecast.expectedContinuation).toBe("fresh_session");
		expect(fallbackForecast.degradationSummary).toBeTruthy();

		const retiredCline = registry.getAdapter("cline");
		expect(retiredCline?.capabilities.tier).toBe("L0");
		const clineBlockers = await retiredCline?.inspectReleaseBlockers?.({
			summary: baseSummary({ agentId: "cline" }),
			worktreePath: "/tmp/wt",
		});
		expect(clineBlockers?.some((b) => b.code === "retired_agent_session")).toBe(true);
	});

	it("CodexCrossInstanceConversationDivergedError 同时满足旧异常层级与统一 HarnessNativeConversationDivergedError 基类", () => {
		const id = randomUUID();
		const error = new CodexCrossInstanceConversationDivergedError("分叉", [
			{ nativeSessionId: id, reason: "target_transcript_bytes_diverged", detail: "rollout 哈希不一致" },
		]);
		expect(error instanceof CodexCrossInstanceConversationAlreadyPresentError).toBe(true);
		expect(error instanceof CodexCrossInstanceConversationDivergedError).toBe(true);
		expect(error instanceof HarnessNativeConversationDivergedError).toBe(true);
		expect(isHarnessNativeConversationDivergedError(error)).toBe(true);
		expect(error.agentId).toBe("codex");
	});

	it("零改动接入自定义 L2 适配器（模拟 Kimi 非 UUID 会话 ID 与只读历史降级）", async () => {
		const dir = await mkdtemp(join(tmpdir(), "kanban-spi-kimi-"));
		cleanupDirs.push(dir);
		const sourceTranscriptPath = join(dir, "kimi-source", "kimi_conv_2026_alpha.jsonl");
		await mkdir(join(dir, "kimi-source"), { recursive: true });
		await writeFile(sourceTranscriptPath, '{"role":"assistant","content":"kimi readonly history"}\n', "utf8");
		const targetReadOnlyRoot = join(dir, "kimi-target-readonly");

		const mockKimiAdapter: HarnessPortabilityAdapter = {
			agentId: "kimi",
			capabilities: {
				tier: "L2",
				isolationScope: "single_session_read_only_transcript",
				supportsNativeResume: false,
				supportsReadOnlyTranscriptImport: true,
				supportsFileHistoryTransfer: false,
				supportsCanonicalPlanDualWrite: false,
				supportsWorktreeAbsentReadOnlyImport: true,
				supportsPrefixFastForwardMerge: false,
				supportsOnlineConsistentSnapshot: true,
				supportsStandaloneLocalSessionEnumeration: false,
				degradationSummaryForLowerTier: "Kimi 仅支持 L2 只读历史迁移，目标设备需以交接摘要开启新会话。",
			},
			validateNativeSessionId: (id) => /^kimi_conv_[a-z0-9_]+$/u.test(id),
			forecastSessionContinuation: (summary, role = "main") => ({
				taskConversationSessionId: summary.taskId,
				role,
				agentId: "kimi",
				portabilityTier: "L2",
				expectedContinuation: "fresh_session",
				readOnlyHistoryPreserved: Boolean(summary.agentNativeConversationSessionIdentity),
				reason: "Kimi 保留只读历史，续聊时从交接摘要开启新会话。",
				degradationSummary: "Kimi 仅支持 L2 只读历史迁移。",
			}),
			listSourceTranscriptFilePaths: async ({ transcriptPath }) => (transcriptPath ? [transcriptPath] : []),
			exportNativeConversation: async (ctx) => {
				const identity = ctx.summary.agentNativeConversationSessionIdentity!;
				const metadata = {
					schemaVersion: 1 as const,
					formatKind: "adapter_generic" as const,
					agentId: "kimi" as const,
					taskConversationSessionId: ctx.summary.taskId,
					nativeSessionId: identity.nativeSessionId,
					readOnlyHistoryOnly: true,
				};
				const written = await writePortableFileSetArchive({
					outputPath: ctx.outputPath,
					metadata,
					files: [{ relativePath: "history.jsonl", sourcePath: identity.transcriptPath! }],
					archiveFormatVersion: ctx.archiveFormatVersion ?? 2,
					compressionEncoding: ctx.compressionEncoding ?? "identity",
				});
				return {
					agentId: "kimi",
					nativeSessionId: identity.nativeSessionId,
					byteLength: written.byteLength,
					metadata,
					readOnlyHistoryOnly: true,
				};
			},
			importNativeConversation: async (ctx) => {
				const destDir = join(targetReadOnlyRoot, ctx.expectedNativeSessionId);
				await mkdir(destDir, { recursive: true });
				await extractPortableFileSetArchive({
					archivePath: ctx.archivePath,
					targetRootDirectoryPath: destDir,
				});
				return {
					taskConversationSessionId: ctx.expectedTaskConversationSessionId,
					agentId: "kimi",
					identity: {
						sourceAgentId: "kimi",
						nativeSessionId: ctx.expectedNativeSessionId,
						transcriptPath: join(destDir, "history.jsonl"),
						observedAt: ctx.now,
					},
					readOnlyHistoryOnly: true,
				};
			},
		};

		const registry = createHarnessPortabilityAdapterRegistry();
		registry.registerAdapter(mockKimiAdapter);

		const summary = baseSummary({
			taskId: "t-kimi",
			agentId: "kimi",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "kimi",
				nativeSessionId: "kimi_conv_2026_alpha",
				transcriptPath: sourceTranscriptPath,
				observedAt: 100,
			},
		});
		const forecast = forecastPeerTaskSessionContinuationWithAdapter(summary, { registry });
		expect(forecast.portabilityTier).toBe("L2");
		expect(forecast.expectedContinuation).toBe("fresh_session");
		expect(forecast.readOnlyHistoryPreserved).toBe(true);

		const archivePath = join(dir, "kimi.archive");
		const exported = await exportPeerTaskNativeConversationArchive({
			summary,
			worktreePath: null,
			outputPath: archivePath,
			scratchDirectoryPath: join(dir, "export-scratch"),
			allowReadOnlyHistoryExport: true,
			registry,
		});
		expect(exported.readOnlyHistoryOnly).toBe(true);
		expect(exported.metadata.agentId).toBe("kimi");

		const imported = await importPeerTaskNativeConversationArchive({
			archivePath,
			targetWorktreePath: null,
			scratchDirectoryPath: join(dir, "import-scratch"),
			now: 200,
			expectedTaskConversationSessionId: "t-kimi",
			expectedNativeSessionId: "kimi_conv_2026_alpha",
			importOwnerKey: "owner-kimi",
			mode: "read_only_history_only",
			registry,
		});
		expect(imported.readOnlyHistoryOnly).toBe(true);
		expect(imported.identity.nativeSessionId).toBe("kimi_conv_2026_alpha");
		expect(await readFile(imported.identity.transcriptPath!, "utf8")).toContain("kimi readonly history");

		// RVF F12：活跃卡主会话 + 侧会话 L2 只读导入同时保留主会话 fresh_session 交接与只读 former_main 阅读器绑定，且侧会话保留一致 agentId
		const sideSummary = baseSummary({
			taskId: "t-kimi-side",
			agentId: "kimi",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "kimi",
				nativeSessionId: "kimi_conv_2026_side",
				transcriptPath: sourceTranscriptPath,
				observedAt: 110,
			},
			taskConversationSessionMetadata: {
				workspaceTaskId: "t-kimi",
				taskConversationSessionRole: "task_collaborator",
				taskConversationSessionContextSource: "started_from_scratch",
				parentTaskConversationSessionId: "t-kimi",
				mainSessionOriginTurnNumber: null,
				mainSessionOriginUserMessagePreview: null,
				latestUserMessagePreview: null,
			},
		});
		const builtL2 = buildPeerTaskImportedSessionSummaries({
			claimId: randomUUID(),
			sourceSummaries: [summary, sideSummary],
			sourceCardId: "t-kimi",
			targetCardId: "t-kimi",
			sourceMainTaskConversationSessionId: "t-kimi",
			targetWorktreePath: "/tmp/target-wt",
			importedNativeConversations: [
				imported,
				{
					...imported,
					taskConversationSessionId: "t-kimi-side",
					identity: { ...imported.identity, nativeSessionId: "kimi_conv_2026_side" },
				},
			],
			nativeConversationFailureReasonBySessionId: new Map(),
			isSessionIdOccupiedByAnotherTask: () => false,
			tightenTaskAgentPermissionMode: (m) => m,
			registry,
			now: 300,
		});
		expect(builtL2.mainSessionContinuation).toBe("fresh_session");
		expect(builtL2.notices.some((n) => n.code === "main_session_read_only_history_preserved")).toBe(true);
		expect(builtL2.notices.some((n) => n.code === "side_session_read_only_history_preserved")).toBe(true);
		const formerMainReadOnly = Object.values(builtL2.sessions).find(
			(s) =>
				s.taskId !== "t-kimi" &&
				s.taskConversationSessionMetadata?.taskConversationSessionRole === "task_collaborator" &&
				s.taskConversationSessionMetadata?.taskConversationSessionRoleAtCreation === "main" &&
				s.taskConversationSessionMetadata?.taskConversationSessionHasHeldMainResponsibility === true,
		);
		expect(formerMainReadOnly?.agentId).toBe("kimi");
		expect(formerMainReadOnly?.agentNativeConversationSessionIdentity?.nativeSessionId).toBe("kimi_conv_2026_alpha");
		expect(builtL2.sessions["t-kimi-side"]?.agentId).toBe("kimi");
		expect(builtL2.sessions["t-kimi-side"]?.agentNativeConversationSessionIdentity?.nativeSessionId).toBe(
			"kimi_conv_2026_side",
		);
	});

	it("RVF F10：Codex read_only_history_only 导入严格隔离至只读归档目录，绝不触碰活跃受管 CODEX_HOME", async () => {
		const dir = await mkdtemp(join(tmpdir(), "kanban-spi-codex-ro-"));
		cleanupDirs.push(dir);
		const isolatedHome = join(dir, "home");
		const liveCodexHome = join(dir, "live-codex-home");
		await mkdir(isolatedHome, { recursive: true });
		await mkdir(liveCodexHome, { recursive: true });
		vi.stubEnv("HOME", isolatedHome);
		vi.stubEnv("USERPROFILE", isolatedHome);
		vi.stubEnv("CODEX_HOME", liveCodexHome);

		const codexSessionId = randomUUID();
		const rolloutSource = join(dir, "rollout-source.jsonl");
		await writeFile(rolloutSource, '{"type":"event","payload":"codex readonly archive"}\n', "utf8");
		const archivePath = join(dir, "codex-ro.archive");
		const relTranscript = `sessions/2026/12/09/rollout-${codexSessionId}.jsonl`;
		await writePortableFileSetArchive({
			outputPath: archivePath,
			metadata: {
				schemaVersion: 1,
				agentId: "codex",
				taskConversationSessionId: "t-codex-done",
				nativeSessionId: codexSessionId,
				family: {
					schemaVersion: 1,
					rootNativeSessionId: codexSessionId,
					members: [{ nativeSessionId: codexSessionId, relativeTranscriptPath: relTranscript }],
				},
			},
			files: [{ relativePath: relTranscript, sourcePath: rolloutSource }],
			archiveFormatVersion: 2,
			compressionEncoding: "identity",
		});

		const imported = await importPeerTaskNativeConversationArchive({
			archivePath,
			targetWorktreePath: null,
			scratchDirectoryPath: join(dir, "scratch"),
			now: 500,
			expectedTaskConversationSessionId: "t-codex-done",
			expectedNativeSessionId: codexSessionId,
			importOwnerKey: "done-claim-ro",
			mode: "read_only_history_only",
		});
		expect(imported.readOnlyHistoryOnly).toBe(true);
		expect(imported.codexConversationStorageHomeDirectoryPath).toBeUndefined();
		expect(imported.identity.transcriptPath).toContain("codex-archived-read-only-conversations");
		expect(await readFile(imported.identity.transcriptPath!, "utf8")).toContain("codex readonly archive");
		expect(existsSync(join(liveCodexHome, "sessions"))).toBe(false);
	});

	it("零改动接入自定义 L4 适配器（模拟 Antigravity 单会话 SQLite 隔离导出、brain 附属目录与真实分叉拦截）", async () => {
		const dir = await mkdtemp(join(tmpdir(), "kanban-spi-agy-"));
		cleanupDirs.push(dir);
		const agySessionId = randomUUID();
		const otherSessionId = randomUUID();

		// 模拟源机全局 SQLite DB（含目标会话与另一个无关会话，验证单会话精准隔离）
		const sourceGlobalDbPath = join(dir, "agy-source", "state.sqlite");
		await mkdir(join(dir, "agy-source", "brain", agySessionId), { recursive: true });
		await writeFile(join(dir, "agy-source", "brain", agySessionId, "plan.md"), "# AGY Brain Plan\n", "utf8");
		const sourceDb = new Database(sourceGlobalDbPath);
		sourceDb.pragma("journal_mode = WAL");
		sourceDb.exec("CREATE TABLE conversations (id TEXT PRIMARY KEY, body TEXT NOT NULL)");
		sourceDb
			.prepare("INSERT INTO conversations (id, body) VALUES (?, ?)")
			.run(agySessionId, "target-session-payload");
		sourceDb
			.prepare("INSERT INTO conversations (id, body) VALUES (?, ?)")
			.run(otherSessionId, "unrelated-secret-session");

		const targetStoreRoot = join(dir, "agy-target");
		const mockAntigravityAdapter: HarnessPortabilityAdapter = {
			agentId: "antigravity",
			capabilities: {
				tier: "L4",
				isolationScope: "single_session_sqlite_and_companion_dir",
				supportsNativeResume: true,
				supportsReadOnlyTranscriptImport: true,
				supportsFileHistoryTransfer: true,
				supportsCanonicalPlanDualWrite: true,
				supportsWorktreeAbsentReadOnlyImport: true,
				supportsPrefixFastForwardMerge: false,
				supportsOnlineConsistentSnapshot: true,
				supportsStandaloneLocalSessionEnumeration: true,
				degradationSummaryForLowerTier: null,
			},
			validateNativeSessionId: (id) => /^[0-9a-f-]{36}$/iu.test(id),
			forecastSessionContinuation: (summary, role = "main") => ({
				taskConversationSessionId: summary.taskId,
				role,
				agentId: "antigravity",
				portabilityTier: "L4",
				expectedContinuation: summary.agentNativeConversationSessionIdentity ? "native_resume" : "fresh_session",
				readOnlyHistoryPreserved: Boolean(summary.agentNativeConversationSessionIdentity),
				reason: "Antigravity 单会话记录与 brain 资产可完整续接。",
				degradationSummary: null,
			}),
			listSourceTranscriptFilePaths: async () => [],
			exportNativeConversation: async (ctx) => {
				const id = ctx.summary.agentNativeConversationSessionIdentity!.nativeSessionId;
				const collapsedSnapshotPath = join(ctx.scratchDirectoryPath, "source-snapshot.sqlite");
				await ctx.createConsistentSqliteSnapshot({
					sourceDbPath: sourceGlobalDbPath,
					stagingDbPath: collapsedSnapshotPath,
					allowedSourceRootDirectoryPath: join(dir, "agy-source"),
				});
				const snapDb = new Database(collapsedSnapshotPath, { readonly: true, fileMustExist: true });
				const row = snapDb.prepare("SELECT id, body FROM conversations WHERE id = ?").get(id) as {
					id: string;
					body: string;
				};
				snapDb.close();
				const rowJsonPath = join(ctx.scratchDirectoryPath, "single-session-row.json");
				await writeFile(rowJsonPath, JSON.stringify(row), "utf8");
				const metadata = {
					schemaVersion: 1 as const,
					formatKind: "adapter_generic" as const,
					agentId: "antigravity" as const,
					taskConversationSessionId: ctx.summary.taskId,
					nativeSessionId: id,
				};
				const written = await writePortableFileSetArchive({
					outputPath: ctx.outputPath,
					metadata,
					files: [{ relativePath: "single-session-row.json", sourcePath: rowJsonPath }],
					archiveFormatVersion: 2,
					compressionEncoding: "identity",
				});
				return { agentId: "antigravity", nativeSessionId: id, byteLength: written.byteLength, metadata };
			},
			importNativeConversation: async (ctx) => {
				const extractDir = join(ctx.scratchDirectoryPath, "extract");
				await mkdir(extractDir, { recursive: true });
				await extractPortableFileSetArchive({
					archivePath: ctx.archivePath,
					targetRootDirectoryPath: extractDir,
				});
				const incoming = JSON.parse(await readFile(join(extractDir, "single-session-row.json"), "utf8")) as {
					id: string;
					body: string;
				};
				const destPath = join(targetStoreRoot, `${ctx.expectedNativeSessionId}.json`);
				if (existsSync(destPath)) {
					const existing = JSON.parse(await readFile(destPath, "utf8")) as { id: string; body: string };
					if (existing.body !== incoming.body) {
						throw new HarnessNativeConversationDivergedError(
							"Antigravity 目标会话与传入快照分叉",
							"antigravity",
							[
								{
									nativeSessionId: ctx.expectedNativeSessionId,
									reason: "body_mismatch",
									detail: "本地与源端分叉",
								},
							],
							ctx.expectedNativeSessionId,
						);
					}
				} else {
					await mkdir(targetStoreRoot, { recursive: true });
					await writeFile(destPath, JSON.stringify(incoming), "utf8");
				}
				return {
					taskConversationSessionId: ctx.expectedTaskConversationSessionId,
					agentId: "antigravity",
					identity: {
						sourceAgentId: "antigravity",
						nativeSessionId: ctx.expectedNativeSessionId,
						transcriptPath: destPath,
						observedAt: ctx.now,
					},
				};
			},
			auxiliaryArtifactSpecs: [
				{
					sideStoreLabel: "antigravity_brain_artifacts",
					displayName: "Antigravity Brain Artifacts",
					failureExportNoticeCode: "antigravity_brain_export_failed",
					failureImportNoticeCode: "antigravity_brain_import_failed",
					exportArchive: async (ctx) => {
						const agySessions = ctx.exportedNativeSessions.filter((s) => s.agentId === "antigravity");
						if (!agySessions.length) return null;
						const first = agySessions[0]!;
						const written = await writePortableFileSetArchive({
							outputPath: ctx.outputPath,
							metadata: { schemaVersion: 1, sessionIds: [first.nativeSessionId] },
							files: [
								{
									relativePath: `${first.nativeSessionId}/plan.md`,
									sourcePath: join(dir, "agy-source", "brain", first.nativeSessionId, "plan.md"),
								},
							],
							archiveFormatVersion: 2,
							compressionEncoding: "identity",
						});
						return { byteLength: written.byteLength };
					},
					importArchive: async (ctx) => {
						const destBrainDir = join(targetStoreRoot, "brain");
						await mkdir(destBrainDir, { recursive: true });
						await extractPortableFileSetArchive({
							archivePath: ctx.archivePath,
							targetRootDirectoryPath: destBrainDir,
						});
						return { notices: [] };
					},
				},
			],
			listLocalNativeSessions: async () => [
				{
					agentId: "antigravity",
					nativeSessionId: agySessionId,
					workingDirectoryPath: "/tmp/wt",
					updatedAtEpochMs: 1_000,
					transcriptFilePaths: [sourceGlobalDbPath],
					companionDirectoryPaths: [join(dir, "agy-source", "brain", agySessionId)],
				},
			],
		};

		try {
			const registry = createHarnessPortabilityAdapterRegistry();
			registry.registerAdapter(mockAntigravityAdapter);

			const summary = baseSummary({
				taskId: "t-agy",
				agentId: "antigravity",
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "antigravity",
					nativeSessionId: agySessionId,
					transcriptPath: sourceGlobalDbPath,
					observedAt: 50,
				},
			});

			const archivePath = join(dir, "agy.archive");
			await exportPeerTaskNativeConversationArchive({
				summary,
				worktreePath: null,
				outputPath: archivePath,
				scratchDirectoryPath: join(dir, "agy-exp-scratch"),
				consistencyMode: "online_consistent_snapshot",
				registry,
			});

			// 首次导入成功且不含其他无关会话
			const imported = await importPeerTaskNativeConversationArchive({
				archivePath,
				targetWorktreePath: null,
				scratchDirectoryPath: join(dir, "agy-imp-scratch-1"),
				now: 300,
				expectedTaskConversationSessionId: "t-agy",
				expectedNativeSessionId: agySessionId,
				importOwnerKey: "owner-agy",
				registry,
			});
			const importedRow = JSON.parse(await readFile(imported.identity.transcriptPath!, "utf8")) as {
				id: string;
				body: string;
			};
			expect(importedRow).toEqual({ id: agySessionId, body: "target-session-payload" });
			expect(existsSync(join(targetStoreRoot, `${otherSessionId}.json`))).toBe(false);

			// 附属 brain 资产导出与导入
			const brainArchivePath = join(dir, "agy-brain.archive");
			const brainSpec = mockAntigravityAdapter.auxiliaryArtifactSpecs![0]!;
			const exportedBrain = await brainSpec.exportArchive({
				exportedNativeSessions: [
					{
						taskConversationSessionId: "t-agy",
						agentId: "antigravity",
						nativeSessionId: agySessionId,
						transcriptPath: sourceGlobalDbPath,
					},
				],
				worktreePath: null,
				outputPath: brainArchivePath,
				maximumBytes: 1024 * 1024,
			});
			expect(exportedBrain?.byteLength).toBeGreaterThan(0);
			await brainSpec.importArchive({
				archivePath: brainArchivePath,
				importedNativeSessionIds: new Set([agySessionId]),
				targetWorkspaceId: "ws-t",
				targetTaskId: "t-agy",
				targetWorktreePath: null,
			});
			expect(await readFile(join(targetStoreRoot, "brain", agySessionId, "plan.md"), "utf8")).toContain(
				"AGY Brain Plan",
			);

			// 目标会话本地修改后再次导入：必须抛出 HarnessNativeConversationDivergedError，禁止覆盖
			await writeFile(
				imported.identity.transcriptPath!,
				JSON.stringify({ id: agySessionId, body: "diverged-local-edit" }),
				"utf8",
			);
			let caughtDivergence: unknown = null;
			try {
				await importPeerTaskNativeConversationArchive({
					archivePath,
					targetWorktreePath: null,
					scratchDirectoryPath: join(dir, "agy-imp-scratch-2"),
					now: 400,
					expectedTaskConversationSessionId: "t-agy",
					expectedNativeSessionId: agySessionId,
					importOwnerKey: "owner-agy",
					registry,
				});
			} catch (error) {
				caughtDivergence = error;
			}
			expect(caughtDivergence instanceof HarnessNativeConversationDivergedError).toBe(true);
			expect(isHarnessNativeConversationDivergedError(caughtDivergence)).toBe(true);

			// 独立非看板会话集合差枚举插槽
			const enumerated = await mockAntigravityAdapter.listLocalNativeSessions!({});
			expect(enumerated).toHaveLength(1);
			expect(enumerated[0]?.nativeSessionId).toBe(agySessionId);
		} finally {
			sourceDb.close();
		}
	});
});
