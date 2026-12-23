import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { selectWorkValidationConsumers, workReviewImpact } from "../../../scripts/plan-base-branch-sync-validation";
import { compareTaskWork, type VerifiedSupplement } from "../../../src/mainline-test-train/task-validation-reuse";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
});
const contract = "src/contract.ts";
const consumer = "src/task.ts";
const spec = "test/task.test.ts";
const second = "test/other.test.ts";
const lines = Array.from({ length: 12 }, (_, i) => `// ${i}`).join("\n");
function setup() {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	cleanups.push(() => fixture.cleanup());
	const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "main", initialBranchName: "main" });
	const main = repo.repositoryPath;
	function put(root: string, file: string, text: string) {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), text);
	}
	const commit = (root: string) =>
		repo.commitAllRepositoryFilesAtDate({
			workingDirectoryPath: root,
			message: "任务整合样本",
			authorAndCommitterIsoDate: "2026-12-20T00:00:00Z",
		});
	repo.runGit(["config", "user.name", "Fixture"]);
	repo.runGit(["config", "user.email", "fixture@example.invalid"]);
	put(main, contract, "export function accept(n: number) { return n; }");
	put(main, consumer, lines);
	put(main, spec, 'import "../src/task";');
	put(main, second, "// other");
	put(main, "test/mainline-test-train-policy.json", JSON.stringify({ schemaVersion: 1, enabled: true }));
	put(main, "package.json", JSON.stringify({ scripts: { test: "node tests" } }));
	put(main, "scripts/plan-base-branch-sync-validation.ts", "export const original=true;");
	put(main, "test/runtime-integration-serial-files.ts", "const RUNTIME_INTEGRATION_SERIAL_FILES=[];");
	put(main, "biome.json", "{}");
	put(main, "test/affected-integration-test-mapping.ts", "const DOMAIN_INTEGRATION_TEST_RULES = [];");
	put(main, "test/integration/task.integration.test.ts", "// test");
	let base = commit(main);
	const root = repo.createLinkedWorktree({ worktreeDirectoryName: "task", branchName: "topic" }).worktreePath;
	const git = (...args: string[]) => repo.runGit(args, { workingDirectoryPath: root }).stdout.trim();
	const snapshot = () => ({ base, candidate: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}") });
	const own = `${lines}\nimport {accept} from "./contract";\nexport const selected=accept(1);`;
	put(root, consumer, own);
	commit(root);
	const old = snapshot();
	const advance = (file: string, text: string, resolution?: string) => {
		put(main, file, text);
		base = commit(main);
		const prior = git("rev-parse", "HEAD");
		const before = git("rev-parse", "HEAD^{tree}");
		const tree =
			resolution === undefined
				? git("merge-tree", "--write-tree", base, prior)
				: (() => {
						put(root, file, resolution);
						git("add", "--", file);
						return git("write-tree");
					})();
		const next = git("commit-tree", tree, "-p", base, "-p", prior, "-m", "fixture merge");
		git("merge", "--ff-only", next);
		expect(git("rev-parse", "HEAD^{tree}")).toBe(tree);
		expect(before).not.toBe("");
		return snapshot();
	};
	const change = (file: string, text: string) => {
		put(root, file, text);
		commit(root);
		return snapshot();
	};
	const compare = (
		integration?: Omit<NonNullable<Parameters<typeof compareTaskWork>[0]["integration"]>, "reviewedTree">,
		supplements?: VerifiedSupplement[],
	) => {
		const now = snapshot();
		return compareTaskWork({
			root,
			now,
			old,
			supplements,
			rootEnvironmentSha256: "1".repeat(64),
			integration: integration && { reviewedTree: now.tree, ...integration },
			validationInputs: [
				"biome.json",
				"package.json",
				"test/runtime-integration-serial-files.ts",
				"scripts/plan-base-branch-sync-validation.ts",
				"test/affected-integration-test-mapping.ts",
				"vitest.config.ts",
				"test/mainline-test-train-policy.json",
			],
		});
	};
	return { root, old, change, advance, compare, own };
}

