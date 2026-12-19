import { createHash } from "node:crypto";
import { access, lstat, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parse, type TomlTable } from "smol-toml";
import { resolveUserCodexHomeDirectoryPath } from "../codex-conversation-storage/codex-conversation-storage-home";
import {
	formatCodexDeveloperInstructionsLaunchArgument,
	type SystemPromptHarness,
} from "../core/agent-system-prompt-contract";
import { lockedFileSystem } from "../fs/locked-file-system";
import { getRuntimeHomePath } from "../state/workspace-state";
import { resolveGlobalKimiCodeHome } from "../terminal/kimi-hook-config";
import {
	type PreparedSessionSystemPrompt,
	recordSystemPromptAppend,
	recordSystemPromptBase,
	systemPromptHandedToHarness,
} from "./agent-system-prompt-assembly";

export async function writeSystemPromptLaunchFile(harness: SystemPromptHarness, extension: string, text: string) {
	const hash = createHash("sha256").update(text).digest("hex");
	const path = join(getRuntimeHomePath(), "agent-system-prompts", "launch", harness, hash + extension);
	if ((await readFile(path, "utf8").catch(() => null)) !== text)
		await lockedFileSystem.writeTextFileAtomic(path, text, { fileMode: 0o600 });
	return path;
}

const promptValueFlags = new Set([
	"--system-prompt",
	"--system-prompt-file",
	"--system-prompt-template",
	"--system-prompt-snapshot",
	"--append-system-prompt",
	"--append-system-prompt-file",
	"--agent-file",
	"--agent",
	"--settings",
	"--config",
	"--prompt",
	"--prompt-interactive",
	"-i",
	"--model",
	"-m",
	"--profile",
	"--cwd",
]);

const optionalSessionValueFlags = new Set(["--resume", "-r", "--from-pr", "--teleport", "--restore", "--fork"]);
const sessionValueFlags = new Set(["--session", "-s", "-S"]);

export function getSystemPromptCliOption(args: readonly string[], ...wanted: string[]) {
	let result: { option: string; value: string | null } | undefined;
	for (let index = 0; index < args.length; index++) {
		const argument = args[index];
		if (argument === undefined || argument === "--") break;
		const equals = argument.indexOf("=");
		const option = equals < 0 ? argument : argument.slice(0, equals);
		const isWanted = wanted.includes(option);
		const takesValue = promptValueFlags.has(option) || (isWanted && sessionValueFlags.has(option));
		const next = args[index + 1];
		const hasOptionalValue = isWanted && optionalSessionValueFlags.has(option) && next && !next.startsWith("-");
		const value =
			equals >= 0
				? argument.slice(equals + 1)
				: (takesValue && next !== "--") || hasOptionalValue
					? (args[++index] ?? null)
					: null;
		// A boolean modifier (e.g. --fork-session) does not replace an explicit selected session.
		if (isWanted && (value !== null || result?.value == null)) result = { option, value };
	}
	return result;
}

export function insertSystemPromptArguments(args: string[], ...options: string[]) {
	const terminator = args.indexOf("--");
	args.splice(terminator === -1 ? args.length : terminator, 0, ...options);
}

function getNamedOmpProfile(value: string | undefined) {
	const name = value?.trim();
	return name &&
		name !== "default" &&
		!name.endsWith(".") &&
		/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name) &&
		!/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?$/.test(name)
		? name
		: undefined;
}

