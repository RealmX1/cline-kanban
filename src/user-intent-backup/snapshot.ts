import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { buffer } from "node:stream/consumers";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { armor, Decrypter, Encrypter } from "age-encryption";
import { extract, pack } from "tar-stream";
import {
	isMissingFileError,
	recordsPaths,
	USER_INTENT_RECORDS_FORMAT_VERSION,
	withRecordsFileLock,
	withSnapshotLock,
} from "../user-intent-records/records-storage";

const manifest = "SHA256SUMS";
export const maxCiphertextBytes = 90 * 1024 * 1024;
const maxBytes = 128 * 1024 * 1024;
const compress = promisify(gzip);
const decompress = promisify(gunzip);
type Files = Map<string, Buffer>;

export function digest(data: Buffer | string) {
	return createHash("sha256").update(data).digest("hex");
}

function checkPath(name: string) {
	if (
		name.includes("\\") ||
		/[\0\r\n]/u.test(name) ||
		name.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")
	)
		throw new Error("路径不合法");
}

function checksums(files: Files) {
	const version = files.get("format-version.json");
	if (
		!version ||
		JSON.parse(version.toString()).formatVersion !== USER_INTENT_RECORDS_FORMAT_VERSION ||
		files.has(manifest)
	)
		throw new Error("无法识别台账");
	return [...files.keys()]
		.sort()
		.map((name) => digest(files.get(name) as Buffer) + "  " + name + "\n")
		.join("");
}

// 锁内只复制原始字节。按既有的依据 → 决定 → 底层写入顺序，避免取到一半的决定或一半的追加。
async function readTree(root: string) {
	const files: Files = new Map();
	let size = 0;
	async function visit(dir: string) {
		for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
			const path = join(dir, entry.name);
			checkPath(path);
			if (entry.isDirectory()) {
				await visit(path);
				continue;
			}
			if (!entry.isFile()) throw new Error("台账中有非普通文件");
			if (
				!path.startsWith("gate/task-markers/") &&
				/(?:\.lock(?:\.takeover)?(?:\.displaced-[a-f0-9]+)?|\.\d+\.\d+\.[a-f0-9]{16}\.tmp)$/u.test(path)
			)
				continue;
			const file = join(root, path);
			const info = await lstat(file);
			size += info.size + 1024;
			if (!info.isFile() || info.nlink !== 1 || size > maxBytes - 1024 * 1024)
				throw new Error("快照超限或文件不安全");
			files.set(path, await readFile(file));
		}
	}
	await visit("");
	return files;
}

export async function capture(root: string) {
	if (!(await lstat(root)).isDirectory()) throw new Error("目录无效");
	const files = await withRecordsFileLock(recordsPaths.taskDecisionDependencies(root), () =>
		withRecordsFileLock(recordsPaths.decisionChanges(root), () => withSnapshotLock(root, () => readTree(root))),
	);
	const sums = checksums(files);
	// 无法靠转录重建的决定、依据、通知和待办必须及时保留。
	const decisions = digest(
		sums
			.split("\n")
			.filter((line) =>
				/ {2}(?:decision-changes|task-decision-dependencies|revision-notifications|pending-items|browser-submissions)\.jsonl$/u.test(
					line,
				),
			)
			.join("\n"),
	);
	return { files, sums, fingerprint: digest(sums), decisions };
}

export async function seal(recipient: string, data: Uint8Array) {
	const writer = new Encrypter();
	writer.addRecipient(recipient);
	return armor.encode(await writer.encrypt(data));
}

export async function unseal(identity: string, data: string) {
	const reader = new Decrypter();
	reader.addIdentity(identity);
	return reader.decrypt(armor.decode(data));
}

export async function encryptSnapshot(snapshot: Awaited<ReturnType<typeof capture>>, recipient: string) {
	const stream = pack();
	const result = buffer(stream);
	for (const [name, bytes] of snapshot.files) stream.entry({ name: "records/" + name, mode: 0o600 }, bytes);
	stream.entry({ name: manifest, mode: 0o600 }, Buffer.from(snapshot.sums));
	stream.finalize();
	const tar = await result;
	if (tar.length > maxBytes) throw new Error("快照过大");
	const encrypted = await seal(recipient, await compress(tar));
	if (encrypted.length > maxCiphertextBytes) throw new Error("密文过大");
	return encrypted;
}

async function verifiedFiles(data: Uint8Array) {
	const tar = await decompress(data, { maxOutputLength: maxBytes });
	const files: Files = new Map();
	const stream = extract();
	stream.end(tar);
	for await (const entry of stream) {
		const { name, type } = entry.header;
		if (type !== "file" || (name !== manifest && !name.startsWith("records/"))) throw new Error("归档格式不符");
		const path = name === manifest ? name : name.slice("records/".length);
		checkPath(path);
		if (files.has(path) || (path === manifest && name !== manifest)) throw new Error("归档重名");
		files.set(path, await buffer(entry));
	}
	const sums = files.get(manifest)?.toString();
	files.delete(manifest);
	if (checksums(files) !== sums) throw new Error("清单不符");
	return files;
}

export async function requireAbsent(target: string) {
	try {
		await lstat(target);
	} catch (error) {
		if (isMissingFileError(error)) return;
		throw error;
	}
	throw new Error("恢复目标已存在");
}

// 只在完整解密并核验归档后创建临时目录，再读回逐项比对。失败时永不发布部分台账。
export async function restoreSnapshot(ciphertext: string, identity: string, target: string) {
	const files = await verifiedFiles(await unseal(identity, ciphertext));
	await requireAbsent(target);
	await mkdir(dirname(target), { recursive: true, mode: 0o700 });
	const temp = await mkdtemp(join(dirname(target), ".restore-"));
	try {
		for (const [name, bytes] of files) {
			const path = join(temp, name);
			await mkdir(dirname(path), { recursive: true, mode: 0o700 });
			await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
		}
		if (checksums(await readTree(temp)) !== checksums(files)) throw new Error("写入校验失败");
		await requireAbsent(target);
		await rename(temp, target);
	} finally {
		await rm(temp, { force: true, recursive: true });
	}
}
