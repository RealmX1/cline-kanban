import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as ownedLaunch from "../../../src/codex-native-session-control-host/prepare-codex-native-session-control-host-launch";
import * as control from "../../../src/codex-native-session-protocol/codex-app-server-control-socket-request-connection";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { projectLegacyState } from "../../../src/core/session-activity";
import {
	CodexForkTurns,
	forwardHotForkExcerpt,
	type HotForkHost,
	openHotFork,
	type ParentObservation,
	queryHotFork,
	readHotForkResult,
	readHotForkStatus,
} from "../../../src/hot-fork";
import { assessCalibration, measureFirstRead, type RequestUsage } from "../../../src/hot-fork/cache";
import {
	builtInCodex,
	managedCodex,
	measuredCodex,
	requireMeasuredParent,
	taskCodex,
} from "../../../src/hot-fork/capability";
import { readBoundSource, verifyCompletedTurn, withCodexTaskHotFork } from "../../../src/hot-fork/task-host";

const directories: string[] = [];
afterEach(async () => {
	for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true });
});
const usage = (cachedInputTokens = 46300, inputTokens = 46400) => ({ inputTokens, cachedInputTokens, outputTokens: 5 });
type Row = {
	childTool?: boolean;
	extraIngests?: number;
	evidence?: string;
	role?: string;
	requests: RequestUsage[];
	thread: string;
	recalled?: boolean;
	child: string;
	parent: string;
	toolCalls?: number;
	continued?: boolean;
	input: number;
	cached: number;
	output: number;
	compacted: boolean;
};
function rows(file: string) {
	return readFileSync(join("docs/measurement-evidence", file), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Row);
}
describe("原生首请求逐条校准", () => {
	it.each(["", "-builtin", "-readonly"])("复算 Codex %s 订阅数据", (suffix) => {
		const trace = rows(`hot-fork-codex-0.172.0${suffix}.jsonl`);
		const group = trace.filter((x) => x.role === "first");
		expect(new Set(group.map((x) => x.thread)).size).toBe(3);
		expect(new Set(trace.filter((x) => x.role === "seed").map((x) => x.thread)).size).toBe(3);
		for (const child of group) {
			const record = trace.find((x) => x.child === child.thread);
			expect(record?.recalled).toBe(true);
			const get = (role: string, thread?: string) => {
				const samples = trace.filter((x) => x.role === role && (!thread || x.thread === thread));
				expect(samples).toHaveLength(1);
				expect(samples[0].compacted).toBe(false);
				expect(samples[0].requests).toHaveLength(1);
				return samples[0].requests[0];
			};
			const parent = record?.parent;
			expect(parent).not.toBe(child.thread);
			const result = assessCalibration({
				empty: get("empty"),
				childEmpty: suffix === "-readonly" ? get("emptyChild") : undefined,
				seed: get("seed", parent),
				before: get("before", parent),
				after: get("after", parent),
				first: get("first", child.thread),
				recalled: record?.recalled === true,
			});
			expect(result.status).toBe("hit");
		}
		expect(trace.some((x) => x.toolCalls === 1 && x.continued)).toBe(true);
	});
	it("Antigravity 双向父热但原生子首请求为零", () => {
		const trace = rows("hot-fork-agy-1.6.2.jsonl");
		const get = (role: string) => {
			const row = [...trace].reverse().find((x) => x.role === role);
			if (!row) throw Error(role);
			return usage(row.cached, row.input);
		};
		expect(
			assessCalibration({
				empty: get("empty"),
				seed: get("seed"),
				before: get("before"),
				after: get("after"),
				first: get("first"),
				recalled: false,
			}).status,
		).toBe("unknown");
	});
	it("公共前缀、无效对照和相对比例不能掩盖冷读", () => {
		expect(measureFirstRead(usage(25000, 100000), 10000, 100000)).toMatchObject({
			coldTokens: 75000,
			coverage: 1 / 6,
		});
		expect(
			assessCalibration({
				empty: usage(0, 10000),
				seed: usage(0),
				before: usage(),
				after: usage(0),
				first: usage(),
				recalled: true,
			}).status,
		).toBe("unknown");
		expect(() => measureFirstRead(usage(50000), 10000, 46400)).toThrow();
	});
});

