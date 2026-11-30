import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeExploratoryFindingEntry } from "../../../src/core/api-contract";
import {
	listAuthoredVerificationDefinitions,
	upsertAuthoredVerificationDefinition,
} from "../../../src/deployment/authored-verification-definitions";
import { getVerificationAssetsDir } from "../../../src/deployment/verification-assets";
import { rewriteExploratoryFindingsForPeerInstanceClaimTarget } from "../../../src/peer-kanban-instance-access/peer-task-side-stores/peer-task-exploratory-findings-transfer";
import {
	exportPeerTaskSideStoreArchive,
	importPeerTaskSideStoreArchive,
	type PeerTaskSideStoreImportContext,
	type PeerTaskSideStoreTransfer,
} from "../../../src/peer-kanban-instance-access/peer-task-side-stores/peer-task-side-store-transfer";
import { createPeerTaskSideStoreTransfers } from "../../../src/peer-kanban-instance-access/peer-task-side-stores/peer-task-side-store-transfers";
import { readExploratoryFindingEntries } from "../../../src/state/exploratory-findings-store";
import {
	mutateWorkspacePromptLibrary,
	readWorkspacePromptLibrarySnapshot,
} from "../../../src/state/prompt-library-store";
import { stageTaskVisualizationPublication } from "../../../src/task-visualization-artifacts/stage-task-visualization-publication";
import { taskVisualizationPublicationStagingSequencePath } from "../../../src/task-visualization-artifacts/task-visualization-artifact-storage-paths";
import { TaskVisualizationArtifactStore } from "../../../src/task-visualization-artifacts/task-visualization-artifact-store";
import { createExploratoryApi } from "../../../src/trpc/exploratory-api";
import {
	readTaskCommitIntegrationProvenanceEntryForPeerInstanceClaimExport,
	recordTaskWorktreeCreationCommitProvenance,
} from "../../../src/workspace/task-commit-integration-provenance";
import { createTempDir } from "../../utilities/temp-dir";

// A 与 B 用两个 HOME 模拟两台机器：导出时 HOME 指向 A，导入时指向 B。
let fixture: ReturnType<typeof createTempDir>;
let homeA: string;
let homeB: string;

beforeEach(async () => {
	fixture = createTempDir("kanban-peer-side-store-");
	homeA = join(fixture.path, "home-a");
	homeB = join(fixture.path, "home-b");
	await mkdir(homeA, { recursive: true });
	await mkdir(homeB, { recursive: true });
});
afterEach(() => {
	vi.unstubAllEnvs();
	fixture.cleanup();
});

const SOURCE = { workspaceId: "ws-a", taskId: "task-a", taskIncarnationCreatedAtEpochMs: 1000 };
const SIDE_SESSION = "task-conversation-session-11111111-1111-4111-8111-111111111111";

function onMachine(home: string) {
	vi.stubEnv("HOME", home);
}

function importContext(overrides: Partial<PeerTaskSideStoreImportContext> = {}): PeerTaskSideStoreImportContext {
	const mapping: Record<string, string> = { [SOURCE.taskId]: "task-b", [SIDE_SESSION]: SIDE_SESSION };
	return {
		claimId: "11111111-2222-4333-8444-555555555555",
		sourcePersistentKanbanInstanceId: "instancea0001",
		sourceKanbanInstanceDisplayName: "机器 A",
		sourceTask: SOURCE,
		targetWorkspaceId: "ws-b",
		targetRepositoryPath: join(fixture.path, "repo-b"),
		targetTaskId: "task-b",
		targetTaskIncarnationCreatedAtEpochMs: 2000,
		mapTaskConversationSessionId: (sessionId) => mapping[sessionId] ?? null,
		isTargetTaskConversationSessionNativelyContinued: () => true,
		now: 5000,
		...overrides,
	};
}

function transferNamed(name: PeerTaskSideStoreTransfer["storeName"], findingsImporter = null) {
	const transfer = createPeerTaskSideStoreTransfers({ importExploratoryFindings: findingsImporter }).find(
		(candidate) => candidate.storeName === name,
	);
	if (!transfer) throw new Error(name);
	return transfer;
}

