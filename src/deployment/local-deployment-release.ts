import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import {
	access,
	copyFile,
	cp,
	lstat,
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

import { lockedFileSystem } from "../fs/locked-file-system";
import { fingerprintLocalDeploymentDistribution } from "./local-deployment-distribution-manifest";
import { LocalRedeploymentIdentityMismatch } from "./local-redeployment-preparation";

const execute = promisify(execFile);
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const sourceCommitSchema = z.string().regex(/^[a-f0-9]{40}$/u);
const absolutePathSchema = z.string().refine(isAbsolute);
const nodeRuntimeSchema = z.strictObject({
	platform: z.string(),
	arch: z.string(),
	version: z.string(),
	abi: z.string(),
});

const releaseSealSchema = z.strictObject({
	schemaVersion: z.literal(1),
	sourceCommit: sourceCommitSchema,
	distributionSha256: sha256Schema,
	entrypointSha256: sha256Schema,
	packageSha256: sha256Schema,
	lockfileSha256: sha256Schema,
	dependencyTreeSha256: sha256Schema,
	nodeBinaryPath: absolutePathSchema,
	nodeBinarySha256: sha256Schema,
	nodeRuntime: nodeRuntimeSchema,
	probedDependencies: z.record(z.string(), z.string()),
});
type ReleaseSeal = z.infer<typeof releaseSealSchema>;

export type LocalDeploymentRelease = ReleaseSeal & {
	releaseId: string;
	releaseDirectoryPath: string;
	distributionDirectoryPath: string;
};

export const localDeploymentActiveReleaseSchema = z.strictObject({
	schemaVersion: z.literal(1),
	releaseId: sha256Schema,
	revision: z.uuid(),
	previousReleaseId: sha256Schema.nullable(),
});
const activeReleaseSchema = localDeploymentActiveReleaseSchema;
export type LocalDeploymentActiveRelease = z.infer<typeof activeReleaseSchema>;

const releaseSwitchIntentSchema = z.strictObject({
	schemaVersion: z.literal(1),
	operation: z.enum(["publish", "rollback"]),
	releaseRootDirectoryPath: absolutePathSchema,
	expected: activeReleaseSchema.nullable(),
	next: activeReleaseSchema,
});

export const LOCAL_DEPLOYMENT_ACTIVE_RELEASE_FILENAME = "active-release.json";
export const LOCAL_DEPLOYMENT_ACCEPTED_RELEASE_FILENAME = "accepted-release.json";
export const LOCAL_DEPLOYMENT_RELEASES_SUBDIRECTORY = "releases";
const sealFilename = "release-seal.json";

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

async function hashFile(path: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const data of createReadStream(path)) hash.update(data);
	return hash.digest("hex");
}

