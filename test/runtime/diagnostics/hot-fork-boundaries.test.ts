import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compareBoundary, historyDifference, matchesToolCut } from "../../../scripts/hot-fork-managed-boundaries.mjs";
import { builtInCodex, queryHotFork, taskCodex } from "../../../src/hot-fork/capability";

const user = { id: "server-1", type: "message", role: "user", content: [{ text: "first" }] };
const call = { type: "function_call", name: "exec_command", arguments: "{}", call_id: "one" };
const output = { type: "function_call_output", call_id: "one", output: "parent" };
const end = { type: "message", role: "assistant", content: [{ text: "answer" }] };
const parent = {
	model: "synthetic",
	instructions: "system",
	tools: [{ name: "exec_command" }],
	prompt_cache_key: "route",
	input: [user, call, output],
};
const first = { ...parent, input: [...parent.input, end, { ...user, content: [{ text: "new input" }] }] };

describe("原生父轮截止点的请求对照", () => {
	it("诊断定位多出、丢失和换序的前缀项，不记录正文或调用 ID", () => {
		const injected = { ...user, role: "developer", content: [{ text: "fixture-instruction" }] };
		const actual = [user, injected, call, output];
		const added = historyDifference(parent.input, actual, parent.input);
		expect(added).toMatchObject({ index: 1, kind: "inserted", recordedAt: [1, -1] });
		expect(JSON.stringify(added)).not.toContain("fixture-instruction");
		expect(historyDifference(actual, parent.input)).toMatchObject({ index: 1, kind: "missing" });
		expect(historyDifference(parent.input, [user, output, call])).toMatchObject({ index: 1, kind: "swap" });
		const changed = historyDifference(parent.input, [user, { ...call, call_id: "secret-id" }, output]);
		expect(changed).toMatchObject({ kind: "changed", keys: ["call_id"] });
		expect(JSON.stringify(changed)).not.toContain("secret-id");
		const tools = { type: "additional_tools", role: "developer", tools: [{ name: "b" }, { name: "a" }] };
		expect(historyDifference([tools], [{ ...tools, tools: [...tools.tools].reverse() }])).toMatchObject({
			index: 0,
			kind: "changed",
			keys: ["tools"],
			reordered: ["tools"],
		});
		expect(historyDifference([tools], [{ ...tools, id: "transport" }])).toBeNull();
	});
	it("只有消息传输编号可变，缺缓存键和路由漂移不会被记录为相等", () => {
		const child = { ...first, input: [{ ...user, id: "changed" }, ...first.input.slice(1)] };
		expect(compareBoundary(parent, end, child)).toMatchObject({
			completedTools: 1,
			literal: false,
			equalPrefix: true,
			sameCacheKey: true,
			cache: "unmeasured",
		});
		for (const key of [null, "", undefined, "   "]) {
			expect(() =>
				compareBoundary({ ...parent, prompt_cache_key: key }, end, { ...first, prompt_cache_key: key }),
			).toThrow("缓存键");
		}
		expect(() => compareBoundary(parent, end, { ...first, prompt_cache_key: "other" })).toThrow("缓存键");
	});
	it("正文标记正确也不能掩盖换工具、换系统、换模型、丢结果或混入新历史", () => {
		for (const child of [
			{ ...first, tools: [{ name: "other" }] },
			{ ...first, instructions: "other" },
			{ ...first, model: "other" },
			{ ...first, service_tier: "fast" },
			{ ...first, input: [user, call, { ...output, call_id: "different" }, end, user] },
			{ ...first, input: [user, call, { ...output, output: "different" }, end, user] },
			{ ...first, input: [user, call, output, { ...end, content: [{ text: "partial" }] }, user] },
			{ ...first, input: [user, call, output, end, user, user] },
			{
				...first,
				input: [
					...parent.input,
					end,
					{ type: "message", role: "developer", content: [{ type: "input_text", text: "unrelated" }] },
					user,
				],
			},
		])
			expect(() => compareBoundary(parent, end, child)).toThrow();
	});
	it("同一响应并行发出两个工具，按调用 ID 区分真正返回和中止", () => {
		const second = { ...call, call_id: "two" };
		const returned = { ...output, call_id: "two", output: "aborted" };
		const issue = { ...parent, input: [user] };
		const after = { ...parent, input: [user, call, second, output, { ...returned, output: "other" }] };
		const prefix = { ...first, input: [user, call, second, output, returned, user] };
		expect(compareBoundary(issue, [call, second], prefix, true, after)).toMatchObject({
			completedTools: 1,
			pendingAborted: true,
		});
		expect(
			compareBoundary(
				issue,
				[call, second],
				{ ...first, input: [user, call, second, { ...output, output: "aborted" }, returned, user] },
				true,
				after,
			).completedTools,
		).toBe(0);
		expect(() =>
			compareBoundary(
				issue,
				[call, second],
				{ ...first, input: [user, call, second, { ...output, output: "wrong" }, returned, user] },
				true,
				after,
			),
		).toThrow("部分返回值");
	});
	it("在途调用只接受原调用 ID 对应的中止项，不当成已完成结果", () => {
		const active = { ...parent, input: [user] };
		const fork = (id: string, result: string) => ({
			...first,
			input: [user, call, { ...output, call_id: id, output: result }, user],
		});
		expect(compareBoundary(active, call, fork("one", "aborted"), true)).toMatchObject({
			completedTools: 0,
			pendingAborted: true,
		});
		expect(() => compareBoundary(active, call, fork("other", "aborted"), true)).toThrow();
		expect(() => compareBoundary(active, call, fork("one", "parent"), true)).toThrow();
	});
});

