import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { scanOutboundWorkingAgentPromptForQuotaLeakage } from "../core/quota-blind-prompt-egress-firewall";
import { executeProcess, hostEnvironment } from "./hosts";

const limit = 512 * 1024;
const blocked =
	/(^|\/)(?:kanban-quota-control-plane|\.git|\.env(?:\..*)?|\.npmrc|\.netrc|\.ssh|\.aws|\.gnupg|\.credentials|id_rsa|id_ed25519|[^/]*\.(?:pem|key|p12))($|\/)/i;
const relativePath = (value: string) => value.replace(/^(?:\.\/)+/, "").replace(/\/$/, "");
const safe = (name: string) =>
	!!name &&
	!isAbsolute(name) &&
	!name.includes("\0") &&
	!name.split("/").some((part) => ["..", ".", ""].includes(part)) &&
	!blocked.test(name);
async function git(cwd: string, ...args: string[]) {
	const result = await promisify(execFile)(
		"git",
		["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
		{
			cwd,
			env: {
				...hostEnvironment(),
				LC_ALL: "C",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_OPTIONAL_LOCKS: "0",
			},
			maxBuffer: 64 * 1024 * 1024,
			timeout: 60000,
		},
	);
	return result.stdout;
}
async function inventory(cwd: string, snapshot = false) {
	if (snapshot)
		return {
			repository: false,
			files: (await readdir(cwd, { recursive: true, withFileTypes: true }))
				.filter((item) => item.isFile())
				.map((item) => relative(cwd, join(item.parentPath, item.name)))
				.filter(safe),
		};
	let repository = true;
	const root = await git(cwd, "rev-parse", "--show-toplevel").catch((error) => {
		if (!String(error).includes("not a git repository")) throw error;
		repository = false;
		return "";
	});
	if (repository && root.trim() !== cwd) throw new Error("请指定工作树根目录或独立材料目录");
	const files = repository
		? (await git(cwd, "ls-files", "--cached", "--others", "--exclude-standard", "-z")).split("\0")
		: await readdir(cwd, { recursive: true });
	return { repository, files: [...new Set(files.filter(safe))].sort() };
}

async function regular(cwd: string, name: string) {
	if (!safe(name)) throw new Error("路径超出工具范围");
	const path = join(cwd, name);
	if ((await realpath(path)) !== path) throw new Error("禁止跟随符号链接");
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = await file.stat();
		if (!info.isFile() || info.nlink !== 1 || info.size > 32 * 1024 * 1024)
			throw new Error("非普通文件、硬链接或文件过大");
		return { data: await file.readFile(), mode: info.mode & 0o777 };
	} finally {
		await file.close();
	}
}

