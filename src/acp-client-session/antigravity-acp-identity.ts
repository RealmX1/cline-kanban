import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, isAbsolute, join, sep } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { buildAntigravityCliStorageRootPath } from "../agent-session-history/antigravity-native-transcript";
import { isBinaryAvailableOnPath } from "../terminal/command-discovery";
import type { AcpInitializeResponse, AcpNewSessionResponse } from "./acp-protocol-boundary";

const invalidBinary = "需要 Google 签名的 Antigravity CLI 1.6.7 或更新正式版本，请检查本机安装。";
const invalidLogin = "未确认本机 Antigravity 个人订阅登录，请在终端用 Google 账号登录后重试。";
const invalidRoute = "检测到自定义路由、凭据或不兼容的权限配置，已暂停 Antigravity 对话。";
const routeVariable =
	/^(?:(?:ALL|HTTP|HTTPS)_PROXY|(?:AGY|ANTIGRAVITY|GEMINI|GOOGLE|CLOUD_CODE|VERTEX|CLOUDSDK)_(?:.*(?:API_KEY|ENDPOINT|GATEWAY|AUTH|TOKEN|PROVIDER|CREDENTIAL|PROXY|BASE_URL|VERTEX|CLOUD_PROJECT|CLOUD_QUOTA_PROJECT|BILLING|CERT|SETTINGS).*)|DYLD_.*)$/i;
const routeSetting =
	/^(?:modelProvider|.*(?:apiKey|authMethod|gateway|endpoint|proxy|baseUrl)|dangerouslySkipPermissions|autoApprove|caCertPath)$/i;
const rules = z
	.object({
		allow: z.array(z.string()).optional(),
		ask: z.array(z.string()).optional(),
		deny: z.array(z.string()).optional(),
	})
	.strict();

// 仅固定错误文本可以离开连接层。CLI 的 stderr、RPC 错误和登录结果均可能包含个人信息。
export class AntigravityAcpError extends Error {}

// --cli_dir_name 只改变该进程的设置和日志位置，登录、历史仍由官方 CLI 持有。
// 未设置 useG1Credits 时可继承桌面端开关，因此必须显式关闭并在写入前复核。
export async function createAntigravityCliDirectory(allowFileRules = false) {
	// 临时目录不会自动读到用户的权限规则。始终保留收紧规则，逐次询问档不导入自动放行规则。
	async function expectedSettings() {
		try {
			const raw = await readCliSettings();
			const permissions = rules.optional().parse(raw.permissions);
			if (permissions && !allowFileRules) delete permissions.allow;
			return JSON.stringify({ useG1Credits: false, permissions, toolPermission: raw.toolPermission });
		} catch {
			throw new AntigravityAcpError(invalidRoute);
		}
	}
	const expected = await expectedSettings();
	const directory = await mkdtemp(join(buildAntigravityCliStorageRootPath(), "kanban-acp-"));
	const identity = await lstat(directory);
	const settings = join(directory, "settings.json");
	async function dispose() {
		const current = await lstat(directory).catch(() => null);
		if (current?.ino === identity.ino && current.dev === identity.dev && current.isDirectory())
			await rm(directory, { recursive: true, force: true });
	}
	try {
		await writeFile(settings, expected, { flag: "wx", mode: 0o600 });
	} catch (error) {
		await dispose();
		throw error;
	}
	return {
		name: basename(directory),
		dispose,
		async check() {
			const current = await lstat(settings).catch(() => null);
			if ((await expectedSettings()) !== expected)
				throw new AntigravityAcpError("Antigravity 权限规则已变化，请重新启动会话。");
			if (
				!current?.isFile() ||
				current.size !== Buffer.byteLength(expected) ||
				(await readFile(settings, "utf8")) !== expected
			)
				throw new AntigravityAcpError("无法确认 Antigravity 已关闭 AI 额外用量，请重新启动会话。");
		},
	};
}

export function parseAntigravityOAuthStatus(output: string) {
	const email = /^Signed in as ([^\s@]+@[^\s@]+) \(Google OAuth\)\.?$/u.exec(output.trim())?.[1];
	if (!email) throw new AntigravityAcpError(invalidLogin);
	return createHash("sha256").update(email.toLowerCase()).digest("hex");
}

// 仅排除顶层 MCP 服务器配置。未知分组仍须递归检查，不能因 CLI 新增设置分组而漏过代理、凭据或自动放权。
export function checkAntigravitySettings(value: unknown): void {
	const pending = [value];
	while (pending.length) {
		const current = pending.pop();
		if (!current || typeof current !== "object") continue;
		for (const [key, child] of Object.entries(current)) {
			if (current === value && key === "mcpServers") continue;
			if (
				(routeSetting.test(key) || routeVariable.test(key)) &&
				child &&
				!(Array.isArray(child) && child.length === 0)
			)
				throw new AntigravityAcpError(invalidRoute);
			pending.push(child);
		}
	}
}

