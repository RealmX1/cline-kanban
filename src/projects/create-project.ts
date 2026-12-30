import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { createGitProcessEnv } from "../core/git-process-env";
import { type CreationRequest, type CreationResult, draft, type ProjectDraft } from "../core/project-creation";
import { lockedFileSystem } from "../fs/locked-file-system";
import { deriveMostCommonParentDirectoryPathOfRegisteredProjects } from "../peer-kanban-instance-access/peer-task-claim/peer-task-claim-target-repository-discovery";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { listWorkspaceIndexEntries } from "../state/workspace-state";
import { runGit } from "../workspace/git-utils";
import { ensureInitialCommit } from "../workspace/initialize-repo";
import { isPathWithinRoot } from "../workspace/path-sandbox";
import { previewExplicitProjectRegistration } from "./explicit-project-registration";
import { checkGithubName, createPrivateRepository, githubLogin, pushInitialCommit } from "./github-project";

const receipt = z.object({
	scope: z.string(),
	draft,
	path: z.string(),
	slug: z.string().nullable(),
	initialize: z.boolean(),
	directory: z.string().optional(),
	head: z.string().optional(),
	repoId: z.number().optional(),
	pushed: z.boolean().optional(),
	projectId: z.string().optional(),
	started: z.boolean().optional(),
	cloned: z.boolean().optional(),
	existing: z.string().optional(),
});
type Receipt = z.infer<typeof receipt>;
type Register = (path: string) => Promise<string>;
const file = (id: string) => join(getRuntimeHomePath(), "project-creation", `${id}.json`);
const save = (id: string, state: Receipt) =>
	lockedFileSystem.writeJsonFileAtomic(file(id), state, { durable: true, fileMode: 0o600 });
