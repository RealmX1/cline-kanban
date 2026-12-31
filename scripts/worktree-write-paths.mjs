import { lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const buildAdvice =
	"请先确认并移开本工作树中的软链，创建独立产物目录。根构建也可将 KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY 和 KANBAN_WEB_UI_BUILD_OUTPUT_DIRECTORY 分别设为独立的真实目录。";
const installAdvice =
	"请先在本工作树中移开共享链接或整个依赖目录，再独立安装。不要清空链接目标。";

export function distributionOutputDirectory() {
	const output = process.env.KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY;
	return output?.trim() ? output : "dist";
}

function within(root, path) {
	const delta = relative(root, path);
	return !isAbsolute(delta) && delta !== ".." && !delta.startsWith(`..${sep}`);
}

// 末级可能尚未创建。逐级回退到现有祖先，悬空链接也必须留下来核实。
function physicalPath(path, advice) {
	let current = path;
	let target = "";
	try {
		let status = lstatSync(current, { throwIfNoEntry: false });
		while (!status && current !== dirname(current)) {
			current = dirname(current);
			status = lstatSync(current, { throwIfNoEntry: false });
		}
		if (status?.isSymbolicLink()) target = ` → ${readlinkSync(current)}`;
		return join(realpathSync(current), relative(current, path));
	} catch (cause) {
		throw new Error(`无法确认写入路径 ${path}（${current}${target}，${cause.code}）。${advice}`, { cause });
	}
}

function reject(path, actual, advice) {
	throw new Error(`拒绝写入 ${path} → ${actual}。${advice}`);
}

// 也检查真实目录下的链接，例如 @scope、单包、嵌套依赖和 .bin 入口。
function checkLinks(directory, boundary, advice, visited = new Set()) {
	if (visited.has(directory)) return;
	visited.add(directory);
	let entries;
	try {
		entries = readdirSync(directory, { withFileTypes: true });
	} catch (cause) {
		throw new Error(`无法检查目录 ${directory}（${cause.code}）。${advice}`, { cause });
	}
	for (const entry of entries) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) checkLinks(path, boundary, advice, visited);
		if (!entry.isSymbolicLink()) continue;
		const actual = physicalPath(path, advice);
		if (!within(boundary, actual)) reject(path, actual, advice);
		if (statSync(actual).isDirectory()) checkLinks(actual, boundary, advice, visited);
	}
}

export function assertBuildDirectory(root, output) {
	const worktree = realpathSync(root);
	const path = resolve(root, output);
	const actual = physicalPath(path, buildAdvice);
	const existing = lstatSync(actual, { throwIfNoEntry: false });
	if (existing && !existing.isDirectory()) reject(path, actual, buildAdvice);
	// 列车显式指定独立临时目录。macOS 的 /tmp 和 /var 是系统别名，保留该用法。
	const explicit = process.platform === "darwin" ? path.replace(/^\/(tmp|var)\//, "/private/$1/") : path;
	if (within(actual, worktree) || actual === join(worktree, "web-ui")) reject(path, actual, buildAdvice);
	if (!within(worktree, actual)) {
		// 不允许把映射到其他检出的 dist 取 realpath 后再作为显式输出传回。
		if (within(resolve(root), path)) reject(path, actual, buildAdvice);
		if (actual !== explicit) {
			reject(path, actual, "请显式传入独立临时目录的物理路径，避免经过软链。");
		}
		for (let dir = actual; dir !== dirname(dir); dir = dirname(dir)) {
			if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) reject(path, actual, buildAdvice);
			// .worktrees 位于仓库内时，公共祖先本身也可能是主仓。
			if (within(dir, worktree)) break;
		}
	}
	if (existing) checkLinks(actual, actual, buildAdvice);
}

export function assertInstallDirectories(root, projects) {
	const worktree = realpathSync(root);
	if (!projects.length) throw new Error("请指定待安装项目，例如 install . web-ui packages/desktop");
	for (const project of projects) {
		const path = resolve(root, project);
		const projectRoot = physicalPath(path, installAdvice);
		const expected = within(resolve(root), path) ? resolve(worktree, relative(root, path)) : path;
		if (!within(worktree, projectRoot) || projectRoot !== expected) {
			reject(path, projectRoot, installAdvice);
		}
		for (const name of ["package.json", "package-lock.json", "node_modules"]) {
			const entry = join(projectRoot, name);
			const actual = physicalPath(entry, installAdvice);
			if (actual !== entry) reject(entry, actual, installAdvice);
			if (name === "node_modules" && lstatSync(actual, { throwIfNoEntry: false })) {
				checkLinks(actual, actual, installAdvice);
			}
		}
	}
}