async function moveThroughArchive(
	transfer: PeerTaskSideStoreTransfer,
	context: PeerTaskSideStoreImportContext = importContext(),
) {
	onMachine(homeA);
	const archivePath = join(fixture.path, `${transfer.storeName}.archive`);
	const exported = await exportPeerTaskSideStoreArchive({
		transfer,
		context: {
			sourceWorkspaceId: SOURCE.workspaceId,
			sourceRepositoryPath: join(fixture.path, "repo-a"),
			sourceTaskId: SOURCE.taskId,
			sourceTaskIncarnationCreatedAtEpochMs: SOURCE.taskIncarnationCreatedAtEpochMs,
			sourceTaskConversationSessionIds: [SOURCE.taskId, SIDE_SESSION],
			scratchDirectoryPath: join(fixture.path, "export-scratch"),
		},
		outputPath: archivePath,
	});
	expect(exported).not.toBeNull();
	onMachine(homeB);
	const runImport = () =>
		importPeerTaskSideStoreArchive({
			transfer,
			context,
			archivePath,
			scratchDirectoryPath: join(fixture.path, `import-scratch-${transfer.storeName}`),
		});
	return { runImport };
}

describe("任务作用域的 prompts", () => {
	it("按会话映射分桶、保留字段与已用证据（改写到本机）；重放不重复；同 id 在别的桶时换确定 id", async () => {
		onMachine(homeA);
		await mutateWorkspacePromptLibrary(
			SOURCE.workspaceId,
			{ kind: "upsert_prompt", promptId: "prompt-main", text: "主会话草稿", scope: "task", taskId: SOURCE.taskId },
			100,
		);
		await mutateWorkspacePromptLibrary(
			SOURCE.workspaceId,
			{ kind: "upsert_prompt", promptId: "prompt-side", text: "侧会话草稿", scope: "task", taskId: SIDE_SESSION },
			100,
		);
		await mutateWorkspacePromptLibrary(
			SOURCE.workspaceId,
			{
				kind: "mark_prompt_used_from_user_prompt_match",
				promptId: "prompt-main",
				expectedPromptTextSha256: createHash("sha256").update("主会话草稿").digest("hex"),
				expectedIgnoreUserPromptsSubmittedAtOrBeforeEpochMs: null,
				evidence: {
					workspaceId: SOURCE.workspaceId,
					taskId: SOURCE.taskId,
					sourceAgentId: "claude",
					nativeSessionId: "native-1",
					userPromptMessageId: "message-1",
					userPromptSubmittedAtEpochMs: 150,
					matchKind: "normalized_exact",
				},
			},
			160,
		);
		const sourceLibrary = await readWorkspacePromptLibrarySnapshot(SOURCE.workspaceId);
		const sourceMain = sourceLibrary.taskScopedPromptsByTaskId[SOURCE.taskId]?.[0];

		// B 上另一张卡已经占着 prompt-side 这个 id（A→B→A 的情形）。
		onMachine(homeB);
		await mutateWorkspacePromptLibrary(
			"ws-b",
			{ kind: "upsert_prompt", promptId: "prompt-side", text: "别的卡", scope: "task", taskId: "other-task" },
			100,
		);
		const { runImport } = await moveThroughArchive(transferNamed("task_scoped_prompts"));
		await runImport();
		await runImport();
		const library = await readWorkspacePromptLibrarySnapshot("ws-b");
		const main = library.taskScopedPromptsByTaskId["task-b"];
		expect(main).toHaveLength(1);
		expect(sourceMain?.draftUsage?.matchEvidence?.taskId).toBe(SOURCE.taskId);
		expect(main?.[0]).toMatchObject({ id: "prompt-main", text: "主会话草稿", createdAt: sourceMain?.createdAt });
		expect(main?.[0]?.draftUsage).toMatchObject({
			markedUsedAtEpochMs: 160,
			matchEvidence: { workspaceId: "ws-b", taskId: "task-b", nativeSessionId: "native-1" },
		});
		const side = library.taskScopedPromptsByTaskId[SIDE_SESSION];
		expect(side).toHaveLength(1);
		expect(side?.[0]?.text).toBe("侧会话草稿");
		expect(side?.[0]?.id).not.toBe("prompt-side");
		expect(library.taskScopedPromptsByTaskId["other-task"]?.[0]?.text).toBe("别的卡");
	});
});

