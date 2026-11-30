import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { type PreparedSessionSystemPrompt, recordSystemPromptBase } from "../prompts/agent-system-prompt-assembly";
import { getSystemPromptCliOption, writeSystemPromptLaunchFile } from "../prompts/agent-system-prompt-launch";
import { getOpenCodeConfigPathCandidates } from "./opencode-paths";

function stripJsonComments(input: string): string {
	let output = "";
	let inString = false;
	let escaped = false;
	let inLineComment = false;
	let inBlockComment = false;

	for (let i = 0; i < input.length; i += 1) {
		const current = input[i];
		const next = i + 1 < input.length ? input[i + 1] : "";

		if (inLineComment) {
			if (current === "\n") {
				inLineComment = false;
				output += current;
			}
			continue;
		}
		if (inBlockComment) {
			if (current === "*" && next === "/") {
				inBlockComment = false;
				i += 1;
			}
			continue;
		}
		if (!inString && current === "/" && next === "/") {
			inLineComment = true;
			i += 1;
			continue;
		}
		if (!inString && current === "/" && next === "*") {
			inBlockComment = true;
			i += 1;
			continue;
		}

		output += current;
		if (inString) {
			if (escaped) {
				escaped = false;
			} else if (current === "\\") {
				escaped = true;
			} else if (current === '"') {
				inString = false;
			}
			continue;
		}
		if (current === '"') {
			inString = true;
		}
	}
	return output;
}

function asConfigObject(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function parseOpenCodeConfigObject(text: string): Record<string, unknown> | null {
	try {
		const json = stripJsonComments(text).replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, (token) =>
			token === "," ? "" : token,
		);
		return asConfigObject(JSON.parse(json));
	} catch {
		return null;
	}
}

function getAgentPrompt(config: Record<string, unknown>, agentId: string) {
	for (const key of ["agent", "agents"]) {
		const agent = asConfigObject(asConfigObject(config[key])?.[agentId]);
		const value = agent?.system ?? agent?.prompt;
		if (typeof value === "string" && value.trim()) return true;
	}
	return false;
}

function getDirectoriesOutsideIn(cwd: string) {
	const directories: string[] = [];
	for (let directory = resolve(cwd); ; directory = dirname(directory)) {
		directories.unshift(directory);
		if (dirname(directory) === directory) return directories;
	}
}

const execFileAsync = promisify(execFile);

export async function readOpenCodeExplicitSystemPromptSource(input: {
	args: readonly string[];
	cwd: string | undefined;
	environment: NodeJS.ProcessEnv;
	inline: Record<string, unknown>;
}) {
	const { environment, cwd, inline } = input;
	const projectConfigDisabled = /^(?:1|true)$/i.test(environment.OPENCODE_DISABLE_PROJECT_CONFIG ?? "");
	const directories = cwd && !projectConfigDisabled ? getDirectoriesOutsideIn(cwd) : [];
	const home = environment.HOME || homedir();
	const globalRoot = join(environment.XDG_CONFIG_HOME || join(home, ".config"), "opencode");
	const explicitPath = environment.OPENCODE_CONFIG?.trim();
	const customRoot = environment.OPENCODE_CONFIG_DIR?.trim();
	const configPaths = (directory: string) => [join(directory, "opencode.json"), join(directory, "opencode.jsonc")];
	const locations: { path: string; kind: "config" | "agents" }[] = [
		...getOpenCodeConfigPathCandidates({ env: { ...environment, OPENCODE_CONFIG: undefined }, homePath: home })
			.reverse()
			.map((path) => ({ path, kind: "config" as const })),
		...configPaths(globalRoot).map((path) => ({ path, kind: "config" as const })),
		{ path: globalRoot, kind: "agents" },
	];
	if (explicitPath && (cwd || isAbsolute(explicitPath)))
		locations.push({ path: resolve(cwd ?? home, explicitPath), kind: "config" });
	locations.push(...directories.flatMap(configPaths).map((path) => ({ path, kind: "config" as const })));
	for (const directory of [
		join(home, ".opencode"),
		...directories.map((path) => join(path, ".opencode")),
		...(customRoot && (cwd || isAbsolute(customRoot)) ? [resolve(cwd ?? home, customRoot)] : []),
	]) {
		locations.push(...configPaths(directory).map((path) => ({ path, kind: "config" as const })));
		locations.push({ path: directory, kind: "agents" });
	}
	const explicitLocations = [...new Map(locations.map((entry) => [entry.path, entry])).values()];
	const configs = await Promise.all(
		explicitLocations.map(async ({ path, kind }) => {
			if (kind === "agents") return { path, kind, config: null };
			const text = await readFile(path, "utf8").catch(() => null);
			const config = text === null ? null : parseOpenCodeConfigObject(text);
			return { path, kind, config };
		}),
	);
	configs.push({ path: "OPENCODE_CONFIG_CONTENT", kind: "config", config: inline });
	configs.reverse();
	const configuredAgent = configs
		.map(({ config }) => config?.default_agent)
		.find((name): name is string => typeof name === "string");
	const agentId = getSystemPromptCliOption(input.args, "--agent")?.value?.trim() || configuredAgent?.trim() || "build";
	const isMarkdownAgentId = /^[\w-]+(?:\/[\w-]+)*$/.test(agentId);
	const matchingSources = await Promise.all(
		configs.map(async ({ path, kind, config }) => {
			if (config) return getAgentPrompt(config, agentId) ? path : null;
			if (!isMarkdownAgentId || kind !== "agents") return null;
			for (const name of ["agents", "agent"]) {
				const candidate = join(path, name, `${agentId}.md`);
				const markdown = await readFile(candidate, "utf8").catch(() => "");
				if (markdown.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u, "").trim()) return candidate;
			}
			return null;
		}),
	);
	return { agentId, source: matchingSources.find((source) => source !== null) ?? null };
}

