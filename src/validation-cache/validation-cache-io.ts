import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, rename } from "node:fs/promises";
import { dirname } from "node:path";

export function createCleanGitEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const sourceEnv = env ?? process.env;
	const clean: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(sourceEnv)) {
		if (!key.toUpperCase().startsWith("GIT_")) {
			clean[key] = value;
		}
	}
	clean.GIT_OPTIONAL_LOCKS = "0";
	clean.GIT_CONFIG_NOSYSTEM = "1";
	clean.GIT_TERMINAL_PROMPT = "0";
	return clean;
}

export function runGit(repositoryPath: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
	return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", repositoryPath, ...args], {
		encoding: "utf8",
		maxBuffer: 32 * 1024 * 1024,
		env: createCleanGitEnv(env),
	});
}

export function tryRunGit(repositoryPath: string, args: readonly string[], env?: NodeJS.ProcessEnv): string | null {
	try {
		return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", repositoryPath, ...args], {
			encoding: "utf8",
			maxBuffer: 32 * 1024 * 1024,
			stdio: ["ignore", "pipe", "ignore"],
			env: createCleanGitEnv(env),
		}).trim();
	} catch {
		return null;
	}
}

export function runReadOnlyGit(repositoryPath: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
	return execFileSync(
		"git",
		["--no-optional-locks", "-c", "core.hooksPath=/dev/null", "-C", repositoryPath, ...args],
		{
			encoding: "utf8",
			maxBuffer: 32 * 1024 * 1024,
			env: createCleanGitEnv(env),
		},
	);
}

export function tryRunReadOnlyGit(
	repositoryPath: string,
	args: readonly string[],
	env?: NodeJS.ProcessEnv,
): string | null {
	try {
		return execFileSync(
			"git",
			["--no-optional-locks", "-c", "core.hooksPath=/dev/null", "-C", repositoryPath, ...args],
			{
				encoding: "utf8",
				maxBuffer: 32 * 1024 * 1024,
				stdio: ["ignore", "pipe", "ignore"],
				env: createCleanGitEnv(env),
			},
		).trim();
	} catch {
		return null;
	}
}

export async function writeFileAtomically(filePath: string, content: string | Buffer): Promise<void> {
	await mkdir(dirname(filePath), { recursive: true });
	const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
	const handle = await open(tempPath, "wx", 0o600);
	try {
		await handle.writeFile(content);
		await handle.sync();
	} finally {
		await handle.close();
	}
	await rename(tempPath, filePath);
	await chmod(filePath, 0o600);
}

export async function writeJsonAtomically(filePath: string, payload: unknown): Promise<void> {
	await writeFileAtomically(filePath, `${JSON.stringify(payload, null, 2)}\n`);
}