describe("任务作用域的 prompts（全新对话）", () => {
	it("会话的原生对话没迁过来时，只保留「已用」标记，不带指向来源消息的证据", async () => {
		onMachine(homeA);
		await mutateWorkspacePromptLibrary(
			SOURCE.workspaceId,
			{ kind: "upsert_prompt", promptId: "prompt-main", text: "主会话草稿", scope: "task", taskId: SOURCE.taskId },
			100,
		);
		await mutateWorkspacePromptLibrary(
			SOURCE.workspaceId,
			{
				kind: "mark_prompt_used_from_user_prompt_match",
				promptId: "prompt-main",
				expectedPromptTextSha256: createHash("sha256").update("主会话草稿").digest("hex"),
				expectedIgnoreUserPromptsSubmittedAtOrBeforeEpochMs: null,
				evidence: {
					workspaceId: SOURCE.workspaceId,
					taskId: SOURCE.taskId,
					sourceAgentId: "kimi",
					nativeSessionId: "native-1",
					userPromptMessageId: "message-1",
					userPromptSubmittedAtEpochMs: 150,
					matchKind: "normalized_exact",
				},
			},
			160,
		);
		const { runImport } = await moveThroughArchive(
			transferNamed("task_scoped_prompts"),
			importContext({ isTargetTaskConversationSessionNativelyContinued: () => false }),
		);
		await runImport();
		const [entry] = (await readWorkspacePromptLibrarySnapshot("ws-b")).taskScopedPromptsByTaskId["task-b"] ?? [];
		expect(entry?.draftUsage?.markedUsedAtEpochMs).toBe(160);
		expect(entry?.draftUsage?.matchEvidence).toBeUndefined();
	});
});

