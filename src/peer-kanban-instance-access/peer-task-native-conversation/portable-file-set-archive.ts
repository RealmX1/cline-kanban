// 跨实例认领用的「可移植文件集」材料：把一组文件连同相对路径、字节数与 sha256 打成一个文件，B 侧逐文件核对后落位。
//
// 支持两种向后兼容的格式：
// - v1（KANBAN-PORTABLE-FILE-SET-1\n）：魔数 + 8 字节大端头长度 + JSON 头 + 按顺序拼接的原始字节（兼容旧端）。
// - v2（KANBAN-PORTABLE-FILE-SET-2\n）：单遍流式写入（每文件只读盘 1 遍），按文件类型自动选择快速压缩
//   （zstd level 3 / gzip level 1，已压缩扩展名与极小文件走 identity）+ 尾部自校验 JSON footer
//   （footerJson + 8 字节 BE footerLength + 32 字节 footerSha256 + 27 字节尾魔数）。
//
// 安全不变式（两版一致）：
// - 来源是对端，归档按不可信输入处理：只接受普通文件、严检不含 .. 的相对路径、落位核对 realpath 不出根目录、
//   解压强制明文长度上限防解压炸弹、落位前核验明文 sha256 并走 pending + rename 原子替换。

import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, type Dirent } from "node:fs";
import { copyFile, type FileHandle, lstat, mkdir, open, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as zlib from "node:zlib";
import { z } from "zod";
import {
	type PeerTaskPortableArchiveCompressionEncoding,
	peerTaskPortableArchiveCompressionEncodingSchema,
} from "../../core/peer-task-claim-protocol-contract";
import { isFilePathIncompressible } from "../migration-coverage-exclusion-policy";

const ARCHIVE_MAGIC_V1 = Buffer.from("KANBAN-PORTABLE-FILE-SET-1\n", "utf8");
const ARCHIVE_MAGIC_V2 = Buffer.from("KANBAN-PORTABLE-FILE-SET-2\n", "utf8");
const HEADER_LENGTH_BYTES = 8;
const FOOTER_SHA256_BYTES = 32;
const V2_TRAILER_BYTES = HEADER_LENGTH_BYTES + FOOTER_SHA256_BYTES + ARCHIVE_MAGIC_V2.length;
const MAXIMUM_HEADER_BYTES = 8 * 1024 * 1024;
const MAXIMUM_FILE_COUNT = 20_000;
const MINIMUM_COMPRESSIBLE_FILE_BYTES = 512;
// 独立于归档 footer 声明值的默认解压明文硬上限（2 GiB），防止高压缩比解压炸弹打爆目标磁盘。
export const DEFAULT_MAXIMUM_PORTABLE_ARCHIVE_EXTRACTED_BYTES = 2 * 1024 * 1024 * 1024;
const EMPTY_BUFFER_SHA256 = createHash("sha256").update(Buffer.alloc(0)).digest("hex");

type ZstdCapableZlibModule = typeof zlib & {
	createZstdCompress?: (options?: { params?: Record<number, number> }) => Transform;
	createZstdDecompress?: () => Transform;
	constants: typeof zlib.constants & { ZSTD_c_compressionLevel?: number };
};

const zlibRuntime = zlib as ZstdCapableZlibModule;

export function isNativeZstdCompressionSupported(): boolean {
	return (
		typeof zlibRuntime.createZstdCompress === "function" && typeof zlibRuntime.createZstdDecompress === "function"
	);
}

export function supportedPortableArchiveCompressionEncodings(): PeerTaskPortableArchiveCompressionEncoding[] {
	return isNativeZstdCompressionSupported() ? ["zstd", "gzip", "identity"] : ["gzip", "identity"];
}

export function selectPortableArchiveCompressionEncoding(
	acceptedByPeer?: readonly PeerTaskPortableArchiveCompressionEncoding[],
): PeerTaskPortableArchiveCompressionEncoding {
	const locallySupported = new Set(supportedPortableArchiveCompressionEncodings());
	const allowed = acceptedByPeer?.length ? acceptedByPeer : [...locallySupported];
	for (const candidate of ["zstd", "gzip", "identity"] as const) {
		if (locallySupported.has(candidate) && allowed.includes(candidate)) {
			return candidate;
		}
	}
	return "identity";
}

/**
 * 跨平台零拷贝优先复制：APFS / Btrfs / XFS 上优先走 COPYFILE_FICLONE（CoW 克隆），
 * 不支持时静默回退普通 copyFile。
 */
export async function copyFilePreferringClone(sourcePath: string, destinationPath: string): Promise<void> {
	try {
		await copyFile(sourcePath, destinationPath, constants.COPYFILE_FICLONE);
	} catch {
		await copyFile(sourcePath, destinationPath);
	}
}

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

const portableFileSetArchiveEntryV2Schema = portableFileSetArchiveEntrySchema
	.extend({
		storedByteLength: z.number().int().nonnegative().safe(),
		encoding: peerTaskPortableArchiveCompressionEncodingSchema,
	})
	.strict();
type PortableFileSetArchiveEntryV2 = z.infer<typeof portableFileSetArchiveEntryV2Schema>;

const portableFileSetArchiveHeaderSchema = z
	.object({
		schemaVersion: z.literal(1),
		// 各用途自带的描述（例如原生会话身份），由调用方按自己的 schema 解析。
		metadata: z.unknown(),
		files: z.array(portableFileSetArchiveEntrySchema).max(MAXIMUM_FILE_COUNT),
	})
	.strict();
export type PortableFileSetArchiveHeader = z.infer<typeof portableFileSetArchiveHeaderSchema>;

const portableFileSetArchiveFooterV2Schema = z
	.object({
		schemaVersion: z.literal(2),
		metadata: z.unknown(),
		files: z.array(portableFileSetArchiveEntryV2Schema).max(MAXIMUM_FILE_COUNT),
	})
	.strict();

export interface PortableFileSetArchiveSourceFile {
	sourcePath: string;
	relativePath: string;
}

interface ResolvedArchiveEntryLayout {
	relativePath: string;
	byteLength: number;
	storedByteLength: number;
	sha256: string;
	executable?: boolean;
	encoding: PeerTaskPortableArchiveCompressionEncoding;
}

export interface ReadPortableFileSetArchiveHeaderResult {
	header: PortableFileSetArchiveHeader;
	dataOffset: number;
	formatVersion: 1 | 2;
	entries: ResolvedArchiveEntryLayout[];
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

function createFastCompressorStream(
	encoding: Exclude<PeerTaskPortableArchiveCompressionEncoding, "identity">,
): Transform {
	if (encoding === "zstd") {
		if (!zlibRuntime.createZstdCompress) {
			throw new Error("当前 Node 运行时不支持 zstd 压缩。");
		}
		const levelParam = zlibRuntime.constants.ZSTD_c_compressionLevel;
		return zlibRuntime.createZstdCompress(levelParam !== undefined ? { params: { [levelParam]: 3 } } : undefined);
	}
	return zlib.createGzip({ level: 1 });
}

function createDecompressorStream(
	encoding: Exclude<PeerTaskPortableArchiveCompressionEncoding, "identity">,
): Transform {
	if (encoding === "zstd") {
		if (!zlibRuntime.createZstdDecompress) {
			throw new Error("当前 Node 运行时不支持 zstd 解压，无法读取该 v2 文件集归档。");
		}
		return zlibRuntime.createZstdDecompress();
	}
	return zlib.createGunzip();
}

async function writeAllToFileHandle(handle: FileHandle, bytes: Buffer): Promise<number> {
	let offset = 0;
	while (offset < bytes.length) {
		const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset);
		if (bytesWritten <= 0) {
			throw new Error("文件集写入停滞（短写 0 字节）。");
		}
		offset += bytesWritten;
	}
	return offset;
}

function createFileHandleWritable(handle: FileHandle, onBytesWritten: (count: number) => void): Writable {
	return new Writable({
		write(chunk, _encoding, callback) {
			const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			writeAllToFileHandle(handle, bytes)
				.then((written) => {
					onBytesWritten(written);
					callback();
				})
				.catch((error: unknown) => callback(error instanceof Error ? error : new Error(String(error))));
		},
	});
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

async function writePortableFileSetArchiveV2(input: {
	outputPath: string;
	metadata: unknown;
	files: readonly PortableFileSetArchiveSourceFile[];
	compressionEncoding: PeerTaskPortableArchiveCompressionEncoding;
	maximumTotalUncompressedBytes: number;
}): Promise<{ header: PortableFileSetArchiveHeader; byteLength: number }> {
	const planned: Array<{
		sourcePath: string;
		relativePath: string;
		initialSize: number;
		executable: boolean;
	}> = [];
	const seen = new Set<string>();
	let plannedUncompressedBytes = 0;
	for (const file of input.files) {
		const relativePath = portableRelativePathSchema.parse(file.relativePath);
		if (seen.has(relativePath)) throw new Error(`文件集里出现重复路径：${relativePath}`);
		seen.add(relativePath);
		const info = await lstat(file.sourcePath);
		if (!info.isFile()) throw new Error(`文件集只收普通文件：${relativePath}`);
		plannedUncompressedBytes += info.size;
		if (plannedUncompressedBytes > input.maximumTotalUncompressedBytes) {
			throw new Error(
				`文件集未压缩总大小超出上限（${Math.ceil(plannedUncompressedBytes / 1024 / 1024)} MiB > ${Math.floor(input.maximumTotalUncompressedBytes / 1024 / 1024)} MiB）。`,
			);
		}
		planned.push({
			sourcePath: file.sourcePath,
			relativePath,
			initialSize: info.size,
			executable: (info.mode & 0o111) !== 0,
		});
	}
	if (planned.length > MAXIMUM_FILE_COUNT) throw new Error("文件集文件数量超出上限。");
	await mkdir(dirname(input.outputPath), { recursive: true, mode: 0o700 });
	const pendingPath = `${input.outputPath}.${randomUUID()}.pending-write`;
	const output = await open(pendingPath, "wx", 0o600);
	let byteLength = 0;
	let streamedTotalPlaintextBytes = 0;
	const entriesV2: PortableFileSetArchiveEntryV2[] = [];
	try {
		await writeAllToFileHandle(output, ARCHIVE_MAGIC_V2);
		byteLength += ARCHIVE_MAGIC_V2.length;
		for (const file of planned) {
			const encoding: PeerTaskPortableArchiveCompressionEncoding =
				input.compressionEncoding === "identity" ||
				file.initialSize < MINIMUM_COMPRESSIBLE_FILE_BYTES ||
				isFilePathIncompressible(file.relativePath)
					? "identity"
					: input.compressionEncoding;
			if (file.initialSize === 0) {
				entriesV2.push({
					relativePath: file.relativePath,
					byteLength: 0,
					storedByteLength: 0,
					sha256: EMPTY_BUFFER_SHA256,
					encoding: "identity",
					...(file.executable ? { executable: true } : {}),
				});
				continue;
			}
			const plaintextHash = createHash("sha256");
			let plaintextBytes = 0;
			let storedByteLength = 0;
			const hashTransform = new Transform({
				transform(chunk, _enc, callback) {
					const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
					plaintextBytes += bytes.length;
					streamedTotalPlaintextBytes += bytes.length;
					if (streamedTotalPlaintextBytes > input.maximumTotalUncompressedBytes) {
						callback(
							new Error(
								`文件集未压缩总大小超出上限（>${Math.floor(input.maximumTotalUncompressedBytes / 1024 / 1024)} MiB）。`,
							),
						);
						return;
					}
					plaintextHash.update(bytes);
					callback(null, bytes);
				},
			});
			const sink = createFileHandleWritable(output, (count) => {
				storedByteLength += count;
			});
			if (encoding === "identity") {
				await pipeline(createReadStream(file.sourcePath), hashTransform, sink);
			} else {
				await pipeline(
					createReadStream(file.sourcePath),
					hashTransform,
					createFastCompressorStream(encoding),
					sink,
				);
			}
			byteLength += storedByteLength;
			entriesV2.push({
				relativePath: file.relativePath,
				byteLength: plaintextBytes,
				storedByteLength,
				sha256: plaintextHash.digest("hex"),
				encoding,
				...(file.executable ? { executable: true } : {}),
			});
		}
		const footer = portableFileSetArchiveFooterV2Schema.parse({
			schemaVersion: 2,
			metadata: input.metadata,
			files: entriesV2,
		});
		const footerBytes = Buffer.from(JSON.stringify(footer), "utf8");
		if (footerBytes.length > MAXIMUM_HEADER_BYTES) throw new Error("文件集尾部索引过大。");
		const footerLengthBytes = Buffer.alloc(HEADER_LENGTH_BYTES);
		footerLengthBytes.writeBigUInt64BE(BigInt(footerBytes.length));
		const footerSha256Bytes = createHash("sha256").update(footerBytes).digest();
		for (const segment of [footerBytes, footerLengthBytes, footerSha256Bytes, ARCHIVE_MAGIC_V2]) {
			await writeAllToFileHandle(output, segment);
			byteLength += segment.length;
		}
		await output.sync();
	} catch (error) {
		await output.close().catch(() => undefined);
		await rm(pendingPath, { force: true });
		throw error;
	}
	await output.close();
	await rename(pendingPath, input.outputPath);
	const header: PortableFileSetArchiveHeader = {
		schemaVersion: 1,
		metadata: input.metadata,
		files: entriesV2.map(({ relativePath, byteLength: plainLength, sha256, executable }) => ({
			relativePath,
			byteLength: plainLength,
			sha256,
			...(executable ? { executable } : {}),
		})),
	};
	return { header, byteLength };
}

// 写文件集归档：
// - formatVersion=1（缺省，兼容旧端）：先整体算一遍哈希写进头部，再逐文件复制并重算，两遍不一致则拒绝产出。
// - formatVersion=2：单遍流式读取，按扩展名自动跳过已压缩文件，对其余文本/数据库做快速压缩，尾部写自校验索引。
export async function writePortableFileSetArchive(input: {
	outputPath: string;
	metadata: unknown;
	files: readonly PortableFileSetArchiveSourceFile[];
	archiveFormatVersion?: 1 | 2;
	compressionEncoding?: PeerTaskPortableArchiveCompressionEncoding;
	// 与接收端 extractPortableFileSetArchive 共用同一未压缩明文体积硬上限，避免源端打包传输后在接收端解压被拒。
	maximumTotalUncompressedBytes?: number;
}): Promise<{ header: PortableFileSetArchiveHeader; byteLength: number }> {
	const maximumTotalUncompressedBytes =
		input.maximumTotalUncompressedBytes ?? DEFAULT_MAXIMUM_PORTABLE_ARCHIVE_EXTRACTED_BYTES;
	if (input.archiveFormatVersion === 2) {
		return await writePortableFileSetArchiveV2({
			outputPath: input.outputPath,
			metadata: input.metadata,
			files: input.files,
			compressionEncoding: input.compressionEncoding ?? selectPortableArchiveCompressionEncoding(),
			maximumTotalUncompressedBytes,
		});
	}
	const entries: PortableFileSetArchiveEntry[] = [];
	const planned: Array<{ sourcePath: string; entry: PortableFileSetArchiveEntry }> = [];
	const seen = new Set<string>();
	let plannedUncompressedBytes = 0;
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
		plannedUncompressedBytes += entry.byteLength;
		if (plannedUncompressedBytes > maximumTotalUncompressedBytes) {
			throw new Error(
				`文件集未压缩总大小超出上限（${Math.ceil(plannedUncompressedBytes / 1024 / 1024)} MiB > ${Math.floor(maximumTotalUncompressedBytes / 1024 / 1024)} MiB）。`,
			);
		}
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
		for (const bytes of [ARCHIVE_MAGIC_V1, lengthBytes, headerBytes]) {
			await writeAllToFileHandle(output, bytes);
			byteLength += bytes.length;
		}
		for (const { sourcePath, entry: expected } of planned) {
			const hash = createHash("sha256");
			let copied = 0;
			for await (const chunk of createReadStream(sourcePath)) {
				const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				hash.update(bytes);
				copied += bytes.length;
				await writeAllToFileHandle(output, bytes);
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
): Promise<ReadPortableFileSetArchiveHeaderResult> {
	const handle = await open(archivePath, "r");
	try {
		const fileSize = (await handle.stat()).size;
		const magicPrefix = Buffer.alloc(ARCHIVE_MAGIC_V1.length);
		const magicRead = await handle.read(magicPrefix, 0, magicPrefix.length, 0);
		if (magicRead.bytesRead !== magicPrefix.length) {
			throw new Error("不是可识别的文件集材料。");
		}
		if (magicPrefix.equals(ARCHIVE_MAGIC_V1)) {
			const lengthBuffer = Buffer.alloc(HEADER_LENGTH_BYTES);
			const lengthRead = await handle.read(lengthBuffer, 0, lengthBuffer.length, ARCHIVE_MAGIC_V1.length);
			if (lengthRead.bytesRead !== lengthBuffer.length) throw new Error("文件集头部长度被截断。");
			const headerLength = Number(lengthBuffer.readBigUInt64BE(0));
			if (!Number.isSafeInteger(headerLength) || headerLength <= 0 || headerLength > MAXIMUM_HEADER_BYTES)
				throw new Error("文件集头部长度不合法。");
			const headerBytes = Buffer.alloc(headerLength);
			const headerRead = await handle.read(
				headerBytes,
				0,
				headerLength,
				ARCHIVE_MAGIC_V1.length + HEADER_LENGTH_BYTES,
			);
			if (headerRead.bytesRead !== headerLength) throw new Error("文件集头部被截断。");
			const header = portableFileSetArchiveHeaderSchema.parse(JSON.parse(headerBytes.toString("utf8")));
			const dataOffset = ARCHIVE_MAGIC_V1.length + HEADER_LENGTH_BYTES + headerLength;
			const expectedSize = header.files.reduce((total, file) => total + file.byteLength, dataOffset);
			if (fileSize !== expectedSize) throw new Error("文件集长度与头部声明不一致。");
			return {
				header,
				dataOffset,
				formatVersion: 1,
				entries: header.files.map((file) => ({
					...file,
					storedByteLength: file.byteLength,
					encoding: "identity" as const,
				})),
			};
		}
		if (magicPrefix.equals(ARCHIVE_MAGIC_V2)) {
			if (fileSize < ARCHIVE_MAGIC_V2.length + V2_TRAILER_BYTES) {
				throw new Error("v2 文件集归档被截断。");
			}
			const trailer = Buffer.alloc(V2_TRAILER_BYTES);
			const trailerRead = await handle.read(trailer, 0, V2_TRAILER_BYTES, fileSize - V2_TRAILER_BYTES);
			if (trailerRead.bytesRead !== V2_TRAILER_BYTES) throw new Error("v2 文件集尾部被截断。");
			const footerLength = Number(trailer.readBigUInt64BE(0));
			const expectedFooterSha256 = trailer.subarray(HEADER_LENGTH_BYTES, HEADER_LENGTH_BYTES + FOOTER_SHA256_BYTES);
			const trailerMagic = trailer.subarray(HEADER_LENGTH_BYTES + FOOTER_SHA256_BYTES);
			if (!trailerMagic.equals(ARCHIVE_MAGIC_V2)) throw new Error("v2 文件集尾魔数校验失败。");
			if (
				!Number.isSafeInteger(footerLength) ||
				footerLength <= 0 ||
				footerLength > MAXIMUM_HEADER_BYTES ||
				ARCHIVE_MAGIC_V2.length + footerLength + V2_TRAILER_BYTES > fileSize
			) {
				throw new Error("v2 文件集尾部索引长度不合法。");
			}
			const footerOffset = fileSize - V2_TRAILER_BYTES - footerLength;
			const footerBytes = Buffer.alloc(footerLength);
			const footerRead = await handle.read(footerBytes, 0, footerLength, footerOffset);
			if (footerRead.bytesRead !== footerLength) throw new Error("v2 文件集尾部索引被截断。");
			const actualFooterSha256 = createHash("sha256").update(footerBytes).digest();
			if (!actualFooterSha256.equals(expectedFooterSha256)) {
				throw new Error("v2 文件集尾部索引哈希校验失败。");
			}
			const footer = portableFileSetArchiveFooterV2Schema.parse(JSON.parse(footerBytes.toString("utf8")));
			const totalStoredBytes = footer.files.reduce((total, file) => total + file.storedByteLength, 0);
			if (ARCHIVE_MAGIC_V2.length + totalStoredBytes !== footerOffset) {
				throw new Error("v2 文件集长度与尾部索引声明不一致。");
			}
			const header: PortableFileSetArchiveHeader = {
				schemaVersion: 1,
				metadata: footer.metadata,
				files: footer.files.map(({ relativePath, byteLength, sha256, executable }) => ({
					relativePath,
					byteLength,
					sha256,
					...(executable ? { executable } : {}),
				})),
			};
			return {
				header,
				dataOffset: ARCHIVE_MAGIC_V2.length,
				formatVersion: 2,
				entries: footer.files.map((file) => ({ ...file })),
			};
		}
		throw new Error("不是可识别的文件集材料。");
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

/**
 * 基于已解析的归档头部（metadata + 各文件明文路径/字节数/sha256/可执行位）计算内容指纹。
 * 与归档格式版本（v1/v2）及压缩器实现/版本完全解耦，用于冻结后停写复核时避免跨版本压缩字节漂移误报。
 */
export async function computePortableFileSetArchiveContentFingerprint(archivePath: string): Promise<string> {
	const { header } = await readPortableFileSetArchiveHeader(archivePath);
	const canonicalFiles = [...header.files]
		.sort((left, right) => left.relativePath.localeCompare(right.relativePath))
		.map((file) => ({
			relativePath: file.relativePath,
			byteLength: file.byteLength,
			sha256: file.sha256,
			executable: Boolean(file.executable),
		}));
	return createHash("sha256")
		.update(JSON.stringify({ metadata: header.metadata, files: canonicalFiles }))
		.digest("hex");
}

// 逐文件落位。目标已有同名文件：内容相同视为重放（跳过），不同则拒绝（或按 existingFileWithDifferentContent 跳过并记下）——
// 绝不覆盖本机已有的内容。写入走 pending 文件 + rename，中断时只会留下 pending 文件，不会留下半截转录。
export async function extractPortableFileSetArchive(input: {
	archivePath: string;
	targetRootDirectoryPath: string;
	signal?: AbortSignal;
	// 只落位这些路径（缺省全部）；调用方据此把不同子树放到不同目录。
	selectRelativePath?: (relativePath: string) => boolean;
	mapRelativePath?: (relativePath: string) => string;
	// 缺省 reject：整份落位失败。skip：这个文件不落位，记进 skippedDifferentRelativePaths（例如 Claude 的 file-history 备份）。
	existingFileWithDifferentContent?: "reject" | "skip";
	// 独立于归档 footer 声明值的明文总解压体积硬上限（防解压炸弹）；缺省 2 GiB。
	maximumTotalExtractedBytes?: number;
}): Promise<{
	writtenRelativePaths: string[];
	alreadyPresentRelativePaths: string[];
	skippedDifferentRelativePaths: string[];
}> {
	input.signal?.throwIfAborted();
	const { dataOffset, entries } = await readPortableFileSetArchiveHeader(input.archivePath);
	const maxTotalExtractedBytes = input.maximumTotalExtractedBytes ?? DEFAULT_MAXIMUM_PORTABLE_ARCHIVE_EXTRACTED_BYTES;
	if (!Number.isSafeInteger(maxTotalExtractedBytes) || maxTotalExtractedBytes < 0) {
		throw new Error("文件集解压总字节上限不合法。");
	}
	let declaredSelectedBytes = 0;
	for (const file of entries) {
		if (input.selectRelativePath && !input.selectRelativePath(file.relativePath)) continue;
		declaredSelectedBytes += file.byteLength;
		if (declaredSelectedBytes > maxTotalExtractedBytes) {
			throw new Error(`文件集声明的明文总大小超出解压硬上限（${maxTotalExtractedBytes} 字节）。`);
		}
	}
	await mkdir(input.targetRootDirectoryPath, { recursive: true, mode: 0o700 });
	const rootRealPath = await realpath(input.targetRootDirectoryPath);
	const writtenRelativePaths: string[] = [];
	const alreadyPresentRelativePaths: string[] = [];
	const skippedDifferentRelativePaths: string[] = [];
	let totalExtractedPlaintextBytes = 0;
	let offset = dataOffset;
	for (const file of entries) {
		input.signal?.throwIfAborted();
		const start = offset;
		offset += file.storedByteLength;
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
		let writtenPlaintextBytes = 0;
		try {
			if (file.storedByteLength > 0) {
				const verifyTransform = new Transform({
					transform(chunk, _enc, callback) {
						const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
						writtenPlaintextBytes += bytes.length;
						totalExtractedPlaintextBytes += bytes.length;
						if (writtenPlaintextBytes > file.byteLength) {
							callback(new Error(`文件集解压后的字节数超出声明上限：${file.relativePath}`));
							return;
						}
						if (totalExtractedPlaintextBytes > maxTotalExtractedBytes) {
							callback(new Error(`文件集解压后的明文总字节数超出硬上限（${maxTotalExtractedBytes} 字节）。`));
							return;
						}
						hash.update(bytes);
						callback(null, bytes);
					},
				});
				const sink = createFileHandleWritable(output, () => undefined);
				const readStream = createReadStream(input.archivePath, {
					start,
					end: start + file.storedByteLength - 1,
				});
				if (file.encoding === "identity") {
					await pipeline(readStream, verifyTransform, sink, { signal: input.signal });
				} else {
					await pipeline(readStream, createDecompressorStream(file.encoding), verifyTransform, sink, {
						signal: input.signal,
					});
				}
			} else if (file.encoding !== "identity" || file.byteLength !== 0) {
				throw new Error(`文件集条目为空但声明长度或编码不一致：${file.relativePath}`);
			}
			await output.sync();
			input.signal?.throwIfAborted();
		} catch (error) {
			await output.close().catch(() => undefined);
			await rm(pendingPath, { force: true });
			throw error;
		}
		await output.close();
		if (
			writtenPlaintextBytes !== file.byteLength ||
			hash.digest("hex") !== file.sha256 ||
			(await stat(pendingPath)).size !== file.byteLength
		) {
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

/**
 * 零落盘完整校验可移植文件集归档（v1 / v2）：
 * 核验头/尾魔数、索引哈希、路径安全性、逐文件流式解压与明文 sha256，以及总明文 2 GiB 硬上限。
 */
export async function verifyPortableFileSetArchiveIntegrity(input: {
	archivePath: string;
	maximumTotalExtractedBytes?: number;
}): Promise<{
	formatVersion: 1 | 2;
	header: PortableFileSetArchiveHeader;
	totalUncompressedBytes: number;
	contentFingerprintSha256: string;
}> {
	const { header, dataOffset, formatVersion, entries } = await readPortableFileSetArchiveHeader(input.archivePath);
	const maxTotalExtractedBytes = input.maximumTotalExtractedBytes ?? DEFAULT_MAXIMUM_PORTABLE_ARCHIVE_EXTRACTED_BYTES;
	if (!Number.isSafeInteger(maxTotalExtractedBytes) || maxTotalExtractedBytes < 0) {
		throw new Error("文件集解压总字节上限不合法。");
	}
	let declaredTotalBytes = 0;
	for (const entry of entries) {
		declaredTotalBytes += entry.byteLength;
		if (declaredTotalBytes > maxTotalExtractedBytes) {
			throw new Error(`文件集声明的明文总大小超出硬上限（${maxTotalExtractedBytes} 字节）。`);
		}
	}
	let totalExtractedPlaintextBytes = 0;
	let offset = dataOffset;
	for (const file of entries) {
		const start = offset;
		offset += file.storedByteLength;
		const hash = createHash("sha256");
		let actualPlaintextBytes = 0;
		if (file.storedByteLength > 0) {
			const verifyTransform = new Transform({
				transform(chunk, _enc, callback) {
					const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
					actualPlaintextBytes += bytes.length;
					totalExtractedPlaintextBytes += bytes.length;
					if (actualPlaintextBytes > file.byteLength) {
						callback(new Error(`文件集解压后的字节数超出声明上限：${file.relativePath}`));
						return;
					}
					if (totalExtractedPlaintextBytes > maxTotalExtractedBytes) {
						callback(new Error(`文件集解压后的明文总字节数超出硬上限（${maxTotalExtractedBytes} 字节）。`));
						return;
					}
					hash.update(bytes);
					callback();
				},
			});
			const discardSink = new Writable({
				write(_chunk, _enc, callback) {
					callback();
				},
			});
			const readStream = createReadStream(input.archivePath, {
				start,
				end: start + file.storedByteLength - 1,
			});
			if (file.encoding === "identity") {
				await pipeline(readStream, verifyTransform, discardSink);
			} else {
				await pipeline(readStream, createDecompressorStream(file.encoding), verifyTransform, discardSink);
			}
		} else if (file.encoding !== "identity" || file.byteLength !== 0) {
			throw new Error(`文件集条目为空但声明长度或编码不一致：${file.relativePath}`);
		}
		if (actualPlaintextBytes !== file.byteLength || hash.digest("hex") !== file.sha256) {
			throw new Error(`文件集内容与头部哈希不符：${file.relativePath}`);
		}
	}
	const contentFingerprintSha256 = await computePortableFileSetArchiveContentFingerprint(input.archivePath);
	return {
		formatVersion,
		header,
		totalUncompressedBytes: totalExtractedPlaintextBytes,
		contentFingerprintSha256,
	};
}
