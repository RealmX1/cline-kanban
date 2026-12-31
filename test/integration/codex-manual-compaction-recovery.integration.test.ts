import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { withCodexAppServerRequestConnection } from "../../src/codex-native-session-protocol/codex-app-server-request-connection";
import { supportsCodexCompaction } from "../../src/codex-native-session-protocol/codex-compaction-capabilities";
import {
	type CodexAppServerRequestPort,
	readCodexConversationTurns,
} from "../../src/codex-native-session-protocol/codex-native-conversation-history";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { waitForConditionWithinLoadSensitiveTwoTierDeadline } from "../utilities/load-sensitive-wall-clock-two-tier-deadline";

const threadResponseSchema = z.object({ thread: z.object({ id: z.string(), path: z.string().nullish() }) });

// 真实 app-server + 本地 Responses。验证发给模型的历史，不能用转录可见性代替。
describe.skipIf(!process.env.KANBAN_CODEX_NATIVE_SESSION_TEST_BINARY || process.platform === "win32")(
	"Codex 原生手动压缩后的恢复",
	{ timeout: 180_000 },
	() => {
		it.for(["immediate", "after_turn", "fork"] as const)(
			"%s：恢复后模型输入与未压缩分支一致",
			async (scenario, test) => {
				const binary = process.env.KANBAN_CODEX_NATIVE_SESSION_TEST_BINARY ?? "codex";
				const fixture = createIsolatedGitTestWorkspaceFixture({
					fixtureRootDirectoryNamePrefix: "codex-compact-",
				});
				vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
				vi.stubEnv("CODEX_SQLITE_HOME", "");
				const sourceHome = join(fixture.isolatedHomeDirectoryPath, ".codex");
				vi.stubEnv("CODEX_HOME", sourceHome);
				const workingDirectory = join(fixture.fixtureRootDirectoryPath, "task-execution-workspace");
				await mkdir(sourceHome);
				await mkdir(workingDirectory);

				const probes: Record<string, unknown>[][] = [];
				const guidance = "Kanban compact probe: preserve the exact developer instructions once.";
				const guidanceRoles: unknown[][] = [];
				let replacementObserved = false;
				let compacting = false;
				let number = 0;
				let toolSent = false;
				const server = createServer(async (request, response) => {
					let body = "";
					for await (const chunk of request) body += String(chunk);
					const input = z.array(z.record(z.string(), z.unknown())).parse(JSON.parse(body).input);
					const lastUser = JSON.stringify([...input].reverse().find((i) => i.role === "user")) ?? "";
					if (!compacting && (lastUser.includes("FIRST_MARK") || lastUser.includes("DISCARD_MARK"))) {
						guidanceRoles.push(
							input.flatMap((item) =>
								Array.from({ length: JSON.stringify(item).split(guidance).length - 1 }, () => item.role),
							),
						);
					}
					if (lastUser.includes("DISCARD_MARK"))
						replacementObserved =
							JSON.stringify(input).includes("SUMMARY_MARK") &&
							!input.some((i) => i.type === "function_call_output");
					const sendTool = lastUser.includes("FIRST_MARK") && !toolSent;
					if (sendTool) toolSent = true;
					if (lastUser.includes("RECOVERY_PROBE") || lastUser.includes("COLD_PROBE"))
						probes.push(
							input.map((item) => {
								// 不同分支/进程会重新生成开发者消息的传输 ID。保留角色、正文、工具调用及其关联 ID。
								if (item.role !== "developer") return item;
								const copy = { ...item };
								delete copy.id;
								return copy;
							}),
						);
					number++;
					const item = sendTool
						? {
								type: "function_call",
								id: "fc_marker",
								call_id: "marker",
								name: "exec_command",
								arguments: JSON.stringify({ cmd: "printf TOOL_MARK" }),
								status: "completed",
							}
						: {
								id: `msg_${number}`,
								type: "message",
								role: "assistant",
								status: "completed",
								content: [
									{
										type: "output_text",
										text: compacting
											? "SUMMARY_MARK"
											: lastUser.includes("FINAL_MARK")
												? "LAST_REPLY_MARK"
												: "REPLY_MARK",
										annotations: [],
									},
								],
							};
					const result = {
						id: `lineage_response_${number}`,
						object: "response",
						created_at: Math.floor(Date.now() / 1000),
						status: "completed",
						model: "gpt-5.4",
						output: [item],
						usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 },
					};
					response.writeHead(200, { "Content-Type": "text/event-stream" });
					for (const [type, fields] of [
						["response.created", { response: { ...result, status: "in_progress", output: [] } }],
						["response.output_item.done", { output_index: 0, item }],
						["response.completed", { response: result }],
					] as const)
						response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
					response.end();
				});

				try {
					await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
					const address = server.address();
					if (!address || typeof address === "string") throw new Error("未分配隔离回环端口。");
					await writeFile(
						join(sourceHome, "config.toml"),
						`developer_instructions=${JSON.stringify(guidance)}\nmodel="gpt-5.4"\nmodel_provider="isolated_loopback"\ncheck_for_update_on_startup=false\n[features]\nmemories=false\nbackground_paginated_rollout_migration=false\n[model_providers.isolated_loopback]\nname="隔离回环模型"\nbase_url="http://127.0.0.1:${address.port}/v1"\nwire_api="responses"\nrequires_openai_auth=false\nsupports_websockets=false\n`,
					);
					await writeFile(
						join(sourceHome, "auth.json"),
						JSON.stringify({ OPENAI_API_KEY: "synthetic-loopback-only" }),
						{ mode: 0o600 },
					);
					const connect = <T>(home: string, operation: (port: CodexAppServerRequestPort) => Promise<T>) =>
						withCodexAppServerRequestConnection(
							{
								binary,
								resolvePreferredBinary: false,
								workingDirectory,
								experimentalApi: true,
								environment: fixture.createIsolatedChildProcessEnvironment({
									CODEX_HOME: home,
									CODEX_SQLITE_HOME: home,
								}),
								argumentsBeforeSubcommand: [
									"--disable",
									"memories",
									"--disable",
									"background_paginated_rollout_migration",
								],
							},
							operation,
						);

					const wait = async (port: CodexAppServerRequestPort, id: string, count: number) => {
						await waitForConditionWithinLoadSensitiveTwoTierDeadline(
							test,
							{
								waitedForDescription: "原生压缩或对话回合完成",
								softDeadlineMsExpectedOnUncontendedHost: 10_000,
								hardDeadlineMsOnlyExplainedByRealHangOrRegression: 30_000,
							},
							async () => {
								// 0.172.0 首轮落盘前可能短暂拒绝读历史或只写出空文件。
								// 等模型桩收到工具结果后再查回合，不重发任何输入。
								if (count === 1 && number < 2) return false;
								const turns = await readCodexConversationTurns(port, id);
								if (turns.some((t) => t.status === "failed")) throw Error("原生回合失败");
								return turns.length === count && turns.every((t) => t.status === "completed");
							},
						);
						return readCodexConversationTurns(port, id);
					};
					const send = async (port: CodexAppServerRequestPort, threadId: string, text: string, count: number) => {
						await port.request("turn/start", { threadId, input: [{ type: "text", text, text_elements: [] }] });
						return wait(port, threadId, count);
					};
					let restored = "";
					await connect(sourceHome, async (port) => {
						const cwd = workingDirectory;
						const threadId = threadResponseSchema.parse(
							await port.request("thread/start", {
								cwd,
								model: "gpt-5.4",
								approvalPolicy: "never",
								sandbox: "read-only",
							}),
						).thread.id;
						await send(port, threadId, "FIRST_MARK", 1);
						expect(guidanceRoles[0]).toEqual(["developer"]);
						const before = await send(port, threadId, "FINAL_MARK", 2);
						const branch = async () =>
							threadResponseSchema.parse(
								await port.request("thread/fork", { threadId, lastTurnId: before[1].id, cwd }),
							).thread.id;
						const control = await branch();
						await send(port, control, "RECOVERY_PROBE", 3);
						compacting = true;
						await port.request("thread/compact/start", { threadId });
						const compacted = await wait(port, threadId, 3);
						compacting = false;
						expect(compacted[2].items.some((i) => i.type === "contextCompaction")).toBe(true);
						if (scenario !== "immediate") {
							guidanceRoles.length = 0;
							await send(port, threadId, "DISCARD_MARK", 4);
							expect(guidanceRoles[0]).toEqual(["developer"]);
							expect(replacementObserved).toBe(true);
						}
						if (scenario === "fork") {
							restored = await branch();
							expect(restored).not.toBe(threadId);
						} else {
							await port.request("thread/revert", { threadId, beforeTurnId: compacted[2].id });
							restored = threadId;
						}
						await send(port, restored, "RECOVERY_PROBE", 3);
					});
					await connect(sourceHome, async (port) => {
						await port.request("thread/resume", {
							threadId: restored,
							cwd: workingDirectory,
							excludeTurns: true,
						});
						await send(port, restored, "COLD_PROBE", 4);
					});
					expect(probes).toHaveLength(3);
					if (process.env.KANBAN_CODEX_EXPECT_MEASURED_RECOVERY === "1")
						expect(
							await supportsCodexCompaction(
								"revertBeforeTurn",
								binary,
								fixture.createIsolatedChildProcessEnvironment(),
								workingDirectory,
							),
						).toBe(true);
					const prefix = probes[0].slice(0, -1);
					for (const mark of ["FIRST_MARK", "function_call_output", "TOOL_MARK", "FINAL_MARK", "LAST_REPLY_MARK"])
						expect(JSON.stringify(prefix)).toContain(mark);
					expect(probes[1].slice(0, -1)).toEqual(prefix);
					for (const probe of probes.slice(1)) {
						expect(JSON.stringify(probe)).not.toMatch(/SUMMARY_MARK|DISCARD_MARK/);
						expect(probe.slice(0, prefix.length)).toEqual(prefix);
					}
				} finally {
					server.closeAllConnections();
					await new Promise<void>((resolve) => server.close(() => resolve()));
					vi.unstubAllEnvs();
				}
			},
		);
	},
);