describe("Exploratory findings", () => {
	const finding = (overrides: Partial<RuntimeExploratoryFindingEntry>): RuntimeExploratoryFindingEntry => ({
		findingId: "finding-1",
		findingTitle: "结论",
		findingBodyMarkdown: "正文",
		findingStatus: "active",
		supersededByFindingId: null,
		findingGenerationSource: "user_saved",
		provenanceLinks: [
			{
				linkKind: "turn_anchor",
				conversationSessionTaskId: SOURCE.taskId,
				turnNumber: 3,
				turnCheckpointCommit: "abc",
			},
		],
		originConversationSessionTaskId: SOURCE.taskId,
		createdAt: 10,
		updatedAt: 20,
		...overrides,
	});

	it("改写：只留指向这张卡会话的链接、checkpoint 置空、取代关系在批内闭合", () => {
		const rewritten = rewriteExploratoryFindingsForPeerInstanceClaimTarget(
			[
				finding({
					findingStatus: "superseded",
					supersededByFindingId: "finding-not-moved",
					provenanceLinks: [
						{
							linkKind: "turn_anchor",
							conversationSessionTaskId: SOURCE.taskId,
							turnNumber: 3,
							turnCheckpointCommit: "abc",
						},
						{
							linkKind: "session_level",
							conversationSessionTaskId: "another-card",
							turnNumber: null,
							turnCheckpointCommit: null,
						},
					],
				}),
				finding({
					findingId: "finding-elsewhere",
					provenanceLinks: [
						{
							linkKind: "session_level",
							conversationSessionTaskId: "another-card",
							turnNumber: null,
							turnCheckpointCommit: null,
						},
					],
				}),
			],
			(sessionId) => (sessionId === SOURCE.taskId ? "task-b" : null),
			() => true,
		);
		expect(rewritten).toHaveLength(1);
		expect(rewritten[0]).toMatchObject({
			supersededByFindingId: null,
			// 取代者没迁过来：已不是当前结论，又无取代者可指，改为已归档。
			findingStatus: "archived",
			originConversationSessionTaskId: "task-b",
			provenanceLinks: [{ conversationSessionTaskId: "task-b", turnNumber: 3, turnCheckpointCommit: null }],
		});
	});

	it("本机会话是全新对话（原生对话没迁过来）时，轮次锚降为会话级", () => {
		const [rewritten] = rewriteExploratoryFindingsForPeerInstanceClaimTarget(
			[finding({})],
			(sessionId) => (sessionId === SOURCE.taskId ? "task-b" : null),
			() => false,
		);
		expect(rewritten?.provenanceLinks).toEqual([
			{
				linkKind: "session_level",
				conversationSessionTaskId: "task-b",
				turnNumber: null,
				turnCheckpointCommit: null,
			},
		]);
	});

	it("轮次锚的 checkpoint 提交随认领迁过来、本机这个会话的 checkpoint 里有它时沿用，否则置空", () => {
		const map = (sessionId: string) => (sessionId === SOURCE.taskId ? "task-b" : null);
		const retained = (targetSessionId: string, commit: string) => targetSessionId === "task-b" && commit === "abc";
		const [kept] = rewriteExploratoryFindingsForPeerInstanceClaimTarget([finding({})], map, () => true, retained);
		expect(kept?.provenanceLinks).toEqual([
			{ linkKind: "turn_anchor", conversationSessionTaskId: "task-b", turnNumber: 3, turnCheckpointCommit: "abc" },
		]);
		const [dropped] = rewriteExploratoryFindingsForPeerInstanceClaimTarget(
			[
				finding({
					provenanceLinks: [
						{
							linkKind: "turn_anchor",
							conversationSessionTaskId: SOURCE.taskId,
							turnNumber: 3,
							turnCheckpointCommit: "not-moved",
						},
					],
				}),
			],
			map,
			() => true,
			retained,
		);
		expect(dropped?.provenanceLinks[0]?.turnCheckpointCommit).toBeNull();
	});

	it("第七个写点：保留状态与时间，重放跳过，同 id 被别的条目占着时换确定 id 并改写取代关系", async () => {
		onMachine(homeB);
		const broadcasts: number[] = [];
		const api = createExploratoryApi({
			onExploratoryFindingsUpdated: (_workspaceId, findings) => broadcasts.push(findings.length),
			loadExplorationThreadGraphProjection: async () => {
				throw new Error("unused");
			},
			requestExplorationThreadGraphMaintenance: async () => {
				throw new Error("unused");
			},
		});
		// 本机已有一条同 id、但不是这次认领导入的 finding。
		await api.importFindingsFromPeerInstanceClaim("ws-b", {
			claimId: "other-claim",
			sourcePersistentKanbanInstanceId: "instancec0001",
			findings: [finding({ findingId: "finding-old" })],
		});
		const batch = [
			finding({ findingId: "finding-old", findingStatus: "superseded", supersededByFindingId: "finding-new" }),
			finding({ findingId: "finding-new", createdAt: 30, updatedAt: 40 }),
		].map((entry) => ({
			...entry,
			provenanceLinks: [
				{
					linkKind: "session_level" as const,
					conversationSessionTaskId: "task-b",
					turnNumber: null,
					turnCheckpointCommit: null,
				},
			],
		}));
		const input = { claimId: "claim-1", sourcePersistentKanbanInstanceId: "instancea0001", findings: batch };
		expect(await api.importFindingsFromPeerInstanceClaim("ws-b", input)).toEqual({ importedFindingCount: 2 });
		expect(await api.importFindingsFromPeerInstanceClaim("ws-b", input)).toEqual({ importedFindingCount: 0 });
		const entries = await readExploratoryFindingEntries("ws-b");
		expect(entries).toHaveLength(3);
		const remapped = entries.find(
			(entry) =>
				entry.importedFromPeerInstanceClaim?.claimId === "claim-1" &&
				entry.importedFromPeerInstanceClaim.sourceFindingId === "finding-old",
		);
		expect(remapped?.findingId).not.toBe("finding-old");
		expect(remapped).toMatchObject({ findingStatus: "superseded", supersededByFindingId: "finding-new" });
		expect(entries.find((entry) => entry.findingId === "finding-new")).toMatchObject({
			createdAt: 30,
			updatedAt: 40,
		});
		expect(broadcasts).toHaveLength(2);
	});
});

