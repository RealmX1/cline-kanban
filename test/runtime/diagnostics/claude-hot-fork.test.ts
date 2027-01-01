import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { appendFile, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { projectLegacyState } from "../../../src/core/session-activity";
import { queryHotFork } from "../../../src/hot-fork/capability";
import { readClaudeBoundary } from "../../../src/hot-fork/claude-history";
import { captureClaudeTaskLaunch } from "../../../src/hot-fork/claude-launch";
import { observeClaudeTaskParent } from "../../../src/hot-fork/claude-observation";

const model = "claude-sonnet-4-6";
const parent = randomUUID(),
	child = randomUUID();
const usage = { input_tokens: 20, cache_creation_input_tokens: 45, cache_read_input_tokens: 100, output_tokens: 4 };
function user(content: unknown = "prompt") {
	return { session_id: parent, uuid: randomUUID(), type: "user", message: { role: "user", content } };
}
function assistant(id = "message-1", overrides: Record<string, unknown> = {}) {
	return {
		session_id: parent,
		uuid: randomUUID(),
		type: "assistant",
		message: {
			role: "assistant",
			id,
			model,
			usage,
			stop_reason: "end_turn",
			content: [{ type: "text", text: "answer" }],
			...overrides,
		},
	};
}
const tool = assistant("tool-request", { stop_reason: "tool_use", content: [{ type: "tool_use", id: "read" }] });
const result = user([{ type: "tool_result", tool_use_id: "read", content: "saved" }]);
const original = [user(), tool, result, assistant()];
const copied = original.map((row) => ({ ...row, session_id: child, uuid: randomUUID() }));
const suffix = [user(), assistant("child-request")].map((row) => ({ ...row, session_id: child }));
const boundary = readClaudeBoundary(parent, original).boundary;

describe("Claude 原生主干与请求级计量", () => {
	it("固定父助手末消息，按新增请求编号归因，首次输入含写入和读取，续接不重复计量", () => {
		const content = [...copied, ...suffix, { ...assistant("child-request"), session_id: child }];
		const received = readClaudeBoundary(child, content, boundary);
		expect(boundary.turnId).toBe(original.at(-1)?.uuid);
		expect(received.requests).toEqual([{ inputTokens: 165, cachedInputTokens: 100, outputTokens: 4 }]);
		expect(received.boundary.requestIds).toEqual(["tool-request", "message-1", "child-request"]);
		const continuation = [user(), assistant("child-more", { usage: { ...usage, input_tokens: 1000 } })].map(
			(row) => ({ ...row, session_id: child }),
		);
		expect(readClaudeBoundary(child, [...content, ...continuation], received.boundary).requests).toEqual([
			{ inputTokens: 1145, cachedInputTokens: 100, outputTokens: 4 },
		]);
	});
	it("拒绝混入其他会话、截短或改写前缀、复制的响应 ID 和未闭合工具", () => {
		for (const input of [
			original,
			copied,
			[...copied, ...suffix.slice(1)],
			[...copied, ...suffix, ...suffix],
			[...copied.slice(1), ...suffix],
			[...copied.slice(0, 3), { ...assistant("changed"), session_id: child }, ...suffix],
			...[
				assistant(),
				assistant("child-request", { model: "other" }),
				assistant("child-request", { stop_reason: "max_tokens" }),
				assistant("child-request", { usage: { input_tokens: 165, output_tokens: 4 } }),
				assistant("child-request", { usage: { ...usage, cache_creation_input_tokens: -1 } }),
				assistant("child-request", { usage: { ...usage, cache_read_input_tokens: 1.5 } }),
			].map((last) => [...copied, suffix[0], { ...last, session_id: child }]),
			[
				...copied,
				...suffix,
				{ ...assistant("child-request", { usage: { ...usage, output_tokens: 8 } }), session_id: child },
			],
		])
			expect(() => readClaudeBoundary(child, input, boundary)).toThrow();
		for (const input of [
			[user(), tool],
			[user(), tool, assistant()],
			[user(), tool, result, result, assistant()],
			[result, assistant()],
		]) {
			expect(() => readClaudeBoundary(parent, input)).toThrow();
		}
	});
	it("启动预授权不能冒充绕过权限，工具变长参数参与取证，未绑定绝对路径不猜 PATH", async () => {
		const args = [
			"--permission-mode",
			"plan",
			"--allow-dangerously-skip-permissions",
			"--tools",
			"Read",
			"Grep",
			"--strict-mcp-config",
		];
		const first = captureClaudeTaskLaunch("claude", args);
		expect(first.requestedMode).toBe("plan");
		expect(await first.executable).toBeNull();
		expect(captureClaudeTaskLaunch("claude", [...args, "--model", "one"]).toolOptionsDigest).toBe(
			first.toolOptionsDigest,
		);
		expect(
			captureClaudeTaskLaunch(
				"claude",
				args.filter((x) => x !== "Grep"),
			).toolOptionsDigest,
		).not.toBe(first.toolOptionsDigest);
		expect(captureClaudeTaskLaunch("claude", ["--dangerously-skip-permissions"]).requestedMode).toBe(
			"bypassPermissions",
		);
		expect(
			captureClaudeTaskLaunch("claude", ["--permission-mode=plan", "--dangerously-skip-permissions"]).requestedMode,
		).toBe("unknown");
	});
	it("真实转录读入后按宿主换代、过期、取消、二进制变化独立拒绝，不写父文件", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "claude-boundary-"));
		try {
			const path = join(cwd, `${parent}.jsonl`),
				bin = join(cwd, "binary");
			await symlink(process.execPath, bin);
			const now = Date.now();
			const raw = `${original
				.map((r, i) =>
					JSON.stringify({
						type: r.type,
						sessionId: r.session_id,
						uuid: r.uuid,
						isSidechain: false,
						parentUuid: original[i - 1]?.uuid ?? null,
						version: "2.1.331",
						timestamp: new Date(now).toISOString(),
						cwd,
						message: r.message,
						...(r.type === "user" ? { permissionMode: "acceptEdits" } : {}),
					}),
				)
				.join("\n")}\n`;
			await writeFile(path, raw);
			const facets = { liveness: "live", turnOwner: "user", userTurnKind: "review" } as const;
			const summary: RuntimeTaskSessionSummary = {
				taskId: "one",
				...facets,
				state: projectLegacyState(facets),
				agentId: "claude",
				pid: 102,
				startedAt: now - 1000,
				updatedAt: now,
				lastOutputAt: now,
				lastHookAt: now,
				latestHookActivity: null,
				reviewReason: null,
				exitCode: null,
				runtimeSessionIncarnationId: "host",
				workspacePath: cwd,
				agentSessionForkReplayLaunchArguments: {
					sourceAgentId: "claude",
					capturedAt: now - 1000,
					modelArgumentLiteral: "default",
					appendSystemPromptText: null,
					settingsFilePath: null,
				},
				agentNativeConversationSessionIdentity: {
					nativeSessionId: parent,
					sourceAgentId: "claude",
					transcriptPath: path,
					observedAt: now - 990,
				},
				lastAgentConversationPromptCacheReferenceObservation: {
					observedAtMs: now - 100,
					evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate",
				},
			};
			const launch = captureClaudeTaskLaunch(bin, ["--permission-mode", "plan"]);
			const host = { getClaudeTaskLaunch: () => ({ summary, launch }) };
			const observation = await observeClaudeTaskParent(host, "one");
			expect(observation).toMatchObject({
				boundary,
				requestedMode: "plan",
				lastReportedMode: "acceptEdits",
				generation: 0,
				hostInstance: "host",
				version: "2.1.331",
				modelArgument: "default",
				admission: "evidence_only",
			});
			expect(JSON.stringify(observation)).not.toContain("prompt");
			await expect(observeClaudeTaskParent(host, "two")).rejects.toMatchObject({ code: "source_changed" });
			await expect(observeClaudeTaskParent(host, "one", AbortSignal.abort())).rejects.toMatchObject({
				name: "AbortError",
			});
			const modal = { liveness: "live", turnOwner: "user", userTurnKind: "permission" } as const;
			await expect(
				observeClaudeTaskParent(
					{
						getClaudeTaskLaunch: () => ({
							launch,
							summary: { ...summary, ...modal, state: projectLegacyState(modal) },
						}),
					},
					"one",
				),
			).rejects.toMatchObject({ code: "source_changed" });
			let calls = 0;
			await expect(
				observeClaudeTaskParent(
					{ getClaudeTaskLaunch: () => (++calls === 1 ? host.getClaudeTaskLaunch() : null) },
					"one",
				),
			).rejects.toMatchObject({ code: "source_changed" });
			await unlink(bin);
			await symlink(path, bin);
			await expect(observeClaudeTaskParent(host, "one")).rejects.toMatchObject({ code: "source_changed" });
			summary.lastAgentConversationPromptCacheReferenceObservation = null;
			await expect(observeClaudeTaskParent(host, "one")).rejects.toMatchObject({ code: "cache_expired" });
			expect(await readFile(path, "utf8")).toBe(raw);
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});
	it("逐项用有 Hook 的真实打印模式观测查询，按声明摘要区分，订阅仍缺证", () => {
		const file = "hot-fork-claude-print-hooks.jsonl";
		const rows = readFileSync(join("docs/measurement-evidence", file), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(rows).toHaveLength(6);
		for (const row of rows) {
			const pair = row.mode === "sdk/forkSession";
			expect(row).toMatchObject({
				model,
				toolCount: 12,
				modelRequests: pair ? 9 : 6,
				captureRequests: pair ? 0 : null,
				sameSystem: true,
				sameAsParentResume: true,
				distinctToolResults: true,
				separateHookSinks: true,
				requestsByTurn: pair ? [2, 2, 1, 2, 1, 1] : [2, 2, 1, 1],
				cache: "unmeasured",
				firstParentCacheMark: true,
				firstChildCacheMark: false,
			});
			const profile = {
				harness: "claude",
				version: "2.1.331",
				model,
				route: "loopback",
				path: row.mode,
				system: "print-hooks",
				tools: `print-default/${row.declaration}`,
				policy: "default",
				effort: "default",
			} as const;
			expect(queryHotFork(profile)).toMatchObject({
				admission: "evidence_only",
				evidence: file,
				findings: {
					tools: "verified",
					continue: "verified",
					pair: pair ? "verified" : "unknown",
					cache: "unknown",
				},
			});
			for (const delta of [{ tools: "print-default" }, { route: "subscription" }, { system: "bare" }]) {
				expect(queryHotFork({ ...profile, ...delta }).admission).toBe("unmeasured");
			}
		}
	});
});