const sampleId = /^[a-f0-9]{16}$/u;
it("压缩完成后从新回合配对，区分同源和首读命中，总数按父身份复算", () => {
	const read = (file: string) =>
		readFileSync(join("docs/measurement-evidence", `${file}.jsonl`), "utf8")
			.trim()
			.split("\n")
			.map(
				(line) =>
					JSON.parse(line) as {
						parent: string;
						children: string[];
						kind?: string;
						harness?: string;
						version: string;
						compression: string;
						iteration: number;
						turn: string;
						priorTurn: string;
						observed: unknown[];
						localRequests: number;
						modelRequests?: number;
					},
			);
	const post = read("hot-fork-codex-post-compact-pairs");
	expect(post).toHaveLength(12);
	const ids = new Set<string>();
	for (const version of ["0.172.0", "0.180.0"])
		for (const compression of ["manual", "auto"]) {
			const samples = post.filter((x) => x.version === version && x.compression === compression);
			expect(samples.map((x) => x.iteration).sort()).toEqual([1, 2, 3]);
			for (const s of samples) {
				expect(s).toMatchObject({
					generation: 1,
					createdThisLaunch: true,
					upgrade: false,
					localRequests: 12,
					parentRequests: compression === "auto" ? 3 : 2,
					digest: expect.stringMatching(sampleId),
					parent: expect.stringMatching(sampleId),
					turn: expect.stringMatching(sampleId),
					priorTurn: expect.stringMatching(sampleId),
					initialRequests: 0,
					firstRequests: [2, 2],
					extraIngests: 0,
					toolCalls: 2,
					siblingContinued: true,
					siblingKey: true,
				});
				expect(s.turn).not.toBe(s.priorTurn);
				expect(s.children).toHaveLength(2);
				expect(s.observed).toHaveLength(2);
				for (const id of [s.parent, ...s.children]) {
					expect(id).toMatch(sampleId);
					ids.add(id);
				}
				for (const side of s.observed)
					expect(side).toMatchObject({
						sameCacheKey: true,
						sameSystemPrefix: true,
						sameTools: true,
						equalPrefix: true,
						completedTools: 1,
						route: "loopback",
						cache: "unmeasured",
					});
			}
		}
	expect(ids.size).toBe(36);
	const setup = read("hot-fork-loopback-setup");
	const all = [
		...read("hot-fork-codex-managed-boundaries"),
		...read("hot-fork-codex-boundary-controls").filter((x) => x.kind !== "rejected"),
		...post,
		...setup.filter((x) => x.harness === "codex"),
	];
	expect(all).toHaveLength(57);
	expect(new Set(all.map((r) => r.parent)).size).toBe(57);
	expect(all.reduce((sum, r) => sum + r.localRequests, 0)).toBe(604);
	const claude = [...read("hot-fork-claude-read-pair"), ...setup.filter((x) => x.harness === "claude")];
	expect(new Set(claude.map((r) => r.parent)).size).toBe(6);
	expect(claude.reduce((sum, r) => sum + (r.modelRequests ?? r.localRequests), 0)).toBe(51);
});