describe("部署后验证定义", () => {
	const verificationId = "0d5c2d8e-6a1b-4c3d-9e8f-123456789abc";
	const missingEntrypointVerificationId = "1d5c2d8e-6a1b-4c3d-9e8f-123456789abc";

	it("带资产迁到本机卡，资产目录改成本机的；重放不重新注册；脚本入口逃出资产目录时拒绝", async () => {
		onMachine(homeA);
		await mkdir(getVerificationAssetsDir(verificationId), { recursive: true });
		await writeFile(join(getVerificationAssetsDir(verificationId), "check.sh"), "#!/bin/sh\nexit 0\n");
		await writeFile(join(getVerificationAssetsDir(verificationId), "helper.sh"), "#!/bin/sh\nexit 0\n", {
			mode: 0o755,
		});
		// 第二条带脚本的定义，入口文件却不在资产目录里：不应注册。
		await upsertAuthoredVerificationDefinition(
			{
				verificationId: missingEntrypointVerificationId,
				workspaceId: SOURCE.workspaceId,
				taskId: SOURCE.taskId,
				kind: "automated_script",
				label: "缺入口",
				guidance: null,
				script: { entrypoint: "missing.sh", interpreter: "bash", timeoutMs: 1000 },
				cleanup: { mode: "retain", assetsDir: null, manualSteps: [] },
				createdAtIso: "2026-11-28T00:00:00.000Z",
			},
			"2026-11-28T00:00:00.000Z",
		);
		await upsertAuthoredVerificationDefinition(
			{
				verificationId,
				workspaceId: SOURCE.workspaceId,
				taskId: SOURCE.taskId,
				kind: "automated_script",
				label: "跑一遍",
				guidance: null,
				script: { entrypoint: "check.sh", interpreter: "bash", timeoutMs: 1000 },
				cleanup: { mode: "automatic", assetsDir: getVerificationAssetsDir(verificationId), manualSteps: [] },
				createdAtIso: "2026-11-28T00:00:00.000Z",
			},
			"2026-11-28T00:00:00.000Z",
		);
		const { runImport } = await moveThroughArchive(transferNamed("post_deploy_verification_definitions"));
		const first = await runImport();
		expect(first.notices.join("\n")).toContain("缺入口");
		const listed = await listAuthoredVerificationDefinitions({ workspaceId: "ws-b", taskId: "task-b" }, "now");
		expect(listed).toHaveLength(1);
		const [imported] = listed;
		// id 由 claimId 推出：并发的两次认领不会争同一个 id。
		expect(imported?.label).toBe("跑一遍");
		expect(imported?.verificationId).not.toBe(verificationId);
		const importedAssets = getVerificationAssetsDir(imported?.verificationId ?? "");
		expect(imported?.cleanup.assetsDir).toBe(importedAssets);
		expect(imported?.cleanup.assetsDir?.startsWith(homeB)).toBe(true);
		expect(await readFile(join(importedAssets, "check.sh"), "utf8")).toContain("exit 0");
		expect((await stat(join(importedAssets, "helper.sh"))).mode & 0o100).not.toBe(0);
		await runImport();
		const again = await listAuthoredVerificationDefinitions({ workspaceId: "ws-b", taskId: "task-b" }, "now");
		expect(again).toHaveLength(1);
		expect(again[0]?.authoredVerificationDefinitionRegistrationId).toBe(
			imported?.authoredVerificationDefinitionRegistrationId,
		);
	});
});

