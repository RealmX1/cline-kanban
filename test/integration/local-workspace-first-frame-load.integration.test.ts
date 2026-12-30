import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createDefaultAcpSummary } from "../../src/acp-client-session/acp-session-state";
import { loadGlobalRuntimeConfig, loadRuntimeConfig } from "../../src/config/runtime-config";
import type { RuntimeStateStreamMessage } from "../../src/core/api-contract";
import { mergeSummaryWithFacets } from "../../src/core/session-activity";
import {
	DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR,
	waitForPendingDiagnosticEventJournalWrites,
} from "../../src/diagnostics/rotating-jsonl-diagnostic-event-journal";
import { createRuntimeStateHub } from "../../src/server/runtime-state-hub";
import { createWorkspaceRegistry } from "../../src/server/workspace-registry";
import { loadWorkspaceContext, loadWorkspaceState, saveWorkspaceState } from "../../src/state/workspace-state";
import { workspaceMetadataGitSpawnConcurrencyLimiter } from "../../src/workspace/git-concurrency";
import { probeGitWorkspaceState } from "../../src/workspace/git-sync";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { TASK_MUTATION_INTENT_FOR_TEST_FIXTURE } from "../utilities/task-mutation-intent-for-test-fixture";

async function receiveSnapshot(url: string) {
	const started = performance.now();
	const client = new WebSocket(url);
	try {
		const [data] = await once(client, "message", { signal: AbortSignal.timeout(20_000) });
		const message = JSON.parse(data.toString()) as RuntimeStateStreamMessage;
		const elapsed = performance.now() - started;
		if (message.type !== "state_snapshot_v2") throw new Error(`意外首帧 ${message.type}`);
		const workspace = message.snapshot.workspaceState;
		if (!workspace) throw new Error("首帧无工作区");
		expect(workspace.board.columns.flatMap((column) => column.cards)).toHaveLength(330);
		const sessions = Object.values(workspace.sessions);
		expect(sessions).toHaveLength(1_000);
		expect(sessions.filter((session) => session.liveness === "live")).toHaveLength(18);
		return elapsed;
	} finally {
		client.terminate();
	}
}

// 显式启用的隔离性能对照。保留真实 registry、Git、快照日志和本地 WS，模拟活体会话摘要，不启动 agent。
it.runIf(Boolean(process.env.KANBAN_FIRST_FRAME_MEASUREMENT_PATH))(
	"330 卡、1000 会话与 18 条活体覆盖下，后台 Git 积压期间本机首帧可用",
	{ timeout: 180_000 },
	async () => {
		const output = process.env.KANBAN_FIRST_FRAME_MEASUREMENT_PATH;
		if (!output) throw new Error("缺少性能采样路径");
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const home = fixture.isolatedHomeDirectoryPath;
		vi.stubEnv("HOME", home);
		vi.stubEnv("USERPROFILE", home);
		vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(home, "relations"));
		vi.stubEnv(DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR_ENV_VAR, join(home, "diagnostics"));
		try {
			const repository = fixture.createNonBareRepository({
				repositoryDirectoryName: "first-frame",
				initialBranchName: "main",
			});
			const path = repository.repositoryPath;
			await writeFile(join(path, "README.md"), "隔离首帧压力样本");
			repository.commitAllRepositoryFilesAtDate({
				message: "初始语料",
				authorAndCommitterIsoDate: "2026-01-01T00:00:00Z",
			});
			const { workspaceId } = await loadWorkspaceContext(path);
			const state = await loadWorkspaceState(path);
			const cards = state.board.columns.find((column) => column.id === "in_progress")?.cards;
			if (!cards) throw new Error("工作区缺少进行中列");
			const rows = Array.from({ length: 1_000 }, (_, index) => {
				const taskId = `sample-${index}`;
				if (index < 330)
					cards.push({
						id: taskId,
						title: taskId,
						prompt: "固定合成负载".repeat(120),
						baseRef: "main",
						startInPlanMode: false,
						createdAt: 1000 + index,
						updatedAt: 1000 + index,
					});
				return { ...createDefaultAcpSummary(taskId, "omp"), updatedAt: 1000 + index };
			});
			const sessions = Object.fromEntries(rows.map((row) => [row.taskId, row]));
			await saveWorkspaceState(path, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, {
				board: state.board,
				sessions,
				expectedRevision: state.revision,
			});
			const live = rows.slice(0, 18).map((row) =>
				mergeSummaryWithFacets(row, {
					turnOwner: "agent",
					liveness: "live",
					userTurnKind: null,
					startedAt: 2_000,
					updatedAt: 2_000,
				}),
			);
			const registry = await createWorkspaceRegistry({
				cwd: home,
				loadGlobalRuntimeConfig,
				loadRuntimeConfig,
				hasGitRepository: () => false,
				listConversationTaskSessionSummariesForWorkspace: () => live,
			});
			const hub = createRuntimeStateHub({ workspaceRegistry: registry });
			const server = createServer();
			try {
				server.on("upgrade", (request, socket, head) =>
					hub.handleUpgrade(request, socket, head, {
						requestedWorkspaceId: workspaceId,
						initialWorkspaceMetadataProbeScope: {
							workspaceMetadataProbeScopeKind: "focused_task_worktrees_plus_auto_review_tasks_in_review_column",
							focusedTaskIds: [],
						},
					}),
				);
				server.listen(0, "127.0.0.1");
				await once(server, "listening");
				const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/runtime/ws?stateProtocolVersion=2`;
				const firstMs = await receiveSnapshot(url);
				const reconnectMs: number[] = [];
				for (let iteration = 0; iteration < 20; iteration++) {
					const backlog = Promise.all(
						live.map(() =>
							workspaceMetadataGitSpawnConcurrencyLimiter(() =>
								probeGitWorkspaceState(path, { knownRepoRoot: path }),
							),
						),
					);
					const [, elapsed] = await Promise.all([backlog, receiveSnapshot(url)]);
					reconnectMs.push(elapsed);
				}
				const sorted = [...reconnectMs].sort((a, b) => a - b);
				await writeFile(output, JSON.stringify({ firstMs, reconnectMs, p95Ms: sorted[18], maximumMs: sorted[19] }));
			} finally {
				await hub.close();
				await new Promise<void>((done) => server.close(() => done()));
				for (const workspace of registry.listManagedWorkspaces()) workspace.terminalManager.dispose();
			}
		} finally {
			await waitForPendingDiagnosticEventJournalWrites();
			vi.unstubAllEnvs();
		}
	},
);
