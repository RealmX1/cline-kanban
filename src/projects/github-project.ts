import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { createGitProcessEnv } from "../core/git-process-env";
import { runGit } from "../workspace/git-utils";

const execute = promisify(execFile);
async function api(endpoint: string, ...args: string[]) {
	const { stdout } = await execute("gh", ["api", "--hostname", "github.com", endpoint, ...args], {
		timeout: 20000,
		env: createGitProcessEnv({ GH_PROMPT_DISABLED: "1", GH_DEBUG: "", GH_HOST: "github.com" }),
	});
	return JSON.parse(stdout) as unknown;
}
export async function githubLogin() {
	try {
		return z.object({ login: z.string().regex(/^[a-zA-Z0-9-]+$/u) }).parse(await api("user")).login;
	} catch {
		return null;
	}
}
const repository = z.object({ id: z.number(), full_name: z.string(), private: z.boolean(), visibility: z.string() });
export async function checkGithubName(slug: string) {
	// A failed lookup is never permission to adopt an existing repository. POST must still succeed.
	const existing = await api(`repos/${slug}`).catch((error: unknown) => {
		if (error instanceof Error && /HTTP 404/u.test(error.message)) return null;
		throw new Error("无法确认 GitHub 仓库名是否可用，请检查网络与授权。");
	});
	if (existing) throw new Error("GitHub 仓库已存在，请更名或使用 Git Clone。");
}
export async function createPrivateRepository(slug: string) {
	const name = slug.split("/")[1];
	let data: unknown;
	try {
		data = await api(
			"user/repos",
			"--method",
			"POST",
			"-f",
			`name=${name}`,
			"-F",
			"private=true",
			"-F",
			"auto_init=false",
		);
	} catch {
		throw new Error("GitHub 建仓未确认，请核对网络、权限及同名仓库。不会接管同名仓库。");
	}
	const repo = repository.safeParse(data);
	if (!repo.success || repo.data.full_name !== slug || !repo.data.private || repo.data.visibility !== "private")
		throw new Error("无法核实 GitHub 账号和私有状态，已停止推送。");
	return repo.data.id;
}
export async function pushInitialCommit(
	path: string,
	slug: string,
	id: number,
	head: string,
	authorize: () => Promise<void> = async () => {},
) {
	const repo = repository.safeParse(await api(`repos/${slug}`).catch(() => null));
	if (
		!repo.success ||
		repo.data.id !== id ||
		repo.data.full_name !== slug ||
		!repo.data.private ||
		repo.data.visibility !== "private"
	)
		throw new Error("私有仓库身份或可见性未确认，已停止推送。");
	const url = `https://github.com/${slug}.git`;
	const git = (args: string[]) =>
		runGit(path, args, {
			env: createGitProcessEnv({
				GIT_TERMINAL_PROMPT: "0",
				GH_PROMPT_DISABLED: "1",
				GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
			}),
			timeoutMs: 45000,
		});
	if (!(await git(["remote", "get-url", "origin"])).ok) await git(["remote", "add", "origin", url]);
	for (const option of [[], ["--push"]]) {
		const actual = await git(["remote", "get-url", ...option, "--all", "origin"]);
		if (
			!actual.ok ||
			![url, `git@github.com:${slug}.git`, `ssh://git@github.com/${slug}.git`].includes(actual.stdout)
		)
			throw new Error("origin 地址与新建仓库不一致，请核对目标设备 Git 配置。");
	}
	const auth = [
		"-c",
		"credential.https://github.com.helper=",
		"-c",
		"credential.https://github.com.helper=!gh auth git-credential",
	];
	const remoteHead = async () => git([...auth, "ls-remote", "origin", "refs/heads/main"]);
	const before = await remoteHead();
	if (!before.ok) throw new Error("已建仓，读取远端分支失败，请检查 GitHub 权限后重试。");
	await authorize();
	if (!before.stdout) await git([...auth, "push", "origin", `${head}:refs/heads/main`]);
	const after = before.stdout ? before : await remoteHead();
	if (!after.ok || after.stdout !== `${head}\trefs/heads/main`)
		throw new Error("未确认首次推送成功，请检查 GitHub 连接及远端分支。");
	if (!(await git(["branch", "--set-upstream-to=origin/main", "main"])).ok) {
		if (
			!(await git([...auth, "fetch", "origin", "refs/heads/main:refs/remotes/origin/main"])).ok ||
			!(await git(["branch", "--set-upstream-to=origin/main", "main"])).ok
		)
			throw new Error("已推送，设置跟踪分支失败。");
	}
}