describe("commit provenance", () => {
	it("来源的世代换到本机卡上（替换物化时的占位世代），重放跳过", async () => {
		onMachine(homeA);
		await recordTaskWorktreeCreationCommitProvenance({
			workspaceId: SOURCE.workspaceId,
			taskId: SOURCE.taskId,
			baseRef: "main",
			initialBaseCommit: "a".repeat(40),
			recordedAt: 100,
		});
		const source = await readTaskCommitIntegrationProvenanceEntryForPeerInstanceClaimExport(
			SOURCE.workspaceId,
			SOURCE.taskId,
		);
		onMachine(homeB);
		await recordTaskWorktreeCreationCommitProvenance({
			workspaceId: "ws-b",
			taskId: "task-b",
			baseRef: "main",
			initialBaseCommit: "b".repeat(40),
			recordedAt: 200,
		});
		const { runImport } = await moveThroughArchive(transferNamed("task_commit_integration_provenance"));
		await runImport();
		await runImport();
		const target = (await readTaskCommitIntegrationProvenanceEntryForPeerInstanceClaimExport("ws-b", "task-b")) as {
			taskId: string;
			incarnations: Array<{ incarnationId: string }>;
		};
		expect(target.taskId).toBe("task-b");
		expect(target.incarnations).toEqual((source as { incarnations: unknown[] }).incarnations);
	});
});

describe("任务可视化", () => {
	it("全部修订按本机卡改写归属与署名，序号抬到不低于导入的；重放不重复", async () => {
		onMachine(homeA);
		const storeA = new TaskVisualizationArtifactStore(join(homeA, ".cline", "kanban"));
		const htmlPath = join(fixture.path, "page.html");
		const publish = async (body: string) => {
			await writeFile(htmlPath, `<!doctype html><html><head></head><body>${body}</body></html>`);
			const staged = await stageTaskVisualizationPublication({
				runtimeHomeDirectoryPath: storeA.runtimeHomeDirectoryPath,
				workspaceId: SOURCE.workspaceId,
				workspaceRepositoryPath: join(fixture.path, "repo-a"),
				taskId: SOURCE.taskId,
				title: "图",
				sourceHtmlFilePath: htmlPath,
				visualizationArtifactKey: "chart",
				sourceConversationSessionId: SOURCE.taskId,
				previewRequestMode: "always",
			});
			return await storeA.acceptPublication(
				SOURCE.workspaceId,
				join(fixture.path, "repo-a"),
				staged.publicationRequestId,
				"要迁走的任务",
			);
		};
		await publish("v1");
		const second = await publish("v2");
		expect(second.artifact.versionNumber).toBe(2);
		// 再发布回第一次的内容：修订目录沿用第一次的，登记表里的当前版本是 3。
		const third = await publish("v1");
		expect(third.artifact.versionNumber).toBe(3);

		const storeB = new TaskVisualizationArtifactStore(join(homeB, ".cline", "kanban"));
		const { runImport } = await moveThroughArchive(transferNamed("task_visualization_artifacts"));
		await runImport();
		await runImport();
		const registry = await storeB.readRegistry("ws-b", "task-b");
		expect(registry.previewRequests).toEqual([]);
		expect(registry.artifacts).toHaveLength(1);
		const latest = registry.artifacts[0];
		expect(latest).toMatchObject({
			workspaceId: "ws-b",
			taskId: "task-b",
			versionNumber: 3,
			sourceConversationSessionId: "task-b",
		});
		if (!latest) throw new Error("missing artifact");
		const entry = await storeB.readRevisionFile(latest, latest.entryHtmlRelativePath);
		const html = entry.content.toString("utf8");
		expect(html).toContain("v1");
		expect(html).toContain('data-task-id="task-b"');
		expect(html).not.toContain('data-task-id="task-a"');
		const sequencePath = taskVisualizationPublicationStagingSequencePath(
			storeB.runtimeHomeDirectoryPath,
			"ws-b",
			"task-b",
		);
		const sequence = Number(await readFile(sequencePath, "utf8"));
		expect(sequence).toBeGreaterThanOrEqual(latest.latestSourcePublicationStagingSequence ?? 0);
		// 登记写完、抬序号之前中断：重放跳过已登记的图，序号照样抬上去。
		await rm(sequencePath);
		await runImport();
		expect(Number(await readFile(sequencePath, "utf8"))).toBe(sequence);
	});
});
