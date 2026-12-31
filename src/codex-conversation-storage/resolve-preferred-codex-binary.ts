import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { buildWindowsCmdArgsArray, resolveWindowsComSpec, shouldUseWindowsCmdLaunch } from "../core/windows-cmd-launch";
import {
	isManagedCodexConversationStorageHome,
	resolveCanonicalUserCodexHomeForManagedStorage,
	resolveUserCodexHomeDirectoryPath,
} from "./codex-conversation-storage-home";

const execFileAsync = promisify(execFile);
const CODEX_VERSION_PROBE_TIMEOUT_MS = 3_000;
const CODEX_VERSION_PROBE_MAX_BUFFER_BYTES = 64 * 1024;
const CODEX_VERSION_PROBE_CACHE_TTL_MS = 60_000;
const MAX_CACHED_VERSION_PROBES = 128;

export interface ParsedSemVer {
	readonly major: number;
	readonly minor: number;
	readonly patch: number;
	readonly prerelease: readonly (number | string)[];
}

const STRICT_SEMVER_PATTERN =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/u;

const CLI_VERSION_STDOUT_SEMVER_PATTERN =
	/(?:^|\s)v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?)(?=$|\s)/u;

const NUMERIC_IDENTIFIER_PATTERN = /^(?:0|[1-9]\d*)$/u;

interface CachedCliVersionProbe {
	readonly expiresAtEpochMs: number;
	readonly probe: Promise<ParsedSemVer | null>;
}

const cliVersionCacheByExecutableIdentity = new Map<string, CachedCliVersionProbe>();

export function parseSemVer(rawVersion: string): ParsedSemVer | null {
	const match = STRICT_SEMVER_PATTERN.exec(rawVersion.trim());
	if (!match) return null;
	const [, majorRaw, minorRaw, patchRaw, prereleaseRaw] = match;
	if (majorRaw === undefined || minorRaw === undefined || patchRaw === undefined) return null;
	const major = Number.parseInt(majorRaw, 10);
	const minor = Number.parseInt(minorRaw, 10);
	const patch = Number.parseInt(patchRaw, 10);
	const prerelease = prereleaseRaw
		? prereleaseRaw
				.split(".")
				.map((identifier) =>
					NUMERIC_IDENTIFIER_PATTERN.test(identifier) ? Number.parseInt(identifier, 10) : identifier,
				)
		: [];
	return { major, minor, patch, prerelease };
}

export function compareSemVer(left: ParsedSemVer, right: ParsedSemVer): number {
	if (left.major !== right.major) return left.major < right.major ? -1 : 1;
	if (left.minor !== right.minor) return left.minor < right.minor ? -1 : 1;
	if (left.patch !== right.patch) return left.patch < right.patch ? -1 : 1;
	const leftHasPrerelease = left.prerelease.length > 0;
	const rightHasPrerelease = right.prerelease.length > 0;
	if (!leftHasPrerelease && !rightHasPrerelease) return 0;
	if (!leftHasPrerelease) return 1;
	if (!rightHasPrerelease) return -1;
	const sharedLength = Math.min(left.prerelease.length, right.prerelease.length);
	for (let index = 0; index < sharedLength; index += 1) {
		const leftIdentifier = left.prerelease[index];
		const rightIdentifier = right.prerelease[index];
		if (leftIdentifier === undefined || rightIdentifier === undefined || leftIdentifier === rightIdentifier) continue;
		const leftIsNumeric = typeof leftIdentifier === "number";
		const rightIsNumeric = typeof rightIdentifier === "number";
		if (leftIsNumeric && rightIsNumeric) return leftIdentifier < rightIdentifier ? -1 : 1;
		if (leftIsNumeric !== rightIsNumeric) return leftIsNumeric ? -1 : 1;
		return leftIdentifier < rightIdentifier ? -1 : 1;
	}
	if (left.prerelease.length !== right.prerelease.length) {
		return left.prerelease.length < right.prerelease.length ? -1 : 1;
	}
	return 0;
}

export function isDefaultCodexBinaryRequest(binary: string, platform: NodeJS.Platform = process.platform): boolean {
	if (platform === "win32") {
		const normalized = binary.toLowerCase();
		return normalized === "codex" || normalized === "codex.exe";
	}
	return binary === "codex";
}