describe("按原生证据和配置区分能力", () => {
	it("受管 TUI 的系统和工具声明与命令行子进程分开报告，首请求证据不跨路由", () => {
		const file = "hot-fork-claude-managed.jsonl";
		const rows = readFileSync(join("docs/measurement-evidence", file), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		const active = rows.filter((x) => x.childTui);
		expect(active).toHaveLength(4);
		expect(rows.reduce((n, x) => n + x.localRequests, 0)).toBe(33);
		const ids = new Set<string>();
		for (const row of rows) {
			ids.add(row.parent);
			ids.add(row.child);
			expect(row).toMatchObject({
				version: "2.1.331",
				model,
				route: "loopback",
				tools: [13, 13],
				sameTools: true,
				sameFirstMessage: true,
				read: true,
				continued: true,
				captureRequests: 0,
				extraIngests: 0,
				cache: "unmeasured",
				admission: "evidence_only",
			});
			expect(row.hooks.map((pair: string[]) => pair[1])).toEqual([
				"sessionstart",
				"userpromptsubmit",
				"pretooluse",
				"posttooluse",
				"stop",
			]);
			// 第 2 次启动的打印模式记录先于 childTui 字段，首轮无请求。
			if (row.childTui === undefined) expect(row.run).toBe(2);
			expect(row.sameSystem).toBe(row.childTui === true);
		}
		expect(ids.size).toBe(rows.length * 2);
		const cancelled = active.filter((x) => x.cancelled);
		expect(cancelled).toHaveLength(3);
		for (const row of cancelled) {
			expect(row).toMatchObject({
				equalHistory: false,
				equalWithoutCacheMarks: true,
				childCount: 2,
				localRequests: 6,
			});
			const config = {
				harness: "claude",
				version: row.version,
				model,
				effort: "default",
				system: "kanban-tui/isolated",
				path: "sdk/forkSession/tui",
				route: "loopback",
				policy: "default",
				tools: `tui-default/${row.declaration}`,
			} as const;
			expect(queryHotFork(config)).toMatchObject({
				admission: "evidence_only",
				evidence: file,
				findings: { history: "verified", tools: "verified", cache: "unknown", pair: "unknown" },
			});
			expect(queryHotFork({ ...config, route: "subscription" }).admission).toBe("unmeasured");
		}
	});
	it("Read 白名单拒绝未声明 Write，不能用于其他工具组合", () => {
		const file = "hot-fork-claude-print-restricted.jsonl";
		const rows = readFileSync(join("docs/measurement-evidence", file), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(rows).toHaveLength(3);
		for (const row of rows) {
			expect(row).toMatchObject({
				model,
				profile: "print-restricted",
				childTools: ["Read"],
				writeRejected: true,
				sameSystem: true,
				sameAsParentResume: true,
				toolCount: 12,
				requestsByTurn: [2, 2, 1, 2, 1],
				cache: "unmeasured",
				modelRequests: 8,
			});
			expect(row.childDeclaration).not.toBe(row.declaration);
			const config = {
				harness: "claude",
				version: "2.1.331",
				model,
				route: "loopback",
				effort: "default",
				path: row.mode,
				system: "print-hooks",
				policy: "default/child:allowedTools:Read",
				tools: `print-default/${row.declaration}/Read/${row.childDeclaration}`,
			} as const;
			expect(queryHotFork(config)).toMatchObject({
				admission: "evidence_only",
				evidence: file,
				findings: { toolSubset: "verified", readOnly: "unknown", cache: "unknown" },
			});
			expect(queryHotFork({ ...config, policy: "default/child:allowedTools:Glob" }).admission).toBe("unmeasured");
		}
	});
});

it("进程实际 PATH 中的相对目录、软链及参数分界均按启动时解析", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "launch-path-"));
	try {
		await symlink(process.execPath, join(cwd, "claude"));
		const context = { cwd, env: { PATH: "missing:." } };
		const launch = captureClaudeTaskLaunch(
			"claude",
			[
				"--model",
				"--permission-mode=plan",
				"--append-system-prompt",
				"--dangerously-skip-permissions",
				"--settings",
				"--",
				"--permission-mode=acceptEdits",
				"--tools=Read",
				"initial",
				"--",
				"--permission-mode",
				"plan",
			],
			context,
		);
		context.env.PATH = "absent";
		expect(launch.requestedMode).toBe("acceptEdits");
		expect(await launch.recheck()).toEqual(await launch.executable);
		expect(await launch.executable).toMatchObject({ invocationPath: join(cwd, "claude") });
		expect(await captureClaudeTaskLaunch("claude", [], { cwd, env: { PATH: "missing" } }).executable).toBeNull();
		expect(await captureClaudeTaskLaunch("./claude", [], { cwd, env: {} }).executable).toMatchObject({
			invocationPath: join(cwd, "claude"),
		});
		const raw = captureClaudeTaskLaunch("claude", []).toolOptionsDigest;
		for (const opt of ["--plugin-dir", "--plugin-url", "--agents", "--settings", "--mcp-config", "--add-dir"]) {
			expect(captureClaudeTaskLaunch("claude", [opt, "input"]).toolOptionsDigest).not.toBe(raw);
		}
		expect(launch.toolOptionsDigest).toBe(
			captureClaudeTaskLaunch("claude", ["--settings", "--", "--tools=Read", "different"]).toolOptionsDigest,
		);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});