const review = { action: "reuse" as const, tests: [] };
describe("固定主版本与逐项补验", () => {
	it("路径无交集也保留 Agent 复核，程序指出旧签名调用点，单轮与累计差异分别呈现", () => {
		const { root, old, advance, compare } = setup();
		const breaking = advance(contract, "export function accept(n: string) { return n; }");
		const now = advance("note.md", "unrelated");
		expect(() => compare()).toThrow(/复核/u);
		const facts = workReviewImpact(root, breaking.base, old.base, now.base, now.candidate);
		expect(facts.incremental.taskConsumersOfUpstream).toEqual([]);
		expect(facts.cumulative.taskConsumersOfUpstream).toContain(consumer);
		expect(facts.previewOnly).toBe(true);
		expect(compare({ action: "targeted", reason: "调用签名改变", tests: [spec] })).toMatchObject({
			work: { scope: "targeted", overlap: [] },
			supplementalTests: [spec],
		});
	}, 30000);
	it("同一文件独立段可沿用，人工解冲突需绑定本轮解释；额外提交不能伪装为机械合并", () => {
		const { advance, compare, own, change } = setup();
		advance(consumer, `// another line\n${lines}`);
		expect(compare(review).work).toMatchObject({ relationship: "integrated", scope: "review_only" });
		advance(consumer, `// header\n${lines}\n// upstream`, `// header\n${own}\n// upstream`);
		expect(compare(review).work.scope).toBe("affected");
		const manual = { ...review, mechanical: true as const, reason: "保留两端尾行" };
		expect(compare(manual).work).toMatchObject({ relationship: "mechanical", scope: "review_only" });
		change(consumer, "export const replacement=2;");
		expect(compare(manual).work.scope).toBe("affected");
	}, 30000);
	it("局部适配从原工作累计；第二项补验不能吞掉第一项的输入失效", () => {
		const { advance, change, compare, own } = setup();
		const first = change(consumer, `${own}\nexport const adapted=true;`);
		const proof = {
			snapshot: first,
			inputs: { [spec]: [spec, contract, consumer] },
			coverage: ["integration-root-tests"],
		};
		const secondChange = change("src/other.ts", "export const other=true;");
		const otherProof = {
			snapshot: secondChange,
			inputs: { [second]: [second, "src/other.ts"] },
			coverage: ["integration-root-tests"],
		};
		const history = [proof, otherProof];
		advance("note.md", "irrelevant");
		expect(compare(review, history).work).toMatchObject({
			scope: "review_only",
			changedTaskPaths: ["src/other.ts", consumer],
			incrementalPaths: [],
		});
		advance(contract, "export function accept(n:string){return n;}");
		const changed = compare(review, history);
		expect(changed.supplementalTests).toEqual([spec]);
		expect(changed.work.invalidatedTests).toEqual([spec]);
		const updated = compare(
			{ action: "affected", reason: "多个入口已形成新功能", tests: [], newVersion: true },
			history,
		);
		expect(updated.outcome).toBe("revalidate");
		expect(updated.work.version).not.toBe(changed.work.version);
	}, 30000);
	it("静态规则和映射只新增对应义务，运行语义变化才扩大范围", () => {
		const { advance, compare } = setup();
		const lint = advance("biome.json", '{"linter":{}}');
		expect(compare(review).work).toMatchObject({ scope: "targeted", lint: true });
		const first = { snapshot: lint, inputs: {}, coverage: ["lint"] };
		advance(
			"test/affected-integration-test-mapping.ts",
			'const DOMAIN_INTEGRATION_TEST_RULES = [{sourcePrefixes:["src/"],integrationTestGlobs:["test/integration/*.integration.test.ts"]}];',
		);
		expect(compare(review, [first])).toMatchObject({
			work: { scope: "targeted", lint: false },
			supplementalTests: ["test/integration/task.integration.test.ts"],
		});
		advance("vitest.config.ts", "// global isolation");
		expect(compare(review, [first]).work.scope).toBe("affected");
	}, 30000);
	it("原主验证未单列输入时，串行清单新增成员仍按新组实跑", () => {
		const { compare, advance, root } = setup();
		const file = "test/integration/task.integration.test.ts";
		advance("test/runtime-integration-serial-files.ts", `const RUNTIME_INTEGRATION_SERIAL_FILES=["${file}"];`);
		const assessment = compare(review);
		expect(assessment.supplementalTests).toEqual([]);
		const choose = (files: string[]) =>
			selectWorkValidationConsumers(
				root,
				assessment.work.validationInputs,
				new Set(files),
				[consumer],
				new Set([file, spec]),
			);
		expect(choose([])).toEqual({ selected: [], deferred: [] });
		expect(choose([file])).toEqual({ selected: [file], deferred: [] });
		writeFileSync(join(root, file), 'import {it} from "vitest"; it.skipIf(true)("only on other platform",()=>{});');
		expect(choose([file])).toEqual({ selected: [], deferred: [file] });
	}, 30000);
	it("无调用方的辅助脚本和说明注释可沿用，执行语义和编译指令不可沿用", () => {
		const { compare, advance } = setup();
		const path = "scripts/plan-base-branch-sync-validation.ts";
		advance("package.json", JSON.stringify({ scripts: { test: "node tests", "inventory:local": "node list" } }));
		advance(path, "// 修改文档说明\nexport const original=true;");
		expect(compare(review).work.scope).toBe("review_only");
		advance(path, "// @ts-nocheck\nexport const original=true;");
		expect(compare(review).work.scope).toBe("affected");
		advance("package.json", JSON.stringify({ scripts: { test: "node changed" } }));
		expect(compare(review).work.validationInputs).toContainEqual({ path: "package.json", kind: "conservative" });
	}, 30000);
	it("局部适配同时重核静态检查、累计范围和本任务自行修改的验证入口", () => {
		const { compare, change, own } = setup();
		const action = { action: "targeted" as const, reason: "局部适配", tests: [spec] };
		const one = change(consumer, `${own}\nexport const adapter=true;`);
		expect(compare(action).work).toMatchObject({ scope: "targeted", lint: true, typecheck: true });
		const history = [{ snapshot: one, inputs: { [spec]: [spec, consumer] }, coverage: ["integration-root-tests"] }];
		change("src/extra.ts", "export const extra=3;");
		expect(compare(action, history).reason).toBe("cumulative_scope_unconfirmed");
		expect(compare({ ...action, newVersion: false }, history).work.scope).toBe("targeted");
		change("package.json", JSON.stringify({ scripts: { test: "node other" } }));
		expect(compare({ ...action, newVersion: false }, history).work.scope).toBe("affected");
	}, 30000);
	it("策略文件中的调度参数变化不重测，变更验证命令时重新选档", () => {
		const { advance, compare } = setup();
		const policy = "test/mainline-test-train-policy.json";
		advance(policy, JSON.stringify({ schemaVersion: 1, enabled: true, trainDebounceSeconds: 120 }));
		expect(compare(review).work).toMatchObject({
			scope: "review_only",
			validationInputs: [{ path: policy, kind: "scheduling_only" }],
		});
		advance(policy, JSON.stringify({ schemaVersion: 1, enabled: true, tier1Command: "npm run other" }));
		expect(compare(review).work.scope).toBe("affected");
	}, 30000);
});
