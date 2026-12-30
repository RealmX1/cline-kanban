import { createHash } from "node:crypto";
import {
	chmodSync, closeSync, lchmodSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
	readlinkSync, readSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parentPort, workerData } from "node:worker_threads";

// 每次只处理一个批次。同步遍历、散列和复制留在独立线程，一次最多持有一个工作文件。
// 不加载 runtime，不运行 Git，也不接触发布回执或生命周期锁。
const hash = (content) => createHash("sha256").update(content).digest("hex");
const missing = (error) => error.code === "ENOENT" || error.code === "ENOTDIR";
function safePath(root, path) {
	if (isAbsolute(path) || path.split(/[\\/]/u).some((part) => part === ".." || part === ".git"))
		throw new Error("Git 快照包含不安全路径。");
	const destination = resolve(root, path);
	const local = relative(root, destination);
	if (!local || local.startsWith(`..${sep}`)) throw new Error("Git 快照路径超出任务目录。");
	for (let parent = dirname(destination); parent !== resolve(root); parent = dirname(parent)) {
		try {
			if (lstatSync(parent).isSymbolicLink()) throw new Error(`路径父目录是符号链接，无法安全复制：${path}`);
		} catch (error) {
			if (!missing(error)) throw error;
		}
	}
	return destination;
}

function inspect(root, path) {
	const absolute = safePath(root, path);
	try {
		const info = lstatSync(absolute);
		if (!info.isDirectory()) {
			if (!info.isSymbolicLink() && !info.isFile()) throw new Error(`暂不支持复制 Git 子模块或特殊文件：${path}`);
			const content = info.isSymbolicLink() ? readlinkSync(absolute) : readFileSync(absolute);
			return { path, kind: info.isSymbolicLink() ? "symlink" : "file", content, hash: hash(content), mode: info.mode };
		}
	} catch (error) {
		if (!missing(error)) throw error;
	}
	// HEAD 中的文件可能已被目录替代，目录内容由各 Git 路径单独保存。
	return { path, kind: "absent", hash: "", mode: 0 };
}

function fingerprint(directory, check) {
	const digest = createHash("sha256");
	const buffer = Buffer.allocUnsafe(128 * 1024);
	let bytes = 0;
	function visit(path) {
		check();
		const info = lstatSync(path);
		if (info.isDirectory()) {
			for (const name of readdirSync(path).sort()) visit(join(path, name));
			return;
		}
		if (!info.isFile()) throw new Error("归档载荷包含符号链接或特殊文件，无法证明完整性。");
		digest.update(JSON.stringify([relative(directory, path), info.mode, info.size]));
		const fd = openSync(path, "r");
		try {
			for (;;) {
				check();
				const count = readSync(fd, buffer, 0, buffer.length, null);
				if (!count) break;
				digest.update(buffer.subarray(0, count));
				bytes += count;
			}
		} finally {
			closeSync(fd);
		}
	}
	visit(directory);
	return { archivePayloadIntegritySha256: digest.digest("hex"), archivePayloadSizeBytes: bytes };
}

async function flush(directory, ancestor, check) {
	const files = [];
	const directories = [];
	function visit(path) {
		check();
		const info = lstatSync(path);
		if (info.isDirectory()) {
			for (const name of readdirSync(path)) visit(join(path, name));
			directories.push(path);
		} else if (info.isFile()) files.push(path);
		else throw new Error("成果归档包含无法持久化的特殊文件。");
	}
	async function sync(path) {
		check();
		const handle = await open(path, "r");
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
	}
	visit(directory);
	// 同步顺序固定为文件 → 子目录 → 父目录。失败后等待在途句柄都关闭，才交回生命周期锁。
	for (let i = 0; i < files.length; i += 4) {
		const results = await Promise.allSettled(files.slice(i, i + 4).map(sync));
		for (const result of results) if (result.status === "rejected") throw result.reason;
	}
	for (const path of directories) await sync(path);
	for (let path = dirname(directory); ; path = dirname(path)) {
		await sync(path);
		if (path === ancestor || path === dirname(path)) break;
	}
}