interface Evidence {
	scenario: string;
	version: string;
	iteration: number;
	parent: string;
	localRequests: number;
	captures?: Array<{
		child: string;
		turn: string;
		lastCompleted: string;
		firstTurn: string | null;
		lastActiveResponse: string | null;
		completed: boolean | null;
		digest: string;
		hook?: { turn: string; trigger: string; handlerMs: number };
		completedTools: number;
	}>;
	pair?: { observed: unknown[]; children: string[]; turn: string; digest: string };
}

it("对照组与反例单独留存，不能从成功样本推断跨版本配对或并行在途可用", () => {
	const report = queryHotFork({ ...taskCodex, protocol: "token_usage_record.model", createdThisLaunch: false });
	const file = "hot-fork-codex-boundary-controls.jsonl";
	expect(report.additionalEvidence).toContain(file);
	expect(report.findings).toMatchObject({
		cache: "verified",
		pair: "unknown",
		inFlight: "unknown",
		preCompact: "unknown",
	});
	const trace = readFileSync(join("docs/measurement-evidence", file), "utf8")
		.trim()
		.split("\n")
		.map(
			(row) =>
				JSON.parse(row) as {
					kind: string;
					version: string;
					scenario: string;
					parent: string;
					turn: string;
					hook?: { turn: string; postMs: number };
				},
		);
	for (const version of ["0.172.0", "0.180.0"]) {
		for (const mode of ["auto", "manual"]) {
			const controls = trace.filter((x) => x.version === version && x.kind === "control" && x.scenario === mode);
			expect(controls).toHaveLength(3);
			expect(new Set(controls.map((x) => x.parent)).size).toBe(3);
			for (const sample of controls) {
				expect(sample).toMatchObject({
					generation: 0,
					afterGeneration: 1,
					controlOnly: true,
					parentCalls: 1,
					initialRequests: 0,
				});
				expect(sample.hook?.turn).not.toBe(sample.turn);
				expect(sample.hook?.postMs).toBeGreaterThan(0);
			}
		}
		expect(trace.find((x) => x.version === version && x.scenario === "parallel")).toMatchObject({
			kind: "rejected",
			issuedTogether: 2,
			overlap: true,
			beforeEitherReturned: { completedTools: 0, pendingAborted: true },
			afterOneCompleted: { parentCompleted: 1, completedTools: 0, verified: false },
		});
	}
	expect(trace.filter((x) => x.kind === "rejected")).toHaveLength(4);
	expect(trace.find((x) => x.kind === "rejected" && x.scenario === "auto")).toMatchObject({
		version: "0.172.0",
		firstDifferenceIndex: 1,
	});
	expect(trace.find((x) => x.kind === "rejected" && x.scenario === "pair")).toMatchObject({
		creator: "0.172.0",
		version: "0.180.0",
		firstDifferenceIndex: 2,
	});
	expect(trace.find((x) => x.kind === "resume_upgrade")).toMatchObject({ pair: { upgrade: true, siblingKey: true } });
});