export async function getOmpPromptFiles(
	args: readonly string[],
	cwd: string | undefined,
	environment: NodeJS.ProcessEnv,
) {
	const profile = getNamedOmpProfile(
		getSystemPromptCliOption(args, "--profile")?.value ?? environment.OMP_PROFILE ?? environment.PI_PROFILE,
	);
	const agentCwdOverride = getSystemPromptCliOption(args, "--cwd")?.value;
	const agentCwd = cwd && agentCwdOverride ? resolve(cwd, agentCwdOverride) : cwd;
	const configName = environment.PI_CONFIG_DIR || ".omp";
	const homeConfig = join(environment.HOME || homedir(), configName);
	const profileRoot = (name: string) => join(homeConfig, "profiles", name, "agent");
	const inheritedProfile = getNamedOmpProfile(environment.PI_PROFILE ?? environment.OMP_PROFILE);
	const agentDirectoryOverride = environment.PI_CODING_AGENT_DIR;
	const defaultUserRoot =
		agentDirectoryOverride && (!inheritedProfile || agentDirectoryOverride !== profileRoot(inheritedProfile))
			? agentDirectoryOverride
			: join(homeConfig, "agent");
	const userRoot = profile ? profileRoot(profile) : defaultUserRoot;
	const projectRoots: string[] = [];
	for (let directory = agentCwd && resolve(agentCwd); directory; directory = dirname(directory)) {
		projectRoots.push(...[configName, ".agent", ".agents"].map((name) => join(directory, name)));
		if (dirname(directory) === directory) break;
	}
	const findFile = async (roots: string[], names: string[]) => {
		const candidates = names.flatMap((name) => roots.map((root) => join(root, name)));
		return (
			(
				await Promise.all(
					candidates.map(async (path) => {
						const text = await readFile(path, "utf8").catch(() => null);
						return text !== null && (basename(path) !== "SYSTEM_TEMPLATE.md" || text.trim()) ? path : null;
					}),
				)
			).find((path): path is string => path !== null) ?? null
		);
	};
	const baseNames = ["SYSTEM.md", "SYSTEM_TEMPLATE.md"];
	const [projectBase, userBase, append] = await Promise.all([
		findFile(projectRoots, baseNames),
		findFile([userRoot], baseNames),
		findFile(agentCwd ? [join(agentCwd, configName), userRoot] : [userRoot], ["APPEND_SYSTEM.md"]),
	]);
	return { base: projectBase ?? userBase, append };
}