async function setup() {
	const directory = await mkdtemp(join(tmpdir(), "hot-fork-"));
	directories.push(directory);
	const turns = new CodexForkTurns(),
		stop = new AbortController();
	const source: ParentObservation = {
		config: { ...builtInCodex },
		hostInstance: "host",
		lastRequest: usage(46299),
		cacheExpiresAt: Date.now() + 60000,
		generation: 2,
		turnId: "completed",
		session: {
			thread: { id: "source" },
			cwd: "/work",
			model: measuredCodex.model,
			modelProvider: "openai",
			serviceTier: null,
			approvalPolicy: "on-request",
			approvalsReviewer: "user",
			sandbox: { type: "workspaceWrite", networkAccess: false },
			activePermissionProfile: null,
			reasoningEffort: "xhigh",
			runtimeWorkspaceRoots: ["/work"],
			disabledPluginIds: [],
		},
	};
	const turn = { id: "branch-turn", status: "completed" };
	function complete(threadId = "child", read = 46300) {
		const emit = (method: string, extra: object) => turns.notify(method, { threadId, turnId: turn.id, ...extra });
		emit("item/started", { item: { type: "userMessage", content: [{ text: "hello" }] } });
		emit("item/completed", {
			item: { type: "agentMessage", text: threadId === "child" ? "answer private" : "unrelated" },
		});
		emit("thread/tokenUsage/updated", { tokenUsage: { last: usage(read) } });
		emit("turn/completed", { turn });
	}
	const request = vi.fn(async (method: string, args: Record<string, unknown>): Promise<unknown> => {
		if (method === "thread/goal/get") return { goal: null };
		if (method === "config/read") return { config: { shell_environment_policy: { exclude: ["PARENT_PRIVATE_*"] } } };
		if (method === "thread/fork")
			return {
				...source.session,
				thread: { id: "child", forkedFromId: "source" },
				...(args.sandbox === "read-only"
					? { approvalPolicy: "never", sandbox: { type: "readOnly", networkAccess: false } }
					: {}),
			};
		if (method === "turn/start") {
			complete("source");
			complete();
			return { turn };
		}
		return {};
	});
	const host: HotForkHost = { port: { request }, directory, turns, signal: stop.signal, observe: async () => source };
	return { host, source, request, turn, stop, complete };
}

