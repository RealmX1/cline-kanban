import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compareBoundary } from "../../../scripts/hot-fork-managed-boundaries.mjs";
import { queryHotFork, taskCodex } from "../../../src/hot-fork/capability";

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
