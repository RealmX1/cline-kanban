// 跨实例认领用的「可移植文件集」材料：把一组文件连同相对路径、字节数与 sha256 打成一个文件，B 侧逐文件核对后落位。
//
// 格式：魔数 + 8 字节大端头长度 + JSON 头 + 按头部顺序拼接的各文件原始字节。不用 base64、不用 tar：
// - 来源是对端，归档按不可信输入处理。tar 解包要防路径穿越、软链、设备文件等一整类问题；这里只有「相对路径 + 字节」，
//   解包时逐条校验路径、只写普通文件、写完核对哈希，攻击面小得多。
// - 转录可能有几十 MB，base64 塞进 JSON 会放大三分之一并整块进内存；原始字节按流读写。

import { createHash, randomUUID } from "node:crypto";
import { createReadStream, type Dirent } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";

const ARCHIVE_MAGIC = Buffer.from("KANBAN-PORTABLE-FILE-SET-1\n", "utf8");
const HEADER_LENGTH_BYTES = 8;
const MAXIMUM_HEADER_BYTES = 8 * 1024 * 1024;
const MAXIMUM_FILE_COUNT = 20_000;

const portableRelativePathSchema = z
	.string()
	.min(1)
	.max(1024)
	.refine(
		(value) =>
			!value.startsWith("/") &&
			!value.includes("\\") &&
			!value.includes("\0") &&
			value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== ".."),
		"文件集里的路径必须是不含 .. 的相对路径。",
	);

export const portableFileSetArchiveEntrySchema = z
	.object({
		relativePath: portableRelativePathSchema,
		byteLength: z.number().int().nonnegative().safe(),
		sha256: z.string().regex(/^[0-9a-f]{64}$/u),
		// 来源文件带可执行位（例如部署后验证里被脚本直接调用的辅助脚本）；落位时给属主加上执行权限。
		executable: z.boolean().optional(),
	})
	.strict();
export type PortableFileSetArchiveEntry = z.infer<typeof portableFileSetArchiveEntrySchema>;

const portableFileSetArchiveHeaderSchema = z
	.object({
		schemaVersion: z.literal(1),
		// 各用途自带的描述（例如原生会话身份），由调用方按自己的 schema 解析。
		metadata: z.unknown(),
		files: z.array(portableFileSetArchiveEntrySchema).max(MAXIMUM_FILE_COUNT),
	})
	.strict();
export type PortableFileSetArchiveHeader = z.infer<typeof portableFileSetArchiveHeaderSchema>;

export interface PortableFileSetArchiveSourceFile {
	sourcePath: string;
	relativePath: string;
}

async function hashFile(path: string): Promise<{ sha256: string; byteLength: number }> {
	const hash = createHash("sha256");
	let byteLength = 0;
	for await (const chunk of createReadStream(path)) {
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		byteLength += bytes.length;
		hash.update(bytes);
	}
	return { sha256: hash.digest("hex"), byteLength };
}

