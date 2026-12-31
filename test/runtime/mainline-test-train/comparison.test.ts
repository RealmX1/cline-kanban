import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { freeze, materialize, verifySnapshot } from "../../../src/mainline-test-train/comparison/candidate";
import { available, exchange, withClaim } from "../../../src/mainline-test-train/comparison/dispatch";
import { environment } from "../../../src/mainline-test-train/comparison/execute";
import {
	candidateSchema,
	compare,
	Lease,
	leaseMs,
	type Observation,
	observation,
	planSha256,
	stages,
	type Ticket,
} from "../../../src/mainline-test-train/comparison/protocol";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { isRvfReviewerSession } from "../../utilities/host-test-resource-concurrency-gate";

const oid = "a".repeat(40);
const digest = "b".repeat(64);
const ticket: Ticket = {
	version: 1,
	device: "peer",
	repository: "test",
	dispatcher: "controller",
	generation: 1,
	attempt: "87b2a2bc-d79a-4240-929c-67f114c03c19",
	candidate: {
		base: oid,
		commitSha: oid,
		treeOid: oid,
		contentManifestSha256: digest,
		policyOid: oid,
		planSha256,
		bundleSha256: null,
		platform: "darwin-arm64-node22",
		stages,
	},
};
const report: Observation = {
	ticket,
	status: "passed",
	elapsedMs: 30,
	runId: "test-run",
	policyViolation: false,
	rootProjects: ["precommit-safe", "runtime-integration-parallel", "runtime-integration-serial"],
	reruns: [],
	tools: {
		node: "v22.23.4",
		abi: "127",
		npm: "10",
		git: "2",
		tmux: "3",
		lsof: "4",
		python: "3.11",
		playwright: "1",
		chromium: "1",
		root: digest,
		web: digest,
		executor: digest,
	},
	stages: stages.map((stage) => ({ stage, status: "passed", durationMs: 5, exitCode: 0, failingTestFiles: [] })),
};
const local = { ...report, ticket: { ...ticket, device: ticket.dispatcher } };
describe("固定候选对照", () => {
	it("允许 26 和原有 22 平台，仍拒绝对照范围外的平台", () => {
		expect(candidateSchema.parse(ticket.candidate)).toEqual(ticket.candidate);
		const candidate = { ...ticket.candidate, platform: "darwin-arm64-node26" };
		expect(candidateSchema.parse(candidate)).toEqual(candidate);
		expect(candidateSchema.safeParse({ ...candidate, platform: "linux-x64-node26" }).success).toBe(false);
	});
	it("只采纳当前代次一次，超时、撤销、错误来源或旧尝试不能恢复租约", () => {
		const lease = new Lease(ticket, 0);
		expect(lease.renew("other", 1)).toBe(false);
		expect(lease.renew(ticket.attempt, 2)).toBe(true);
		expect(lease.accept(report, leaseMs)).toEqual(report);
		expect(lease.accept(report, leaseMs)).toBe("expired");
		const expired = new Lease(ticket, 0);
		expect(expired.renew(ticket.attempt, leaseMs)).toBe(false);
		expect(expired.accept(report, leaseMs)).toBe("expired");
		const stopped = new Lease(ticket, 0);
		stopped.revoke();
		expect(stopped.accept(report, 1)).toBe("expired");
		for (const patch of [
			{ device: "another" },
			{ generation: 2 },
			{ dispatcher: "wrong" },
			{ candidate: { ...ticket.candidate, treeOid: "c".repeat(40) } },
		]) {
			expect(new Lease(ticket, 0).accept({ ...report, ticket: { ...ticket, ...patch } }, 1)).toBe("invalid");
		}
	});
	it("工具链或策略漂移、复用和缺项不能视为对照通过", () => {
		expect(compare(local, report)).toBe("matched");
		expect(observation.safeParse({ ...report, rootProjects: report.rootProjects.slice(0, 2) }).success).toBe(false);
		for (const key of ["abi", "web", "root", "executor", "chromium"]) {
			expect(compare(local, { ...report, tools: { ...report.tools, [key]: "changed" } })).toBe("incompatible");
		}
		expect(
			compare(local, {
				...report,
				ticket: { ...ticket, candidate: { ...ticket.candidate, policyOid: "b".repeat(40) } },
			}),
		).toBe("incompatible");
		const [first, ...rest] = report.stages;
		for (const rows of [
			rest,
			[...rest, rest[0]],
			[{ ...first, status: "reused" }, ...rest],
			[{ ...first, exitCode: 1 }, ...rest],
		]) {
			expect(observation.safeParse({ ...report, stages: rows }).success).toBe(false);
		}
	});
	it("保留 0/2、1/2、2/2 与基础设施故障，故障不被同机或异机通过覆盖", () => {
		const testFile = "test/runtime/test.test.ts";
		for (const isolatedFailureCount of [0, 1, 2]) {
			const red = observation.parse({
				...report,
				status: "failed",
				stages: report.stages.map((row) =>
					row.stage === "root-tests"
						? { ...row, status: "failed", exitCode: 1, failingTestFiles: [testFile] }
						: row,
				),
				reruns: [{ testFile, isolatedFailureCount, hadInfraOrSignalFailure: false }],
			});
			expect(compare(local, red)).toBe("diverged");
			expect(compare({ ...red, ticket: local.ticket }, report)).toBe("diverged");
			red.reruns[0].hadInfraOrSignalFailure = true;
			expect(compare(local, red)).toBe("inconclusive");
		}
	});
	it("忙闲只控制选机，离线时沿用本机", () => {
		expect(available(1, 10, false)).toBe(true);
		expect(available(1, 10, true)).toBe(false);
		expect(available(9, 10, false)).toBe(false);
		expect(available(Number.NaN, 10, false)).toBe(false);
		expect(compare(local, "offline")).toBe("local_only");
		expect(compare("aborted", report)).toBe("local_inconclusive");
		const env = environment("/isolated", "/browsers");
		expect(env.HOME).toBe("/isolated");
		expect(env.KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT).toBe("/isolated/ledger");
		for (const name of [
			"SSH_AUTH_SOCK",
			"NPM_TOKEN",
			"GITHUB_TOKEN",
			"KANBAN_TASK_ID",
			"KANBAN_MAINLINE_TEST_TRAIN_STATE_DIR",
		])
			expect(env[name]).toBeUndefined();
	});
	it("双向握手后才发送候选，错误身份、离线、断线、Stop 均不采纳", async () => {
		const ready = {
			ready: true,
			planSha256,
			dispatcher: ticket.dispatcher,
			device: ticket.device,
			repository: ticket.repository,
			platform: ticket.candidate.platform,
		};
		for (const scenario of ["wrong", "offline", "busy", "disconnect", "stop", "ok"]) {
			const controller = new AbortController();
			const child = Object.assign(new EventEmitter(), {
				stdin: new PassThrough(),
				stdout: new PassThrough(),
				kill: vi.fn(() => true),
			});
			const sent = vi.fn();
			child.stdin.on("data", sent);
			const done = exchange(child, { ticket, bundle: null }, controller.signal);
			const send = (row: unknown) => child.stdout.write(`${JSON.stringify(row)}\n`);
			if (scenario === "wrong") send({ ...ready, dispatcher: "another" });
			else if (scenario === "busy") send("busy");
			else if (scenario === "stop") controller.abort();
			else if (scenario !== "offline") send(ready);
			if (scenario === "ok") {
				send(ticket.attempt);
				send(report);
			}
			if (!child.stdout.destroyed) child.stdout.end();
			expect(await done).toEqual(
				scenario === "ok"
					? report
					: scenario === "stop"
						? "stopped"
						: scenario === "wrong"
							? "invalid"
							: scenario === "busy"
								? "busy"
								: "offline",
			);
			expect(sent).toHaveBeenCalledTimes(["ok", "disconnect"].includes(scenario) ? 1 : 0);
		}
	});
	it("内核锁合并重复派单，Stop 后不提交结果，进程恢复递增代次", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture({ fixtureRootDirectoryNamePrefix: "compare-claim" });
		try {
			const root = fixture.fixtureRootDirectoryPath;
			const controller = new AbortController();
			await expect(
				withClaim(root, "key", controller.signal, async (generation) => {
					expect(generation).toBe(1);
					expect((await withClaim(root, "key", controller.signal, async () => report)).status).toBe(
						"already_running",
					);
					controller.abort();
					return report;
				}),
			).rejects.toThrow();
			const path = join(root, "key.json");
			expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ generation: 1, status: "stopped" });
			writeFileSync(path, JSON.stringify({ generation: 2, status: "running" }));
			expect(
				await withClaim(root, "key", new AbortController().signal, async (generation) => generation),
			).toMatchObject({ status: "concluded", report: 3 });
		} finally {
			fixture.cleanup();
		}
	});
	it("策略拦截保留红灯和已完成分段，不放行任何缺段的通过报告", () => {
		const stopped = { ...report, rootProjects: [], policyViolation: true };
		expect(observation.safeParse(stopped).success).toBe(false);
		const red = observation.parse({
			...stopped,
			status: "failed",
			stages: report.stages.map((row) =>
				row.stage === "root-tests" ? { ...row, status: "failed", exitCode: 1 } : row,
			),
		});
		expect(compare({ ...red, ticket: local.ticket }, red)).toBe("matched");
		expect(compare(local, red)).toBe("diverged");
		expect(observation.safeParse({ ...red, policyViolation: false }).success).toBe(false);
	});
	it("只交付已检查的未推送提交，拒绝篡改、脏树和中间提交含私有材料", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture({ fixtureRootDirectoryNamePrefix: "compare-candidate" });
		try {
			const git = fixture.createNonBareRepository({ repositoryDirectoryName: "seed" });
			const seed = git.repositoryPath;
			const save = (message: string) =>
				git.commitAllRepositoryFilesAtDate({ message, authorAndCommitterIsoDate: "2026-12-20T00:00:00Z" });
			mkdirSync(join(seed, "test"));
			writeFileSync(join(seed, "test/mainline-test-train-policy.json"), "{}");
			const base = save("base");
			git.runGit(["update-ref", "refs/remotes/origin/main", base]);
			const platform = "darwin-arm64-node26";
			const baseline = await freeze(seed, base, platform);
			expect(baseline.bundle).toBeNull();
			writeFileSync(join(seed, "code.ts"), "export const value=1;");
			const sha = save("unpublished");
			const { candidate, bundle } = await freeze(seed, sha, platform);
			expect(candidate.base).toBe(base);
			expect(bundle).toBeTruthy();
			git.runGit(["update-ref", "refs/remotes/origin/main", sha]);
			const old = await freeze(seed, sha, platform);
			expect(old.bundle).toBeNull();
			const past = join(fixture.fixtureRootDirectoryPath, "past");
			mkdirSync(past);
			const historical = materialize(seed, past, {
				ticket: { ...ticket, candidate: baseline.candidate },
				bundle: null,
			});
			expect(() => verifySnapshot(historical, baseline.candidate)).not.toThrow();
			const dest = materialize(seed, fixture.fixtureRootDirectoryPath, { ticket: { ...ticket, candidate }, bundle });
			expect(readFileSync(join(dest, "code.ts"), "utf8")).toContain("value=1");
			expect(() => verifySnapshot(dest, { ...candidate, treeOid: oid })).toThrow();
			const tampered = join(fixture.fixtureRootDirectoryPath, "tampered");
			mkdirSync(tampered);
			expect(() => materialize(seed, tampered, { ticket: { ...ticket, candidate }, bundle: "AAAA" })).toThrow(
				/摘要/,
			);
			writeFileSync(join(seed, "credentials.json"), "{}");
			await expect(freeze(seed, sha, platform)).rejects.toThrow();
			save("intermediate");
			git.runGit(["rm", "credentials.json"]);
			await expect(freeze(seed, save("removed"), platform)).rejects.toThrow(/内部|无法检查/);
		} finally {
			fixture.cleanup();
		}
	}, 60000);
	it.runIf(process.platform === "darwin" && process.arch === "arm64" && /^v(?:22|26)\./u.test(process.version))(
		"一次性执行器拒绝缺失基线并正常回收，重派旧代次不启动",
		async () => {
			const fixture = createIsolatedGitTestWorkspaceFixture({ fixtureRootDirectoryNamePrefix: "compare-worker" });
			try {
				const home = fixture.isolatedHomeDirectoryPath;
				const dir = join(home, ".config", "cline-kanban");
				mkdirSync(dir, { recursive: true });
				writeFileSync(
					join(dir, "train-compare.json"),
					JSON.stringify({
						seed: join(home, "missing"),
						browsers: home,
						repository: ticket.repository,
						dispatcher: ticket.dispatcher,
						device: ticket.device,
						user: "test",
						host: "example.invalid",
						identityFile: home,
						knownHosts: home,
					}),
				);
				for (const reason of ["invalid", "aborted"]) {
					const child = spawn(
						process.execPath,
						["--import", "tsx", "scripts/compare-mainline-test-train.ts", "--local-worker"],
						{ env: fixture.createIsolatedChildProcessEnvironment() },
					);
					let stderr = "";
					child.stderr.on("data", (chunk) => {
						stderr += String(chunk);
					});
					const finished = once(child, "close");
					try {
						const lines = createInterface({ input: child.stdout });
						const replies = [];
						for await (const line of lines) {
							const row = JSON.parse(line);
							if (row.ready) {
								const platform = process.version.startsWith("v26.")
									? "darwin-arm64-node26"
									: "darwin-arm64-node22";
								expect(row.platform).toBe(platform);
								const matched = { ...local.ticket, candidate: { ...local.ticket.candidate, platform } };
								child.stdin.write(`${JSON.stringify({ ticket: matched, bundle: null })}\n`);
							} else replies.push(row);
						}
						if (isRvfReviewerSession()) {
							expect((await finished)[0]).toBe(2);
							expect(stderr).toContain("审核席禁止");
							break;
						}
						expect((await finished)[0], stderr).toBe(0);
						expect(replies).toEqual([reason]);
					} finally {
						if (child.exitCode === null) child.kill();
					}
				}
			} finally {
				fixture.cleanup();
			}
		},
		60_000,
	);
});