function getCaseInsensitiveEnvValue(environment: NodeJS.ProcessEnv, key: string): string | undefined {
	const direct = environment[key];
	if (typeof direct === "string") return direct;
	const target = key.toLowerCase();
	for (const [entryKey, entryValue] of Object.entries(environment)) {
		if (entryKey.toLowerCase() === target && typeof entryValue === "string") {
			return entryValue;
		}
	}
	return undefined;
}

function isPathStrictlyInsideDirectory(
	directoryPath: string,
	candidatePath: string,
	platform: NodeJS.Platform,
): boolean {
	const relativePath =
		platform === "win32"
			? relative(directoryPath.toLowerCase(), candidatePath.toLowerCase())
			: relative(directoryPath, candidatePath);
	if (!relativePath || relativePath === "." || relativePath === ".." || isAbsolute(relativePath)) {
		return false;
	}
	const firstSegment = relativePath.split(/[\\/]/u)[0];
	return firstSegment !== "..";
}

interface VerifiedExecutableFile {
	readonly invocationPath: string;
	readonly realpath: string;
	readonly dev: number;
	readonly ino: number;
	readonly size: number;
	readonly mtimeMs: number;
}

async function verifyExecutableFile(
	candidatePath: string,
	platform: NodeJS.Platform,
	pinInvocationPathToRealpath: boolean,
): Promise<VerifiedExecutableFile | null> {
	try {
		const physicalPath = await realpath(candidatePath);
		const metadata = await stat(physicalPath);
		if (!metadata.isFile()) return null;
		await access(physicalPath, platform === "win32" ? constants.F_OK : constants.X_OK);
		return {
			invocationPath: pinInvocationPathToRealpath ? physicalPath : candidatePath,
			realpath: physicalPath,
			dev: metadata.dev,
			ino: metadata.ino,
			size: metadata.size,
			mtimeMs: metadata.mtimeMs,
		};
	} catch {
		return null;
	}
}

async function resolveCanonicalUserCodexHome(environment: NodeJS.ProcessEnv, cwd: string): Promise<string> {
	const configuredHome = resolveUserCodexHomeDirectoryPath(environment, cwd);
	if (!isManagedCodexConversationStorageHome(configuredHome)) {
		return configuredHome;
	}
	try {
		return await resolveCanonicalUserCodexHomeForManagedStorage(configuredHome);
	} catch {
		return resolveUserCodexHomeDirectoryPath({ ...environment, CODEX_HOME: undefined }, cwd);
	}
}

async function readCodexPackageMetadataVersion(physicalBinaryPath: string): Promise<ParsedSemVer | null> {
	if (basename(dirname(physicalBinaryPath)).toLowerCase() !== "bin") return null;
	const packageMetadataPath = join(dirname(dirname(physicalBinaryPath)), "codex-package.json");
	try {
		const parsed = JSON.parse(await readFile(packageMetadataPath, "utf8")) as { version?: unknown };
		return typeof parsed.version === "string" ? parseSemVer(parsed.version) : null;
	} catch {
		return null;
	}
}

function extractSemVerFromCliVersionStdout(stdout: string): ParsedSemVer | null {
	const firstNonEmptyLine = stdout
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	if (!firstNonEmptyLine) return null;
	const match = CLI_VERSION_STDOUT_SEMVER_PATTERN.exec(firstNonEmptyLine);
	return match?.[1] ? parseSemVer(match[1]) : null;
}

async function resolveExistingWorkingDirectoryForProbe(cwd: string): Promise<string | undefined> {
	try {
		const physicalCwd = await realpath(cwd);
		return (await stat(physicalCwd)).isDirectory() ? physicalCwd : undefined;
	} catch {
		return undefined;
	}
}

