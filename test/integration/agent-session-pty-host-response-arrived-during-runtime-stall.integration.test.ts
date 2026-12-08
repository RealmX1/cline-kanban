import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentSessionPtyHostControllerConnection } from "../../src/agent-session-pty-host/runtime-client/agent-session-pty-host-controller-connection";
import {
	queryAgentSessionPtyHostControllerPresence,
	queryAgentSessionPtyHostReadOnlyStatus,
} from "../../src/agent-session-pty-host/runtime-client/hosted-session-cli-client-requests-to-agent-session-pty-host";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { waitForConditionWithinLoadSensitiveTwoTierDeadline } from "../utilities/load-sensitive-wall-clock-two-tier-deadline";
import { createSpawnedChildProcessRegistrySigkilledAfterEachTest } from "./runtime-integration-test-spawned-child-process-lifecycle";

const children = createSpawnedChildProcessRegistrySigkilledAfterEachTest();
const socketDirectoriesRemovedAfterEachTest: string[] = [];
afterEach(async () => {
	await children.sigkillEveryStillRunningChildProcessAndWaitForExit();
	for (const directory of socketDirectoriesRemovedAfterEachTest.splice(0))
		rmSync(directory, { recursive: true, force: true });
});

// 独立进程在 runtime 的事件循环阻塞期间照常回应，不能用同一事件循环中的 server 代替。
const RESPONSIVE_HOST_CHILD_PROCESS_SOURCE = `
const { createServer } = require("node:net");
const mode = process.argv[2] || "small";
const encode = (message) => {
 const payload = Buffer.from(JSON.stringify(message));
 const header = Buffer.alloc(5);
 header.writeUInt32BE(payload.length);
 header[4] = 1;
 return Buffer.concat([header, payload]);
};
const encodeOutput = (channel, startByteOffset, bytes) => {
 const prefix = Buffer.alloc(12);
 prefix.writeUInt32BE(channel, 0);
 prefix.writeBigUInt64BE(BigInt(startByteOffset), 4);
 const payload = Buffer.concat([prefix, bytes]);
 const header = Buffer.alloc(5);
 header.writeUInt32BE(payload.length, 0);
 header[4] = 2;
 return Buffer.concat([header, payload]);
};
const buildLargeListings = () => Array.from({ length: 12 }, (_, index) => ({
 hostedSessionKey: "hosted-session-" + index,
 hostedSessionChannelNumber: index + 1,
 hostedSessionDescriptor: {
  workspaceId: "ws-" + index,
  taskId: "task-" + index,
  hostedSessionKind: "task_agent_session",
 },
 pid: 20000 + index,
 spawnedAtEpochMs: 1700000000000 + index,
 retainedOutputStartByteOffset: 0,
 outputEndByteOffset: 4096,
 exitRecord: null,
 cols: 120,
 rows: 40,
 adoptionRecord: {
  schemaVersion: 1,
  note: "x".repeat(3000),
 },
}));
const buildLargeReadOnlyHostedSessions = () => Array.from({ length: 60 }, (_, index) => ({
 hostedSessionKey: "hosted-session-readonly-" + index + "-" + "k".repeat(120),
 workspaceId: "workspace-" + index,
 conversationSessionId: "task-" + index,
 hostedSessionKind: "task_agent_session",
 processId: 30000 + index,
 processStartedAtEpochMs: 1700000000000 + index,
 exited: false,
 adoptionRecordPresent: true,
 outputEndByteOffset: 8192 + index,
}));
const server = createServer((socket) => {
 let buffered = Buffer.alloc(0);
 socket.on("data", (chunk) => {
  buffered = Buffer.concat([buffered, chunk]);
  while (buffered.length >= 5 && buffered.length >= 5 + buffered.readUInt32BE(0)) {
   const length = buffered.readUInt32BE(0);
   const message = JSON.parse(buffered.subarray(5, 5 + length));
   buffered = buffered.subarray(5 + length);
   if (message.type === "controller_hello") {
    socket.write(encode({type:"host_hello_acknowledged", protocolVersion:1, hostProcessId:process.pid, hostBuildIdentity:"isolated-deadline-host", hostStartedAtEpochMs:1}));
   }
   if (message.requestId) {
    process.send({type:"request_received", requestType:message.type, receivedAtEpochMs:Date.now()});
    setTimeout(() => {
     if (message.type === "list_hosted_sessions_request") {
      if (mode === "large_with_output_burst") {
       for (let i = 0; i < 6; i += 1) {
        socket.write(encodeOutput(1, i * 4096, Buffer.alloc(4096, 65 + i)));
       }
      }
      const hostedSessions = mode === "large_with_output_burst" ? buildLargeListings() : [];
      socket.write(encode({type:"list_hosted_sessions_response", requestId:message.requestId, hostedSessions}));
     } else if (message.type === "query_agent_session_pty_host_readonly_status_request") {
      socket.write(encode({
       type: "query_agent_session_pty_host_readonly_status_response",
       requestId: message.requestId,
       hostProcessId: process.pid,
       hostStartedAtEpochMs: 1,
       hostProcessInstanceId: "isolated-host-instance",
       hostBuildIdentity: "isolated-deadline-host",
       hostLifecycleState: "serving",
       controllerProcessId: null,
       hostedSessions: mode === "large_readonly" ? buildLargeReadOnlyHostedSessions() : [],
      }));
     } else {
      socket.write(encode({type:"query_controller_presence_response", requestId:message.requestId, controllerConnected:true, controllerAbsentSinceEpochMs:null}));
     }
     process.send({type:"response_sent", sentAtEpochMs:Date.now()});
    }, 20);
   }
  }
 });
});
server.listen(process.argv[1], () => process.send({type:"listening"}));
`;