// 递归列出目录下的普通文件（相对路径用 /）。软链、设备文件一律跳过：它们不是会话内容的一部分，跟过去还可能读到目录外。
export async function listRegularFilesUnderDirectory(rootDirectoryPath: string): Promise<string[]> {
	const results: string[] = [];
	const visit = async (directoryPath: string) => {
		let entries: Dirent[];
		try {
			entries = await readdir(directoryPath, { withFileTypes: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		for (const entry of entries) {
			const entryPath = join(directoryPath, entry.name);
			if (entry.isDirectory()) await visit(entryPath);
			else if (entry.isFile()) results.push(relative(rootDirectoryPath, entryPath).split(sep).join("/"));
		}
	};
	await visit(rootDirectoryPath);
	return results.sort();
}

// 先整体算一遍哈希写进头部，再逐文件复制并重算；两遍不一致说明来源在打包期间被改写，拒绝产出。
export async function writePortableFileSetArchive(input: {
	outputPath: string;
	metadata: unknown;
	files: readonly PortableFileSetArchiveSourceFile[];
}): Promise<{ header: PortableFileSetArchiveHeader; byteLength: number }> {
	const entries: PortableFileSetArchiveEntry[] = [];
	const planned: Array<{ sourcePath: string; entry: PortableFileSetArchiveEntry }> = [];
	const seen = new Set<string>();
	for (const file of input.files) {
		const relativePath = portableRelativePathSchema.parse(file.relativePath);
		if (seen.has(relativePath)) throw new Error(`文件集里出现重复路径：${relativePath}`);
		seen.add(relativePath);
		const info = await lstat(file.sourcePath);
		if (!info.isFile()) throw new Error(`文件集只收普通文件：${relativePath}`);
		const entry = {
			relativePath,
			...(await hashFile(file.sourcePath)),
			...((info.mode & 0o111) !== 0 ? { executable: true } : {}),
		};
		entries.push(entry);
		planned.push({ sourcePath: file.sourcePath, entry });
	}
	const header = portableFileSetArchiveHeaderSchema.parse({
		schemaVersion: 1,
		metadata: input.metadata,
		files: entries,
	});
	const headerBytes = Buffer.from(JSON.stringify(header), "utf8");
	if (headerBytes.length > MAXIMUM_HEADER_BYTES) throw new Error("文件集头部过大。");
	const lengthBytes = Buffer.alloc(HEADER_LENGTH_BYTES);
	lengthBytes.writeBigUInt64BE(BigInt(headerBytes.length));
	await mkdir(dirname(input.outputPath), { recursive: true, mode: 0o700 });
	const pendingPath = `${input.outputPath}.${randomUUID()}.pending-write`;
	const output = await open(pendingPath, "wx", 0o600);
	let byteLength = 0;
	try {
		for (const bytes of [ARCHIVE_MAGIC, lengthBytes, headerBytes]) {
			await output.write(bytes);
			byteLength += bytes.length;
		}
		for (const { sourcePath, entry: expected } of planned) {
			const hash = createHash("sha256");
			let copied = 0;
			for await (const chunk of createReadStream(sourcePath)) {
				const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				hash.update(bytes);
				copied += bytes.length;
				await output.write(bytes);
			}
			if (copied !== expected.byteLength || hash.digest("hex") !== expected.sha256)
				throw new Error(`打包期间来源文件发生变化：${expected.relativePath}`);
			byteLength += copied;
		}
		await output.sync();
	} catch (error) {
		await output.close().catch(() => undefined);
		await rm(pendingPath, { force: true });
		throw error;
	}
	await output.close();
	await rename(pendingPath, input.outputPath);
	return { header, byteLength };
}

export async function readPortableFileSetArchiveHeader(
	archivePath: string,
): Promise<{ header: PortableFileSetArchiveHeader; dataOffset: number }> {
	const handle = await open(archivePath, "r");
	try {
		const prefix = Buffer.alloc(ARCHIVE_MAGIC.length + HEADER_LENGTH_BYTES);
		const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
		if (bytesRead !== prefix.length || !prefix.subarray(0, ARCHIVE_MAGIC.length).equals(ARCHIVE_MAGIC))
			throw new Error("不是可识别的文件集材料。");
		const headerLength = Number(prefix.readBigUInt64BE(ARCHIVE_MAGIC.length));
		if (!Number.isSafeInteger(headerLength) || headerLength <= 0 || headerLength > MAXIMUM_HEADER_BYTES)
			throw new Error("文件集头部长度不合法。");
		const headerBytes = Buffer.alloc(headerLength);
		const headerRead = await handle.read(headerBytes, 0, headerLength, prefix.length);
		if (headerRead.bytesRead !== headerLength) throw new Error("文件集头部被截断。");
		const header = portableFileSetArchiveHeaderSchema.parse(JSON.parse(headerBytes.toString("utf8")));
		const dataOffset = prefix.length + headerLength;
		const expectedSize = header.files.reduce((total, file) => total + file.byteLength, dataOffset);
		if ((await handle.stat()).size !== expectedSize) throw new Error("文件集长度与头部声明不一致。");
		return { header, dataOffset };
	} finally {
		await handle.close();
	}
}

async function assertDirectoryStaysInsideRoot(rootRealPath: string, directoryPath: string) {
	const actual = await realpath(directoryPath);
	const child = relative(rootRealPath, actual);
	if (isAbsolute(child) || child === ".." || child.startsWith(`..${sep}`))
		throw new Error("文件集的落位目录经软链指向了目标目录之外，拒绝写入。");
}

// 逐文件落位。目标已有同名文件：内容相同视为重放（跳过），不同则拒绝（或按 existingFileWithDifferentContent 跳过并记下）——
// 绝不覆盖本机已有的内容。写入走 pending 文件 + rename，中断时只会留下 pending 文件，不会留下半截转录。
export async function extractPortableFileSetArchive(input: {
	archivePath: string;
	targetRootDirectoryPath: string;
	// 只落位这些路径（缺省全部）；调用方据此把不同子树放到不同目录。
	selectRelativePath?: (relativePath: string) => boolean;
	mapRelativePath?: (relativePath: string) => string;
	// 缺省 reject：整份落位失败。skip：这个文件不落位，记进 skippedDifferentRelativePaths（例如 Claude 的 file-history 备份）。
	existingFileWithDifferentContent?: "reject" | "skip";
}): Promise<{
	writtenRelativePaths: string[];
	alreadyPresentRelativePaths: string[];
	skippedDifferentRelativePaths: string[];
}> {
	const { header, dataOffset } = await readPortableFileSetArchiveHeader(input.archivePath);
	await mkdir(input.targetRootDirectoryPath, { recursive: true, mode: 0o700 });
	const rootRealPath = await realpath(input.targetRootDirectoryPath);
	const writtenRelativePaths: string[] = [];
	const alreadyPresentRelativePaths: string[] = [];
	const skippedDifferentRelativePaths: string[] = [];
	let offset = dataOffset;
	for (const file of header.files) {
		const start = offset;
		offset += file.byteLength;
		if (input.selectRelativePath && !input.selectRelativePath(file.relativePath)) continue;
		const mappedRelativePath = portableRelativePathSchema.parse(
			input.mapRelativePath ? input.mapRelativePath(file.relativePath) : file.relativePath,
		);
		const targetPath = resolve(rootRealPath, ...mappedRelativePath.split("/"));
		await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
		await assertDirectoryStaysInsideRoot(rootRealPath, dirname(targetPath));
		const existing = await lstat(targetPath).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return null;
			throw error;
		});
		if (existing) {
			if (!existing.isFile()) throw new Error(`目标位置已有非普通文件：${mappedRelativePath}`);
			const current = await hashFile(targetPath);
			if (current.sha256 !== file.sha256 || current.byteLength !== file.byteLength) {
				if (input.existingFileWithDifferentContent !== "skip")
					throw new Error(`目标位置已有内容不同的同名文件，拒绝覆盖：${mappedRelativePath}`);
				skippedDifferentRelativePaths.push(mappedRelativePath);
				continue;
			}
			alreadyPresentRelativePaths.push(mappedRelativePath);
			continue;
		}
		const pendingPath = `${targetPath}.${randomUUID()}.pending-write`;
		const output = await open(pendingPath, "wx", file.executable ? 0o700 : 0o600);
		const hash = createHash("sha256");
		try {
			if (file.byteLength > 0)
				for await (const chunk of createReadStream(input.archivePath, {
					start,
					end: start + file.byteLength - 1,
				})) {
					const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
					hash.update(bytes);
					await output.write(bytes);
				}
			await output.sync();
		} catch (error) {
			await output.close().catch(() => undefined);
			await rm(pendingPath, { force: true });
			throw error;
		}
		await output.close();
		if (hash.digest("hex") !== file.sha256 || (await stat(pendingPath)).size !== file.byteLength) {
			await rm(pendingPath, { force: true });
			throw new Error(`文件集内容与头部哈希不符：${file.relativePath}`);
		}
		// 并发写入者在核对之后才建出同名文件的窗口：rename 前再看一次，有就放弃本次落位。
		if (
			await lstat(targetPath).then(
				() => true,
				() => false,
			)
		) {
			await rm(pendingPath, { force: true });
			throw new Error(`落位期间目标位置出现了同名文件：${mappedRelativePath}`);
		}
		await rename(pendingPath, targetPath);
		writtenRelativePaths.push(mappedRelativePath);
	}
	return { writtenRelativePaths, alreadyPresentRelativePaths, skippedDifferentRelativePaths };
}