async function readCodexBinaryVersionViaCli(
	executable: VerifiedExecutableFile,
	environment: NodeJS.ProcessEnv,
	cwd: string,
	platform: NodeJS.Platform,
): Promise<ParsedSemVer | null> {
	const effectiveCwd = await resolveExistingWorkingDirectoryForProbe(cwd);
	const cachePathValue =
		platform === "win32" ? (getCaseInsensitiveEnvValue(environment, "PATH") ?? null) : (environment.PATH ?? null);
	const cacheHomeValue = environment.HOME ?? null;
	const cacheKey = JSON.stringify([
		executable.invocationPath,
		executable.realpath,
		executable.dev,
		executable.ino,
		executable.size,
		executable.mtimeMs,
		effectiveCwd ?? null,
		cachePathValue,
		cacheHomeValue,
	]);
	const nowEpochMs = Date.now();
	const cached = cliVersionCacheByExecutableIdentity.get(cacheKey);
	if (cached && cached.expiresAtEpochMs > nowEpochMs) {
		return cached.probe;
	}
	if (cached) {
		cliVersionCacheByExecutableIdentity.delete(cacheKey);
	}
	if (cliVersionCacheByExecutableIdentity.size >= MAX_CACHED_VERSION_PROBES) {
		const oldestKey = cliVersionCacheByExecutableIdentity.keys().next().value;
		if (oldestKey !== undefined) cliVersionCacheByExecutableIdentity.delete(oldestKey);
	}
	const useWindowsCmdLaunch = shouldUseWindowsCmdLaunch(executable.invocationPath, platform, environment);
	const probeCommand = useWindowsCmdLaunch ? resolveWindowsComSpec(environment) : executable.invocationPath;
	const probeArguments = useWindowsCmdLaunch
		? buildWindowsCmdArgsArray(executable.invocationPath, ["--version"])
		: ["--version"];
	const probe = execFileAsync(probeCommand, probeArguments, {
		...(effectiveCwd ? { cwd: effectiveCwd } : {}),
		env: environment,
		timeout: CODEX_VERSION_PROBE_TIMEOUT_MS,
		maxBuffer: CODEX_VERSION_PROBE_MAX_BUFFER_BYTES,
		windowsHide: true,
		...(useWindowsCmdLaunch ? { windowsVerbatimArguments: true } : {}),
	})
		.then(({ stdout }) => extractSemVerFromCliVersionStdout(stdout))
		.catch(() => null);
	const entry: CachedCliVersionProbe = {
		expiresAtEpochMs: nowEpochMs + CODEX_VERSION_PROBE_CACHE_TTL_MS,
		probe,
	};
	cliVersionCacheByExecutableIdentity.set(cacheKey, entry);
	void probe.then((version) => {
		if (!version && cliVersionCacheByExecutableIdentity.get(cacheKey) === entry) {
			cliVersionCacheByExecutableIdentity.delete(cacheKey);
		}
	});
	return probe;
}

async function resolveCodexBinaryVersion(
	executable: VerifiedExecutableFile,
	environment: NodeJS.ProcessEnv,
	cwd: string,
	platform: NodeJS.Platform,
): Promise<ParsedSemVer | null> {
	const packageVersion = await readCodexPackageMetadataVersion(executable.realpath);
	if (packageVersion) return packageVersion;
	return readCodexBinaryVersionViaCli(executable, environment, cwd, platform);
}

function listPathExecutableCandidateNames(
	requestedBinary: string,
	environment: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
): string[] {
	if (platform !== "win32") return [requestedBinary];
	const candidates = new Set<string>();
	if (extname(requestedBinary)) {
		candidates.add(requestedBinary.toLowerCase());
		candidates.add(requestedBinary);
		return [...candidates];
	}
	const pathExtRaw = getCaseInsensitiveEnvValue(environment, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD";
	const extensions = pathExtRaw
		.split(";")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0)
		.map((extension) => (extension.startsWith(".") ? extension : `.${extension}`));
	const effectiveExtensions = extensions.length > 0 ? extensions : [".COM", ".EXE", ".BAT", ".CMD"];
	for (const extension of effectiveExtensions) {
		candidates.add(`${requestedBinary}${extension.toLowerCase()}`);
		candidates.add(`${requestedBinary}${extension}`);
	}
	return [...candidates];
}

async function resolveExecutableFromPath(
	requestedBinary: string,
	environment: NodeJS.ProcessEnv,
	cwd: string,
	platform: NodeJS.Platform,
): Promise<VerifiedExecutableFile | null> {
	const pathValue =
		platform === "win32" ? (getCaseInsensitiveEnvValue(environment, "PATH") ?? "") : (environment.PATH ?? "");
	if (pathValue.length === 0) return null;
	const pathSeparator = platform === "win32" ? ";" : ":";
	const directories = pathValue
		.split(pathSeparator)
		.map((entry) => (platform === "win32" ? entry.trim().replace(/^"(.*)"$/u, "$1") : entry))
		.filter((entry) => platform !== "win32" || entry.length > 0);
	const candidateNames = listPathExecutableCandidateNames(requestedBinary, environment, platform);
	for (const directory of directories) {
		for (const candidateName of candidateNames) {
			const verified = await verifyExecutableFile(resolve(cwd, directory, candidateName), platform, false);
			if (verified) return verified;
		}
	}
	return null;
}