it("同一响应并行工具和结果交错落盘，累计输出仅计一次，本地错误不充作首读", () => {
	const first = assistant("shared", {
		stop_reason: "tool_use",
		content: [{ type: "tool_use", id: "read" }],
		usage: { ...usage, output_tokens: 1 },
	});
	const second = assistant("shared", { stop_reason: "tool_use", content: [{ type: "tool_use", id: "read2" }] });
	const another = user([{ type: "tool_result", tool_use_id: "read2", content: "saved2" }]);
	const apiError = assistant("api-error", { model: "<synthetic>", usage: { input_tokens: 0, output_tokens: 0 } });
	const messages = [user(), apiError, user(), first, result, second, another, assistant("final")];
	const record = readClaudeBoundary(parent, messages);
	expect(record.boundary.requestIds).toEqual(["shared", "final"]);
	expect(record.requests.map((x) => x.outputTokens)).toEqual([4, 4]);
	expect(() =>
		readClaudeBoundary(
			parent,
			messages.filter((x) => x !== another),
		),
	).toThrow(expect.objectContaining({ code: "parent_usage_unavailable", detail: "上一轮工具尚未闭合" }));
	expect(() =>
		readClaudeBoundary(parent, [...messages, assistant("api-error-2", { model: "<synthetic>" })]),
	).toThrow();
	expect(() =>
		readClaudeBoundary(parent, [
			user(),
			{ ...first, message: { ...first.message, usage } },
			result,
			{ ...second, message: { ...second.message, usage: { ...usage, output_tokens: 1 } } },
			another,
			assistant("final"),
		]),
	).toThrow(expect.objectContaining({ code: "parent_usage_unavailable", detail: "同一请求的多条消息计量不一致" }));
});

