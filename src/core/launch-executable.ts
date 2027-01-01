import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { extname, resolve } from "node:path";

export function getCaseInsensitiveEnvValue(environment: NodeJS.ProcessEnv, key: string): string | undefined {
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

export interface VerifiedExecutableFile {
	readonly invocationPath: string;
	readonly realpath: string;
	readonly dev: number;
	readonly ino: number;
	readonly size: number;
	readonly mtimeMs: number;
}

export async function verifyExecutableFile(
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

export async function resolveExecutableFromPath(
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