it("两个绑定版本各三组，按实际父轮和子身份回放，回环结论不升级为订阅命中", () => {
	const report = queryHotFork({ ...taskCodex, protocol: "turn_context.model", createdThisLaunch: true });
	expect(report.findings).toMatchObject({ inFlight: "unknown", preCompact: "unknown", pair: "verified" });
	expect(report.pairedCache).toBe("unknown");
	const file = "hot-fork-codex-managed-boundaries.jsonl";
	expect(report.additionalEvidence).toContain(file);
	const records = readFileSync(join("docs/measurement-evidence", file), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Evidence);
	const maskedId = /^[a-f0-9]{16}$/u;
	expect(records).toHaveLength(24);
	const identities = records.flatMap((r) => [
		r.parent,
		...(r.pair?.children ?? r.captures?.map((x) => x.child) ?? []),
	]);
	expect(new Set(identities).size).toBe(60);
	for (const id of identities) expect(id).toMatch(maskedId);
	expect(new Set(records.map((x) => x.parent)).size).toBe(24);
	expect(records.reduce((sum, r) => sum + r.localRequests, 0)).toBe(270);
	const sameParent = {
		equalPrefix: true,
		sameTools: true,
		sameSystemPrefix: true,
		sameCacheKey: true,
		route: "loopback",
		cache: "unmeasured",
	};
	for (const version of ["0.172.0", "0.180.0"]) {
		for (const scenario of ["manual", "auto", "in-flight", "pair"]) {
			const group = records.filter((r) => r.version === version && r.scenario === scenario);
			expect(group.map((r) => r.iteration)).toEqual([1, 2, 3]);
			for (const r of group) {
				if (scenario === "pair") {
					expect(r.pair).toMatchObject({
						children: [expect.stringMatching(maskedId), expect.stringMatching(maskedId)],
						turn: expect.stringMatching(maskedId),
						digest: expect.stringMatching(maskedId),
						firstRequests: [2, 2],
						generation: 0,
						independent: true,
						siblingKey: true,
						sameParent: true,
						initialRequests: 0,
						toolCalls: 2,
						siblingContinued: true,
						extraIngests: 0,
					});
					expect(new Set([r.parent, ...(r.pair?.children ?? [])]).size).toBe(3);
					if (r.iteration === 1) expect(r.pair).toMatchObject({ createdThisLaunch: true });
					expect(r.pair?.observed).toHaveLength(2);
					for (const side of r.pair?.observed ?? [])
						expect(side).toMatchObject({ ...sameParent, completedTools: 1, sameSystemPrefix: true });
					continue;
				}
				const captures = r.captures ?? [];
				expect(new Set([r.parent, ...captures.map((c) => c.child)]).size).toBe(1 + captures.length);
				const pending = scenario === "in-flight";
				expect(captures.map((c) => c.completedTools)).toEqual(pending ? [0, 1] : [1]);
				for (const child of captures) {
					expect(child).toMatchObject({
						...sameParent,
						generation: 0,
						afterGeneration: pending ? 0 : 1,
						pendingAborted: pending,
						captureRequests: 0,
						firstRequests: 2,
						childCalls: 1,
						parentCalls: pending ? 2 : 1,
						extraIngests: 0,
						childCompacted: false,
						continued: true,
					});
					expect(child.turn).toMatch(maskedId);
					expect(child.digest).toMatch(maskedId);
					if (version === "0.172.0" && r.iteration === 1 && scenario === "auto") {
						expect(child).toMatchObject({ firstTurn: null, lastActiveResponse: null, completed: null });
					} else {
						expect(child.firstTurn).toMatch(maskedId);
						expect(child.firstTurn).not.toBe(child.turn);
						expect(child.completed).toBe(!pending);
						expect(child.lastActiveResponse).toMatch(maskedId);
					}
					if (pending) {
						expect(child.turn).not.toBe(child.lastCompleted);
						expect(child.turn).toBe(captures[0].turn);
					} else {
						expect(child.turn).toBe(child.lastCompleted);
						expect(child.hook?.trigger).toBe(
							scenario === "manual" ? "manual_compact_command" : "automatic_context_window_compaction",
						);
						expect(child.hook?.turn).not.toBe(child.turn);
						expect(child.hook?.handlerMs).toBeGreaterThanOrEqual(0);
					}
				}
			}
		}
	}
});