async function readCliSettings() {
	const root = buildAntigravityCliStorageRootPath();
	// --cli_dir_name 不继承此处的管理策略。未确认能等价应用时拒绝启动，不复制管理员配置或凭据。
	const admin = await readSettings(join(root, "admin_settings.json"));
	if (Object.keys(admin).length) throw new AntigravityAcpError(invalidRoute);
	const raw = await readSettings(join(root, "settings.json"));
	checkAntigravitySettings(raw);
	if (
		!rules.optional().safeParse(raw.permissions).success ||
		!z.enum(["strict", "request-review"]).optional().safeParse(raw.toolPermission).success
	)
		throw new AntigravityAcpError(invalidRoute);
	return raw;
}

async function readSettings(path: string): Promise<Record<string, unknown>> {
	try {
		const info = await stat(path);
		if (!info.isFile() || info.size > 1024 * 1024) throw new AntigravityAcpError(invalidRoute);
		return z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(path, "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw new AntigravityAcpError(invalidRoute);
	}
}

async function checkRouting(cwd: string, environment: NodeJS.ProcessEnv) {
	if (
		(environment.HOME && environment.HOME !== homedir()) ||
		Object.entries(environment).some(([key, value]) => value && routeVariable.test(key))
	)
		throw new AntigravityAcpError(invalidRoute);
	try {
		await readCliSettings();
		const settings = [
			join(cwd, ".gemini", "settings.json"),
			join(cwd, ".gemini", "antigravity-cli", "settings.json"),
			"/Library/Application Support/Google/Antigravity/admin_settings.json",
		];
		for (const path of settings) checkAntigravitySettings(await readSettings(path));
	} catch {
		throw new AntigravityAcpError(invalidRoute);
	}
}

export async function verifyAntigravityCli(cwd: string, environment: NodeJS.ProcessEnv) {
	await checkRouting(cwd, process.env);
	await checkRouting(cwd, environment);
	try {
		const execute = promisify(execFile);
		const path = (process.env.PATH ?? "")
			.split(delimiter)
			.find((dir) => isAbsolute(dir) && isBinaryAvailableOnPath(join(dir, "agy")));
		if (!path || process.platform !== "darwin") throw new AntigravityAcpError(invalidBinary);
		const binary = await realpath(join(path, "agy"));
		if (binary.startsWith((await realpath(cwd)) + sep)) throw new AntigravityAcpError(invalidBinary);
		const identity = await stat(binary);
		const options = {
			cwd: homedir(),
			env: { HOME: homedir(), PATH: "/usr/bin:/bin:/usr/sbin", TMPDIR: process.env.TMPDIR },
			timeout: 5000,
			maxBuffer: 4096,
		};
		await execute(
			"/usr/bin/codesign",
			[
				"--verify",
				"--strict",
				'-R=anchor apple generic and identifier "cli" and certificate leaf[subject.OU] = "EQHXZ8M8AV"',
				binary,
			],
			options,
		);
		const version = (await execute(binary, ["--version"], options)).stdout.trim();
		const [major, minor, patch] = version.split(".").map(Number);
		if (!/^\d+\.\d+\.\d+$/u.test(version) || major < 1 || (major === 1 && (minor < 6 || (minor === 6 && patch < 7))))
			throw new AntigravityAcpError(invalidBinary);
		return {
			binary,
			version,
			async checkLogin() {
				await checkRouting(cwd, environment);
				await checkRouting(cwd, process.env);
				try {
					const current = await stat(binary);
					if (current.ino !== identity.ino || current.ctimeMs !== identity.ctimeMs)
						throw new AntigravityAcpError(invalidBinary);
					// --status 仅验证已有登录。不能执行 login、authenticate、usage 或读取本地令牌。
					const status = await execute(binary, ["login", "--status"], { ...options, timeout: 12000 });
					return parseAntigravityOAuthStatus(status.stdout);
				} catch (error) {
					throw error instanceof AntigravityAcpError ? error : new AntigravityAcpError(invalidLogin);
				}
			},
		};
	} catch {
		throw new AntigravityAcpError(invalidBinary);
	}
}

export function verifyAntigravityHandshake(response: AcpInitializeResponse, version: string) {
	if (
		response.agentInfo?.name !== "Antigravity ACP Server" ||
		response.agentInfo.version !== version ||
		!response.agentCapabilities?.loadSession ||
		!z.object({ antigravity: z.object({ tier: z.literal(true) }) }).safeParse(response.agentCapabilities._meta)
			.success ||
		!response.authMethods?.some((method) => method.id === "oauth-personal")
	)
		throw new AntigravityAcpError(invalidBinary);
}

// oauth-personal 同样允许企业登录。必须同时验证本次新建或重载的个人订阅档位。
export function verifyAntigravityTier(response: AcpNewSessionResponse) {
	const tier = z
		.object({
			antigravity: z.object({
				tier: z.object({
					id: z.string().regex(/^g1-(?:plus|pro|ultra(?:-lite)?)-tier$/u),
					name: z.string().regex(/^Google AI (?:Pro|Plus|Ultra)\b/u),
				}),
			}),
		})
		.safeParse(response._meta);
	if (!tier.success) throw new AntigravityAcpError(invalidLogin);
}