describe("热分身隔离、取消和恢复", () => {
	it("能力按配置隔离，显式缺证零提交", async () => {
		const { host, request } = await setup();
		expect(queryHotFork(measuredCodex).findings.readOnly).toBe("unknown");
		expect(queryHotFork({ ...measuredCodex, model: "other" }).findings.cache).toBe("unknown");
		await expect(openHotFork(host, "test", ["toolSubset"])).rejects.toThrow("toolSubset");
		expect(request).not.toHaveBeenCalled();
		const child = await openHotFork(host, "test", ["readOnly"]);
		expect(child.snapshot.approval).toBe("never");
		await child.close();
	});
	it("提前通知只认子身份，结果可定位，定向回传限显式片段，重启不重发", async () => {
		const { host, request, source } = await setup();
		const child = await openHotFork(host, "test");
		const result = await child.send("one", "hello");
		expect(result.text).toBe("answer private");
		await expect(readHotForkStatus(host, "test", "one")).resolves.toMatchObject({
			status: "completed",
			threadId: "child",
		});
		expect(result.read?.coldTokens).toBe(100);
		expect(await readHotForkResult(host, "test", "one")).toEqual(result);
		const queue = vi.fn(async () => ({ accepted: true }));
		await forwardHotForkExcerpt(host, "test", "one", 0, 6, queue);
		expect(queue).toHaveBeenCalledWith(
			expect.objectContaining({ sourceNativeId: "child", targetNativeId: "source", text: "answer" }),
		);
		await child.close();
		await expect(openHotFork({ ...host, turns: new CodexForkTurns() }, "test")).rejects.toThrow("已登记");
		expect(request.mock.calls.filter(([m]) => m === "turn/start")).toHaveLength(1);
		source.session.thread.id = "new";
		await expect(forwardHotForkExcerpt(host, "test", "one", 0, 6, queue)).rejects.toThrow("目标");
	});
	it.each(["expired", "goal", "parent", "policy"])("启动拒绝 %s", async (reason) => {
		const { host, request, source } = await setup();
		if (reason === "expired") source.cacheExpiresAt = 0;
		if (reason === "goal") request.mockResolvedValueOnce({ goal: { status: "active" } });
		if (reason === "parent")
			request
				.mockResolvedValueOnce({ goal: null })
				.mockResolvedValueOnce({ config: { shell_environment_policy: {} } })
				.mockResolvedValueOnce(source.session);
		if (reason === "policy") source.session.approvalPolicy = "never";
		await expect(openHotFork(host, "test")).rejects.toThrow();
		expect(request.mock.calls.some(([m]) => m === "turn/start" || m === "thread/unsubscribe")).toBe(false);
	});
	it("同一轮追加计量或窗口漂移不能发送到旧快照", async () => {
		const { source, host, request } = await setup();
		source.responseId = "original";
		const child = await openHotFork(host, "meter-changed");
		source.responseId = "new";
		await expect(child.send("first", "stop")).rejects.toThrow("边界");
		expect(request.mock.calls.some(([m]) => m === "turn/start")).toBe(false);
		await child.close();
	});
	it("压缩代次变化拒绝首次发送", async () => {
		const { host, source } = await setup();
		const child = await openHotFork(host, "test");
		source.generation++;
		await expect(child.send("one", "hello")).rejects.toThrow("过期");
	});
	it.each(["stop", "disconnect", "timeout"])("迟到成功通知不重发也不触及来源 %s", async (reason) => {
		const { host, request, stop, turn, complete } = await setup();
		const child = await openHotFork(host, "test");
		request.mockImplementationOnce(async () => {
			if (reason === "stop") stop.abort();
			if (reason === "disconnect") host.turns.close();
			return { turn };
		});
		await expect(child.send("one", "hello", reason === "timeout" ? 10 : 10000)).rejects.toThrow();
		complete();
		await expect(readHotForkResult(host, "test", "one")).rejects.toMatchObject({ code: "ENOENT" });
		expect(request.mock.calls.filter(([m]) => m === "turn/start")).toHaveLength(1);
		for (const [m, p] of request.mock.calls)
			if (m === "turn/interrupt" || m === "thread/unsubscribe") expect(p.threadId).toBe("child");
	});
	it("首轮冷读保留结果并停止", async () => {
		const { host, request, turn, complete } = await setup();
		const child = await openHotFork(host, "test");
		request.mockImplementationOnce(async () => {
			complete("child", 0);
			return { turn };
		});
		expect((await child.send("one", "hello")).read?.coverage).toBe(0);
		await expect(child.send("two", "hello")).rejects.toThrow();
	});
});

it("首轮多请求按首条计量，重复键与 commentary 不影响续接", async () => {
	const { host, request, turn, complete } = await setup();
	const child = await openHotFork(host, "test");
	request.mockImplementationOnce(async () => {
		const event = { threadId: "child", turnId: turn.id };
		host.turns.notify("thread/tokenUsage/updated", { ...event, turnId: "other", tokenUsage: { last: usage(0, 0) } });
		host.turns.notify("item/started", { ...event, item: { type: "userMessage", content: [{ text: "hello" }] } });
		host.turns.notify("item/completed", {
			...event,
			item: { type: "agentMessage", text: "internal", phase: "commentary" },
		});
		host.turns.notify("thread/tokenUsage/updated", { ...event, tokenUsage: { last: usage(46301) } });
		complete("child", 0);
		return { turn };
	});
	const first = await child.send("one", "hello");
	expect(first.text).toBe("answer private");
	expect(first.requests).toHaveLength(2);
	expect(first.read?.coldTokens).toBe(99);
	await expect(child.send("one", "hello")).rejects.toThrow("已登记");
	expect((await child.send("two", "hello")).first).toBe(false);
	await child.close();
});

it("控制宿主必须实际装载指定线程且末轮已完成", async () => {
	const { source, host, request } = await setup();
	request.mockResolvedValueOnce({ data: [], nextCursor: null });
	await expect(verifyCompletedTurn(host.port, source)).rejects.toThrow("当前执行宿主");
	request
		.mockResolvedValueOnce({ data: ["source"], nextCursor: null })
		.mockResolvedValueOnce({ data: [{ id: "completed", status: "inProgress" }] });
	await expect(verifyCompletedTurn(host.port, source)).rejects.toThrow("原生末轮");
	request
		.mockResolvedValueOnce({ data: ["source"], nextCursor: null })
		.mockResolvedValueOnce({ data: [{ id: "completed", status: "completed" }] });
	await verifyCompletedTurn(host.port, source);
});