async function inspect(path: string) {
	return lstat(path).catch((e: NodeJS.ErrnoException) => {
		if (e.code === "ENOENT") return null;
		throw e;
	});
}
async function identity(path: string) {
	const entry = await lstat(path);
	if (!entry.isDirectory()) throw new Error("请选择实际目录。");
	return [entry.dev, entry.ino, entry.birthtimeMs].join("/");
}
async function locations(remote: boolean) {
	const home = await realpath(homedir());
	const common = deriveMostCommonParentDirectoryPathOfRegisteredProjects(
		(await listWorkspaceIndexEntries()).map((e) => e.repoPath),
	);
	let fallback = join(home, "Documents", "GitHub");
	const roots: string[] = [];
	if (common) {
		const canonical = await realpath(common).catch(() => null);
		if (canonical && !isPathWithinRoot(canonical, home)) roots.push(canonical);
	}
	// Never use a redirected Documents/GitHub as an implicit grant.
	const docs = dirname(fallback);
	if (!remote || (!(await inspect(docs))?.isSymbolicLink() && !(await inspect(fallback))?.isSymbolicLink())) {
		const documents = await realpath(docs).catch(() => docs);
		fallback = await realpath(fallback).catch(() => join(documents, "GitHub"));
		roots.push(fallback);
	}

	return { roots: [...new Set(roots)], fallback };
}
async function directory(input: string, remote: boolean, allowMissing = false) {
	if (input.startsWith("~/") || input.startsWith("/~/"))
		input = join(await realpath(homedir()), input.slice(input.indexOf("~") + 2));
	if (!isAbsolute(input)) throw new Error("请使用目标设备的绝对路径。");
	const path = resolve(input);
	const { roots, fallback } = await locations(remote);
	if (remote && !roots.some((root) => isPathWithinRoot(root, path))) throw new Error("超出目标设备的项目目录范围。");
	if (allowMissing && path === fallback && roots.includes(path) && !(await inspect(path))) return path;
	const canonical = await realpath(path);
	if (remote && (canonical !== path || !roots.some((root) => isPathWithinRoot(root, canonical))))
		throw new Error("不能跨越项目目录或使用软链接。");
	await identity(canonical);
	return canonical;
}
async function rejectNested(parent: string) {
	let existing = parent;
	while (!(await inspect(existing)) && dirname(existing) !== existing) existing = dirname(existing);
	if ((await runGit(existing, ["rev-parse", "--git-dir"])).ok) throw new Error("不能在另一个 Git 仓库中创建项目。");
}
async function head(path: string) {
	const result = await runGit(path, ["rev-parse", "--verify", "HEAD"]);
	return result.ok ? result.stdout : undefined;
}
async function prepare(input: ProjectDraft, remote: boolean, scope: string): Promise<Receipt> {
	let path: string;
	let initialize = false;
	let existing: string | undefined;
	let slug: string | null = null;
	if (input.mode === "path") {
		path = await directory(input.path, remote);
		if (remote && (await locations(remote)).roots.includes(path)) throw new Error("请选择项目根目录下的具体项目。");
		const git = await runGit(path, ["rev-parse", "--show-toplevel"]);
		if (git.ok && (await realpath(git.stdout)) !== path) throw new Error("请选择仓库根目录。");
		if (!git.ok) {
			await rejectNested(dirname(path));
			if (
				(await inspect(join(path, ".git"))) ||
				(await runGit(path, ["rev-parse", "--is-bare-repository"])).stdout === "true"
			)
				throw new Error("无法确认 Git 工作树，请检查目录。");
		}
		if (git.ok) {
			const match = await previewExplicitProjectRegistration(path);
			existing = match.registeredWorkspaceId ?? match.sameRepositoryWorkspaceIds[0];
		}
		initialize = !existing && (!git.ok || !(await head(path)));
	} else {
		const parent = await directory(input.parent, remote, true);
		await rejectNested(parent);
		path = join(parent, input.name);
		if (await inspect(path)) throw new Error("目标目录已存在，请更名或使用已有目录。");
		if (input.mode === "clone") {
			if (
				!/^(?:https:\/\/[\w.-]+(?::\d+)?\/|(?:ssh:\/\/git@[\w.-]+(?::\d+)?\/|git@[\w.-]+:))[\p{L}\p{N}_+.%/~@-]+$/u.test(
					input.url,
				)
			)
				throw new Error("请使用不含凭据的 HTTPS 或 Git SSH 仓库地址。");
		} else if (input.github) {
			if (!/^[\w.-]{1,100}$/u.test(input.name) || input.name.toLowerCase().endsWith(".git"))
				throw new Error("GitHub 仓库名请使用英文字母、数字、点、横线或下划线，且不能以 .git 结尾。");
			const login = await githubLogin();
			if (!login) throw new Error("请在目标设备登录 GitHub CLI，或取消创建私有仓库。");
			slug = `${login}/${input.name}`;
			await checkGithubName(slug);
		}
	}
	if (initialize) {
		const cwd = path;
		for (const key of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"])
			if (!(await runGit(cwd, ["var", key])).ok) throw new Error("请先在目标设备配置 Git 用户名和邮箱。");
	}
	return {
		scope,
		draft: input,
		existing,
		path,
		slug,
		initialize,
		directory: input.mode === "path" ? await identity(path) : undefined,
	};
}
async function submit(
	request: Extract<CreationRequest, { action: "submit" }>,
	remote: boolean,
	scope: string,
	register: Register,
	authorize: () => Promise<void>,
): Promise<CreationResult> {
	const { id } = request;
	const state = receipt.parse(JSON.parse(await readFile(file(id), "utf8")));
	if (scope !== state.scope) throw new Error("添加请求归属不匹配。");
	await authorize();
	if (state.projectId) return { kind: "registered", projectId: state.projectId };
	const { path, draft: input, slug } = state;
	if (state.initialize !== request.initialize) throw new Error("请明确确认初始化 Git 并提交未忽略的文件。");
	if (request.localOnly && (!slug || !state.head)) throw new Error("尚无可登记的本地仓库。");
	if (input.mode === "path") {
		if ((await directory(input.path, remote)) !== path) throw new Error("目录已变化，请重新预览。");
	} else {
		const parent = await directory(input.parent, remote, true);
		if (join(parent, input.name) !== path) throw new Error("父目录已变化。");
		if (!(await inspect(parent))) {
			await rejectNested(parent);
			const docs = dirname(parent);
			if (!(await inspect(docs))) await mkdir(docs);
			if ((await realpath(docs)) !== docs) throw new Error("父目录发生变化。");
			await mkdir(parent);
		}
		await directory(parent, remote);
		await rejectNested(parent);
	}
	if (slug && !request.localOnly && !state.pushed && (await githubLogin()) !== slug.split("/")[0])
		return { kind: "failure", message: "目标机 GitHub 登录账号变化，请检查。", canRegisterLocal: !!state.head };
	await authorize();
	if (!state.directory) {
		if ((await realpath(dirname(path))) !== dirname(path)) throw new Error("目标父目录已变化。");
		await mkdir(path);
		state.directory = await identity(path);
		await save(id, state);
	}
	if ((await identity(path)) !== state.directory) throw new Error("目录已替换，已停止操作。");
	if (state.existing) {
		const match = await previewExplicitProjectRegistration(path);
		if (match.registeredWorkspaceId !== state.existing && !match.sameRepositoryWorkspaceIds.includes(state.existing))
			throw new Error("已登记项目发生变化，请重新选择。");
		return { kind: "registered", projectId: state.existing };
	}
	if (!state.head) {
		if (input.mode === "clone") {
			if (!state.cloned) {
				if ((await readdir(path)).length)
					throw new Error("克隆未完整结束，已保留现场。请核对并移走残留内容再重试，或选择新的目录。");
				const cloned = await runGit(dirname(path), ["clone", "--", input.url, path], {
					timeoutMs: 120000,
					env: createGitProcessEnv({ GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" }),
				});
				if (!cloned.ok) throw new Error("克隆失败，请检查仓库地址和目标机访问权限后重试。");
				state.cloned = true;
				await save(id, state);
			}
			if ((await runGit(path, ["config", "--local", "--get", "remote.origin.url"])).stdout !== input.url)
				throw new Error("克隆目录状态异常，已停止登记。");
			if (!(await head(path))) {
				const refs = await runGit(path, ["for-each-ref", "--count=1"]);
				if (!refs.ok || refs.stdout || (await readdir(path)).some((entry) => entry !== ".git"))
					throw new Error("远端缺少默认分支，请检查克隆结果。");
				await authorize();
				if (
					!(
						await runGit(path, ["commit", "--allow-empty", "-m", "Initial commit through Cline Kanban"], {
							timeoutMs: 30000,
						})
					).ok
				)
					throw new Error("空仓库首次提交失败，请检查 Git 身份。");
			}
		} else if (input.mode === "new" || state.initialize) {
			if (!state.started) {
				if (input.mode === "path" && !(await prepare(input, remote, scope)).initialize)
					throw new Error("目录 Git 状态已变化，请重新预览。");
				state.started = true;
				await save(id, state);
			}
			if (!(await inspect(join(path, ".git"))) && !(await runGit(path, ["init", "-b", "main"])).ok)
				throw new Error("Git 初始化失败。");
			if (input.mode === "new") {
				for (const key of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"])
					if (!(await runGit(path, ["var", key])).ok) throw new Error("请在目标机配置 Git 用户名与邮箱后重试。");
				if ((await runGit(path, ["symbolic-ref", "HEAD"])).stdout !== "refs/heads/main")
					throw new Error("初始分支发生变化。");
				if (
					!(await head(path)) &&
					!(
						await runGit(path, ["commit", "--allow-empty", "-m", "Initial commit through Cline Kanban"], {
							timeoutMs: 30000,
						})
					).ok
				)
					throw new Error("首次提交失败，请检查 Git 身份和签名配置。");
				const history = await runGit(path, ["rev-list", "--parents", "-1", "HEAD"]);
				const tree = await runGit(path, ["ls-tree", "HEAD"]);
				if (!history.ok || history.stdout.includes(" ") || !tree.ok || tree.stdout)
					throw new Error("新仓库首次提交内容异常，已停止。");
			} else if (!(await ensureInitialCommit(path, { timeoutMs: 30000 })).ok)
				throw new Error("初始化提交失败，请检查 Git 配置。");
		}
		state.head = await head(path);
		if (!state.head) throw new Error("没有可用的初始提交，请检查目标仓库。");
		await save(id, state);
	}
	const root = await runGit(path, ["rev-parse", "--show-toplevel"]);
	if (!root.ok || (await realpath(root.stdout)) !== path || (await head(path)) !== state.head)
		throw new Error("仓库或提交已变化，请检查目标目录。");
	if (slug && !request.localOnly && !state.pushed) {
		try {
			if (!state.repoId) {
				await checkGithubName(slug);
				if ((await githubLogin()) !== slug.split("/")[0]) throw new Error("GitHub 账号变化，请重新登录。");
				await authorize();
				state.repoId = await createPrivateRepository(slug);
				await save(id, state);
			}
			await authorize();
			await pushInitialCommit(path, slug, state.repoId, state.head, authorize);
			state.pushed = true;
			await save(id, state);
		} catch (error) {
			return {
				kind: "failure",
				message: error instanceof Error ? error.message : "GitHub 操作失败",
				canRegisterLocal: true,
			};
		}
	}
	if ((await identity(path)) !== state.directory || (await head(path)) !== state.head)
		throw new Error("登记前仓库或提交发生变化。");
	await authorize();
	const preview = await previewExplicitProjectRegistration(path);
	state.projectId = preview.registeredWorkspaceId ?? preview.sameRepositoryWorkspaceIds[0] ?? (await register(path));
	await save(id, state);
	return { kind: "registered", projectId: state.projectId };
}
export async function createProject(
	request: CreationRequest,
	grant: string | null,
	register: Register,
	authorize: () => Promise<void> = async () => {},
): Promise<CreationResult> {
	const remote = grant !== null;
	const scope = grant === null ? "local" : `grant:${grant}`;
	try {
		switch (request.action) {
			case "environment": {
				const { roots } = await locations(remote);
				if (!roots.length) throw new Error("没有可用的项目父目录。");
				return { kind: "environment", parent: roots[0], roots, login: await githubLogin() };
			}
			case "directories": {
				const parent = await directory(request.path, remote, true);
				const paths = (await inspect(parent))
					? (await readdir(parent, { withFileTypes: true }))
							.filter(
								(e) =>
									e.isDirectory() &&
									!e.name.startsWith(".") &&
									e.name.toLowerCase().startsWith(request.prefix?.toLowerCase() ?? ""),
							)
							.map((e) => join(parent, e.name))
							.sort()
							.slice(0, 200)
					: [];
				return { kind: "directories", paths };
			}
			case "preview": {
				const state = await prepare(request.draft, remote, scope);
				const id = randomUUID();
				await save(id, state);
				return {
					kind: "preview",
					id,
					path: state.path,
					initialize: state.initialize,
					existing: !!state.existing,
					slug: state.slug,
				};
			}
			case "submit":
				return await lockedFileSystem.withLock({ path: `${file(request.id)}.operation` }, () =>
					submit(request, remote, scope, register, authorize),
				);
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : "无法添加项目。";
		const code = error instanceof Error && "syscall" in error ? (error as NodeJS.ErrnoException).code : undefined;
		return {
			kind: "failure",
			message:
				code === "EEXIST"
					? "目标目录已存在，请重新预览。"
					: code === "ENOENT"
						? "目录或请求记录不存在，请核对后重新预览。"
						: code
							? "无法访问目标目录或项目记录，请检查权限。"
							: message,
			canRegisterLocal: false,
		};
	}
}