function isWithin(directory: string, path: string): boolean {
	const rel = relative(directory, path);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function readOptionalJson<T>(path: string, schema: z.ZodType<T>): Promise<T | null> {
	try {
		if (!(await lstat(path)).isFile()) throw new LocalRedeploymentIdentityMismatch(`发布记录不是普通文件：${path}`);
		return schema.parse(JSON.parse(await readFile(path, "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

async function writeDurableJson(path: string, value: unknown): Promise<void> {
	await lockedFileSystem.writeJsonFileAtomic(path, value, { lock: null, durable: true, fileMode: 0o600 });
}

async function fingerprintClosure(root: string): Promise<string> {
	if (!(await lstat(root)).isDirectory()) throw new LocalRedeploymentIdentityMismatch("发布生产依赖根不是普通目录");
	const hash = createHash("sha256");
	async function visit(directory: string): Promise<void> {
		const children = (await readdir(directory)).sort();
		for (const name of children) {
			const path = join(directory, name);
			const rel = relative(root, path);
			const entry = await lstat(path);
			if (entry.isSymbolicLink()) {
				const target = await readlink(path);
				if (isAbsolute(target) || !isWithin(root, await realpath(path)))
					throw new LocalRedeploymentIdentityMismatch(`生产依赖软链接越出发布闭包：${rel}`);
				hash.update(JSON.stringify([rel, "link", target]));
			} else if (entry.isDirectory()) {
				hash.update(JSON.stringify([rel, "directory", entry.mode & 0o777]));
				await visit(path);
			} else if (entry.isFile()) {
				hash.update(JSON.stringify([rel, "file", entry.mode & 0o777, await hashFile(path)]));
			} else {
				throw new LocalRedeploymentIdentityMismatch(`生产依赖含非普通文件：${rel}`);
			}
		}
	}
	await visit(root);
	return hash.digest("hex");
}

function materializeRelease(root: string, releaseId: string, seal: ReleaseSeal): LocalDeploymentRelease {
	const releaseDirectoryPath = join(root, LOCAL_DEPLOYMENT_RELEASES_SUBDIRECTORY, releaseId);
	return {
		...seal,
		releaseId,
		releaseDirectoryPath,
		distributionDirectoryPath: join(releaseDirectoryPath, "dist"),
	};
}

async function canonicalReleaseRoot(root: string): Promise<string> {
	const canonical = await realpath(root);
	if (canonical !== resolve(root) || !(await lstat(canonical)).isDirectory())
		throw new LocalRedeploymentIdentityMismatch("发布根必须是规范的独占目录");
	return canonical;
}

// 在最终 Node 和最终模块解析位置发起 probe。keyring 只加载 native binding，不读写系统凭据。
const productionProbe = `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const load = createRequire(path.resolve('dist/cli.js'));
const lockfile = load.resolve('../package-lock.json');
const lock = load(lockfile);
const root = fs.realpathSync('node_modules');
const versions = {};
for (const name of ['node-pty', 'better-sqlite3', '@napi-rs/keyring', 'sharp']) {
  const pkg = fs.realpathSync(path.join(root, name));
  const entrypoint = fs.realpathSync(load.resolve(name));
  assert.ok(pkg.startsWith(root + path.sep) && entrypoint.startsWith(pkg + path.sep), 'native package escaped own closure');
  const version = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')).version;
  assert.equal(version, lock.packages['node_modules/' + name]?.version, 'native package differs from lockfile');
  versions[name] = version;
}
const runtime = {platform: process.platform, arch: process.arch, version: process.version, abi: process.versions.modules};
const Sqlite = load('better-sqlite3');
const database = new Sqlite(':memory:');
try { assert.equal(database.prepare('SELECT 1 AS value').get().value, 1); } finally { database.close(); }
const keyring = load('@napi-rs/keyring');
assert.ok(Object.keys(keyring).length > 0);
const pty = load('node-pty');
const sharp = load('sharp');
async function main() {
  if (process.platform === 'darwin' || process.platform === 'linux') {
    await new Promise((resolve, reject) => {
      const child = pty.spawn(process.execPath, ['--version'], { name: 'xterm', cols: 80, rows: 24, cwd: process.cwd(), env: process.env });
      const deadline = setTimeout(() => {child.kill(); reject(new Error('node-pty spawn-helper probe timed out'));}, 5000);
      child.onExit(({exitCode}) => {
        clearTimeout(deadline);
        if (exitCode === 0) resolve();
        else reject(new Error('node-pty startup or output failed'));
      });
    });
  }
  const image = await sharp({create: {width: 1, height: 1, channels: 3, background: '#000'}}).png().toBuffer();
  assert.ok(image.length > 0);
  for (const loaded of Object.keys(load.cache)) {
    assert.ok(loaded === lockfile || fs.realpathSync(loaded).startsWith(root + path.sep), 'native closure loaded an external module');
  }
  process.stdout.write(JSON.stringify({runtime, versions}));
}
main().catch(error => { process.stderr.write(String(error)); process.exitCode = 1; });
`;

export async function probeLocalDeploymentRuntimeDependencies(
	node: string,
	directory: string,
	probeParentDirectory = directory,
) {
	const home = await mkdtemp(join(probeParentDirectory, ".probe-home-"));
	try {
		const env = {
			HOME: home,
			USERPROFILE: home,
			PATH: `${dirname(node)}${delimiter}${process.env.PATH ?? ""}`,
			KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT: join(home, "ledger"),
		};
		const { stdout } = await execute(node, ["--input-type=commonjs", "-e", productionProbe], {
			cwd: directory,
			env,
			timeout: 15_000,
		});
		const result = z
			.object({ runtime: nodeRuntimeSchema, versions: z.record(z.string(), z.string()) })
			.parse(JSON.parse(stdout));
		// 实际加载打包 CLI，捕获入口及其顶层 ESM 依赖漂移，不启动任何实例。
		await execute(node, [join(directory, "dist/cli.js"), "--help"], { cwd: directory, env, timeout: 15_000 });
		await Promise.all(
			["kanban-agent-hook-cli.js", "agent-session-pty-host.js"].map(async (entrypoint) => {
				await execute(node, ["--check", join(directory, "dist", entrypoint)], {
					cwd: directory,
					env,
					timeout: 15_000,
				});
			}),
		);
		return result;
	} finally {
		await rm(home, { recursive: true, force: true });
	}
}

export async function sealLocalDeploymentRelease(input: {
	releaseRootDirectoryPath: string;
	candidateCheckoutPath: string;
	candidateSourceCommit: string;
	candidateDistributionSha256: string;
	deploymentNodeBinaryPath: string;
	npmCliEntrypointPath: string;
}): Promise<LocalDeploymentRelease> {
	const sourceCommit = sourceCommitSchema.parse(input.candidateSourceCommit);
	const distributionSha256 = sha256Schema.parse(input.candidateDistributionSha256);
	const nodeBinaryPath = await realpath(input.deploymentNodeBinaryPath);
	if ((await realpath(join(dirname(nodeBinaryPath), "npm"))) !== (await realpath(input.npmCliEntrypointPath)))
		throw new LocalRedeploymentIdentityMismatch("发布 npm 入口与实际服务 Node 不绑定");
	await mkdir(input.releaseRootDirectoryPath, { recursive: true, mode: 0o700 });
	const root = await canonicalReleaseRoot(input.releaseRootDirectoryPath);
	const releases = join(root, LOCAL_DEPLOYMENT_RELEASES_SUBDIRECTORY);
	await mkdir(releases, { recursive: true, mode: 0o700 });
	if ((await realpath(releases)) !== releases) throw new LocalRedeploymentIdentityMismatch("发布版本目录不能指向外部");

	const staging = join(releases, `.seal-${randomUUID()}`);
	await mkdir(staging, { mode: 0o700 });
	try {
		const sourceDistribution = join(input.candidateCheckoutPath, "dist");
		if ((await realpath(sourceDistribution)) !== sourceDistribution)
			throw new LocalRedeploymentIdentityMismatch("发布候选 dist 必须位于私有检出");
		if (
			(await fingerprintLocalDeploymentDistribution(sourceDistribution)).candidateDistributionSha256 !==
			distributionSha256
		)
			throw new LocalRedeploymentIdentityMismatch("候选产物与冻结摘要不一致");
		await cp(sourceDistribution, join(staging, "dist"), { recursive: true, errorOnExist: true, force: false });
		for (const name of ["package.json", "package-lock.json"]) {
			const source = join(input.candidateCheckoutPath, name);
			if (!(await lstat(source)).isFile()) throw new LocalRedeploymentIdentityMismatch(`候选 ${name} 不是普通文件`);
			await copyFile(source, join(staging, name), constants.COPYFILE_EXCL);
		}
		const packagePath = join(staging, "package.json");
		const packageOriginal = await readFile(packagePath);
		const lockfileSha256 = await hashFile(join(staging, "package-lock.json"));
		const npmManifest = z.record(z.string(), z.unknown()).parse(JSON.parse(packageOriginal.toString("utf8")));
		// npm ci --omit=dev 仍会尝试执行根 prepare（本项目的 husky），只禁用根生命周期。
		delete npmManifest.scripts;
		await writeFile(packagePath, JSON.stringify(npmManifest));
		await execute(
			nodeBinaryPath,
			[input.npmCliEntrypointPath, "ci", "--omit=dev", "--no-audit", "--no-fund", "--global=false"],
			{
				cwd: staging,
				env: {
					...process.env,
					PATH: `${dirname(nodeBinaryPath)}${delimiter}${process.env.PATH ?? ""}`,
					NODE_OPTIONS: undefined,
					NODE_PATH: undefined,
					HUSKY: "0",
				},
				timeout: 240_000,
				maxBuffer: 4 * 1024 * 1024,
			},
		);
		await writeFile(packagePath, packageOriginal);
		if ((await hashFile(join(staging, "package-lock.json"))) !== lockfileSha256)
			throw new LocalRedeploymentIdentityMismatch("生产依赖安装改写了候选 lockfile");
		if (
			(await fingerprintLocalDeploymentDistribution(join(staging, "dist"))).candidateDistributionSha256 !==
			distributionSha256
		)
			throw new LocalRedeploymentIdentityMismatch("密封暂存的产物发生变化");
		await access(join(staging, "dist/cli.js"), constants.X_OK);
		const probe = await probeLocalDeploymentRuntimeDependencies(nodeBinaryPath, staging);
		const seal: ReleaseSeal = {
			schemaVersion: 1,
			sourceCommit,
			distributionSha256,
			entrypointSha256: await hashFile(join(staging, "dist/cli.js")),
			packageSha256: await hashFile(join(staging, "package.json")),
			lockfileSha256,
			dependencyTreeSha256: await fingerprintClosure(join(staging, "node_modules")),
			nodeBinaryPath,
			nodeBinarySha256: await hashFile(nodeBinaryPath),
			nodeRuntime: probe.runtime,
			probedDependencies: probe.versions,
		};
		const releaseId = digest(JSON.stringify(seal));
		const release = materializeRelease(root, releaseId, seal);
		await writeDurableJson(join(staging, sealFilename), seal);
		await lockedFileSystem.withLock({ path: release.releaseDirectoryPath }, async () => {
			const existing = await readOptionalJson(join(release.releaseDirectoryPath, sealFilename), releaseSealSchema);
			if (existing) {
				await verifyLocalDeploymentRelease(root, releaseId);
				return;
			}
			await rename(staging, release.releaseDirectoryPath);
			const parent = await open(releases, "r");
			try {
				await parent.sync();
			} finally {
				await parent.close();
			}
		});
		return release;
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

/** 读取启动器已经核验过的不可变发布目录。只用于展示来源，不替代发布和回滚时的完整验证。 */
export async function readLoadedReleaseCommit(entrypoint: string, entrypointSha256: string) {
	const directory = dirname(dirname(entrypoint));
	if (join(directory, "dist", "cli.js") !== entrypoint) return null;
	const seal = await readOptionalJson(join(directory, sealFilename), releaseSealSchema);
	if (!seal || digest(JSON.stringify(seal)) !== basename(directory) || seal.entrypointSha256 !== entrypointSha256)
		return null;
	return seal.sourceCommit;
}

export async function verifyLocalDeploymentRelease(
	releaseRootDirectoryPath: string,
	releaseId: string,
): Promise<LocalDeploymentRelease> {
	const id = sha256Schema.parse(releaseId);
	const root = await canonicalReleaseRoot(releaseRootDirectoryPath);
	const directory = join(root, LOCAL_DEPLOYMENT_RELEASES_SUBDIRECTORY, id);
	if ((await realpath(directory)) !== directory || !(await lstat(directory)).isDirectory())
		throw new LocalRedeploymentIdentityMismatch("发布版本不能指向外部目录");
	const seal = await readOptionalJson(join(directory, sealFilename), releaseSealSchema);
	if (!seal || digest(JSON.stringify(seal)) !== id)
		throw new LocalRedeploymentIdentityMismatch("发布版本清单与绑定摘要不一致");
	const release = materializeRelease(root, id, seal);
	for (const path of ["package.json", "package-lock.json", "dist/cli.js"]) {
		if (!(await lstat(join(directory, path))).isFile())
			throw new LocalRedeploymentIdentityMismatch(`发布版本 ${path} 不是普通文件`);
	}
	if (
		(await realpath(release.distributionDirectoryPath)) !== release.distributionDirectoryPath ||
		(await fingerprintLocalDeploymentDistribution(release.distributionDirectoryPath)).candidateDistributionSha256 !==
			seal.distributionSha256 ||
		(await hashFile(join(directory, "dist/cli.js"))) !== seal.entrypointSha256 ||
		(await hashFile(join(directory, "package.json"))) !== seal.packageSha256 ||
		(await hashFile(join(directory, "package-lock.json"))) !== seal.lockfileSha256 ||
		(await fingerprintClosure(join(directory, "node_modules"))) !== seal.dependencyTreeSha256 ||
		(await realpath(seal.nodeBinaryPath)) !== seal.nodeBinaryPath ||
		(await hashFile(seal.nodeBinaryPath)) !== seal.nodeBinarySha256
	)
		throw new LocalRedeploymentIdentityMismatch("发布版本的产物、生产依赖或 Node 发生变化");
	await access(join(directory, "dist/cli.js"), constants.X_OK);
	return release;
}

export async function readLocalDeploymentActiveRelease(
	releaseRootDirectoryPath: string,
): Promise<LocalDeploymentActiveRelease | null> {
	return readOptionalJson(
		join(await canonicalReleaseRoot(releaseRootDirectoryPath), LOCAL_DEPLOYMENT_ACTIVE_RELEASE_FILENAME),
		activeReleaseSchema,
	);
}

export async function readLocalDeploymentAcceptedRelease(
	releaseRootDirectoryPath: string,
): Promise<LocalDeploymentActiveRelease | null> {
	return readOptionalJson(
		join(await canonicalReleaseRoot(releaseRootDirectoryPath), LOCAL_DEPLOYMENT_ACCEPTED_RELEASE_FILENAME),
		activeReleaseSchema,
	);
}

/** 只有调用者已证明正在服务的代际实际加载采用该入口后，才移动稳定 CLI 的版本。 */
export async function acceptLocalDeploymentActiveRelease(input: {
	releaseRootDirectoryPath: string;
	expected: LocalDeploymentActiveRelease;
	observedEntrypointPath: string;
	observedEntrypointSha256: string;
	observedNodeBinaryPath: string;
	assertMayWrite: () => Promise<void> | void;
}): Promise<void> {
	const root = await canonicalReleaseRoot(input.releaseRootDirectoryPath);
	const pointerPath = join(root, LOCAL_DEPLOYMENT_ACTIVE_RELEASE_FILENAME);
	const acceptedPath = join(root, LOCAL_DEPLOYMENT_ACCEPTED_RELEASE_FILENAME);
	return await lockedFileSystem.withLock({ path: pointerPath }, async () => {
		const pointer = await readOptionalJson(pointerPath, activeReleaseSchema);
		if (!pointer || !samePointer(pointer, input.expected))
			throw new LocalRedeploymentIdentityMismatch("正在核验的活动版本代际已变化");
		const release = await verifyLocalDeploymentRelease(root, pointer.releaseId);
		if (
			input.observedEntrypointPath !== join(release.distributionDirectoryPath, "cli.js") ||
			input.observedEntrypointSha256 !== release.entrypointSha256 ||
			input.observedNodeBinaryPath !== release.nodeBinaryPath
		)
			throw new LocalRedeploymentIdentityMismatch("实际运行入口或 Node 与待接受的发布版本不一致");
		await input.assertMayWrite();
		if (!samePointer(await readOptionalJson(acceptedPath, activeReleaseSchema), input.expected))
			await writeDurableJson(acceptedPath, pointer);
	});
}

type ReleaseSwitchInput = {
	executionDirectory: string;
	releaseRootDirectoryPath: string;
	expected: LocalDeploymentActiveRelease | null;
	releaseId: string;
	assertMayWrite: (switching?: boolean) => Promise<void> | void;
	guardPublication?: (write: () => Promise<void>) => Promise<void>;
};

function samePointer(left: LocalDeploymentActiveRelease | null, right: LocalDeploymentActiveRelease | null): boolean {
	return (
		left?.releaseId === right?.releaseId &&
		left?.revision === right?.revision &&
		left?.previousReleaseId === right?.previousReleaseId
	);
}

async function changeActiveRelease(
	input: ReleaseSwitchInput,
	operation: "publish" | "rollback",
): Promise<LocalDeploymentActiveRelease> {
	const root = await canonicalReleaseRoot(input.releaseRootDirectoryPath);
	const releaseId = sha256Schema.parse(input.releaseId);
	const expected = input.expected === null ? null : activeReleaseSchema.parse(input.expected);
	const pointerPath = join(root, LOCAL_DEPLOYMENT_ACTIVE_RELEASE_FILENAME);
	const intentPath = join(input.executionDirectory, `release-${operation}-intent.json`);
	return await lockedFileSystem.withLock({ path: pointerPath }, async () => {
		await input.assertMayWrite();
		const current = await readOptionalJson(pointerPath, activeReleaseSchema);
		const existing = await readOptionalJson(intentPath, releaseSwitchIntentSchema);
		if (
			existing &&
			(existing.operation !== operation ||
				existing.releaseRootDirectoryPath !== root ||
				!samePointer(existing.expected, expected) ||
				existing.next.releaseId !== releaseId ||
				existing.next.previousReleaseId !== (expected?.releaseId ?? null))
		)
			throw new LocalRedeploymentIdentityMismatch("活动版本既有发布意图与本次材料不匹配");
		if (existing && samePointer(current, existing.next)) return existing.next;
		if (!samePointer(current, expected)) throw new LocalRedeploymentIdentityMismatch("活动版本代际已变化");
		if (current?.releaseId === releaseId) throw new LocalRedeploymentIdentityMismatch("目标版本已经活动");
		await verifyLocalDeploymentRelease(root, releaseId);
		if (current) await verifyLocalDeploymentRelease(root, current.releaseId);
		const intent = existing ?? {
			schemaVersion: 1 as const,
			operation,
			releaseRootDirectoryPath: root,
			expected,
			next: {
				schemaVersion: 1 as const,
				releaseId,
				revision: randomUUID(),
				previousReleaseId: current?.releaseId ?? null,
			},
		};
		if (!existing) await writeDurableJson(intentPath, intent);
		await input.assertMayWrite(true);
		const write = () => writeDurableJson(pointerPath, intent.next);
		if (input.guardPublication) await input.guardPublication(write);
		else await write();
		return intent.next;
	});
}

/** 仅核验目录选择效果。监听进程加载及健康须由部署执行器另行接受。 */
export async function switchLocalDeploymentActiveRelease(
	input: ReleaseSwitchInput,
): Promise<LocalDeploymentActiveRelease> {
	return await changeActiveRelease(input, "publish");
}

/** 同一源码或产物在另一执行被选中，不构成本执行的指针效果。 */
type ReleasePointerEffect = {
	executionDirectory: string;
	releaseRootDirectoryPath: string;
	releaseId: string;
};

async function verifyReleasePointerEffect(
	input: ReleasePointerEffect,
	operation: "publish" | "rollback",
): Promise<LocalDeploymentActiveRelease | null> {
	const root = await canonicalReleaseRoot(input.releaseRootDirectoryPath);
	const id = sha256Schema.parse(input.releaseId);
	const [intent, pointer] = await Promise.all([
		readOptionalJson(join(input.executionDirectory, `release-${operation}-intent.json`), releaseSwitchIntentSchema),
		readLocalDeploymentActiveRelease(root),
	]);
	if (!intent || !pointer) return null;
	if (intent.operation !== operation || intent.releaseRootDirectoryPath !== root || intent.next.releaseId !== id)
		throw new LocalRedeploymentIdentityMismatch("活动版本发布意图与本次执行不匹配");
	if (!samePointer(pointer, intent.next)) return null;
	await verifyLocalDeploymentRelease(root, id);
	return pointer;
}

export function verifyLocalDeploymentReleasePublished(input: ReleasePointerEffect) {
	return verifyReleasePointerEffect(input, "publish");
}

export function verifyLocalDeploymentReleaseRollbackPointer(input: ReleasePointerEffect) {
	return verifyReleasePointerEffect(input, "rollback");
}

/** 调用者须在 assertMayWrite 核验本次回退授权、当前服务代际及存储双向兼容。 */
export async function rollbackLocalDeploymentActiveRelease(
	input: ReleaseSwitchInput,
): Promise<LocalDeploymentActiveRelease> {
	if (input.expected?.previousReleaseId !== input.releaseId)
		throw new LocalRedeploymentIdentityMismatch("回退候选不是当前活动版本绑定的前驱");
	return await changeActiveRelease(input, "rollback");
}