it("早到取消后，迟到 turn/start 回执只中断一次子回合", async () => {
	const { host, request, stop, turn } = await setup();
	const child = await openHotFork(host, "test");
	let accept!: (value: unknown) => void;
	let started!: () => void;
	const dispatched = new Promise<void>((resolve) => {
		started = resolve;
	});
	request.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				accept = resolve;
				started();
			}),
	);
	const result = child.send("ask", "hello");
	await dispatched;
	stop.abort();
	accept({ turn });
	await expect(result).rejects.toThrow();
	await Promise.resolve();
	expect(request.mock.calls.filter(([m]) => m === "turn/interrupt")).toEqual([
		["turn/interrupt", { threadId: "child", turnId: turn.id }],
	]);
});

it("在途审批等到回合身份确认，单轮超时中断先于退订", async () => {
	const { host, request, turn } = await setup();
	const child = await openHotFork(host, "test");
	let approval: Promise<AbortSignal> | undefined;
	request.mockImplementationOnce(async () => {
		approval = host.turns.interactionSignal("child", turn.id);
		return { turn };
	});
	await expect(child.send("first", "hello", 50)).rejects.toThrow();
	expect((await approval)?.aborted).toBe(true);
	expect(request.mock.calls.slice(-3).map(([m]) => m)).toEqual([
		"turn/interrupt",
		"thread/backgroundTerminals/clean",
		"thread/unsubscribe",
	]);
});
it("早到的畸形完成通知使用嵌套回合标识", async () => {
	const { host, request, turn } = await setup();
	const child = await openHotFork(host, "test");
	request.mockImplementationOnce(async () => {
		host.turns.notify("turn/completed", { threadId: "child", turn: { id: turn.id } });
		return { turn };
	});
	await expect(child.send("one", "hello", 1000)).rejects.toThrow("通知无效");
});
async function prepareBinding() {
	const { source, host } = await setup();
	const now = Date.now();
	const facets = { liveness: "live", turnOwner: "user", userTurnKind: "review" } as const;
	const summary: RuntimeTaskSessionSummary = {
		...facets,
		state: projectLegacyState(facets),
		taskId: "task",
		agentId: "codex",
		workspacePath: "/work",
		pid: 10,
		startedAt: now - 500,
		updatedAt: now,
		lastOutputAt: now,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		runtimeSessionIncarnationId: "host",
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "codex",
			nativeSessionId: "source",
			transcriptPath: "/work/log",
			observedAt: now,
		},
		codexNativeSessionControlEndpoint: {
			workspaceId: "workspace",
			conversationSessionId: "task",
			runtimeSessionIncarnationId: "host",
			socketPath: "/isolated/socket",
		},
		lastAgentConversationPromptCacheReferenceObservation: {
			observedAtMs: now,
			evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate",
		},
	};
	const binding = {
		workspaceId: "workspace",
		conversationSessionId: "task",
		signal: host.signal,
		directory: host.directory,
		read: async () => ({ summary, observation: source }),
		handleChildRequest: vi.fn(),
	};
	return { binding, source, host, summary };
}
it("任务接入检查归属、自然锚点及首发之前的原生末轮", async () => {
	const { binding, host } = await prepareBinding();
	await expect(readBoundSource({ ...binding, workspaceId: "wrong" })).rejects.toThrow("归属");
	let checks = 0;
	const request = vi.fn(async (method: string, args: Record<string, unknown>) => {
		if (method === "thread/loaded/list") return { data: ["source"], nextCursor: null };
		if (method === "thread/turns/list")
			return { data: [{ id: "completed", status: ++checks === 1 ? "completed" : "inProgress" }] };
		return host.port.request(method, args);
	});
	const socket = vi
		.spyOn(control, "withRunningCodexAppServerControlSocketConnection")
		.mockImplementation(async (operation) => operation({ request }));
	try {
		await expect(withCodexTaskHotFork(binding, "task", [], (child) => child.send("one", "hello"))).rejects.toThrow(
			"原生末轮",
		);
		expect(checks).toBe(2);
		expect(request.mock.calls.some(([m]) => m === "turn/start")).toBe(false);
	} finally {
		socket.mockRestore();
	}
});