export async function resolveCodexLaunchExecutable(binary: string, environment: NodeJS.ProcessEnv, cwd: string) {
	return !binary.includes("/") && !binary.includes("\\")
		? await resolveExecutableFromPath(binary, environment, cwd, process.platform)
		: await verifyExecutableFile(resolve(cwd, binary), process.platform, false);
}

// 固定到实际启动的二进制。恢复旧会话时，历史 session_meta 不能证明当前版本。
/** 锁定受管原生对话启动时实际验证的可执行文件，防止在项目目录再次查 PATH。 */
export async function resolveNativeChatBinary(environment: NodeJS.ProcessEnv, cwd: string) {
	const binary = await resolvePreferredCodexBinary({ environment, cwd });
	const executable = binary.includes("/")
		? await verifyExecutableFile(binary, process.platform, false)
		: await resolveExecutableFromPath(binary, environment, cwd, process.platform);
	if (!executable) throw new Error("找不到本机 Codex CLI。");
	const version = await resolveCodexBinaryVersion(executable, environment, cwd, process.platform);
	if (!version || version.prerelease.length || (version.major === 0 && version.minor < 172))
		throw new Error("对话需要已验证的 Codex CLI 0.172 或更高正式版本。");
	return executable.realpath;
}

export async function readCodexLaunchVersion(
	binary: string,
	environment: NodeJS.ProcessEnv,
	cwd: string,
): Promise<string | undefined> {
	const executable = await resolveCodexLaunchExecutable(binary, environment, cwd);
	if (!executable) return undefined;
	const version = await resolveCodexBinaryVersion(executable, environment, cwd, process.platform);
	if (!version || version.prerelease.length) return undefined;
	return `${version.major}.${version.minor}.${version.patch}`;
}

export async function resolvePreferredCodexBinary(input?: {
	binary?: string;
	environment?: NodeJS.ProcessEnv;
	cwd?: string;
	platform?: NodeJS.Platform;
}): Promise<string> {
	const requestedBinary = input?.binary ?? "codex";
	const platform = input?.platform ?? process.platform;
	if (!isDefaultCodexBinaryRequest(requestedBinary, platform)) {
		return requestedBinary;
	}
	const environment = input?.environment ?? process.env;
	const cwd = input?.cwd ?? process.cwd();
	try {
		const canonicalUserCodexHome = await resolveCanonicalUserCodexHome(environment, cwd);
		const daemonRootDirectoryPath = join(canonicalUserCodexHome, "packages", "app-server-daemon");
		const physicalDaemonRoot = await realpath(daemonRootDirectoryPath);
		const daemonBinaryName = platform === "win32" ? "codex.exe" : "codex";
		const daemonCandidatePath = join(daemonRootDirectoryPath, "current", "bin", daemonBinaryName);
		const verifiedDaemonBinary = await verifyExecutableFile(daemonCandidatePath, platform, true);
		if (
			!verifiedDaemonBinary ||
			!isPathStrictlyInsideDirectory(physicalDaemonRoot, verifiedDaemonBinary.realpath, platform)
		) {
			return requestedBinary;
		}
		const daemonVersion = await resolveCodexBinaryVersion(verifiedDaemonBinary, environment, cwd, platform);
		if (!daemonVersion) return requestedBinary;

		const verifiedPathBinary = await resolveExecutableFromPath(requestedBinary, environment, cwd, platform);
		if (!verifiedPathBinary) {
			return verifiedDaemonBinary.realpath;
		}
		if (verifiedPathBinary.realpath === verifiedDaemonBinary.realpath) {
			return requestedBinary;
		}
		const pathVersion = await resolveCodexBinaryVersion(verifiedPathBinary, environment, cwd, platform);
		if (!pathVersion) return requestedBinary;
		return compareSemVer(daemonVersion, pathVersion) > 0 ? verifiedDaemonBinary.realpath : requestedBinary;
	} catch {
		return requestedBinary;
	}
}