it("控制面显示完成、原始调用结果未写入时不分叉，结果必须对应原调用与原轮", () => {
	const started = { type: "event_msg", payload: { type: "task_started", turn_id: "t" } };
	const recorded = (payload: Record<string, unknown>) => ({ type: "response_item", payload });
	const second = { ...call, call_id: "two" };
	const issued = [call, second];
	const records = [started, recorded(call), recorded(second)];
	expect(matchesToolCut([], "t", issued, [])).toBe(false);
	expect(matchesToolCut(records, "t", issued, [])).toBe(true);
	expect(matchesToolCut(records, "t", issued, ["one"])).toBe(false);
	expect(matchesToolCut([...records, recorded(output)], "t", issued, ["one"])).toBe(true);
	for (const extra of [
		[recorded({ ...output, call_id: "two" })],
		[recorded(output), recorded(output)],
		[recorded({ ...output, output: "aborted" })],
		[{ type: "compacted", payload: {} }],
		[{ type: "event_msg", payload: { type: "task_complete" } }],
		[started],
	])
		expect(() => matchesToolCut([...records, ...extra], "t", issued, ["one"])).toThrow();
	expect(() => matchesToolCut(records, "renamed", issued, [])).toThrow();
	expect(() => matchesToolCut(records, "t", [{ ...call, arguments: "changed" }, second], [])).toThrow();
	expect(() => matchesToolCut(records, "t", issued, ["foreign"])).toThrow();
});

