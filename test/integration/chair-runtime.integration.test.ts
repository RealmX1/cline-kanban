import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import type { Credential } from "../../src/chair/grant";
import { LocalControl } from "../../src/chair/local";
import type { ChairAdministration } from "../../src/chair/owner";
import { receipt } from "../../src/chair/protocol";
import { registryPath } from "../../src/cockpit/registry";
import { loadGlobalRuntimeConfig, loadRuntimeConfig } from "../../src/config/runtime-config";
import type { RuntimeTaskSessionSummary } from "../../src/core/api-contract";
import {
	getKanbanRuntimeHost,
	getKanbanRuntimePort,
	setKanbanRuntimeHost,
	setKanbanRuntimePort,
} from "../../src/core/runtime-endpoint";
import {
	getTaskMessageInjectionLedgerPath,
	readTaskMessageInjectionLedger,
} from "../../src/core/task-message-injection-ledger";
import { generateInternalToken, INTERNAL_TOKEN_ENV } from "../../src/security/passcode-manager";
import type { QueuedTaskPromptDeliveryDispatcher } from "../../src/server/queued-task-prompt-delivery-dispatcher";
import { createRuntimeServer, type RuntimeServer } from "../../src/server/runtime-server";
import { createRuntimeStateHub } from "../../src/server/runtime-state-hub";
import { createWorkspaceRegistry } from "../../src/server/workspace-registry";
import { readWorkspaceQueuedTaskPromptDeliverySnapshot } from "../../src/state/queued-task-prompt-delivery-store";
import {
	getWorkspaceDirectoryPath,
	loadWorkspaceBoardById,
	loadWorkspaceContext,
} from "../../src/state/workspace-state";
import { BROWSER_UTTERANCE_SCHEMA_VERSION, collectBrowserRecord } from "../../src/user-intent-records/browser-records";
import {
	formatDecisionReference,
	proposeDecision,
	reviseDecision,
} from "../../src/user-intent-records/decision-ledger";
import { createRecordsStorage } from "../../src/user-intent-records/records-storage";
import { loadTaskDecisionDependencies } from "../../src/user-intent-records/task-decision-dependencies";
import { loadUtteranceIndex } from "../../src/user-intent-records/utterance-index";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { replay } from "./chair-replay";

async function port() {
	const server = createServer();
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("无测试端口");
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return address.port;
}

function client(origin: string, token: string, grant?: Credential) {
	const child = spawn(process.execPath, [join(import.meta.dirname, "chair-client.mjs")], {
		cwd: homedir(),
		env: { HOME: homedir(), USERPROFILE: homedir() },
		stdio: ["pipe", "pipe", "ignore"],
	});
	const closed = once(child, "close");
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	child.stdin.write(
		`${JSON.stringify({ origin, token, grant: grant ? Buffer.from(JSON.stringify(grant)).toString("base64url") : undefined })}\n`,
	);
	return {
		async request(procedure: string, input: unknown, workspace?: string) {
			child.stdin.write(`${JSON.stringify({ procedure, input, workspace })}\n`);
			const line = await lines.next();
			if (line.done) throw new Error("隔离客户进程已退出");
			return JSON.parse(line.value) as {
				status: number;
				data?: { result?: string; taskId?: string; createdAt?: number; revision?: string };
				error?: string;
			};
		},
		async close() {
			child.stdin.end();
			if (child.exitCode === null) child.kill("SIGTERM");
			await closed;
		},
	};
}
function materialCount() {
	if (!existsSync(registryPath())) return 0;
	const db = new Database(registryPath(), { readonly: true });
	try {
		return db.prepare("SELECT count(*) FROM sources").pluck().get();
	} finally {
		db.close();
	}
}

