import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findInstalledDependencyLockfileMismatches } from "../../../src/validation-cache/full-test-suite-host-tool-preflight";
import { createTempDir } from "../../utilities/temp-dir";

type Packages = Record<string, Record<string, unknown>>;

describe("已装依赖与锁文件比对", () => {
	const cleanups: Array<() => void> = [];
	afterEach(() => {
		for (const cleanup of cleanups.splice(0)) cleanup();
	});
	function createRoot() {
		const { path, cleanup } = createTempDir("installed-dependencies-");
		cleanups.push(cleanup);
		return path;
	}

	const registry = (name: string, version = "2.0.0") => ({
		version,
		resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
	});
	const git = (name: string, commit: string) => ({
		version: "0.1.0",
		resolved: `git+ssh://git@example.com/${name}.git#${commit}`,
	});

	/** metadata 缺省时与 locked 相同；传字符串时原样写入，传 null 时不写。directories 缺省为元数据列出的包。 */
	function createProject(
		root: string,
		options: { locked: Packages; metadata?: Packages | string | null; directories?: string[] },
	) {
		mkdirSync(root, { recursive: true });
		writeFileSync(join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: options.locked }));
		const metadata = options.metadata === undefined ? options.locked : options.metadata;
		const listed = metadata && typeof metadata === "object" ? Object.keys(metadata) : [];
		mkdirSync(join(root, "node_modules"), { recursive: true });
		for (const path of options.directories ?? listed) mkdirSync(join(root, path), { recursive: true });
		if (metadata !== null) {
			writeFileSync(
				join(root, "node_modules", ".package-lock.json"),
				typeof metadata === "string" ? metadata : JSON.stringify({ lockfileVersion: 3, packages: metadata }),
			);
		}
	}
	function inspect(options: Parameters<typeof createProject>[1]) {
		const root = createRoot();
		createProject(root, options);
		return findInstalledDependencyLockfileMismatches(root);
	}

	it("一致时放行：根条目、本地链接与其他平台的可选依赖都不算缺失", () => {
		const a = { "node_modules/a": registry("a") };
		const locked = {
			"": { name: "app", version: "1.0.0" },
			"node_modules/linked": { link: true, resolved: "packages/linked" },
			"node_modules/other-platform": { ...registry("other-platform"), optional: true },
			"node_modules/other-platform-dev": { ...registry("other-platform-dev"), devOptional: true },
			...a,
		};
		expect(inspect({ locked, metadata: a })).toEqual([]);
		expect(inspect({ locked: {}, metadata: null })).toEqual([]);
	});

	it.each([
		["安装元数据缺失", null, ["node_modules/a"], "无安装记录"],
		["安装元数据损坏", "{", ["node_modules/a"], "无安装记录"],
		["元数据一致但包目录不在", undefined, [], "未安装"],
	])("%s时拦下", (_name, metadata, directories, state) => {
		const result = inspect({ locked: { "node_modules/a": registry("a") }, metadata, directories });
		expect(result).toHaveLength(1);
		expect(result[0]?.reason).toContain(`node_modules/a（${state}，需要 2.0.0）`);
	});

	it("本平台已装过的可选依赖目录丢失时拦下", () => {
		const locked = { "node_modules/native": { ...registry("native"), optional: true } };
		expect(inspect({ locked, directories: [] })[0]?.reason).toContain("node_modules/native（未安装，需要 2.0.0）");
	});

	it("锁文件已删除的包仍留在主仓时拦下", () => {
		const locked = { "node_modules/a": registry("a") };
		const nested = "node_modules/a/node_modules/b";
		const [mismatch] = inspect({ locked, metadata: { ...locked, [nested]: registry("b", "1.0.0") } });
		expect(mismatch?.reason).toContain(`${nested}（锁文件已无此包）`);
	});

	it("差异很多时只缩略展示，但版本号不变的 git 依赖要全部列入先移走的目录", () => {
		const others = ["a", "b", "c", "d", "e"];
		const packages = (version: string, commit: string) => ({
			...Object.fromEntries(others.map((name) => [`node_modules/${name}`, registry(name, version)])),
			"node_modules/core": git("core", commit),
		});
		const [mismatch] = inspect({
			locked: packages("2.0.0", "060f74f3e339"),
			metadata: packages("1.0.0", "8411d7d6abd8"),
		});
		expect(mismatch?.reason).toContain("node_modules/a（已装 1.0.0，需要 2.0.0）");
		expect(mismatch?.reason).toContain("等 6 个");
		expect(mismatch?.reason).toContain("先移走 node_modules/core 及对应的 .bin 入口（");
	});

	it("没有安装记录但目录还在的 git 依赖也须先移走", () => {
		const [mismatch] = inspect({
			locked: { "node_modules/core": git("core", "060f74f3e339") },
			metadata: null,
			directories: ["node_modules/core"],
		});
		expect(mismatch?.reason).toContain("先移走 node_modules/core 及对应的 .bin 入口（");
	});

	it("根项目与 web-ui 各自给出对应的安装命令", () => {
		const root = createRoot();
		const behind = { locked: { "node_modules/a": registry("a") }, metadata: {} };
		createProject(root, behind);
		createProject(join(root, "web-ui"), behind);
		const reasons = findInstalledDependencyLockfileMismatches(root).map(({ reason }) => reason);
		expect(reasons).toHaveLength(2);
		expect(reasons[0]).toContain("运行 npm install；");
		expect(reasons[1]).toContain("web-ui/node_modules/a（未安装，需要 2.0.0）");
		expect(reasons[1]).toContain("运行 npm --prefix web-ui install；");
	});
});