export async function applyClaudeOrOmpSystemPromptOptions(
	harness: "claude" | "omp",
	args: string[],
	plan: PreparedSessionSystemPrompt | undefined,
	options?: { cwd: string; environment: NodeJS.ProcessEnv },
) {
	if (!plan) return false;
	const explicitBase = getSystemPromptCliOption(
		args,
		"--system-prompt",
		"--system-prompt-file",
		"--system-prompt-template",
	);
	const explicitAppend = getSystemPromptCliOption(args, "--append-system-prompt", "--append-system-prompt-file");
	const ompFiles =
		harness === "omp" && options ? await getOmpPromptFiles(args, options.cwd, options.environment) : null;
	if (explicitBase) {
		recordSystemPromptBase(
			plan,
			`显式参数 ${explicitBase.option}`,
			harness === "claude" && explicitBase.option === "--system-prompt" ? explicitBase.value : null,
		);
	} else if (ompFiles?.base) {
		recordSystemPromptBase(plan, `Oh My Pi 原生文件 ${ompFiles.base}`, null);
	} else if (plan.configuredBase !== null) {
		const useClaudeFile = harness === "claude" && Buffer.byteLength(plan.configuredBase) > 24_000;
		const option = useClaudeFile ? "--system-prompt-file" : "--system-prompt";
		const value =
			useClaudeFile || harness === "omp"
				? await writeSystemPromptLaunchFile(harness, ".md", plan.configuredBase)
				: plan.configuredBase;
		insertSystemPromptArguments(args, option, value);
		recordSystemPromptBase(plan, option, plan.configuredBase, true);
	}

	if (explicitAppend) {
		recordSystemPromptAppend(
			plan,
			`显式参数 ${explicitAppend.option}`,
			harness === "claude" && explicitAppend.option === "--append-system-prompt" ? explicitAppend.value : null,
		);
		return true;
	}
	// 保留 Claude 原有显式替换语义。由 Kanban 配置的基础覆写与追加层独立。
	if (
		harness === "claude" &&
		!plan.usesCustomGuidance &&
		(explicitBase || plan.snapshot?.suppressesClaudeDefaultAppend)
	) {
		if (plan.snapshot) plan.snapshot.suppressesClaudeDefaultAppend = true;
		return false;
	}
	if (harness === "omp" && plan.requiresNativeAppend && plan.guidance) {
		// 显式追加参数覆盖 APPEND_SYSTEM.md，合并原生追加文件以保留原工作区指导。
		const text = ompFiles?.append ? `${await readFile(ompFiles.append, "utf8")}\n\n${plan.guidance}` : plan.guidance;
		const option = "--append-system-prompt";
		insertSystemPromptArguments(args, option, await writeSystemPromptLaunchFile(harness, ".md", text));
		if (ompFiles?.append && plan.snapshot)
			plan.snapshot.nativeAppend = systemPromptHandedToHarness(`Oh My Pi 原生文件 ${ompFiles.append}`, null);
		recordSystemPromptAppend(plan, option, plan.guidance);
		return true;
	}
	if (ompFiles?.append) {
		const source = `Oh My Pi 原生文件 ${ompFiles.append}`;
		if (plan.usesCustomGuidance) {
			recordSystemPromptAppend(plan, source, null);
			return true;
		}
		if (plan.snapshot) plan.snapshot.nativeAppend = systemPromptHandedToHarness(source, null);
		return false;
	}
	if (harness === "omp" && !plan.usesCustomGuidance && plan.configuredBase === null) return false;
	if (!plan.guidance) return false;
	const useClaudeFile = harness === "claude" && Buffer.byteLength(plan.guidance) > 24_000;
	const option = useClaudeFile ? "--append-system-prompt-file" : "--append-system-prompt";
	const value =
		useClaudeFile || harness === "omp"
			? await writeSystemPromptLaunchFile(harness, ".md", plan.guidance)
			: plan.guidance;
	insertSystemPromptArguments(args, option, value);
	recordSystemPromptAppend(plan, option, plan.guidance);
	return true;
}