it.each(["旧进程与换任", "本机委托与改口", "首启前重签", "未登记重签"])(
	"所属端实际写入 %s",
	async (scenario) => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		try {
			const root = fixture.isolatedHomeDirectoryPath;
			vi.stubEnv("HOME", root);
			vi.stubEnv("USERPROFILE", root);
			vi.stubEnv("KANBAN_DISPATCHED_WORK_MONITORING_STORAGE_ROOT", join(root, "monitoring"));
			const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "studio", initialBranchName: "main" });
			const path = repo.repositoryPath;
			writeFileSync(join(path, "sample.txt"), "sample");
			repo.commitAllRepositoryFilesAtDate({
				message: "样例基线",
				authorAndCommitterIsoDate: "2026-01-01T00:00:00Z",
			});
			const { workspaceId } = await loadWorkspaceContext(path);
			const host = getKanbanRuntimeHost(),
				originalPort = getKanbanRuntimePort();
			vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(root, "ledger"));
			vi.stubEnv("KANBAN_USER_INTENT_RECORDS_STORAGE_ROOT", join(root, "intent"));
			vi.stubEnv(INTERNAL_TOKEN_ENV, undefined);
			const token = generateInternalToken();
			const storage = createRecordsStorage(join(root, "intent"));
			const init = async () => {
				const text = "样例只导出两列。";
				await collectBrowserRecord(
					storage,
					{
						v: BROWSER_UTTERANCE_SCHEMA_VERSION,
						recordId: randomUUID(),
						channel: "conversation",
						instanceId: "sample",
						kind: "message",
						recordedAt: 1,
						browserSessionId: "local",
						entries: [{ text, composed: false }],
					},
					{ actor: "verified_browser", sessionId: "local", rejectText: () => false },
				);
				const { utterances } = await loadUtteranceIndex(storage);
				const decision = await proposeDecision(storage, utterances, {
					content: text,
					strength: "stated_on_its_own",
					quotes: [{ source: "utterance_index", utteranceId: utterances[0].utteranceId, quoteText: text }],
					recordedBy: null,
				});
				return formatDecisionReference(decision);
			};
			const reference = scenario === "本机委托与改口" ? "" : await init();
			const registry = await createWorkspaceRegistry({
				cwd: path,
				loadRuntimeConfig,
				loadGlobalRuntimeConfig,
				hasGitRepository: () => true,
			});
			const hub = createRuntimeStateHub({ workspaceRegistry: registry });
			const observer = vi.spyOn(hub, "registerQueuedTaskPromptDeliveryDispatchObserver");
			let runtime: RuntimeServer | undefined;
			const clients: ReturnType<typeof client>[] = [];
			try {
				setKanbanRuntimePort(await port());
				setKanbanRuntimeHost("127.0.0.1");
				const manager = await registry.ensureTerminalManagerForWorkspace(workspaceId, path);
				const summaries = new Map<string, RuntimeTaskSessionSummary>();
				const launches: string[] = [];
				const get = manager.getSummary.bind(manager);
				vi.spyOn(manager, "getSummary").mockImplementation((id) => summaries.get(id) ?? get(id));
				vi.spyOn(manager, "startTaskSession").mockImplementation(async (request) => {
					const summary: RuntimeTaskSessionSummary = {
						taskId: request.taskId,
						state: "running",
						agentId: "codex",
						turnOwner: "agent",
						liveness: "live",
						userTurnKind: null,
						workspacePath: request.cwd,
						pid: null,
						startedAt: Date.now(),
						updatedAt: Date.now(),
						lastOutputAt: null,
						reviewReason: null,
						exitCode: null,
						lastHookAt: null,
						latestHookActivity: null,
						latestTurnCheckpoint: null,
						previousTurnCheckpoint: null,
					};
					await request.beforeAgentProcessLaunch?.(summary);
					summaries.set(request.taskId, summary);
					launches.push(request.taskId);
					return summary;
				});
				let admin: ChairAdministration | undefined;
				let pause: undefined | (() => Promise<void>);
				runtime = await createRuntimeServer({
					chair: {
						workspaceId,
						ready: (a) => {
							admin = a;
						},
					},
					cockpitProviders: {
						delegation: async (ref) => ({
							...ref,
							initiator: "assistant",
							occurredAt: 20,
							basis: "示例",
							taskInstanceId: "sample",
						}),
						material: {
							verify: async (m) => {
								await pause?.();
								return m.receiptId === "trusted";
							},
							original: async () => null,
						},
					},
					cockpitWriteGrant: (req) =>
						req.headers["x-kanban-chair-grant"] && req.url === "/api/trpc/cockpit.registerMaterial"
							? { role: "handback", isCurrent: () => true }
							: undefined,
					workspaceRegistry: registry,
					runtimeStateHub: hub,
					warn: vi.fn(),
					ensureTerminalManagerForWorkspace: registry.ensureTerminalManagerForWorkspace,
					resolveInteractiveShellCommand: () => ({ binary: "/bin/sh", args: [] }),
					runCommand: async () => {
						throw new Error("不执行命令");
					},
					resolveProjectInputPath: (p) => p,
					assertPathIsDirectory: async () => {},
					hasGitRepository: () => true,
					disposeWorkspace: registry.disposeWorkspace,
					pickDirectoryPathFromSystemDialog: () => null,
					getUpdateStatus: () => ({
						currentVersion: "test",
						latestVersion: null,
						updateAvailable: false,
						updateTiming: null,
						installCommand: null,
					}),
					runUpdateNow: async () => {
						throw new Error("不执行更新");
					},
				});
				const control = admin as ChairAdministration | undefined;
				if (!control) throw new Error("未安装隔离授权");
				const connect = (grant?: Credential) => {
					const c = client(new URL(runtime?.url ?? "").origin, token, grant);
					clients.push(c);
					return c;
				};
				function issue(name: string) {
					if (!control) throw new Error("缺少目标管理器");
					const target: Credential[] = [];
					control.replace(name, control.current(), (p) => target.push(p));
					return connect(target[0]);
				}
				if (scenario === "本机委托与改口") {
					const issued: Credential[] = [];
					control.replace("local", null, (p) => issued.push(p));
					const c = connect(issued[0]);
					const auth = control.local(issued[0], {
						ownerAvailable: async () => true,
						verifyReporter: async (t, ref) =>
							launches.includes(t.taskId) && ["turn-1", "turn-2"].includes(ref) ? Date.now() : null,
					});
					await replay(root, workspaceId, storage, auth, async (input) => {
						const result = await c.request("chair.write", input, workspaceId);
						expect(result.status).toBe(200);
						return receipt.parse(result.data);
					});
					expect(launches).toHaveLength(1);
					const read = vi.spyOn(auth.host, "listWorkspaces");
					control.revoke(issued[0].grant);
					await expect(new LocalControl(storage, auth).patrol()).rejects.toThrow();
					expect(read).not.toHaveBeenCalled();
					return;
				}
				const ordinary = connect();
				const old = issue("one");
				const base = { version: 2, workspaceId, delegationId: randomUUID() };
				const creation = {
					...base,
					operationId: randomUUID(),
					kind: "create",
					reference,
					title: "核对导出",
					prompt: "核对样例的列名",
					startInPlanMode: true,
					baseRef: "main",
					permission: "ask_for_every_tool_use",
					modelId: "gpt-6.3-astra",
				};
				const write = (c: ReturnType<typeof client>, body: unknown) => c.request("chair.write", body, workspaceId);
				const count = async () =>
					(await loadWorkspaceBoardById(workspaceId)).columns.flatMap((c) => c.cards).length;
				const current = issue("two");
				const n = await count();
				expect((await write(ordinary, creation)).status).toBe(403);
				expect((await write(old, creation)).status).toBe(403);
				expect((await old.request("workspace.applyKanbanCliTaskBoardMutation", {}, workspaceId)).status).toBe(403);
				expect(await count()).toBe(n);
				const made = await write(current, creation);
				expect(made).toMatchObject({ status: 200, data: { result: "created" } });
				expect(await write(current, creation)).toEqual(made);
				expect(await count()).toBe(n + 1);
				const target = { ...base, taskId: made.data?.taskId, createdAt: made.data?.createdAt };
				const basis = { ...target, operationId: randomUUID(), kind: "register", references: [reference] };
				const start = { ...target, operationId: randomUUID(), kind: "start", references: [reference] };
				const send = {
					...target,
					operationId: randomUUID(),
					kind: "send",
					references: [reference],
					text: "请核对样例",
				};
				if (scenario.endsWith("重签")) {
					if (scenario === "首启前重签") expect((await write(current, basis)).status).toBe(200);
					const prompt = "样例只导出首列。";
					await collectBrowserRecord(
						storage,
						{
							v: BROWSER_UTTERANCE_SCHEMA_VERSION,
							recordId: randomUUID(),
							channel: "conversation",
							instanceId: "sample",
							kind: "message",
							recordedAt: 2,
							browserSessionId: "local",
							entries: [{ text: prompt, composed: false }],
						},
						{ actor: "verified_browser", sessionId: "local", rejectText: () => false },
					);
					const { utterances } = await loadUtteranceIndex(storage);
					const decisionId = reference.split("@")[0];
					const to = formatDecisionReference(
						await reviseDecision(storage, utterances, {
							decisionId,
							reason: "user_changed_decision",
							strength: "stated_on_its_own",
							content: prompt,
							quotes: [
								{
									source: "utterance_index",
									utteranceId: utterances.find((u) => u.text === prompt)?.utteranceId ?? "",
									quoteText: prompt,
								},
							],
							recordedBy: null,
						}),
					);
					expect((await write(current, start)).status).toBe(409);
					const revision = { ...target, operationId: randomUUID(), kind: "reissue", prompt, from: reference, to };
					expect(await write(current, revision)).toMatchObject({ status: 200, data: { result: "reissued" } });
					expect((await write(current, start)).status).toBe(409);
					expect(launches).toHaveLength(0);
					expect((await write(current, { ...start, operationId: randomUUID(), references: [to] })).status).toBe(
						200,
					);
					expect(launches).toEqual([target.taskId]);
					expect((await write(current, { ...revision, operationId: randomUUID() })).status).toBe(409);
					return;
				}
				const ledger = () =>
					readTaskMessageInjectionLedger(
						getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(workspaceId)),
					);
				const queue = async () =>
					Object.values((await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId)).entriesByTaskId).flat();
				const material = {
					workspaceId,
					taskId: target.taskId,
					taskCreatedAt: target.createdAt,
					instanceId: control.instanceId,
					candidate: "a".repeat(40),
					producer: "handback",
					state: "confirmed",
					operationId: randomUUID(),
					expectedRevision: null,
					eventAt: 10,
					conclusion: "合成核对记录",
					risks: [],
					untested: [],
					receiptId: "trusted",
					parts: [{ partId: "print", label: "样本", text: "两列" }],
				};
				const presentation = {
					instanceId: control.instanceId,
					operationId: randomUUID(),
					expectedRevision: null,
					conflictId: "sample",
					branch: "publishing",
					category: "direction",
					confidence: "多半",
					decisionReference: reference,
					quoteIndex: 0,
					from: 1,
					to: 100,
					timeZone: "UTC",
					basis: "样本",
					judgment: "列数不同",
					reason: "请核对",
					delegations: [
						{
							workspaceId,
							taskId: target.taskId,
							taskCreatedAt: target.createdAt,
							sourceId: "sample",
							version: "one",
						},
					],
				};
				for (const source of [ordinary, old]) {
					expect((await source.request("cockpit.putConflict", presentation)).status).toBe(403);
					for (const input of [basis, start, send]) expect((await write(source, input)).status).toBe(403);
					expect((await source.request("cockpit.registerMaterial", material)).status).toBe(403);
				}
				expect(
					(
						await ordinary.request(
							"taskCardAction.startTaskCardAgentSessionMovingItIntoInProgress",
							{ taskId: target.taskId },
							workspaceId,
						)
					).status,
				).toBe(403);
				expect(
					(
						await ordinary.request(
							"runtime.sendTaskChatMessage",
							{ taskId: target.taskId, text: "样例" },
							workspaceId,
						)
					).status,
				).toBe(403);
				expect(
					(
						await ordinary.request(
							"runtime.sendTaskChatMessage",
							{ taskId: "sample", text: "样例", source: "chief_of_staff" },
							workspaceId,
						)
					).status,
				).toBe(403);
				expect(launches).toHaveLength(0);
				expect((await loadTaskDecisionDependencies(storage)).dependencies).toHaveLength(0);
				expect(await ledger()).toHaveLength(0);
				expect(await queue()).toHaveLength(0);
				expect(materialCount()).toBe(0);
				expect((await write(current, start)).status).toBe(409);
				expect(await write(current, basis)).toMatchObject({ status: 200, data: { result: "registered" } });
				expect((await loadTaskDecisionDependencies(storage)).dependencies).toHaveLength(1);
				expect(await write(current, start)).toMatchObject({ status: 200, data: { result: "started" } });
				expect(launches).toEqual([target.taskId]);
				expect(await write(current, send)).toMatchObject({ status: 200, data: { result: "queued" } });
				expect(await write(current, send)).toMatchObject({ status: 200 });
				expect(await ledger()).toHaveLength(1);
				expect(await queue()).toHaveLength(1);
				const prior = control.current();
				if (!prior) throw new Error("缺少当前授权");
				let entered = () => {};
				const atProvider = new Promise<void>((ok) => {
					entered = ok;
				});
				let proceed = () => {};
				const resume = new Promise<void>((ok) => {
					proceed = ok;
				});
				pause = async () => {
					entered();
					await resume;
				};
				const inFlight = current.request("cockpit.registerMaterial", material);
				await Promise.race([
					atProvider,
					inFlight.then((value) => {
						throw new Error(`呈报未进入核验 ${value.status}`);
					}),
				]);
				control.revoke(prior);
				proceed();
				expect((await inFlight).status).toBe(403);
				expect(materialCount()).toBe(0);
				expect((await write(current, { ...send, operationId: randomUUID() })).status).toBe(403);
				const next = issue("three");
				expect(await next.request("cockpit.registerMaterial", material)).toMatchObject({ status: 200 });
				expect(materialCount()).toBe(1);
				expect(await next.request("cockpit.putConflict", presentation)).toMatchObject({ status: 200 });
				expect(materialCount()).toBe(2);
				expect((await write(next, send)).status).toBe(409);
				expect(await ledger()).toHaveLength(1);
				const dispatcher = observer.mock.calls[0][0] as QueuedTaskPromptDeliveryDispatcher;
				dispatcher.requestDispatchAttempt(workspaceId, String(target.taskId));
				await vi.waitFor(
					async () =>
						expect((await ledger())[0]).toMatchObject({
							terminal_delivery_status: "delivery_failed",
							terminal_delivery_failure_reason: "cancelled_before_delivery",
						}),
					{ timeout: 5000, interval: 50 },
				);
				expect(await write(next, { ...send, operationId: randomUUID() })).toMatchObject({
					status: 200,
					data: { result: "queued" },
				});
				expect(await ledger()).toHaveLength(2);
				const queued = (await queue()).filter((e) => e.deliveryState === "queued");
				expect(queued).toHaveLength(1);
				expect(queued[0]).toMatchObject({
					text: send.text,
					contextPrefix: "[Programmatic]\n",
					provenance: { author: "programmatic", initiator: "programmatic", evidence: "runtime" },
				});
				expect((await ledger())[1].prompt_sha256).toBe(createHash("sha256").update(send.text).digest("hex"));
				const id = String(target.taskId);
				const running = summaries.get(id);
				const finalGrant = control.current();
				if (!running || !finalGrant) throw new Error("未启动");
				const idle: RuntimeTaskSessionSummary = {
					...running,
					turnOwner: "user",
					userTurnKind: "review",
					reviewReason: "hook",
					runtimeSessionIncarnationId: randomUUID(),
					agentResponseGenerationTurnSequence: 2,
				};
				summaries.set(id, idle);
				vi.spyOn(manager, "listSummaries").mockReturnValue([idle]);
				const writes: string[] = [];
				let dispatch: Promise<void> | undefined;
				vi.spyOn(manager, "submitTaskChatInputWhenReady").mockImplementation((_taskId, text, options) => {
					dispatch = (async () => {
						const validate = options?.validateBeforeTerminalWrite;
						if (!validate?.submitted) throw new Error("缺少投递围栏");
						await validate("before_first_transport_write");
						expect(() => control.revoke(finalGrant)).toThrow();
						writes.push(text);
						validate.submitted();
						control.revoke(finalGrant);
						options?.onDeliveryOutcome?.({ status: "delivered_and_submit_confirmed", reason: null });
					})();
					return idle;
				});
				dispatcher.requestDispatchAttempt(workspaceId, id);
				await vi.waitFor(() => expect(dispatch).toBeDefined(), { timeout: 5000 });
				await dispatch;
				expect(writes).toEqual([`[Programmatic]\n${send.text}`]);
				await vi.waitFor(
					async () => expect((await ledger())[1].terminal_delivery_status).toBe("delivered_and_submit_confirmed"),
					{ timeout: 5000 },
				);
			} finally {
				await Promise.all(clients.map((c) => c.close()));
				await runtime?.close();
				vi.restoreAllMocks();
				registry.disposeWorkspace(workspaceId, { stopTerminalSessions: true });
				setKanbanRuntimeHost(host);
				setKanbanRuntimePort(originalPort);
			}
		} finally {
			vi.unstubAllEnvs();
			fixture.cleanup();
		}
	},
	90000,
);