describe.skipIf(process.platform === "win32")("PTY host 已回应而 runtime 暂时阻塞", { timeout: 30_000 }, () => {
	it.for(["controller", "readonly"] as const)(
		"%s 请求恢复后接收已到达的回应，不重发请求",
		async (requestKind, test) => {
			const fixture = createIsolatedGitTestWorkspaceFixture({ fixtureRootDirectoryNamePrefix: "kph97-" });
			// canary 隔离 TMPDIR 的路径超过 macOS sun_path 上限，socket 单独使用本用例拥有的短目录。
			const socketDirectoryPath = mkdtempSync("/tmp/kanban-pty-host-runtime-stall-");
			socketDirectoriesRemovedAfterEachTest.push(socketDirectoryPath);
			const socketPath = join(socketDirectoryPath, "host.sock");
			const child = children.register(
				spawn(process.execPath, ["-e", RESPONSIVE_HOST_CHILD_PROCESS_SOURCE, socketPath], {
					env: fixture.createIsolatedChildProcessEnvironment({
						CODEX_HOME: join(fixture.isolatedHomeDirectoryPath, "codex"),
						CODEX_SQLITE_HOME: join(fixture.isolatedHomeDirectoryPath, "codex-sqlite"),
					}),
					stdio: ["ignore", "ignore", "pipe", "ipc"],
				}),
			);
			let listening = false;
			let childStandardError = "";
			child.stderr?.on("data", (chunk: Buffer) => {
				childStandardError += chunk.toString("utf8");
			});
			let stallCompletedAtEpochMs = 0;
			let responseSentAtEpochMs = 0;
			const receivedRequestTypes: string[] = [];
			child.on("message", (payload: unknown) => {
				const message = payload as { type: string; requestType: string; sentAtEpochMs: number };
				if (message.type === "listening") listening = true;
				if (message.type === "request_received") {
					receivedRequestTypes.push(message.requestType);
					Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_200);
					stallCompletedAtEpochMs = Date.now();
				}
				if (message.type === "response_sent") responseSentAtEpochMs = message.sentAtEpochMs;
			});
			const waitForEvidence = (condition: () => boolean) =>
				waitForConditionWithinLoadSensitiveTwoTierDeadline(
					test,
					{
						waitedForDescription: "隔离 host 开始监听或交付回应证据",
						softDeadlineMsExpectedOnUncontendedHost: 2_000,
						hardDeadlineMsOnlyExplainedByRealHangOrRegression: 10_000,
					},
					condition,
					{
						describeLastObservedStateForFailureMessage: () =>
							`childExitCode=${child.exitCode}; socketPath=${socketPath}; stderr=${childStandardError}`,
					},
				);
			await waitForEvidence(() => listening);
			let connection: AgentSessionPtyHostControllerConnection | undefined;
			try {
				if (requestKind === "controller") {
					connection = await AgentSessionPtyHostControllerConnection.connectAsController(socketPath);
					expect(await connection.requestListHostedSessions(1_000)).toEqual([]);
				} else {
					expect(
						await queryAgentSessionPtyHostControllerPresence({
							agentSessionPtyHostSocketPath: socketPath,
							responseDeadlineMilliseconds: 1_000,
						}),
					).toEqual({ controllerConnected: true, controllerAbsentSinceEpochMs: null });
				}
				await waitForEvidence(() => responseSentAtEpochMs !== 0);
				expect(responseSentAtEpochMs).toBeLessThan(stallCompletedAtEpochMs);
				expect(receivedRequestTypes).toEqual([
					requestKind === "controller" ? "list_hosted_sessions_request" : "query_controller_presence_request",
				]);
			} finally {
				await connection?.closeAfterFlushingPendingFrames();
			}
		},
	);

	it("响应超过 Unix socket 缓冲且前置有 PTY 输出积压时，阻塞恢复后通过有界排空完整收齐响应", async (test) => {
		const fixture = createIsolatedGitTestWorkspaceFixture({ fixtureRootDirectoryNamePrefix: "kph97-large-" });
		const socketDirectoryPath = mkdtempSync("/tmp/kanban-pty-host-large-stall-");
		socketDirectoriesRemovedAfterEachTest.push(socketDirectoryPath);
		const socketPath = join(socketDirectoryPath, "host.sock");
		const child = children.register(
			spawn(process.execPath, ["-e", RESPONSIVE_HOST_CHILD_PROCESS_SOURCE, socketPath, "large_with_output_burst"], {
				env: fixture.createIsolatedChildProcessEnvironment({
					CODEX_HOME: join(fixture.isolatedHomeDirectoryPath, "codex"),
					CODEX_SQLITE_HOME: join(fixture.isolatedHomeDirectoryPath, "codex-sqlite"),
				}),
				stdio: ["ignore", "ignore", "pipe", "ipc"],
			}),
		);
		let listening = false;
		let childStandardError = "";
		child.stderr?.on("data", (chunk: Buffer) => {
			childStandardError += chunk.toString("utf8");
		});
		const receivedRequestTypes: string[] = [];
		let stallCompletedAtEpochMs = 0;
		let responseSentAtEpochMs = 0;
		child.on("message", (payload: unknown) => {
			const message = payload as { type: string; requestType: string; sentAtEpochMs: number };
			if (message.type === "listening") listening = true;
			if (message.type === "request_received") {
				receivedRequestTypes.push(message.requestType);
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_200);
				stallCompletedAtEpochMs = Date.now();
			}
			if (message.type === "response_sent") responseSentAtEpochMs = message.sentAtEpochMs;
		});
		const waitForEvidence = (condition: () => boolean) =>
			waitForConditionWithinLoadSensitiveTwoTierDeadline(
				test,
				{
					waitedForDescription: "隔离大载荷 host 开始监听或交付回应证据",
					softDeadlineMsExpectedOnUncontendedHost: 2_000,
					hardDeadlineMsOnlyExplainedByRealHangOrRegression: 10_000,
				},
				condition,
				{
					describeLastObservedStateForFailureMessage: () =>
						`childExitCode=${child.exitCode}; socketPath=${socketPath}; stderr=${childStandardError}`,
				},
			);
		await waitForEvidence(() => listening);
		let connection: AgentSessionPtyHostControllerConnection | undefined;
		let receivedOutputByteCount = 0;
		try {
			connection = await AgentSessionPtyHostControllerConnection.connectAsController(socketPath);
			connection.setEventHandlers({
				onHostedSessionOutput: (_channel, _offset, bytes) => {
					receivedOutputByteCount += bytes.byteLength;
				},
				onHostedSessionExited: () => {},
				onConnectionClosed: () => {},
			});
			const requestStartedAtEpochMs = Date.now();
			const listings = await connection.requestListHostedSessions(1_000);
			await waitForEvidence(() => responseSentAtEpochMs !== 0);
			expect(stallCompletedAtEpochMs - requestStartedAtEpochMs).toBeGreaterThanOrEqual(1_000);
			expect(responseSentAtEpochMs).toBeLessThan(stallCompletedAtEpochMs);
			expect(listings).toHaveLength(12);
			expect(listings[11]?.hostedSessionKey).toBe("hosted-session-11");
			expect(receivedOutputByteCount).toBe(6 * 4096);
			expect(receivedRequestTypes).toEqual(["list_hosted_sessions_request"]);
		} finally {
			await connection?.closeAfterFlushingPendingFrames();
		}
	});

	it("只读短连接建连前即遇 runtime 长阻塞且响应大于 8 KiB 时，恢复后完成建连并收齐只读状态", async (test) => {
		const fixture = createIsolatedGitTestWorkspaceFixture({ fixtureRootDirectoryNamePrefix: "kph97-ro-" });
		const socketDirectoryPath = mkdtempSync("/tmp/kanban-pty-host-ro-stall-");
		socketDirectoriesRemovedAfterEachTest.push(socketDirectoryPath);
		const socketPath = join(socketDirectoryPath, "host.sock");
		const child = children.register(
			spawn(process.execPath, ["-e", RESPONSIVE_HOST_CHILD_PROCESS_SOURCE, socketPath, "large_readonly"], {
				env: fixture.createIsolatedChildProcessEnvironment({
					CODEX_HOME: join(fixture.isolatedHomeDirectoryPath, "codex"),
					CODEX_SQLITE_HOME: join(fixture.isolatedHomeDirectoryPath, "codex-sqlite"),
				}),
				stdio: ["ignore", "ignore", "pipe", "ipc"],
			}),
		);
		let listening = false;
		let childStandardError = "";
		child.stderr?.on("data", (chunk: Buffer) => {
			childStandardError += chunk.toString("utf8");
		});
		const receivedRequestTypes: string[] = [];
		let requestReceivedAtEpochMs = 0;
		child.on("message", (payload: unknown) => {
			const message = payload as { type: string; requestType: string; receivedAtEpochMs: number };
			if (message.type === "listening") listening = true;
			if (message.type === "request_received") {
				receivedRequestTypes.push(message.requestType);
				requestReceivedAtEpochMs = message.receivedAtEpochMs;
			}
		});
		await waitForConditionWithinLoadSensitiveTwoTierDeadline(
			test,
			{
				waitedForDescription: "隔离只读大载荷 host 开始监听",
				softDeadlineMsExpectedOnUncontendedHost: 2_000,
				hardDeadlineMsOnlyExplainedByRealHangOrRegression: 10_000,
			},
			() => listening,
			{
				describeLastObservedStateForFailureMessage: () =>
					`childExitCode=${child.exitCode}; socketPath=${socketPath}; stderr=${childStandardError}`,
			},
		);
		const stallStartedAtEpochMs = Date.now();
		const pendingStatus = queryAgentSessionPtyHostReadOnlyStatus({
			agentSessionPtyHostSocketPath: socketPath,
			responseDeadlineMilliseconds: 1_000,
		});
		// 立即阻塞事件循环超过 1000ms，此时 connect 回调尚未运行；唤醒后才完成建连并写出请求。
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_200);
		const stallCompletedAtEpochMs = Date.now();
		const status = await pendingStatus;
		expect(stallCompletedAtEpochMs - stallStartedAtEpochMs).toBeGreaterThanOrEqual(1_000);
		expect(requestReceivedAtEpochMs).toBeGreaterThanOrEqual(stallCompletedAtEpochMs - 50);
		expect(status).toEqual(expect.objectContaining({ hostProcessId: expect.any(Number) }));
		if ("hostProcessId" in status) {
			expect(status.hostedSessions).toHaveLength(60);
			expect(status.hostedSessions[59]?.conversationSessionId).toBe("task-59");
		}
		expect(receivedRequestTypes).toEqual(["query_agent_session_pty_host_readonly_status_request"]);
	});
});
