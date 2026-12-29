import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { promisify } from "node:util";
import external from "../../scripts/runtime-externals.json";
import {
	findInstalledDependencyLockfileMismatches,
	type LockedPackage,
	readLockedPackages,
} from "../validation-cache/full-test-suite-host-tool-preflight";
import { runGit } from "../workspace/git-utils";
import { digest } from "./public-first";

export const projects = ["", "web-ui"] as const;
export type Project = (typeof projects)[number];

export function differences(repo: string) {
	const paths = new Map<string, string[]>();
	findInstalledDependencyLockfileMismatches(repo, (directory, path) => {
		const list = paths.get(directory) ?? [];
		list.push(path);
		paths.set(directory, list);
	});
	return paths;
}

function nativePackage(name: string) {
	return external.includes(name) || name.startsWith("@img/sharp-") || name.startsWith("@napi-rs/keyring-");
}

function risk(path: string, packages: Record<string, LockedPackage> | null): string | null {
	const entry = packages?.[path];
	if (!entry) return null;
	if (nativePackage(path.split("node_modules/").at(-1) ?? "") || nativePackage(entry.name ?? ""))
		return "运行时原生包变化";
	if (/^(?:git|github:|bitbucket:|gitlab:|ssh:)|\.git(?:#|$)/iu.test(entry.resolved ?? "")) return "Git 来源变化";
	if (entry.hasInstallScript) return "需要安装脚本";
	if (entry.inBundle) {
		const end = path.lastIndexOf("/node_modules/");
		if (end < 0) return "无法确认打包来源";
		const parent = path.slice(0, end);
		return packages?.[parent] ? risk(parent, packages) : "无法确认打包来源";
	}
	if (entry.link || !entry.version || !/^(?:https:\/\/|file:.*\.tgz$)/u.test(entry.resolved ?? ""))
		return "来源无法确认";
	return null;
}

export function packageLabel(paths: string[]) {
	const names = paths
		.map((path) => path.split("node_modules/").at(-1) ?? "")
		.filter((name) => /^(?:@[\w.-]+\/)?[\w.-]+$/u.test(name));
	return (
		(names.slice(0, 3).join("、").slice(0, 110) || "依赖清单") + (paths.length > 3 ? ` 等 ${paths.length} 个包` : "")
	);
}

function applies(platform: string, filter?: string[]) {
	return (
		!filter ||
		(!filter.includes(`!${platform}`) && (filter.includes(platform) || filter.every((item) => item.startsWith("!"))))
	);
}

// inBundle 子包可能没有自己的 os/cpu 或 resolved，平台约束和包来源都要向上追溯。
function availableHere(path: string, packages: Record<string, LockedPackage>) {
	let current = path;
	while (current) {
		const entry = packages[current];
		if (!applies(process.platform, entry?.os) || !applies(process.arch, entry?.cpu)) return false;
		const end = current.lastIndexOf("/node_modules/");
		if (end < 0) break;
		current = current.slice(0, end);
	}
	return true;
}

export function inspectProject(repo: string, project: Project, paths: string[]) {
	const directory = join(repo, project);
	const lockPath = join(directory, "package-lock.json");
	const hidden = join(directory, "node_modules", ".package-lock.json");
	const locked = readLockedPackages(lockPath);
	const installed = readLockedPackages(hidden);
	const lock = existsSync(lockPath) ? readFileSync(lockPath, "utf8") : "";
	const state = digest(JSON.stringify([lock, installed, paths]));
	if (!locked || !locked[""]) return { state, lock, reason: "锁文件不完整" };
	if (existsSync(hidden) && !installed) return { state, lock, reason: "安装记录损坏" };
	for (const path of paths) {
		const reason = risk(path, locked) ?? risk(path, installed);
		if (reason) return { state, lock, reason: `${packageLabel([path])} ${reason}` };
		if (!installed?.[path] && existsSync(join(directory, path)))
			return { state, lock, reason: "已有目录缺少安装记录" };
	}
	// 预检允许未装可选包。增量安装却可能补入当前平台的可选包，须额外筛掉风险项。
	for (const [path, entry] of Object.entries(locked)) {
		if (!path || installed?.[path] || !(entry.optional || entry.devOptional) || !availableHere(path, locked))
			continue;
		const reason = risk(path, locked);
		if (reason) return { state, lock, reason: `${packageLabel([path])} ${reason}` };
	}
	if (Object.values(locked).some((item) => item.link)) return { state, lock, reason: "包含本地链接包" };
	return { state, lock, reason: null };
}

async function entries(path: string) {
	return readdir(path, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [];
		throw error;
	});
}

// npm 可能顺带修剪未记录的包或重建入口。逐层核对全部实际包、scope、嵌套模块和 .bin。
// npm 自建的相对 bin 链接可以保留，但最终目标必须在本项目 node_modules 内。
async function safeModules(root: string, path = root, scope = false): Promise<boolean> {
	const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (!info) return true;
	if (!info.isDirectory()) return false;
	for (const entry of await entries(path)) {
		const child = join(path, entry.name);
		if (entry.isSymbolicLink()) return false;
		if (!entry.isDirectory()) continue;
		if (entry.name === ".bin") {
			for (const bin of await entries(child)) {
				const target = await realpath(join(child, bin.name)).catch(() => null);
				if (!target?.startsWith(root + sep)) return false;
			}
		} else if (!scope && entry.name.startsWith("@")) {
			if (!(await safeModules(root, child, true))) return false;
		} else if (!(await safeModules(root, join(child, "node_modules")))) return false;
	}
	return true;
}

export async function unsafeCheckout(repo: string, project: Project, lock: string) {
	const branch = await runGit(repo, ["symbolic-ref", "-q", "HEAD"]);
	if (!branch.ok || branch.stdout !== "refs/heads/main") return "主仓未检出 main";
	const directory = join(repo, project);
	if ((await realpath(directory)) !== directory) return "项目目录为软链";
	for (const file of ["package.json", "package-lock.json"]) {
		const path = join(directory, file);
		const committed = await runGit(repo, ["show", `HEAD:${join(project, file)}`], { trimStdout: false });
		if (
			!committed.ok ||
			!existsSync(path) ||
			!(await lstat(path)).isFile() ||
			committed.stdout !== (await readFile(path, "utf8"))
		)
			return "依赖清单或锁文件未提交";
	}
	const status = await runGit(directory, [
		"status",
		"--porcelain",
		"--",
		"package.json",
		"package-lock.json",
		".npmrc",
		"npm-shrinkwrap.json",
	]);
	if (!status.ok || status.stdout || existsSync(join(directory, "npm-shrinkwrap.json")))
		return "存在本地安装配置或清单改动";
	const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
	const recorded = JSON.parse(lock).packages[""];
	if (
		manifest.workspaces ||
		["dependencies", "optionalDependencies", "devDependencies", "peerDependencies"].some(
			(key) =>
				JSON.stringify(Object.entries(manifest[key] ?? {}).sort()) !==
				JSON.stringify(Object.entries(recorded[key] ?? {}).sort()),
		)
	)
		return "清单与锁文件不一致";
	const root = join(directory, "node_modules");
	return (await safeModules(root)) ? null : "依赖目录或入口含不安全软链";
}

export async function nativeSnapshot(repo: string) {
	const hash = createHash("sha256");
	async function visit(path: string) {
		for (const entry of await entries(path)) {
			const file = join(path, entry.name);
			const stat = await lstat(file);
			hash.update(JSON.stringify([file, stat.mode, stat.ino, stat.mtimeMs]));
			if (entry.isDirectory()) await visit(file);
			else if (entry.isFile()) hash.update(await readFile(file));
		}
	}
	const root = join(repo, "node_modules");
	const names = new Set(external);
	for (const scope of ["@img", "@napi-rs"]) {
		for (const entry of await entries(join(root, scope))) {
			const name = `${scope}/${entry.name}`;
			if (nativePackage(name)) names.add(name);
		}
	}
	for (const name of [...names].sort()) {
		const dir = join(root, name);
		if (!existsSync(dir)) continue;
		if ((await realpath(dir)) !== dir) throw new Error("原生包目录含软链");
		hash.update(name);
		await visit(dir);
	}
	return hash.digest("hex");
}

export async function install(directory: string) {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_config_/iu.test(key)));
	const run = promisify(execFile)(
		process.execPath,
		[
			await realpath(join(dirname(process.execPath), "npm")),
			"install",
			"--ignore-scripts",
			"--no-save",
			"--no-audit",
			"--no-fund",
			"--no-global",
			"--include=dev",
		],
		{
			cwd: directory,
			env,
			timeout: 120_000,
			killSignal: "SIGTERM",
			maxBuffer: 4 * 1024 * 1024,
		},
	);
	// 先让 npm 自行中止；若忽略终止信号，则强制回收，等进程退出后才释放依赖闸门。
	const forceStop = setTimeout(() => run.child.kill("SIGKILL"), 125_000);
	forceStop.unref();
	try {
		await run;
	} finally {
		clearTimeout(forceStop);
	}
}