it("跨目录授权按本次摘要，手动压缩仅在出现新闭合轮后恢复，整份超过 32 MiB 仍可核验", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "claude-projection-"));
	try {
		const alias = join(cwd, "link"),
			file = join(cwd, `${parent}.jsonl`),
			earlier = "/other-instance/work";
		await symlink(cwd, alias);
		const now = Date.now();
		const facets = { liveness: "live", turnOwner: "user", userTurnKind: "review" } as const;
		const summary: RuntimeTaskSessionSummary = {
			taskId: "live",
			pid: 9,
			...facets,
			state: projectLegacyState(facets),
			runtimeSessionIncarnationId: "life",
			workspacePath: cwd,
			agentId: "claude",
			updatedAt: now,
			lastHookAt: null,
			lastOutputAt: now,
			exitCode: null,
			latestHookActivity: null,
			reviewReason: null,
			startedAt: now - 300,
			agentSessionForkReplayLaunchArguments: {
				sourceAgentId: "claude",
				modelArgumentLiteral: "default",
				appendSystemPromptText: null,
				settingsFilePath: null,
				capturedAt: now - 300,
			},
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "claude",
				nativeSessionId: parent,
				transcriptPath: file,
				observedAt: now - 400,
			},
			lastAgentConversationPromptCacheReferenceObservation: {
				observedAtMs: now - 350,
				evidenceKind:
					"manual_compact_command_completed_main_conversation_prompt_cache_replaced_without_follow_up_request",
			},
		};
		const launch = captureClaudeTaskLaunch(process.execPath, []);
		const observe = () =>
			observeClaudeTaskParent({ getClaudeTaskLaunch: () => ({ summary, launch, spawnedAt: now - 500 }) }, "live");
		const record = (r: ReturnType<typeof user> | ReturnType<typeof assistant>, prev: string | null, wd = alias) =>
			`${JSON.stringify({
				uuid: r.uuid,
				parentUuid: prev,
				sessionId: parent,
				cwd: wd,
				version: "2.1.331",
				message: r.message,
				timestamp: new Date(now).toISOString(),
				type: r.type,
				isSidechain: false,
			})}\n`;
		const previous = user(),
			reply = assistant("older");
		await writeFile(file, record(previous, null) + record(reply, previous.uuid));
		await expect(observe()).rejects.toMatchObject({ code: "cache_expired" });
		const marker = randomUUID();
		const compact = `${JSON.stringify({ type: "system", uuid: marker, sessionId: parent, parentUuid: null, subtype: "compact_boundary", logicalParentUuid: reply.uuid, cwd })}\n`;
		await appendFile(file, compact);
		summary.lastAgentConversationPromptCacheReferenceObservation = {
			observedAtMs: now - 350,
			evidenceKind: "user_prompt_submit_hook_event_accepted",
		};
		await expect(observe()).rejects.toMatchObject({ code: "cache_expired" });
		const note = `${JSON.stringify({ ...JSON.parse(record(user("summary"), marker)), isCompactSummary: true })}\n`;
		await appendFile(file, note);
		await expect(observe()).rejects.toMatchObject({ code: "cache_expired" });
		await writeFile(file, record(previous, null) + record(reply, previous.uuid) + compact);
		const message = user(),
			one = assistant("tool-1", { stop_reason: "tool_use", content: [{ type: "tool_use", id: "one" }] }),
			two = assistant("tool-1", { stop_reason: "tool_use", content: [{ type: "tool_use", id: "two" }] }),
			answer1 = user([{ type: "tool_result", tool_use_id: "one", content: "1" }]),
			answer2 = user([{ type: "tool_result", tool_use_id: "two", content: "2" }]),
			final = assistant("new");
		const branch =
			record(message, marker, earlier) +
			record(one, message.uuid) +
			record(two, one.uuid) +
			record(answer1, one.uuid) +
			record(answer2, two.uuid) +
			record(final, answer2.uuid);
		const mode = `${JSON.stringify({ type: "permission-mode", permissionMode: "plan", sessionId: parent })}\n`;
		await appendFile(file, branch + mode);
		await expect(observe()).rejects.toMatchObject({ code: "source_changed" });
		summary.agentNativeConversationTranscriptWorkingDirectoryPathsRecordedOnOtherKanbanInstances = [earlier];
		await expect(observe()).resolves.toMatchObject({
			generation: 1,
			lastReportedMode: "plan",
			boundary: { messageCount: 6, requestIds: ["tool-1", "new"] },
		});
		await appendFile(
			file,
			`${JSON.stringify({ type: "system", sessionId: parent, uuid: randomUUID(), parentUuid: null, subtype: "local_command" })}\n`,
		);
		await expect(observe()).resolves.toMatchObject({ generation: 1, boundary: { turnId: final.uuid } });
		await appendFile(file, record(assistant("failed", { model: "<synthetic>" }), final.uuid));
		await expect(observe()).rejects.toMatchObject({ code: "parent_usage_unavailable" });
		const rewind = user("rewind"),
			replacement = assistant("replacement");
		await appendFile(file, record(rewind, reply.uuid) + record(replacement, rewind.uuid));
		await expect(observe()).resolves.toMatchObject({
			generation: 0,
			boundary: { messageCount: 4, turnId: replacement.uuid, requestIds: ["older", "replacement"] },
		});
		const nextBoundary = `${JSON.stringify({
			type: "system",
			uuid: randomUUID(),
			sessionId: parent,
			parentUuid: null,
			subtype: "compact_boundary",
			logicalParentUuid: replacement.uuid,
			cwd,
		})}\n`;
		await appendFile(
			file,
			nextBoundary + record(assistant("local", { model: "<synthetic>" }), JSON.parse(nextBoundary).uuid),
		);
		await expect(observe()).rejects.toMatchObject({ code: "cache_expired" });
		const literal = user("[Request interrupted by user]");
		const typed = `${JSON.stringify({ ...JSON.parse(record(literal, null)), promptSource: "user" })}\n`;
		await writeFile(file, typed + record(reply, literal.uuid));
		await expect(observe()).resolves.toMatchObject({ boundary: { turnId: reply.uuid } });
		await writeFile(file, record(literal, null) + record(reply, literal.uuid));
		await expect(observe()).rejects.toMatchObject({ code: "parent_usage_unavailable" });
		await writeFile(file, "");
		await expect(observe()).rejects.toThrow("仍在写入");
		await writeFile(
			file,
			`${record(previous, null) + record(reply, previous.uuid) + JSON.stringify({ type: "progress", uuid: "" })}\n`,
		);
		await expect(observe()).rejects.toMatchObject({ code: "parent_usage_unavailable" });
		await writeFile(file, record(previous, null, ".") + record(reply, previous.uuid));
		await expect(observe()).rejects.toMatchObject({ code: "source_changed" });
		await writeFile(file, record(previous, randomUUID()) + record(reply, previous.uuid));
		await expect(observe()).rejects.toMatchObject({ code: "parent_usage_unavailable" });
		const old = `${JSON.stringify({ type: "progress", data: "x".repeat(1024 * 1024) })}\n`;
		await writeFile(file, old);
		for (let i = 0; i < 32; i++) await appendFile(file, old);
		await appendFile(file, record(previous, null) + record(reply, previous.uuid) + compact + branch + mode);
		await expect(observe()).resolves.toMatchObject({
			generation: 1,
			lastReportedMode: "plan",
			boundary: { turnId: final.uuid },
		});
		await writeFile(
			file,
			`${JSON.stringify({ type: "progress", data: "x".repeat(8 * 1024 * 1024) })}\n${compact}${branch}`,
		);
		await expect(observe()).rejects.toMatchObject({ code: "history_record_too_large" });
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

