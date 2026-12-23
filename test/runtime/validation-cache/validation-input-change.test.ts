import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { classifyValidationInputChange } from "../../../src/validation-cache/validation-input-change";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

function revisions(before: Record<string, string>, changes: Record<string, string>) {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "inputs" });
	const repositoryRootPath = repo.repositoryPath;
	const write = (path: string, text: string) => {
		mkdirSync(dirname(join(repositoryRootPath, path)), { recursive: true });
		writeFileSync(join(repositoryRootPath, path), text);
	};
	const snapshot = (files: Record<string, string>, message: string) => {
		for (const [path, text] of Object.entries(files)) write(path, text);
		return repo.commitAllRepositoryFilesAtDate({ message, authorAndCommitterIsoDate: "2026-12-23T02:00:00Z" });
	};
	const previousRevision = snapshot(before, "old");
	const currentRevision = snapshot(changes, "new");
	const classify = (path: string, working = false) =>
		classifyValidationInputChange({
			repositoryRootPath,
			path,
			handback: true,
			previousRevision,
			currentRevision: working ? undefined : currentRevision,
		}).kind;
	return { classify, write };
}

const pkg = (scripts: Record<string, string>) => JSON.stringify({ scripts });
const helper = "inventory:local";

describe("辅助脚本与文件头注释的交回资格", () => {
	it("允许无调用方的新增辅助命令，提交快照不受后续工作树影响", () => {
		const { classify, write } = revisions(
			{ "package.json": pkg({ test: "node test" }) },
			{ "package.json": pkg({ test: "node test", [helper]: "node list" }) },
		);
		expect(classify("package.json")).toBe("report_only");
		expect(classify("package.json", true)).toBe("report_only");
		write("scripts/check.sh", "npm run inventory:local");
		expect(classify("package.json")).toBe("report_only");
		expect(classify("package.json", true)).toBe("conservative");
	});

	it.each(["verify:packaged-browser", "e2e", "clean", "link", "pretest"])(
		"新增验证及生命周期入口 %s 保留重判",
		(name) => {
			const path = name === "e2e" ? "web-ui/package.json" : "package.json";
			const { classify } = revisions({ [path]: pkg({}) }, { [path]: pkg({ [name]: "node b" }) });
			expect(classify(path)).toBe("conservative");
		},
	);

	it("改写和删除既有入口都不能仅凭名称认定对外无影响", () => {
		const { classify } = revisions(
			{
				"package.json": pkg({ "verify:packaged-browser": "node verify" }),
				"web-ui/package.json": pkg({ smoke: "node smoke" }),
			},
			{ "package.json": pkg({ "verify:packaged-browser": "true" }), "web-ui/package.json": pkg({}) },
		);
		expect(classify("package.json")).toBe("conservative");
		expect(classify("web-ui/package.json")).toBe("conservative");
	});

	it("按两侧提交核对跨包和 CI 的调用", () => {
		const { classify } = revisions(
			{
				"package.json": pkg({}),
				"web-ui/package.json": pkg({}),
				".github/workflows/test.yml": "run: npm run --if-present inventory:local",
			},
			{
				"package.json": pkg({ [helper]: "node list", dev: "npm --prefix web-ui run list:widgets" }),
				"web-ui/package.json": pkg({ "list:widgets": "node list" }),
				".github/workflows/test.yml": "run: true",
			},
		);
		expect.soft(classify("package.json")).toBe("conservative");
		expect(classify("web-ui/package.json")).toBe("conservative");
	});

	it("保留同包引用和脚本自身调用语义的保护", () => {
		const { classify } = revisions(
			{ "package.json": pkg({ test: "npm run --if-present inventory:local" }) },
			{ "package.json": pkg({ test: "npm run --if-present inventory:local", [helper]: "node list" }) },
		);
		expect(classify("package.json")).toBe("conservative");
	});

	it("首行解释器必须保持逐字且仍在首行，之后可变更普通说明", () => {
		const original = "#!/usr/bin/env node\nexport const x = true;\n";
		const { classify } = revisions(
			{ "scripts/a.ts": original, "scripts/b.ts": original, "scripts/c.ts": original },
			{
				"scripts/a.ts": `// 说明\n${original}`,
				"scripts/b.ts": original.replace("node\n", "node\n// 说明\n"),
				"scripts/c.ts": original.replace("node\n", "node\n// @ts-nocheck\n"),
			},
		);
		expect.soft(classify("scripts/a.ts")).toBe("conservative");
		expect.soft(classify("scripts/b.ts")).toBe("report_only");
		expect(classify("scripts/c.ts")).toBe("conservative");
	});
});