export async function resolveOpenCodeSystemPromptOverlay(input: {
	binary?: string;
	args: string[];
	cwd: string;
	environment: NodeJS.ProcessEnv;
	plan?: PreparedSessionSystemPrompt;
	hookPlugin?: string;
}) {
	const { environment, plan, cwd } = input;
	const rawInline = environment.OPENCODE_CONFIG_CONTENT;
	const inline = rawInline ? parseOpenCodeConfigObject(rawInline) : {};
	const configuredBase = plan?.configuredBase;
	if (!inline) {
		throw new Error("无法解析 OpenCode 的 OPENCODE_CONFIG_CONTENT。请修正 JSON 或 JSONC 后启动。");
	}
	if (!plan && !input.hookPlugin) return undefined;
	const { agentId, source } = await readOpenCodeExplicitSystemPromptSource({ ...input, inline });
	if (source) {
		recordSystemPromptBase(plan, `OpenCode ${agentId} · ${source}`, null);
	}
	const overlay = { ...inline };
	let changed = false;
	if (input.hookPlugin) {
		overlay.plugin = [...(Array.isArray(inline.plugin) ? inline.plugin : []), input.hookPlugin];
		changed = true;
	}
	if (!source && configuredBase != null) {
		const version = await execFileAsync(input.binary ?? "opencode", ["--version"], {
			cwd,
			env: environment,
			timeout: 2_000,
			maxBuffer: 4_096,
		}).then(
			({ stdout }) => /(?:^|\s)v?(\d+)\.\d+\.\d+/.exec(stdout.trim())?.[1],
			() => undefined,
		);
		const key = Number(version ?? 1) >= 2 ? "agents" : "agent";
		const agents = asConfigObject(inline[key]) ?? {};
		const field = key === "agents" ? "system" : "prompt";
		const agent = asConfigObject(agents[agentId]) ?? {};
		const updatedAgent = { ...agent, [field]: configuredBase };
		overlay[key] = { ...agents, [agentId]: updatedAgent };
		if (Buffer.byteLength(JSON.stringify(overlay)) > 110_000 || /\{(?:file|env):[^}]+\}/.test(configuredBase)) {
			const path = await writeSystemPromptLaunchFile("opencode", ".md", configuredBase.trim());
			const pathReference = process.platform === "win32" ? path.replaceAll("\\", "/") : path;
			const leading = configuredBase.slice(0, configuredBase.length - configuredBase.trimStart().length);
			const trailing = configuredBase.slice(configuredBase.trimEnd().length);
			updatedAgent[field] = `${leading}{file:${pathReference}}${trailing}`;
		}
		recordSystemPromptBase(plan, `OPENCODE_CONFIG_CONTENT · ${key}.${agentId}.${field}`, configuredBase, true);
		changed = true;
	}
	if (!changed) return undefined;
	const serialized = JSON.stringify(overlay);
	if (configuredBase != null && !source && Buffer.byteLength(serialized) > 110_000)
		throw new Error("OpenCode 基础提示词编码后超出启动配置容量，请缩短正文。");
	return serialized;
}