async function changes(cwd: string) {
	const { repository, files } = await inventory(cwd);
	if (!repository) return "";
	const head = await git(cwd, "rev-parse", "--verify", "HEAD").catch(() => "");
	if (!head) return `未提交的初始工作树\n${files.join("\n")}`;
	const names = (
		await git(cwd, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", head.trim())
	)
		.split("\0")
		.filter(safe);
	const added = (await git(cwd, "ls-files", "--others", "--exclude-standard", "-z")).split("\0").filter(safe);
	let diff = "";
	for (let index = 0; index < names.length; index += 96) {
		diff += names.length
			? await git(
					cwd,
					"--literal-pathspecs",
					"diff",
					"--no-ext-diff",
					"--no-textconv",
					"--no-renames",
					head.trim(),
					"--",
					...names.slice(index, index + 96),
				)
			: "";
	}
	return [`HEAD ${head.trim()}`, diff, ...added.map((path) => `untracked ${path}`)].join("\n");
}

export async function freeze(cwd: string, dir: string, writable: boolean) {
	const root = join(dir, "candidate");
	await mkdir(root, { mode: 0o700 });
	const { files } = await inventory(cwd);
	const observations = new Map<string, string>();
	const hash = createHash("sha256");
	const diff = await changes(cwd);
	let size = 0;
	for (const name of files) {
		const path = join(cwd, name);
		const info = await lstat(path).catch((error) => {
			if (error.code !== "ENOENT") throw error;
			return null;
		});
		if (!info?.isFile() || info.nlink !== 1) continue;
		observations.set(name, [info.ino, info.ctimeMs, info.size].join(":"));
		size += info.size;
		if (size > 512 * 1024 * 1024) throw new Error("审查材料超过 512 MiB");
		const { data, mode } = await regular(cwd, name);
		hash.update(JSON.stringify([name, mode, data.length])).update(data);
		await mkdir(dirname(join(root, name)), { recursive: true });
		await writeFile(join(root, name), data, { flag: "wx", mode: writable ? mode : mode & 0o555 });
	}
	for (const [name, signature] of observations) {
		const info = await lstat(join(cwd, name));
		if ([info.ino, info.ctimeMs, info.size].join(":") !== signature) throw new Error("冻结期间文件已变化");
	}
	if (diff !== (await changes(cwd)) || JSON.stringify(files) !== JSON.stringify((await inventory(cwd)).files))
		throw new Error("冻结期间候选发生变化，请重新发起");
	await writeFile(join(dir, "diff"), diff, { flag: "wx" });
	if (writable) {
		await git(root, "init", "--quiet", "--template=");
		await git(root, "add", "-f", "-A");
		await writeFile(join(dir, "tree"), (await git(root, "write-tree")).trim(), { flag: "wx" });
	}
	return hash.update(diff).digest("hex");
}
export async function patch(dir: string) {
	const root = join(dir, "candidate");
	await git(root, "add", "-f", "-A");
	return git(
		root,
		"diff",
		"--binary",
		"--no-ext-diff",
		"--no-textconv",
		"--cached",
		await readFile(join(dir, "tree"), "utf8"),
	);
}

export async function materialText(cwd: string, paths: string[]) {
	let text = "";
	for (const path of paths) {
		const name = isAbsolute(path) ? relative(cwd, path) : relativePath(path);
		if (isAbsolute(path) && (blocked.test(path) || blocked.test(await realpath(path))))
			throw new Error("敏感材料路径不可用");
		if (!safe(name) && !(isAbsolute(path) && name.startsWith("../"))) throw new Error("材料路径不可用");
		const data = safe(name)
			? (await regular(cwd, name)).data
			: (await regular(await realpath(dirname(path)), basename(path))).data;
		// 代码补丁可以包含控制面标识符。路径已在上面受限，真实数值与运维信号仍逐项拒绝。
		const body = data.toString("utf8");
		const patchFile = path.endsWith(".patch") && body.startsWith("diff --git ") && body.includes("\n+++ ");
		const scan = scanOutboundWorkingAgentPromptForQuotaLeakage(body);
		if (scan.violations.some((item) => !patchFile || item.ruleId !== "quota_forecast_artifact_reference"))
			throw new Error("材料含有不可转发的配额数据");
		if (data.includes(0) || data.length + Buffer.byteLength(text) > 1024 * 1024)
			throw new Error("仅支持不超过 1 MiB 的文本材料");
		text += `\n\n--- ${basename(path)} ---\n${data.toString("utf8")}`;
	}
	return text;
}

export async function workspaceIdentity(path: string) {
	const info = await stat(path);
	if (!info.isDirectory() || (await realpath(path)) !== path) throw new Error("工作区实体已变化");
	return [info.dev, info.ino, info.birthtimeMs].join(":");
}

type ToolOptions = {
	root: string;
	dir: string;
	live: boolean;
	writable: boolean;
	check: () => Promise<void>;
	permission: (id: string, command: string) => Promise<void>;
	signal: AbortSignal;
};
export function workspaceTool(options: ToolOptions) {
	const { root, dir, live, writable, check, permission, signal } = options;
	return async (id: string, op: string, args: Record<string, unknown>) => {
		await check();
		signal.throwIfAborted();
		const text = z.string().max(limit);
		if (op === "diff")
			return (live ? await changes(root) : await readFile(join(dir, "diff"), "utf8")).slice(0, limit);
		if (op === "list" || op === "search") {
			const { files } = await inventory(root, !live);
			if (op === "list") {
				const path = relativePath(text.optional().parse(args.path) ?? "");
				if (path && path !== "." && !safe(path)) throw new Error("无效路径");
				return files
					.filter((name) => !path || path === "." || name.startsWith(`${path}/`))
					.join("\n")
					.slice(0, limit);
			}
			const query = text.min(1).parse(args.query);
			let result = "";
			for (const file of files) {
				signal.throwIfAborted();
				const item = await regular(root, file).catch(() => null);
				if (!item || item.data.includes(0)) continue;
				for (const [i, line] of item.data.toString().split("\n").entries()) {
					if (line.includes(query)) result += `${file}:${i + 1}:${line.slice(0, 500)}\n`;
					if (result.length >= limit) return result.slice(0, limit);
				}
			}
			return result;
		}
		if (op === "read") {
			const name = relativePath(text.parse(args.path));
			if (live && !(await inventory(root)).files.includes(name)) throw new Error("文件不在工作区清单中");
			const data = (await regular(root, name)).data;
			if (data.length > limit || data.includes(0))
				throw new Error("仅支持完整读取 512 KiB 以内的文本，请用 search 查询");
			return data.toString();
		}
		if (!live || !writable || !["write", "command"].includes(op)) throw new Error("工具未授权");
		// 在副作用前独占登记。结果不明的调用只允许核对，不再执行。
		const receipt = join(dir, `call-${z.uuid().parse(id)}`);
		const signature = createHash("sha256")
			.update(JSON.stringify([op, args]))
			.digest("hex");
		try {
			await writeFile(receipt, signature, { flag: "wx" });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			if ((await readFile(receipt, "utf8")) !== signature) throw new Error("调用 ID 冲突");
			return readFile(`${receipt}.result`, "utf8").catch(() => {
				throw new Error("结果未知，请先对账");
			});
		}
		let result: string;
		if (op === "command") {
			const command = text.min(1).max(8192).parse(args.command);
			await permission(id, command);
			await check();
			signal.throwIfAborted();
			try {
				result = (await executeProcess("/bin/sh", ["-c", command], root, signal)).slice(-limit);
			} catch (error) {
				signal.throwIfAborted();
				if (!(error instanceof Error && "raw" in error && typeof error.raw === "string")) throw error;
				result = `命令失败\n${error.message}\n${error.raw.slice(-limit)}`;
			}
		} else {
			const path = relativePath(text.parse(args.path));
			if (!safe(path)) throw new Error("非法写入路径");
			const target = join(root, path);
			const parent = dirname(target);
			let folder = root;
			for (const part of path.split("/").slice(0, -1)) {
				folder = join(folder, part);
				await check();
				signal.throwIfAborted();
				try {
					await mkdir(folder, { mode: 0o700 });
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				}
				if ((await realpath(folder)) !== folder || !(await lstat(folder)).isDirectory())
					throw new Error("目录不安全");
			}
			if ((await realpath(parent)) !== parent) throw new Error("禁止跨目录写入");
			const info = await lstat(target).catch((error) => {
				if (error.code !== "ENOENT") throw error;
				return null;
			});
			if (info && !(await inventory(root)).files.includes(path)) throw new Error("禁止覆盖清单外文件");
			if (info && (!info.isFile() || info.nlink !== 1 || info.size > limit)) throw new Error("写入目标不安全");
			const temp = join(parent, `.delegation-${randomUUID()}`);
			try {
				await writeFile(temp, text.parse(args.content), { flag: "wx", mode: info ? info.mode & 0o777 : 0o600 });
				await check();
				signal.throwIfAborted();
				if ((await realpath(parent)) !== parent) throw new Error("目录实体已变化");
				const now = await lstat(target).catch((error) => {
					if (error.code !== "ENOENT") throw error;
					return null;
				});
				if (info?.ino !== now?.ino || info?.ctimeMs !== now?.ctimeMs) throw new Error("写入目标已变化");
				await rename(temp, target);
			} finally {
				await rm(temp, { force: true });
			}
			result = `已写入 ${path}`;
		}
		await writeFile(`${receipt}.result`, result, { flag: "wx" });
		return result;
	};
}
