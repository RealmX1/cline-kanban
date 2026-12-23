import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

// 三组都复用同一批已单独通过的 Git 提交。手动实验，避免日常验证反复启动归因用的子进程。
const rotation = Number(process.env.KANBAN_TEST_HANDBACK_GROUPING);
const strategies = ["fifo", "ordered", "grouped"];
const samples = {
	independent: "BAC",
	contract: "BCA", // 先处理调用方，最后收窄接口
	duplicate: "ABC", // 先处理事件的权威实现
};

// 每次都从当前候选读入文件。两两诊断时只投影指定成员，仍执行相同的接口和事件约束。
const validator = `
const { readFileSync } = require("node:fs");
const entries = process.argv.slice(2).map(id => {
	const row = JSON.parse(readFileSync(id + ".json", "utf8"));
	if (row.feature !== id) throw Error("missing feature");
	return row;
});
const accepts = entries.find(entry => entry.accepts)?.accepts ?? ["v1","v2"];
const events = entries.map(entry => entry.emits).filter(Boolean);
if (entries.some(entry => entry.uses && !accepts.includes(entry.uses)) || new Set(events).size !== events.length)
	process.exitCode = 1;
`;

for (const [sample, order] of Object.entries(samples)) {
	it.runIf([1, 2, 3].includes(rotation))(
		`同一组候选的交回对照 · ${sample}`,
		() => {
			const fixture = createIsolatedGitTestWorkspaceFixture();
			const repo = fixture.createNonBareRepository({
				repositoryDirectoryName: "candidates",
				initialBranchName: "seed",
			});
			const cwd = repo.repositoryPath;
			const env = fixture.createIsolatedChildProcessEnvironment({}, { independentPtyHostLaunchIsExcluded: true });
			const write = (file: string, value: string) => writeFileSync(join(cwd, file), value);
			const read = (file: string) => readFileSync(join(cwd, file), "utf8");
			const commit = (message: string) =>
				repo.commitAllRepositoryFilesAtDate({
					message,
					authorAndCommitterIsoDate: "2026-12-20T12:00:00Z",
				});
			const validate = (ids: string) => {
				const result = spawnSync(process.execPath, ["verify.cjs", ...ids], {
					cwd,
					env,
					encoding: "utf8",
					timeout: 10_000,
				});
				if (result.error || result.signal || result.stderr || (result.status !== 0 && result.status !== 1)) {
					throw result.error ?? new Error(result.stderr || "无法得出验证结论");
				}
				return result.status === 0;
			};
			write("owner", "none\n");
			write("verify.cjs", validator);
			const seed = commit("base");
			const restart = () => repo.runGit(["checkout", "--detach", seed]);
			const tasks = new Map<string, string>();
			for (const id of "BAC") {
				restart();
				const change =
					sample === "contract"
						? id === "A"
							? { accepts: ["v2"] }
							: { uses: "v1" }
						: { emits: sample === "duplicate" ? "notice" : id };
				write(`${id}.json`, JSON.stringify({ feature: id, ...change }));
				if (sample === "duplicate" && id !== "C") write("owner", `${id}\n`);
				tasks.set(id, commit(`ready ${id}`));
				expect(validate(id)).toBe(true);
			}
			let finalTree: string | undefined;
			for (const strategy of [...strategies.slice(rotation - 1), ...strategies.slice(0, rotation - 1)]) {
				restart();
				const batches = strategy === "grouped" ? [order] : [...(strategy === "fifo" ? "BAC" : order)];
				const result = {
					sample,
					strategy,
					checks: 0,
					retries: 0,
					probes: 0,
					badPairs: 0,
					peakPairs: 0,
					conflicts: 0,
					fixes: 0,
					firstMs: 0,
					batchMs: 0,
					checkingMs: 0,
				};
				const check = (ids: string) => {
					const before = performance.now();
					const passed = validate(ids);
					result.checkingMs += performance.now() - before;
					return passed;
				};
				const start = performance.now();
				let merged = "";
				for (const batch of batches) {
					for (const id of batch) {
						const head = tasks.get(id);
						if (!head) throw new Error("样本身份不符");
						const merge = repo.runGit(["merge", "--no-ff", "--no-commit", head], { expectedExitCodes: [0, 1] });
						if (merge.exitCode) {
							expect(repo.runGit(["diff", "--name-only", "--diff-filter=U"]).stdout.trim()).toBe("owner");
							result.conflicts++;
							write("owner", "A\n"); // 预先固定的责任归属，不以合入先后决定
						}
						merged += id;
						const exposed = sample === "duplicate" || (sample === "contract" && merged.includes("A"));
						if (batch.endsWith(id) && exposed && merged.length > 1) {
							result.checks++;
							if (!check(merged)) {
								const active = [...merged].filter(
									(key) => sample !== "duplicate" || JSON.parse(read(`${key}.json`)).emits,
								);
								const affected = new Set<string>();
								let pairs = 0;
								for (const [index, left] of active.entries()) {
									for (const right of active.slice(index + 1)) {
										if (!batch.includes(left) && !batch.includes(right)) continue;
										pairs++;
										// 已知单卡通过，只有两个活跃成员时直接沿用刚才的失败，避免同输入重跑。
										if (active.length === 2 || !check(left + right)) {
											result.badPairs++;
											affected.add(left);
											affected.add(right);
										}
									}
								}
								if (active.length > 2) result.probes += pairs;
								result.peakPairs = Math.max(result.peakPairs, pairs);
								expect(affected.has("A")).toBe(true);
								affected.delete("A");
								for (const feature of affected) {
									// 原作者已确认两调用方可切 v2，通知只能由 A 发出。保留各自独立功能。
									const repair = sample === "contract" ? { uses: "v2" } : { emits: null };
									write(`${feature}.json`, JSON.stringify({ feature, ...repair }));
									result.fixes++;
								}
								result.retries++;
								expect(check(merged)).toBe(true);
							}
						}
						commit(`integrate ${id}`);
					}
					result.batchMs = Math.round(performance.now() - start);
					result.firstMs ||= result.batchMs;
				}
				result.checkingMs = Math.round(result.checkingMs);
				// 三种策略都必须保留三个功能、达到同样的最终内容和接口约束。末次审计单列。
				expect(validate("ABC")).toBe(true);
				expect(read("owner")).toBe(sample === "duplicate" ? "A\n" : "none\n");
				const tree = repo.runGit(["rev-parse", "HEAD^{tree}"]).stdout.trim();
				finalTree ??= tree;
				expect(tree).toBe(finalTree);
				expect(result.conflicts).toBe(sample === "duplicate" ? 1 : 0);
				expect(result.fixes).toBe(sample === "independent" ? 0 : 2);
				expect(result.checks).toBe(
					sample === "independent"
						? 0
						: batches.length === 1 || (sample === "contract" && strategy === "ordered")
							? 1
							: 2,
				);
				expect(result.retries).toBe(result.checks);
				expect(result.probes).toBe(
					sample === "independent" ? 0 : strategy === "grouped" ? 3 : sample === "contract" ? 2 : 0,
				);
				expect(result.badPairs).toBe(
					sample === "independent" ? 0 : sample === "duplicate" && strategy === "grouped" ? 3 : 2,
				);
				process.stdout.write(`grouping ${JSON.stringify(result)}\n`);
			}
		},
		60_000,
	);
}
