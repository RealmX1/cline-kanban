import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { lockedFileSystem } from "../fs/locked-file-system";

import { LocalRedeploymentIdentityMismatch } from "./local-redeployment-preparation";

const launcherName = "kanban-release-launcher.mjs";
const cliLauncherName = "kanban-release-cli";
const bindingName = "kanban-release-launcher-binding.json";
const execute = promisify(execFile);

export interface LocalDeploymentReleaseLauncherBinding {
	releaseRootDirectoryPath: string;
	launcherDirectoryPath: string;
	deploymentNodeBinaryPath: string;
	cliInstallationPath?: string;
	legacyEntrypointPath?: string;
}

export interface LocalDeploymentReleaseLauncherReceipt {
	launcherPath: string;
	sha256: string;
	cliLauncherPath: string;
	cliLauncherSha256: string;
	cliInstallationPath: string;
	deploymentNodeBinaryPath: string;
	serviceCommandPrefix: readonly string[];
	cliCommandPrefix: readonly string[];
}

const pathSchema = z.string().refine(isAbsolute);
const launcherBindingSchema = z.strictObject({
	schemaVersion: z.literal(1),
	releaseRootDirectoryPath: pathSchema,
	deploymentNodeBinaryPath: pathSchema,
	cliInstallationPath: pathSchema,
	legacyEntrypoint: z.strictObject({ path: pathSchema, sha256: z.string().regex(/^[a-f0-9]{64}$/u) }).optional(),
});
type FrozenLauncherBinding = z.infer<typeof launcherBindingSchema>;

function renderLauncher(binding: FrozenLauncherBinding): string {
	const launcherBinding = JSON.stringify(binding);
	return `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, lstat, realpath } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const binding = ${launcherBinding};
const identifier = /^[a-f0-9]{64}$/u;
const role = process.argv[2];
if (role !== 'serve' && role !== 'cli') throw new Error('Invalid release launcher invocation');

async function sha256(path) {
  const hash = createHash('sha256');
  for await (const data of createReadStream(path)) hash.update(data);
  return hash.digest('hex');
}

async function readPointer(name) {
  const path = join(binding.releaseRootDirectoryPath, name);
  try {
    if (!(await lstat(path)).isFile()) throw new Error('Release pointer must be a regular file');
    const result = JSON.parse(await readFile(path, 'utf8'));
    if (result.schemaVersion !== 1 || !identifier.test(result.releaseId) ||
        (result.previousReleaseId !== null && !identifier.test(result.previousReleaseId))) {
      throw new Error('Malformed release pointer');
    }
    return result;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function readSealedRelease(releaseId) {
  if (!identifier.test(releaseId)) throw new Error('Invalid release identifier');
  const directory = join(binding.releaseRootDirectoryPath, 'releases', releaseId);
  if ((await realpath(directory)) !== directory) throw new Error('Release directory escaped its root');
  const path = join(directory, 'release-seal.json');
  if (!(await lstat(path)).isFile()) throw new Error('Release seal must be a regular file');
  const seal = JSON.parse(await readFile(path, 'utf8'));
  if (seal.schemaVersion !== 1 || createHash('sha256').update(JSON.stringify(seal)).digest('hex') !== releaseId) {
    throw new Error('Release identity differs from the launcher binding');
  }
  return { directory, seal };
}

async function locateRelease(releaseId) {
  const { directory, seal } = await readSealedRelease(releaseId);
  if (seal.nodeBinaryPath !== binding.deploymentNodeBinaryPath) throw new Error('Release Node differs from the launcher binding');
  const entrypoint = join(directory, 'dist', 'cli.js');
  if ((await realpath(entrypoint)) !== entrypoint || !(await lstat(entrypoint)).isFile() ||
       (await sha256(entrypoint)) !== seal.entrypointSha256) throw new Error('Invalid release entrypoint');
  if (role === 'serve' && (await sha256(binding.deploymentNodeBinaryPath)) !== seal.nodeBinarySha256) throw new Error('Node executable changed after sealing');
  return { entrypoint, directory };
}

async function resolveEntrypoint() {
  const pointer = await readPointer(role === 'serve' ? 'active-release.json' : 'accepted-release.json');
  if (pointer) {
    const release = await locateRelease(pointer.releaseId);
    let previousWebRoot;
    if (role === 'serve' && pointer.previousReleaseId) {
      try {
        const previous = await readSealedRelease(pointer.previousReleaseId);
        const webRoot = join(previous.directory, 'dist', 'web-ui');
        if ((await realpath(webRoot)) !== webRoot || !(await lstat(webRoot)).isDirectory()) throw new Error('invalid previous Web root');
        previousWebRoot = webRoot;
      } catch (error) {
        process.stderr.write('[kanban] Previous release Web assets unavailable: ' + error.message + '\\n');
      }
    }
    return { ...release, previousWebRoot };
  }
  const otherPointer = await readPointer(role === 'serve' ? 'accepted-release.json' : 'active-release.json');
  if (otherPointer && (role === 'serve' || otherPointer.previousReleaseId !== null)) throw new Error('Versioned launcher pointer missing');
  const legacy = binding.legacyEntrypoint;
  if (legacy && (await realpath(legacy.path)) === legacy.path && (await sha256(legacy.path)) === legacy.sha256) {
    return { entrypoint: legacy.path };
  }
  throw new Error('No proven release or bound legacy entrypoint');
}

let receivedSignal;
let child;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => { receivedSignal = signal; child?.kill(signal); });
}
do {
  const { entrypoint, previousWebRoot } = await resolveEntrypoint();
  if (receivedSignal) break;
  const env = {
    ...process.env,
    NODE_PATH: undefined,
    NODE_OPTIONS: undefined,
    PATH: dirname(binding.deploymentNodeBinaryPath) + delimiter + (process.env.PATH ?? ''),
    KANBAN_PREVIOUS_RELEASE_WEB_ROOT: previousWebRoot,
    KANBAN_RUNTIME_RELEASE_LAUNCHER_PATH: role === 'serve' ? fileURLToPath(import.meta.url) : undefined,
  };
  if (role === 'serve') {
    delete env.TMUX;
    delete env.TMUX_PANE;
    delete env.KANBAN_OWNED_COMMAND_EXECUTION_NONCE;
  }
  const outcome = await new Promise((resolve, reject) => {
    child = spawn(binding.deploymentNodeBinaryPath, [entrypoint, ...process.argv.slice(3)], { env, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  child = undefined;
  if (role !== 'serve' || outcome.code !== 75) {
    process.exitCode = outcome.code ?? 1;
    break;
  }
  if (!receivedSignal) await sleep(1000);
} while (!receivedSignal);
if (receivedSignal) {
  process.removeAllListeners(receivedSignal);
  process.kill(process.pid, receivedSignal);
}
`;
}

