import { spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { assertBuildDirectory, assertInstallDirectories } from "../../../scripts/worktree-write-paths.mjs";
import { createTempDir } from "../../utilities/temp-dir";

function fixture() {
	const tmp = createTempDir("worktree-outputs-");
	onTestFinished(tmp.cleanup);
	const base = realpathSync(tmp.path);
	const root = join(base, "task");
	const shared = join(base, "task-shared");
	mkdirSync(root);
	mkdirSync(shared);
	writeFileSync(join(shared, "sentinel"), "untouched");
	const link = (path: string, target = shared) => {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		symlinkSync(target, join(root, path));
	};
	onTestFinished(() => expect(readFileSync(join(shared, "sentinel"), "utf8")).toBe("untouched"));
	return { root, shared, link };
}

const check = resolve("scripts/check-worktree-write-paths.mjs");

function copyScript(root: string, script: string) {
	const path = join(root, script);
	mkdirSync(dirname(path), { recursive: true });
	copyFileSync(script, path);
	return path;
}

describe("构建产物写入路径", () => {
	it("桌面暂存不能把根 dist 的链接复制成 cli 再沿链接写入 package.json", () => {
		const { root, shared, link } = fixture();
		copyScript(root, "scripts/worktree-write-paths.mjs");
		const stage = copyScript(root, "packages/desktop/scripts/stage-cli.mjs");
		link("dist");
		mkdirSync(join(shared, "web-ui"));
		writeFileSync(join(shared, "cli.js"), "");
		writeFileSync(join(shared, "web-ui/index.html"), "");
		const result = spawnSync(process.execPath, [stage], { cwd: root, env: {}, encoding: "utf8" });
		expect(existsSync(join(shared, "package.json"))).toBe(false);
		expect(result.stderr).toContain(shared);
		expect(result.status).toBe(1);
	});

	it("独立运行打包脚本时也在创建暂存目录前拒绝外链", () => {
		const { root, shared, link } = fixture();
		link("dist");
		const result = spawnSync(process.execPath, [resolve("scripts/build.mjs")], {
			cwd: root,
			env: {},
			encoding: "utf8",
		});
		expect(result.status).toBe(1);
		expect(result.stderr).toContain(shared);
	});

	it("桌面编译拒绝 dist 外链，显式真实路径也不能借用另一个检出的 dist", () => {
		const { root, link, shared } = fixture();
		link("dist");
		expect(spawnSync(process.execPath, [check, "desktop"], { cwd: root, env: {} }).status).toBe(1);
		mkdirSync(join(shared, ".git"));
		const nested = join(shared, ".worktrees/task");
		mkdirSync(nested, { recursive: true });
		for (const dir of ["", "dist", "web-ui/dist", "dist/web-ui", "packages/desktop/out"]) {
			expect(() => assertBuildDirectory(root, join(shared, dir))).toThrow("独立产物目录");
			expect(() => assertBuildDirectory(nested, join(shared, dir))).toThrow("独立产物目录");
		}
		expect(() => assertBuildDirectory(root, join(shared, "sentinel"))).toThrow("独立产物目录");
	});

	it("允许普通检出、部署候选的绝对路径、列车独立目录和内部软链", () => {
		const { root, shared, link } = fixture();
		assertBuildDirectory(root, "dist");
		mkdirSync(join(root, "web-ui/dist"), { recursive: true });
		assertBuildDirectory(root, join(root, "web-ui/dist"));
		assertBuildDirectory(root, join(shared, "new/isolated"));
		link("dist", "web-ui/dist");
		assertBuildDirectory(root, "dist");
	});

	it.each(["dist", "web-ui/dist", "dist/web-ui", "dist/web-ui/assets"])("拒绝 %s 外链并给出隔离办法", (path) => {
		const { root, shared, link } = fixture();
		link(path);
		const result = spawnSync(process.execPath, [check, "build"], { cwd: root, env: {}, encoding: "utf8" });
		expect(result.status).toBe(1);
		expect(result.stderr).toContain(join(root, path));
		expect(result.stderr).toContain(shared);
		expect(result.stderr).toContain("KANBAN_WEB_UI_BUILD_OUTPUT_DIRECTORY");
		expect(result.stderr).not.toContain("at assertBuildDirectory");
	});

	it("解析还没有创建的输出的父目录，显式覆盖只检查实际目标", () => {
		const { root, shared, link } = fixture();
		link("dist");
		link("web-ui/dist");
		link("redirect");
		expect(() => assertBuildDirectory(root, "redirect/missing/child")).toThrow(join(shared, "missing/child"));
		expect(existsSync(join(shared, "missing"))).toBe(false);
		const env = {
			KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY: join(shared, "train-runtime"),
			KANBAN_WEB_UI_BUILD_OUTPUT_DIRECTORY: "local-web",
		};
		expect(spawnSync(process.execPath, [check, "build"], { cwd: root, env }).status).toBe(0);
		symlinkSync(shared, join(shared, "train-runtime"));
		expect(spawnSync(process.execPath, [check, "build"], { cwd: root, env }).status).toBe(1);
	});

	it("悬空、成环和指回工作树根的输出都拒绝", () => {
		const { root, link } = fixture();
		link("missing", "absent");
		link("loop", "loop");
		link("self", ".");
		for (const path of ["missing", "loop", "self", "."]) {
			expect(() => assertBuildDirectory(root, path)).toThrow("独立产物目录");
		}
	});

	it.each(["", "   "])("根产物变量为空白时仍检查默认 dist（%j）", (value) => {
		const { root, link, shared } = fixture();
		const env = { KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY: value };
		expect(spawnSync(process.execPath, [check, "build"], { cwd: root, env }).status).toBe(0);
		link("dist");
		for (const args of [[check, "build"], [resolve("scripts/build.mjs")]]) {
			const result = spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8" });
			expect(result.status).toBe(1);
			expect(result.stderr).toContain(shared);
		}
	});
});

describe("安装前逐层检查", () => {
	it("拒绝漏传项目、跨项目复用依赖和非目录的安装目标", () => {
		const { root, link } = fixture();
		expect(() => assertInstallDirectories(root, [])).toThrow("项目");
		mkdirSync(join(root, "node_modules"));
		link("web-ui/node_modules", "../node_modules");
		expect(() => assertInstallDirectories(root, ["web-ui"])).toThrow("独立安装");
		link("packages/desktop", "../web-ui");
		expect(() => assertInstallDirectories(root, ["packages/desktop"])).toThrow("独立安装");
		writeFileSync(join(root, "web-ui/package-lock.json"), "{}");
		link("package-lock.json", "web-ui/package-lock.json");
		expect(() => assertInstallDirectories(root, ["."])).toThrow("独立安装");
		writeFileSync(join(root, "dist"), "file");
		expect(() => assertBuildDirectory(root, "dist")).toThrow("独立产物目录");
	});

	it("工作树 prepare 跳过 Husky，普通检出仍调用它", () => {
		for (const mode of ["worktree", ".husky", ".husky/_", "disabled", "main"]) {
			const { root, link } = fixture();
			copyScript(root, "scripts/prepare-husky.mjs");
			if (mode === "worktree") writeFileSync(join(root, ".git"), "fixture");
			else mkdirSync(join(root, ".git"));
			if (mode.startsWith(".husky")) link(mode);
			if (mode === "main") {
				writeFileSync(join(root, "husky"), "#!/bin/sh\necho called\n", { mode: 0o755 });
			}
			const result = spawnSync(process.execPath, ["scripts/prepare-husky.mjs"], {
				cwd: root,
				env: { PATH: root, HUSKY: mode === "disabled" ? "0" : undefined },
				encoding: "utf8",
			});
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout.includes("called")).toBe(mode === "main");
		}
	});

	it("保留独立依赖、内部相对 .bin 链接与尚未安装的目录", () => {
		const { root, link } = fixture();
		mkdirSync(join(root, "node_modules/tool"), { recursive: true });
		writeFileSync(join(root, "node_modules/tool/main.js"), "");
		link("node_modules/.bin/tool", "../tool/main.js");
		assertInstallDirectories(root, [".", "web-ui", "packages/desktop"]);
		const alias = join(dirname(root), "alias");
		symlinkSync(root, alias);
		assertInstallDirectories(alias, [join(root, "web-ui")]);
	});

	it.each([
		"node_modules",
		"node_modules/@scope",
		"node_modules/@scope/pkg",
		"node_modules/ordinary",
		"node_modules/ordinary/node_modules/nested",
		"node_modules/.bin",
		"node_modules/.bin/tool",
		"node_modules/.package-lock.json",
		"web-ui/node_modules",
		"packages/desktop/node_modules/node-pty",
	])("拒绝 %s 指到工作树之外", (path) => {
		const { root, shared, link } = fixture();
		link(path, path.endsWith("tool") || path.endsWith("json") ? join(shared, "sentinel") : shared);
		expect(() => assertInstallDirectories(root, [".", "web-ui", "packages/desktop"])).toThrow(shared);
	});

	it("install:all 和 dev:full 都在第一次调用 npm 之前查完所有待安装项目", () => {
		const { root, link } = fixture();
		const bin = join(root, "bin");
		mkdirSync(bin);
		symlinkSync(process.execPath, join(bin, "node"));
		writeFileSync(join(bin, "npm"), "#!/bin/sh\necho called > invoked\nexit 1\n");
		chmodSync(join(bin, "npm"), 0o755);
		for (const name of [
			"dev-full",
			"worktree-write-paths",
			"check-worktree-write-paths",
			"use-dependencies",
			"dependency-gate",
		]) {
			copyScript(root, `scripts/${name}.mjs`);
		}
		const options = {
			cwd: root,
			env: { PATH: bin, KANBAN_TEST_RESOURCE_GATE_DIR: join(root, "gate") },
			encoding: "utf8",
		} as const;
		link("packages/desktop/node_modules/outer");
		const command = JSON.parse(readFileSync("package.json", "utf8")).scripts["install:all"];
		const install = spawnSync("/bin/sh", ["-c", command], options);
		expect(install.status).toBe(1);
		expect(install.stderr).toContain("packages/desktop/node_modules/outer");
		link("web-ui/node_modules");
		const dev = spawnSync(process.execPath, ["scripts/dev-full.mjs"], options);
		expect(dev.status).toBe(1);
		expect(dev.stderr).toContain("web-ui/node_modules");
		expect(existsSync(join(root, "invoked"))).toBe(false);
	});
});