const loadRecords = <T>(name: string): T[] =>
	readFileSync(join("docs/measurement-evidence", `hot-fork-codex-${name}.jsonl`), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
it("父压缩后按原轮派生，两版各六组真实 Hook 均先响应后等待空闲，未签发首读或升级配对", () => {
	const all = loadRecords<{
		run: string;
		version: string;
		scenario: string;
		localRequests: number;
		verified?: boolean;
		hook?: {
			strategy: string;
			responseMs: number;
			sentMs: number;
			postMs: number;
			receiptMs: number;
			idleMs: number;
		};
		parent: string;
		child: string;
		generation: number;
		afterGeneration: number;
		createdThisLaunch?: boolean;
	}>("fixed-boundary");
	expect(all.reduce((n, x) => n + x.localRequests, 0)).toBe(167);
	expect(new Set(all.map((x) => x.parent)).size).toBe(16);
	for (const version of ["0.172.0", "0.180.0"])
		for (const scenario of ["auto", "manual"]) {
			const samples = all.filter(
				(x) => x.version === version && x.scenario === scenario && x.hook?.strategy === "after_idle",
			);
			expect(samples).toHaveLength(3);
			for (const record of samples) {
				const hook = record.hook;
				expect(hook?.responseMs).toBeGreaterThanOrEqual(0);
				expect(hook?.sentMs).toBeGreaterThanOrEqual(hook?.idleMs ?? Infinity);
				expect(hook?.idleMs).toBeGreaterThanOrEqual(hook?.postMs ?? Infinity);
				expect(hook?.receiptMs).toBeGreaterThanOrEqual(hook?.sentMs ?? Infinity);
				expect(record.child).not.toEqual(record.parent);
				expect(record).toMatchObject({
					equalPrefix: true,
					sameTools: true,
					sameCacheKey: true,
					sameSystemPrefix: true,
					completedTools: 1,
					captureRequests: 0,
					afterGeneration: record.generation + 1,
					continued: true,
					cache: "unmeasured",
					extraIngests: 0,
				});
			}
		}
	const resumed = all.filter((x) => x.run.startsWith("resume-"));
	expect(resumed).toHaveLength(3);
	for (const row of resumed) expect(row.createdThisLaunch).toBe(false);
});
it("两次并行调用须核对已写入的原始结果，六组零返回和部分返回都保留身份和实际完成数", () => {
	type Audit = {
		scenario: string;
		statuses: { status: string; marker: boolean; id: string }[];
		atCompletion: { results: string[] };
		afterFlush: { results: string[] };
	};
	const audit = loadRecords<{ observed: Audit[]; localRequests: number; completedTools: number[] }>(
		"tool-commit-audit",
	);
	expect(audit.reduce((n, x) => n + x.localRequests, 0)).toBe(50);
	for (const {
		observed: [, sample],
		completedTools,
	} of audit) {
		expect(sample.statuses).toMatchObject([{ status: "completed", marker: true }]);
		const expected = [sample.statuses[0].id];
		expect(sample.atCompletion.results).toEqual(sample.scenario === "parallel" ? [] : expected);
		expect(sample.afterFlush.results).toEqual(expected);
		expect(completedTools).toEqual([0, 1]);
	}
	type Cut = {
		cut: { issued: string[]; completed: string[]; digest: string; immediate: boolean };
		child: string;
		turn: string;
		parent: string;
	};
	const rows = loadRecords<{ records: Cut[]; version: string; localRequests: number }>("parallel-results");
	expect(rows.reduce((n, x) => n + x.localRequests, 0)).toBe(72);
	for (const version of ["0.172.0", "0.180.0"]) {
		const samples = rows.filter((x) => x.version === version);
		expect(samples).toHaveLength(3);
		for (const {
			records: [pending, partial],
		} of samples) {
			expect(new Set([pending.parent, pending.child, partial.child]).size).toBe(3);
			expect(pending.turn).toBe(partial.turn);
			expect(pending.cut.issued).toHaveLength(2);
			expect(pending.cut.completed).toEqual([]);
			expect(partial.cut.completed).toEqual([pending.cut.issued[0]]);
			expect(partial.cut.issued).toEqual(pending.cut.issued);
			expect(partial.cut.digest).not.toBe(pending.cut.digest);
			expect(partial.cut.immediate).toBe(false);
			for (const [i, row] of [pending, partial].entries())
				expect(row).toMatchObject({
					completedTools: i,
					cache: "unmeasured",
					sameCacheKey: true,
					captureRequests: 0,
					issuedTogether: 2,
					parentCalls: 2,
					childCalls: 1,
					continued: true,
					extraIngests: 0,
				});
		}
	}
});
it("真实默认应用目录双叉的失败侧不能据通过样本补齐", () => {
	const rows = loadRecords<{ reason: string | null; localRequests: number; paired?: { observed: unknown[] } }>(
		"default-pair",
	);
	expect(rows.reduce((n, x) => n + x.localRequests, 0)).toBe(52);
	expect(rows.filter((x) => x.paired)).toHaveLength(2);
	expect(rows.flatMap((x) => (x.reason ? [x.reason] : [])).sort()).toEqual([
		"catalog_unavailable",
		"catalog_unavailable",
		"continuation_catalog_changed",
		"first_catalog_changed",
		"reply_check_failed",
	]);
	for (const { paired } of rows)
		if (paired) {
			expect(paired).toMatchObject({
				firstRequests: [2, 2],
				sameParent: true,
				siblingContinued: true,
				initialRequests: 0,
				extraIngests: 0,
			});
			for (const child of paired.observed)
				expect(child).toMatchObject({ sameTools: true, equalPrefix: true, cache: "unmeasured" });
		}
});
it("受控只读变更保留原历史与工具，实际禁止写入，不能外推到 0.180 的订阅", () => {
	const evidence = loadRecords<{ version: string; model: string; effort: string }>("0.180.0-readonly");
	expect(evidence).toHaveLength(3);
	for (const row of evidence) {
		expect(row).toMatchObject({
			childPolicy: "readOnly",
			childApproval: "never",
			parentPolicy: "workspaceWrite",
			sameKey: true,
			sameTools: true,
			sameSystem: false,
			sameSystemAtBoundary: true,
			extraBeforePrompt: 2,
			historyEqual: true,
			recalled: true,
			writeDenied: true,
			continued: true,
			cache: "unmeasured",
			localRequests: 11,
		});
		expect(
			queryHotFork({
				...builtInCodex,
				model: row.model,
				effort: row.effort,
				version: row.version,
				route: "loopback",
				policy: "workspaceWrite/on-request/child:readOnly/never",
			}),
		).toMatchObject({
			admission: "evidence_only",
			findings: { cache: "unknown", tools: "verified", readOnly: "verified" },
		});
		expect(queryHotFork({ ...builtInCodex, version: row.version }).admission).toBe("unmeasured");
	}
});