describe("受管 TUI 真实订阅校准与公开入口", () => {
	it.each(["managed", "task", "verified"])("逐子首请求复核 %s", (profile) => {
		const trace = rows(`hot-fork-codex-0.172.0-${profile}.jsonl`);
		const config = profile === "managed" ? managedCodex : taskCodex;
		const report = queryHotFork(config);
		const baseline = (profile === "verified" ? rows("hot-fork-codex-0.172.0-task.jsonl") : trace).find(
			(r) => r.role === "empty",
		);
		if (!baseline) throw Error("缺少同配置基线");
		expect(report.calibration?.upper).toBe(baseline.requests[0].inputTokens);
		const children = trace.filter((r) => r.role === "first");
		expect(new Set(children.map((x) => x.thread)).size).toBe(profile === "verified" ? 1 : 3);
		for (const child of children) {
			const capture = trace.find((x) => x.child === child.thread && x.childTool);
			if (!capture) throw Error("缺少工具回执");
			expect(capture.recalled).toBe(true);
			expect(capture.extraIngests).toBe(0);
			if (profile === "verified") expect(capture.evidence).toBe(report.evidence);
			expect(capture.parent).not.toBe(child.thread);
			expect(child.requests).toHaveLength(2);
			const parent = (role: string) => {
				const request = trace.find((x) => x.role === role && x.thread === capture.parent);
				if (!request || request.requests.length !== 1) throw Error("父对照不完整");
				return request.requests[0];
			};
			const first = child.requests[0];
			const result = assessCalibration({
				empty: baseline.requests[0],
				seed: parent("seed"),
				before: parent("before"),
				first,
				after: parent("after"),
				recalled: true,
			});
			expect(result.status).toBe("hit");
			expect(result.read?.coldTokens).toBe(61);
		}
	});
	it("准入依赖实际 TUI 配置、时间、输入量级与上下文余量，不能授权未验证变体", async () => {
		const { source, host, request } = await setup();
		source.config = { ...taskCodex };
		source.session = {
			...source.session,
			approvalPolicy: "never",
			sandbox: { type: "dangerFullAccess" },
			serviceTier: "default",
		};
		source.lastRequest = usage(42371, 42418);
		source.generation = 0;
		source.contextWindow = 258400;
		source.lastTurnRequestCount = 1;
		const capability = requireMeasuredParent(source, ["continue", "tools"]);
		expect(capability.evidence).toContain("task.jsonl");
		for (const option of ["inFlight", "preCompact", "pair", "readOnly", "toolSubset", "restart"] as const) {
			await expect(openHotFork(host, "req", [option])).rejects.toThrow(option);
		}
		expect(request).not.toHaveBeenCalled();
		expect(() => requireMeasuredParent({ ...source, contextWindow: 43000 }, [])).toThrow();
		expect(() => requireMeasuredParent({ ...source, generation: 1 }, [])).not.toThrow();
		expect(() => requireMeasuredParent({ ...source, generation: -1 }, [])).toThrow();
		const large = {
			...source,
			generation: 3,
			contextWindow: 400000,
			lastTurnRequestCount: 251,
			lastRequest: usage(377001, 378383),
		};
		expect(requireMeasuredParent(large, ["cache"]).findings.cache).toBe("verified");
		for (const lastTurnRequestCount of [-1, 0, NaN, 1.5, Infinity])
			expect(() => requireMeasuredParent({ ...large, lastTurnRequestCount }, [])).toThrow();
		expect(() => requireMeasuredParent({ ...large, contextWindow: 380000 }, [])).toThrow();
		expect(() => requireMeasuredParent({ ...large, lastRequest: usage(80000, 378383) }, [])).toThrow();
		expect(() => requireMeasuredParent({ ...source, lastRequest: usage(0, 42418) }, [])).toThrow();
		expect(() =>
			requireMeasuredParent({ ...source, session: { ...source.session, approvalPolicy: "on-request" } }, []),
		).toThrow();
		expect(() =>
			requireMeasuredParent({ ...source, session: { ...source.session, serviceTier: null } }, []),
		).toThrow();
		const child = await openHotFork(host, "one", ["continue", "tools"]);
		expect(child.snapshot.evidence).toBe(capability.evidence);
		expect(request).toHaveBeenCalledWith(
			"thread/fork",
			expect.objectContaining({
				threadId: "source",
				lastTurnId: "completed",
				approvalPolicy: "never",
				sandbox: "danger-full-access",
				config: expect.objectContaining({
					"shell_environment_policy.exclude": expect.arrayContaining([
						"PARENT_PRIVATE_*",
						"KANBAN_TASK_ID",
						"CLINE_KANBAN_TASK_ID",
					]),
				}),
			}),
		);
		expect(request.mock.calls.some(([m]) => m === "turn/start")).toBe(false);
		await child.close();
	});
});
it("父新轮不打断已捕获分身补证，任务绑定可直接回传片段且不回应父审批", async () => {
	const { binding, host, summary } = await prepareBinding();
	let calls = 0;
	const readOwner = vi.fn(async () => summary);
	const read = vi.fn(binding.read);
	const socket = vi
		.spyOn(control, "withRunningCodexAppServerControlSocketConnection")
		.mockImplementation(async (operation, options) =>
			operation({
				request: async (method, params) => {
					if (method === "thread/loaded/list") return { data: ["source"], nextCursor: null };
					if (method === "thread/turns/list") return { data: [{ id: "completed", status: "completed" }] };
					if (method !== "turn/start") return host.port.request(method, params);
					const turnId = `child-turn-${++calls}`;
					expect(options?.acceptServerRequest?.("item/tool/call", { threadId: "source", turnId })).toBe(false);
					expect(options?.acceptServerRequest?.("item/tool/call", { threadId: "child", turnId })).toBe(true);
					const notify = (methodName: string, attrs: object) =>
						options?.onNotification?.(methodName, { threadId: "child", turnId, ...attrs });
					notify("item/started", {
						item: { type: "userMessage", content: [{ type: "image" }, { type: "text", text: "hello" }] },
					});
					notify("item/completed", { item: { type: "commandExecution", text: null } });
					notify("item/completed", { item: { type: "agentMessage", text: "message hidden" } });
					notify("thread/tokenUsage/updated", { tokenUsage: { last: usage(46302) } });
					notify("turn/completed", { turn: { id: turnId, status: "completed" } });
					return { turn: { id: turnId } };
				},
			}),
		);
	try {
		const active = { ...binding, read, readOwner };
		await withCodexTaskHotFork(active, "task", ["continue"], async (child) => {
			expect((await child.send("first", "hello")).first).toBe(true);
			Object.assign(summary, { turnOwner: "agent", userTurnKind: null, liveness: "live" });
			const previouslyRead = read.mock.calls.length;
			await expect(child.send("first", "hello")).rejects.toThrow("已登记");
			expect(readOwner).not.toHaveBeenCalled();
			expect((await child.send("more", "hello")).first).toBe(false);
			expect(read.mock.calls.length).toBe(previouslyRead);
		});
		const queue = vi.fn(async () => true);
		expect(await forwardHotForkExcerpt(active, "task", "more", 0, 7, queue)).toBe(true);
		expect(queue).toHaveBeenCalledWith(
			expect.objectContaining({ text: "message", sourceNativeId: "child", targetNativeId: "source" }),
		);
		expect(calls).toBe(2);
	} finally {
		socket.mockRestore();
	}
});
it("父目标未结束或预检中停止均不会占用未送出的捕获键", async () => {
	const { host, request } = await setup();
	request.mockResolvedValueOnce({ goal: { status: "active" } });
	await expect(openHotFork(host, "capture")).rejects.toThrow("目标");
	const stop = new AbortController();
	request.mockImplementationOnce(async () => {
		stop.abort();
		return { goal: null };
	});
	await expect(openHotFork({ ...host, signal: stop.signal }, "capture")).rejects.toThrow();
	expect(request.mock.calls.some(([m]) => m === "thread/fork")).toBe(false);
	const child = await openHotFork(host, "capture");
	await child.close();
});
it("首项无法归属时保留原有请求计量，不用后续响应冒充首读", async () => {
	const { host, request, complete, turn } = await setup();
	const child = await openHotFork(host, "test");
	request.mockImplementationOnce(async () => {
		const p = { threadId: "child", turnId: turn.id };
		host.turns.notify("item/started", { ...p, item: { type: "userMessage", content: [{ text: "hello" }] } });
		host.turns.notify("thread/tokenUsage/updated", { ...p, tokenUsage: { last: usage(0, 0) } });
		complete();
		return { turn };
	});
	const reply = await child.send("ask", "hello");
	expect(reply.usageComplete).toBe(false);
	expect(reply.requests).toHaveLength(1);
	expect(reply.read).toBeNull();
});
it("缺少 turn/start 回执时只认同子线程同正文的接受事件", async () => {
	const { host, request } = await setup();
	const child = await openHotFork(host, "test");
	request.mockImplementationOnce(async () => {
		host.turns.notify("item/started", {
			threadId: "child",
			turnId: "observed",
			item: { type: "userMessage", content: [{ text: "hello" }] },
		});
		throw Error("control timeout");
	});
	await expect(child.send("ask", "hello")).rejects.toThrow("control timeout");
	expect(request).toHaveBeenCalledWith("turn/interrupt", { threadId: "child", turnId: "observed" });
});
it("无法确认提交时持久标记可能仍在运行，重启后只查不重发", async () => {
	const { host, request } = await setup();
	const child = await openHotFork(host, "test");
	request.mockRejectedValueOnce(Error("disconnected"));
	await expect(child.send("ask", "hello")).rejects.toThrow("可能仍在运行");
	await expect(readHotForkStatus({ directory: host.directory }, "test", "ask")).resolves.toMatchObject({
		status: "unconfirmed",
		mayStillBeRunning: true,
		turnId: null,
		threadId: "child",
	});
	expect(request.mock.calls.some(([m]) => m === "turn/interrupt")).toBe(false);
	await expect(openHotFork(host, "test")).rejects.toThrow("已登记");
});
it("Stop 发生在观察期间时不登记未发出的操作", async () => {
	const { host, request, stop, source } = await setup();
	const child = await openHotFork(host, "test");
	host.observe = async () => {
		stop.abort();
		return source;
	};
	await expect(child.send("ask", "hello")).rejects.toThrow();
	await child.close();
	expect((await readHotForkStatus(host, "test", "ask")).status).toBe("unregistered");
	expect(request.mock.calls.some(([m]) => m === "turn/start")).toBe(false);
});