async function readFrozenLauncherBinding(path: string): Promise<FrozenLauncherBinding | null> {
	try {
		if (!(await lstat(path)).isFile()) throw new LocalRedeploymentIdentityMismatch("启动入口绑定必须是普通文件");
		return launcherBindingSchema.parse(JSON.parse(await readFile(path, "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

async function resolveLauncherMaterial(binding: LocalDeploymentReleaseLauncherBinding, prepare: boolean) {
	for (const path of [binding.releaseRootDirectoryPath, binding.launcherDirectoryPath]) {
		if (!isAbsolute(path) || path !== resolve(path) || (await realpath(path)) !== path)
			throw new LocalRedeploymentIdentityMismatch("稳定启动入口必须绑定规范目录");
	}
	if (
		!isAbsolute(binding.deploymentNodeBinaryPath) ||
		resolve(binding.deploymentNodeBinaryPath) !== binding.deploymentNodeBinaryPath
	)
		throw new LocalRedeploymentIdentityMismatch("服务 Node 槽位必须是规范绝对路径");
	const nodeBinaryPath = await realpath(binding.deploymentNodeBinaryPath);
	const cliInstallationPath = binding.cliInstallationPath ?? join(dirname(binding.deploymentNodeBinaryPath), "kanban");
	if (!isAbsolute(cliInstallationPath) || resolve(cliInstallationPath) !== cliInstallationPath)
		throw new LocalRedeploymentIdentityMismatch("全局 CLI 槽位必须是规范绝对路径");
	const bindingPath = join(binding.launcherDirectoryPath, bindingName);
	let frozen = await readFrozenLauncherBinding(bindingPath);
	if (!frozen && prepare) {
		frozen = await lockedFileSystem.withLock({ path: bindingPath }, async () => {
			const existing = await readFrozenLauncherBinding(bindingPath);
			if (existing) return existing;
			const legacyEntrypointPath = binding.legacyEntrypointPath;
			if (
				legacyEntrypointPath &&
				(!isAbsolute(legacyEntrypointPath) ||
					(await realpath(legacyEntrypointPath)) !== legacyEntrypointPath ||
					!(await lstat(legacyEntrypointPath)).isFile())
			)
				throw new LocalRedeploymentIdentityMismatch("首次启用的旧入口必须绑定规范源文件");
			const material = launcherBindingSchema.parse({
				schemaVersion: 1,
				releaseRootDirectoryPath: binding.releaseRootDirectoryPath,
				deploymentNodeBinaryPath: nodeBinaryPath,
				cliInstallationPath,
				...(legacyEntrypointPath
					? {
							legacyEntrypoint: {
								path: legacyEntrypointPath,
								sha256: createHash("sha256")
									.update(await readFile(legacyEntrypointPath))
									.digest("hex"),
							},
						}
					: {}),
			});
			await lockedFileSystem.writeJsonFileAtomic(bindingPath, material, {
				lock: null,
				durable: true,
				fileMode: 0o600,
			});
			return material;
		});
	}
	if (
		!frozen ||
		frozen.releaseRootDirectoryPath !== binding.releaseRootDirectoryPath ||
		frozen.deploymentNodeBinaryPath !== nodeBinaryPath ||
		frozen.cliInstallationPath !== cliInstallationPath ||
		(prepare && binding.legacyEntrypointPath && frozen.legacyEntrypoint?.path !== binding.legacyEntrypointPath)
	)
		throw new LocalRedeploymentIdentityMismatch("稳定启动入口已冻结为其他目标、Node 或 CLI 槽位");

	const launcherPath = join(binding.launcherDirectoryPath, launcherName);
	const source = renderLauncher(frozen);
	const shellLiteral = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
	const cliSource = `#!/bin/sh\nexec ${shellLiteral(nodeBinaryPath)} ${shellLiteral(launcherPath)} cli "$@"\n`;
	const receipt: LocalDeploymentReleaseLauncherReceipt = {
		launcherPath,
		sha256: createHash("sha256").update(source).digest("hex"),
		cliLauncherPath: join(binding.launcherDirectoryPath, cliLauncherName),
		cliLauncherSha256: createHash("sha256").update(cliSource).digest("hex"),
		cliInstallationPath,
		deploymentNodeBinaryPath: nodeBinaryPath,
		serviceCommandPrefix: [binding.deploymentNodeBinaryPath, launcherPath, "serve"],
		cliCommandPrefix: [nodeBinaryPath, launcherPath, "cli"],
	};
	return { source, cliSource, receipt };
}

async function verifyLauncherFile(path: string, source: string): Promise<void> {
	const status = await lstat(path);
	if (!status.isFile() || (status.mode & 0o100) === 0 || (await readFile(path, "utf8")) !== source)
		throw new LocalRedeploymentIdentityMismatch("稳定启动入口原件与绑定材料不一致");
}

/** 只生成显式新入口。对既有 runner、全局 CLI、dist 或当前服务不产生修改。 */
export async function prepareLocalDeploymentStableReleaseLauncher(
	binding: LocalDeploymentReleaseLauncherBinding,
): Promise<LocalDeploymentReleaseLauncherReceipt> {
	if (!isAbsolute(binding.launcherDirectoryPath))
		throw new LocalRedeploymentIdentityMismatch("启动目录必须是绝对路径");
	const parent = dirname(binding.launcherDirectoryPath);
	if ((await realpath(parent)) !== parent) throw new LocalRedeploymentIdentityMismatch("启动目录父路径不规范");
	await mkdir(binding.launcherDirectoryPath, { recursive: true, mode: 0o700 });
	const { source, cliSource, receipt } = await resolveLauncherMaterial(binding, true);
	for (const [file, contents] of [
		[receipt.launcherPath, source],
		[receipt.cliLauncherPath, cliSource],
	] as const) {
		try {
			await writeFile(file, contents, { flag: "wx", mode: 0o700, flush: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			await verifyLauncherFile(file, contents);
		}
	}
	return receipt;
}

export async function verifyLocalDeploymentStableReleaseLauncher(
	binding: LocalDeploymentReleaseLauncherBinding,
): Promise<LocalDeploymentReleaseLauncherReceipt> {
	const { source, cliSource, receipt } = await resolveLauncherMaterial(binding, false);
	await verifyLauncherFile(receipt.launcherPath, source);
	await verifyLauncherFile(receipt.cliLauncherPath, cliSource);
	return receipt;
}

/** 检查安装过的显式桥接。既有不匹配入口由另一次经过授权的迁移处理。 */
export async function verifyLocalDeploymentInstalledReleaseLaunchers(
	binding: LocalDeploymentReleaseLauncherBinding,
	serviceCommand: readonly string[],
): Promise<LocalDeploymentReleaseLauncherReceipt> {
	const receipt = await verifyLocalDeploymentStableReleaseLauncher(binding);
	if (!receipt.serviceCommandPrefix.every((argument, index) => serviceCommand[index] === argument))
		throw new LocalRedeploymentIdentityMismatch("冻结服务命令未使用已核实的稳定 launcher");
	const installed = receipt.cliInstallationPath;
	if ((await realpath(installed)) !== receipt.cliLauncherPath)
		throw new LocalRedeploymentIdentityMismatch("全局 CLI 未安装已核实的稳定入口");
	const home = await mkdtemp(join(tmpdir(), "kanban-release-cli-"));
	try {
		const result = await execute(installed, ["--version"], {
			env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH },
			timeout: 10_000,
		});
		if (!/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(result.stdout.trim()))
			throw new LocalRedeploymentIdentityMismatch("稳定 CLI 未返回已部署版本号");
	} finally {
		await rm(home, { recursive: true, force: true });
	}
	return receipt;
}