it("受管裸命令的真实终端并行读两项，子工具可独立续接，回收后没有父事件", () => {
	const rows = readFileSync("docs/measurement-evidence/hot-fork-claude-parallel.jsonl", "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	expect(rows).toHaveLength(5);
	for (const row of rows) {
		expect(row).toMatchObject({
			bareCommand: true,
			parallel: true,
			childTui: true,
			mode: "default",
			reportedMode: "auto",
			childCount: 2,
			cancelled: true,
			cache: "unmeasured",
			localRequests: 6,
			read: true,
			continued: true,
			sameSystem: true,
			sameTools: true,
			equalWithoutCacheMarks: true,
			extraIngests: 0,
			admission: "evidence_only",
			captureRequests: 0,
		});
		expect(row.child).not.toBe(row.parent);
		for (const hook of ["pretooluse", "posttooluse"]) {
			expect(row.hooks.filter(([, name]: string[]) => name === hook)).toHaveLength(2);
		}
	}
});

it("技能元信息与早前本地错误不阻断自然完成，工具结果不能沿用旧请求闭合", () => {
	const prompt = user("skill");
	const expanded = { ...user("expanded"), metadata: true };
	const recovered = assistant("retry", { model: "<synthetic>", usage: undefined });
	const tail = assistant("final");
	expect(readClaudeBoundary(parent, [prompt, expanded, tail]).boundary.requestIds).toEqual(["final"]);
	expect(readClaudeBoundary(parent, [prompt, recovered, tail]).boundary.requestIds).toEqual(["final"]);
	expect(() => readClaudeBoundary(parent, [prompt, user("[Request interrupted by user]"), tail])).toThrow();
	expect(() => readClaudeBoundary(parent, [prompt, tool, result, assistant("tool-request")])).toThrow(
		expect.objectContaining({ code: "parent_usage_unavailable", detail: "工具返回后必须由新的模型请求闭合回合" }),
	);
});

it("闭合后元消息不重开请求，首发前元消息不冒充用户输入", () => {
	const meta = { ...user("skill"), metadata: true };
	const done = assistant("done");
	for (const row of [meta, assistant("error", { model: "<synthetic>" })]) {
		for (const next of [assistant("new"), assistant("done", { usage: { ...usage, output_tokens: 12 } })]) {
			expect(() => readClaudeBoundary(parent, [user(), done, row, next])).toThrow();
		}
	}
	const before = [...copied, { ...meta, session_id: child }];
	expect(() => readClaudeBoundary(child, [...before, suffix[1]], boundary)).toThrow();
	expect(readClaudeBoundary(child, [...before, ...suffix], boundary).requests).toHaveLength(1);
});