it("只有捕获占位、还没有子回执时不将键误报为可用", async () => {
	const { host, request } = await setup();
	request
		.mockResolvedValueOnce({ goal: null })
		.mockResolvedValueOnce({ config: { shell_environment_policy: {} } })
		.mockRejectedValueOnce(Error("unknown"));
	await expect(openHotFork(host, "capture")).rejects.toThrow("unknown");
	expect(await readHotForkStatus(host, "capture", "first")).toMatchObject({
		status: "unknown",
		capture: "unconfirmed",
	});
	await expect(openHotFork(host, "capture")).rejects.toThrow("已登记");
});
it.each(["before_close", "during_interrupt"])("控制连接 %s 时只恢复同代临时子线程的清理", async (timing) => {
	const { binding, host, summary } = await prepareBinding();
	const durable = vi
		.spyOn(ownedLaunch, "readOwnedCodexNativeControlEndpointFromDurableLaunchSpecification")
		.mockResolvedValue(summary.codexNativeSessionControlEndpoint ?? null);
	const repair = vi.fn(async (method: string, params: Record<string, unknown>) => {
		expect(params.threadId).toBe("child");
		if (method === "thread/read") return { thread: { id: "child", ephemeral: true, status: { type: "active" } } };
		return {};
	});
	let opened = false;
	const socket = vi
		.spyOn(control, "withRunningCodexAppServerControlSocketConnection")
		.mockImplementation(async (operation, options) => {
			if (opened) return operation({ request: repair });
			opened = true;
			return operation({
				request: async (method, params) => {
					if (method === "thread/loaded/list") return { data: ["source"], nextCursor: null };
					if (method === "thread/turns/list") return { data: [{ id: "completed", status: "completed" }] };
					if (method === "turn/start") {
						if (timing === "before_close") options?.onConnectionClosed?.();
						return { turn: { id: "child-turn" } };
					}
					if (method === "turn/interrupt" || method === "thread/backgroundTerminals/clean")
						throw new control.CodexAppServerControlSocketRequestError("connection_error", "socket");
					return host.port.request(method, params);
				},
			});
		});
	try {
		await expect(
			withCodexTaskHotFork(binding, "recover", [], (child) => child.send("first", "hello", 200)),
		).rejects.toThrow();
		expect(repair.mock.calls.filter(([m]) => m !== "thread/read")).toEqual([
			["turn/interrupt", { threadId: "child", turnId: "child-turn" }],
			["thread/backgroundTerminals/clean", { threadId: "child" }],
		]);
	} finally {
		socket.mockRestore();
		durable.mockRestore();
	}
});