function readCodexPromptOverrides(args: readonly string[]) {
	const overrides = new Map<string, string>();
	const options = new Map([
		["-c", "config"],
		["--config", "config"],
		["-C", "cd"],
		["--cd", "cd"],
		["-p", "profile"],
		["--profile", "profile"],
		["-m", "ignored"],
		["--model", "ignored"],
		["-s", "ignored"],
		["--sandbox", "ignored"],
		["-a", "ignored"],
		["--ask-for-approval", "ignored"],
		["-i", "ignored"],
		["--image", "ignored"],
		["--remote", "ignored"],
		["--remote-auth-token-env", "ignored"],
		["--add-dir", "ignored"],
		["--enable", "ignored"],
		["--disable", "ignored"],
	]);
	for (let index = 0; index < args.length; index++) {
		const argument = args[index];
		if (argument === undefined || argument === "--") break;
		if (!argument.startsWith("-")) continue;
		const equals = argument.indexOf("=");
		const option = argument.startsWith("--")
			? equals < 0
				? argument
				: argument.slice(0, equals)
			: argument.slice(0, 2);
		const canonical = options.get(option);
		if (!canonical) continue;
		const value =
			argument.length === option.length ? args[++index] : argument.slice(option.length).replace(/^=/u, "");
		if (value === undefined) break;
		if (canonical === "ignored") continue;
		if (canonical !== "config") {
			overrides.set(canonical, value);
			continue;
		}
		const assignment = value.indexOf("=");
		if (assignment < 0) continue;
		const key = value
			.slice(0, assignment)
			.trim()
			.replace(/^["']|["']$/gu, "");
		overrides.set(`config:${key}`, value.slice(assignment + 1).trimStart());
	}
	return overrides;
}

function parseCodexOverride(value: string) {
	try {
		return parse(`value=${value}`).value;
	} catch {
		return value;
	}
}

function asTomlTable(value: unknown): TomlTable {
	return value && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date)
		? (value as TomlTable)
		: {};
}

async function readCodexToml(path: string): Promise<TomlTable> {
	try {
		return parse(await readFile(path, "utf8"));
	} catch {
		// Codex reports its own config errors.
		return {};
	}
}

async function readGitLayoutMetadata(path: string) {
	const info = await lstat(path).catch(() => null);
	if (!info?.isFile() || info.size > 64 * 1024) return null;
	return readFile(path, "utf8").then(
		(text) => text.trim(),
		() => null,
	);
}

async function readCodexGitMarkerDirectory(root: string) {
	const marker = join(root, ".git");
	const info = await lstat(marker).catch(() => null);
	if (info?.isDirectory())
		return (await access(join(marker, "HEAD")).then(
			() => true,
			() => false,
		))
			? marker
			: null;
	const linked = (await readGitLayoutMetadata(marker))?.match(/^gitdir:\s*(.+)$/u)?.[1];
	return linked ? resolve(root, linked) : null;
}

async function readCodexRootCheckoutForTrust(worktree: string, gitDirectory: string) {
	if (gitDirectory === join(worktree, ".git")) return worktree;
	const gitDirInfo = await lstat(gitDirectory).catch(() => null);
	if (!gitDirInfo?.isDirectory()) return null;
	const canonicalGitDir = await realpath(gitDirectory).catch(() => null);
	if (!canonicalGitDir || basename(dirname(canonicalGitDir)) !== "worktrees") return null;
	const commonDir = dirname(dirname(canonicalGitDir));
	const [worktreeGitMarker, linkedCommon] = await Promise.all([
		readGitLayoutMetadata(join(canonicalGitDir, "gitdir")),
		readGitLayoutMetadata(join(canonicalGitDir, "commondir")),
	]);
	if (!worktreeGitMarker || !linkedCommon) return null;
	const backlink = resolve(canonicalGitDir, worktreeGitMarker);
	if (basename(backlink) !== ".git") return null;
	const [canonicalWorktree, registeredWorktree, linkedCommonDir] = await Promise.all([
		realpath(worktree).catch(() => null),
		realpath(dirname(backlink)).catch(() => null),
		realpath(resolve(canonicalGitDir, linkedCommon)).catch(() => null),
	]);
	if (!canonicalWorktree || canonicalWorktree !== registeredWorktree || linkedCommonDir !== commonDir) return null;
	const mainRoot = dirname(dirname(dirname(gitDirectory)));
	const mainGitDir = await readCodexGitMarkerDirectory(mainRoot);
	if (!mainGitDir || (await realpath(mainGitDir).catch(() => null)) !== commonDir) return null;
	return mainRoot;
}

async function readCodexTrustedProjectPromptLayers(
	cwd: string,
	layers: { config: TomlTable }[],
	rootMarkers: unknown,
	configHome: string,
) {
	const markers = Array.isArray(rootMarkers)
		? rootMarkers.filter((value): value is string => typeof value === "string")
		: [".git"];
	const trust = new Map<string, string>();
	for (const { config } of layers) {
		for (const [path, value] of Object.entries(asTomlTable(config.projects))) {
			const level = asTomlTable(value).trust_level;
			if (level === "trusted" || level === "untrusted") {
				trust.set(process.platform === "win32" ? path.toLowerCase() : path, level);
			}
		}
	}
	if (!trust.size) return [];
	const ancestors: string[] = [];
	let projectRoot: string | undefined;
	let repoRoot: string | null | undefined;
	for (let path = resolve(cwd); ; path = dirname(path)) {
		ancestors.push(path);
		const gitDir =
			repoRoot === undefined || (!projectRoot && markers.includes(".git"))
				? await readCodexGitMarkerDirectory(path)
				: null;
		if (gitDir && repoRoot === undefined) repoRoot = await readCodexRootCheckoutForTrust(path, gitDir);
		if (!projectRoot && markers.length === 0) projectRoot = path;
		if (!projectRoot) {
			const found = await Promise.all(
				markers.map((marker) =>
					marker === ".git"
						? Boolean(gitDir)
						: access(join(path, marker)).then(
								() => true,
								() => false,
							),
				),
			);
			if (found.some(Boolean)) projectRoot = path;
		}
		if ((projectRoot && repoRoot !== undefined) || dirname(path) === path) break;
	}
	projectRoot ??= resolve(cwd);
	const canonicalConfigHome = await realpath(configHome).catch(() => resolve(configHome));
	const trustLevel = async (path: string) => {
		const canonical = await realpath(path).catch(() => path);
		const keys = process.platform === "win32" ? [canonical.toLowerCase(), path.toLowerCase()] : [canonical, path];
		return keys.map((key) => trust.get(key)).find(Boolean);
	};
	const rootTrust = (await trustLevel(projectRoot)) ?? (repoRoot ? await trustLevel(repoRoot) : undefined);
	return (
		await Promise.all(
			ancestors
				.slice(0, ancestors.indexOf(projectRoot) + 1)
				.reverse()
				.map(async (path) => {
					if (((await trustLevel(path)) ?? rootTrust) !== "trusted") return null;
					const dotCodex = join(path, ".codex");
					if ((await realpath(dotCodex).catch(() => dotCodex)) === canonicalConfigHome) return null;
					const source = join(path, ".codex", "config.toml");
					return { source, config: await readCodexToml(source) };
				}),
		)
	).filter((layer) => layer !== null);
}

export async function readCodexPromptSources(
	args: readonly string[],
	environment: NodeJS.ProcessEnv,
	cwd: string | undefined,
) {
	const overrides = readCodexPromptOverrides(args);
	const workingDirectoryOverride = overrides.get("cd");
	const agentCwd = cwd && workingDirectoryOverride ? resolve(cwd, workingDirectoryOverride) : cwd;
	const directory = resolveUserCodexHomeDirectoryPath(
		!agentCwd && environment.CODEX_HOME && !isAbsolute(environment.CODEX_HOME)
			? { ...environment, CODEX_HOME: undefined }
			: environment,
		agentCwd,
	);
	const configPath = join(directory, "config.toml");
	const config = await readCodexToml(configPath);
	const profileName = overrides.get("profile") ?? config.profile;
	const layers = [{ source: configPath, config }];
	if (typeof profileName === "string" && /^[\w-]+$/.test(profileName)) {
		const legacyProfile = asTomlTable(asTomlTable(config.profiles)[profileName]);
		const source = join(directory, `${profileName}.config.toml`);
		layers.push({ source: `${configPath} [profiles.${profileName}]`, config: legacyProfile });
		layers.push({ source, config: await readCodexToml(source) });
	}
	if (agentCwd) {
		const explicitMarkers = overrides.get("config:project_root_markers");
		const configuredMarkers = [...layers].reverse().find((layer) => layer.config.project_root_markers !== undefined)
			?.config.project_root_markers;
		const rootMarkers = explicitMarkers === undefined ? configuredMarkers : parseCodexOverride(explicitMarkers);
		layers.push(...(await readCodexTrustedProjectPromptLayers(agentCwd, layers, rootMarkers, directory)));
	}
	layers.reverse();
	const read = (key: "model_instructions_file" | "developer_instructions") => {
		const cli = overrides.get(`config:${key}`);
		if (cli !== undefined) {
			const value = parseCodexOverride(cli);
			return { source: `-c ${key}`, value: typeof value === "string" ? value : null };
		}
		const owner = layers.find((layer) => typeof layer.config[key] === "string");
		return owner ? { source: `${owner.source} · ${key}`, value: owner.config[key] as string } : null;
	};
	return { base: read("model_instructions_file"), append: read("developer_instructions") };
}

export async function applyCodexSystemPromptOptions(
	args: string[],
	plan: PreparedSessionSystemPrompt | undefined,
	environment: NodeJS.ProcessEnv,
	cwd: string,
) {
	if (!plan) return;
	const sources = await readCodexPromptSources(args, environment, cwd);
	if (sources.base) {
		recordSystemPromptBase(plan, sources.base.source, null);
	} else if (plan.configuredBase !== null) {
		const path = await writeSystemPromptLaunchFile("codex", ".md", plan.configuredBase);
		insertSystemPromptArguments(args, "-c", `model_instructions_file=${JSON.stringify(path)}`);
		recordSystemPromptBase(plan, "-c model_instructions_file", plan.configuredBase, true);
	}
	if (sources.append) {
		if (plan.snapshot && plan.snapshot.replayCodexExplicitAppend === undefined)
			plan.snapshot.replayCodexExplicitAppend = plan.inheritsHistory ? null : sources.append.value;
		recordSystemPromptAppend(plan, sources.append.source, sources.append.value);
		return;
	}
	const inheritedExplicitAppend = plan.snapshot?.replayCodexExplicitAppend;
	if (plan.snapshot && inheritedExplicitAppend === undefined) plan.snapshot.replayCodexExplicitAppend = null;
	const guidance = inheritedExplicitAppend ?? plan.guidance;
	if (guidance !== null) {
		insertSystemPromptArguments(args, "-c", formatCodexDeveloperInstructionsLaunchArgument(guidance));
		recordSystemPromptAppend(plan, "-c developer_instructions", guidance);
	}
}

export function getGeminiNativeSystemPromptSource(environment: NodeJS.ProcessEnv) {
	return environment.GEMINI_SYSTEM_MD !== undefined ? "显式环境变量 GEMINI_SYSTEM_MD" : null;
}

export async function applyGeminiSystemPromptBase(
	plan: PreparedSessionSystemPrompt | undefined,
	environment: NodeJS.ProcessEnv,
) {
	const explicit = getGeminiNativeSystemPromptSource(environment);
	if (explicit) {
		recordSystemPromptBase(plan, explicit, null);
		return undefined;
	}
	if (plan?.configuredBase == null) return undefined;
	const path = await writeSystemPromptLaunchFile("gemini", ".md", plan.configuredBase);
	recordSystemPromptBase(plan, "GEMINI_SYSTEM_MD", plan.configuredBase, true);
	return path;
}

export async function getKimiSystemPromptArguments(
	args: readonly string[],
	plan: PreparedSessionSystemPrompt | undefined,
	resumes: boolean,
	environment: NodeJS.ProcessEnv,
	usesManagedHome: boolean,
) {
	// Kimi 保存 agent 文件内容在原生会话里。--agent-file 与 --session/--continue 互斥。
	if (resumes || !plan) return [];
	const explicit = getSystemPromptCliOption(args, "--agent", "--agent-file");
	if (explicit) {
		recordSystemPromptBase(plan, `显式参数 ${explicit.option}`, null);
		return [];
	}
	const nativePath = join(resolveGlobalKimiCodeHome(environment), "SYSTEM.md");
	if (!usesManagedHome && (await readFile(nativePath, "utf8").catch(() => "")).trim()) {
		recordSystemPromptBase(plan, `Kimi Code 原生文件 ${nativePath}`, null);
		return [];
	}
	if (plan.configuredBase === null) return [];
	const contents = `---\nname: kanban-system-prompt\ndescription: Kanban custom system prompt\n---\n\n${plan.configuredBase}`;
	const path = await writeSystemPromptLaunchFile("kimi", ".md", contents);
	recordSystemPromptBase(plan, "--agent-file", plan.configuredBase, true);
	return ["--agent-file", path];
}
