import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { safeForMonitoring } from "./monitoring-store";

export const patrolOptions = z
	.object({
		agent: z.enum(["codex", "antigravity"]).default("codex"),
		model: z.string().trim().min(1).max(128).optional(),
		timeoutMs: z
			.number()
			.int()
			.min(1000)
			.max(15 * 60_000)
			.default(180_000),
	})
	.strict();

export type PatrolResult = { status: "timeout" | "failed" | "overflow" | "unsafe" | "ok"; raw: string };
export type RunPatrol = (prompt: string, signal: AbortSignal) => Promise<PatrolResult>;

const MAX_ANSWER_BYTES = 64 * 1024;

/** stream-json 单轮只认唯一的最终回答，其余事件和诊断绝不进入报告。 */
function antigravityAnswer(stream: string): string | null {
	let answer: string | null = null;
	try {
		for (const line of stream.split("\n")) {
			if (!line.trim()) continue;
			const message = JSON.parse(line);
			if (message?.event !== "result") continue;
			if (answer !== null || message.result?.status !== "SUCCESS" || typeof message.result.response !== "string")
				return null;
			answer = message.result.response;
		}
	} catch {
		return null;
	}
	return answer;
}

/** 只读 stdout 中的最终答案。stderr 可能含运行统计和终端诊断，禁止转存。 */
export async function runPatrolProcess(
	options: z.infer<typeof patrolOptions>,
	prompt: string,
	signal: AbortSignal,
): Promise<PatrolResult> {
	if (!safeForMonitoring(prompt)) return { status: "unsafe", raw: "" };
	const root = await mkdtemp(join(tmpdir(), "kanban-observation-"));
	const cwd = join(root, "work");
	const codex = options.agent === "codex";
	const model = options.model ? ["--model", options.model] : [];
	const args = codex
		? [
				"exec",
				"--skip-git-repo-check",
				"--ephemeral",
				"--ignore-user-config",
				"--ignore-rules",
				"--sandbox",
				"read-only",
				"--disable",
				"shell_tool",
				...model,
				"-",
			]
		: [
				"--no-server",
				"--disable-slash-commands",
				"--sandbox",
				"--log-file",
				join(root, "agy.log"),
				...model,
				"--input-format",
				"stream-json",
				"--output-format",
				"stream-json",
			];
	const env: NodeJS.ProcessEnv = {};
	for (const name of [
		"PATH",
		"USER",
		"LANG",
		"HTTPS_PROXY",
		"HTTP_PROXY",
		"NO_PROXY",
		"ALL_PROXY",
		"https_proxy",
		"http_proxy",
		"no_proxy",
		"all_proxy",
		"SSL_CERT_FILE",
		"SSL_CERT_DIR",
	]) {
		if (process.env[name]) env[name] = process.env[name];
	}
	try {
		await mkdir(cwd, { mode: 0o700 });
		env.TMPDIR = root;
		// agy 的 --gemini-dir / --app-data-dir 只支持 ACP。沿用原生登录环境，历史仍由 CLI 管理。
		env.HOME = homedir();
		if (codex && process.env.CODEX_HOME) env.CODEX_HOME = process.env.CODEX_HOME;
		if (signal.aborted) return { status: "failed", raw: "" };
		return await new Promise<PatrolResult>((resolve) => {
			const child = spawn(codex ? "codex" : "agy", args, {
				cwd,
				env,
				detached: true,
				stdio: ["pipe", "pipe", "ignore"],
			});
			let settled = false;
			const chunks: Buffer[] = [];
			let bytes = 0;
			const settle = (status: PatrolResult["status"]) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				signal.removeEventListener("abort", abort);
				if (status === "overflow") return resolve({ status, raw: "" });
				const output = Buffer.concat(chunks).toString("utf8");
				const raw = codex ? output : antigravityAnswer(output);
				if (raw === null) return resolve({ status: status === "ok" ? "failed" : status, raw: "" });
				if (Buffer.byteLength(raw) > MAX_ANSWER_BYTES) return resolve({ status: "overflow", raw: "" });
				if (!safeForMonitoring(raw)) return resolve({ status: status === "ok" ? "unsafe" : status, raw: "" });
				resolve({ status, raw });
			};
			const kill = (reason: PatrolResult["status"]) => {
				if (settled) return;
				if (child.pid)
					try {
						process.kill(-child.pid, "SIGKILL");
					} catch {
						child.kill("SIGKILL");
					}
				// 脱离进程组的后代可能仍持有管道，等待 close 会让超时与运行时关闭都失效。
				child.stdin.destroy();
				child.stdout.destroy();
				child.unref();
				settle(reason);
			};
			const abort = () => kill("failed");
			signal.addEventListener("abort", abort, { once: true });
			const timer = setTimeout(() => kill("timeout"), options.timeoutMs);
			child.once("error", () => kill("failed"));
			child.stdin.on("error", () => {});
			child.stdout.on("error", () => kill("failed"));
			child.stdout.on("data", (data: Buffer) => {
				if (settled) return;
				bytes += data.length;
				// agy 的过程事件可能含输入回显，流和最终答案各自限长。
				if (bytes > (codex ? MAX_ANSWER_BYTES : 1024 * 1024)) kill("overflow");
				else chunks.push(data);
			});
			child.once("close", (code) => settle(code === 0 ? "ok" : "failed"));
			child.stdin.end(
				codex ? prompt : `${JSON.stringify({ event: "user", message: { role: "user", content: prompt } })}\n`,
			);
		});
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}