export function processFileBatch(job, cancelled) {
	let bytes = 0;
	function check(extra = 0) {
		if (cancelled && Atomics.load(cancelled, 0)) throw new Error("工作状态快照已取消。");
		bytes += extra;
		if (bytes > job.remainingBytes) throw Object.assign(new Error("Git 工作状态快照超过本请求冻结的字节上限，保留来源。"), {
			code: "KANBAN_SNAPSHOT_PAYLOAD_LIMIT_EXCEEDED",
		});
	}
	const { root } = job;
	switch (job.kind) {
		case "fingerprint":
			return fingerprint(root, check);
		case "flush":
			return flush(root, job.ancestor, check);
		case "selected": {
			const files = [];
			function visit(path) {
				check();
				const absolute = safePath(root, path);
				if (lstatSync(absolute).isDirectory()) {
					for (const name of readdirSync(absolute)) visit(join(path, name));
				} else files.push(path);
			}
			for (const path of job.paths) visit(path);
			return files;
		}
		case "estimate":
			for (const path of job.paths) {
				check();
				const absolute = safePath(root, path);
				try {
					const info = lstatSync(absolute);
					bytes += info.isSymbolicLink() ? Buffer.byteLength(readlinkSync(absolute)) : info.isFile() ? info.size : 0;
				} catch (error) {
					if (!missing(error)) throw error;
				}
			}
			return bytes;
		case "inventory":
			return job.paths.map((path) => {
				check();
				const entry = inspect(root, path);
				return { path, kind: entry.kind, hash: entry.hash, mode: entry.mode };
			});
		case "copy":
		case "verify":
			for (const expected of job.entries) {
				check();
				const entry = inspect(root, expected.path);
				if (expected.hash !== entry.hash || expected.kind !== entry.kind || expected.mode !== entry.mode)
					throw new Error(job.kind === "copy" || job.phase === "capture"
						? "复制期间来源文件发生变化，请等写入结束后重试。"
						: `来源文件发生变化：${expected.path}`);
				if (job.kind === "verify" || entry.kind === "absent") continue;
				const target = safePath(job.workingFiles, entry.path);
				mkdirSync(dirname(target), { recursive: true });
				// 符号链接在快照中以链接文本保存，避免交接目录自身出现可穿越的链接。
				check(Buffer.byteLength(entry.content));
				writeFileSync(target, entry.content);
			}
			return bytes;
		case "restore":
			for (const entry of job.entries.filter((item) => item.kind === "absent").sort((a, b) => b.path.length - a.path.length)) {
				check();
				const target = safePath(root, entry.path);
				try {
					rmSync(target, { force: true, recursive: true });
				} catch (error) {
					if (error.code !== "ENOTDIR") throw error;
				}
			}
			for (const entry of job.entries) {
				if (entry.kind === "absent") continue;
				check();
				const target = safePath(root, entry.path);
				const content = readFileSync(join(job.workingFiles, entry.path));
				check(content.byteLength);
				if (hash(content) !== entry.hash) throw new Error("持久 Git 快照校验失败。");
				mkdirSync(dirname(target), { recursive: true });
				rmSync(target, { force: true, recursive: true });
				if (entry.kind === "symlink") {
					symlinkSync(content.toString(), target);
					// macOS 新软链采用当前 umask，恢复时保留特殊位。
					if (lstatSync(target).mode !== entry.mode) lchmodSync(target, entry.mode & 0o7777);
				} else {
					writeFileSync(target, content);
					chmodSync(target, entry.mode & 0o777);
				}
			}
			return bytes;
		default:
			throw new Error("未知工作状态快照文件操作。");
	}
}

if (parentPort && workerData?.snapshotFileBatch) {
	try {
		parentPort.postMessage({ value: await processFileBatch(workerData.snapshotFileBatch, workerData.cancelled) });
	} catch (error) {
		parentPort.postMessage({ error: { message: error.message, code: error.code, path: error.path } });
	}
}
