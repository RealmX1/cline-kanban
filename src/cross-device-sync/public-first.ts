// v1 只允许单个 origin/main。项目本地配置绑定已批准的实际地址，不能继承全局开关。
import { createHash, randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { runGit } from "../workspace/git-utils";
import { createNonInteractiveGitEnv, readRefOid } from "./git-refs";

// Remote-first 沿用 v1 协议。已安装的 base-branch-sync 用这个键决定是否走本地交回，
// 并用完整引用复核在途候选。不能写第二个开关或迁移引用。
const MODE_KEY = "kanban.crossDeviceSync.publicFirst";
const MODE_PATTERN = "^kanban\\.crossDeviceSync\\.(publicfirst|remote-?first|main-?remote)$";
export const PUBLIC_REF_PREFIX = "refs/kanban-public-first/";
export const publicGitEnv = () => createNonInteractiveGitEnv({ GIT_NO_REPLACE_OBJECTS: "1" });
export const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export async function publicMainRef(repoPath: string, baseRef = "main"): Promise<string | null> {
	if (baseRef !== "main" && baseRef !== "refs/heads/main") return null;
	try {
		if (!(await stat(repoPath)).isDirectory()) return null;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	// 一次读取协议键及易与 CLI 选项混淆的键，保留空值、换行与重复记录。Git 输出的键名中仅 subsection 区分大小写。
	const mode = await runGit(repoPath, ["config", "--local", "--null", "--get-regexp", MODE_PATTERN], {
		env: publicGitEnv(),
		trimStdout: false,
	});
	if (!mode.ok) {
		if (
			(mode.exitCode === 1 && !mode.stderr && !mode.stdout) ||
			/not in a git directory|not a git repository|--local can only be used inside a git repository/i.test(
				mode.stderr,
			)
		)
			return null;
		throw new Error("无法核实项目的 Remote-first 配置。");
	}
	if (/(?:^|\0)kanban\.crossDeviceSync\.main-?remote(?:\n|\0)/.test(mode.stdout))
		throw new Error("Remote-first 不支持 mainRemote 或 main-remote 键。请核对本仓 publicRemote 配置。");
	if (/(?:^|\0)kanban\.crossDeviceSync\.remote-?first(?:\n|\0)/.test(mode.stdout))
		throw new Error(
			"Remote-first v1 不支持 remoteFirst 或 remote-first 键。请核对本仓 publicFirst 配置和在途交回，已暂停操作。",
		);
	const fingerprint = /^kanban\.crossDeviceSync\.publicfirst\nv1:([a-f0-9]{64})\0$/.exec(mode.stdout)?.[1];
	if (!fingerprint || mode.stderr) throw new Error("未知或冲突的 Remote-first 协议，已暂停操作。");
	return `${PUBLIC_REF_PREFIX}${fingerprint}/origin/main`;
}

export async function publicDestination(repoPath: string, expectedRef?: string) {
	const [configuredRemote, legacy] = await Promise.all([
		runGit(repoPath, ["config", "--get", "kanban.crossDeviceSync.publicRemote"]),
		// 旧技能读取所有层级。全局开启的设备需先对本项目显式关闭，不能忽略真实的旧写入者。
		runGit(repoPath, ["config", "--bool", "--get", "kanban.crossDeviceSync.publishBaseOnLanding"]),
	]);
	if (
		(configuredRemote.ok
			? configuredRemote.stdout !== "origin"
			: configuredRemote.exitCode !== 1 || configuredRemote.stderr) ||
		(legacy.ok ? legacy.stdout !== "false" : legacy.exitCode !== 1 || legacy.stderr)
	)
		throw new Error("Remote-first v1 仅支持 origin，须先停用旧技能的自动发布。");
	const readAddresses = async () =>
		await Promise.all(
			[false, true].map(async (push) => {
				const result = await runGit(
					repoPath,
					["remote", "get-url", ...(push ? ["--push"] : []), "--all", "origin"],
					{ trimStdout: false },
				);
				const value = result.stdout.replace(/\n$/, "");
				if (!result.ok || !value || /[\r\n]/.test(value)) throw new Error("origin 必须只有一个实际地址。");
				return value;
			}),
		);
	const urls = await readAddresses();
	const url = urls[0];
	if (
		!url ||
		url !== urls[1] ||
		/[?#\s]/.test(url) ||
		!/^(?:(?:https:\/\/|ssh:\/\/(?:[\w.-]+@)?)[\w.-]+(?::\d+)?\/|[\w.-]+@[\w.-]+:|\/)[^@]+$/.test(url)
	)
		throw new Error("origin 读取与发布地址不一致或协议不受支持。");
	// 以 URL 直接推送时仍会应用 URL 重写，拒绝任何实际匹配的二次映射。
	const rules = await runGit(repoPath, ["config", "--null", "--get-regexp", "^url\\..*\\.(push)?insteadof$"], {
		trimStdout: false,
	});
	if (!rules.ok && (rules.exitCode !== 1 || rules.stderr)) throw new Error("无法核对 Git 地址重写配置。");
	for (const record of rules.stdout.split("\0")) {
		if (!record) continue;
		const separator = record.indexOf("\n");
		if (separator < 0) throw new Error("地址重写规则无效。");
		const prefix = record.slice(separator + 1);
		if (prefix && url.startsWith(prefix)) throw new Error("不允许二次地址重写。");
	}
	const fingerprint = digest(url);
	if (expectedRef && expectedRef !== `${PUBLIC_REF_PREFIX}${fingerprint}/origin/main`)
		throw new Error("origin 地址已变化，须重新核对发布目标。");
	return { url, fingerprint };
}

export async function enablePublicFirst(repoPath: string, approvedFingerprint: string) {
	const { fingerprint } = await publicDestination(repoPath);
	if (fingerprint !== approvedFingerprint || (await publicMainRef(repoPath)))
		throw new Error("请核对项目状态和 origin 指纹。");
	const written = await runGit(repoPath, ["config", "--local", MODE_KEY, `v1:${fingerprint}`]);
	if (!written.ok) throw new Error("无法写入项目协议。");
}

// 专用引用只接受验证过的快进。普通 fetch 的强制 refspec 不得改写已用于归属的证据。
// 独立临时引用固定本次实际收到的对象，避免读取到其他 fetch 的结果。
export async function fetchPublicMain(repoPath: string, ref: string, timeoutMs = 60_000): Promise<string | null> {
	const { url } = await publicDestination(repoPath, ref);
	const temporary = `refs/kanban-fetch/${randomUUID()}`;
	const env = publicGitEnv();
	const initial = await readRefOid(repoPath, ref);
	const fetched = await runGit(
		repoPath,
		[
			"-c",
			"core.hooksPath=/dev/null",
			"fetch",
			"--no-tags",
			"--no-recurse-submodules",
			"--no-write-fetch-head",
			"--refmap=",
			"--",
			url,
			`refs/heads/main:${temporary}`,
		],
		{ env, timeoutMs },
	);
	if (!fetched.ok) {
		if (/couldn't find remote ref/i.test(fetched.stderr)) throw new Error("origin/main 已缺失，请核对远端历史。");
		if (
			/authentication failed|permission denied|could not read (?:username|password)|repository not found|returned error: (?:401|403|404)|host key verification failed|certificate problem/i.test(
				fetched.stderr,
			)
		)
			throw new Error("origin/main 身份验证、访问权限或地址核验失败，请检查凭据和仓库配置。");
		return null;
	}
	try {
		const tip = await readRefOid(repoPath, temporary);
		if (!tip) throw new Error("远端 SHA 不可读。");
		const contains = async (descendant: string, ancestor: string) =>
			(await runGit(repoPath, ["merge-base", "--is-ancestor", ancestor, descendant], { env })).ok;
		if (initial && tip !== initial && !(await contains(tip, initial)))
			throw new Error("远端主线回退或分叉，已保留旧证明，请复核。");
		for (let i = 0; i < 3; i++) {
			const before = await readRefOid(repoPath, ref);
			if (before === tip) return tip;
			if (before !== initial) {
				// 仅当并发刷新确实推进到本次结果的后继时复用，真实回退由 fetch 前的基线识别。
				if (before && (await contains(before, tip))) return before;
				if (!before || !(await contains(tip, before))) throw new Error("并发刷新期间远端证明异常，已暂停更新。");
			}
			if ((await runGit(repoPath, ["update-ref", "--no-deref", ref, tip, before ?? ""], { env })).ok) return tip;
		}
		throw new Error("远端基线并发更新，请重试。");
	} finally {
		await runGit(repoPath, ["update-ref", "-d", temporary], { env });
	}
}

export async function requirePublicCommitIfEnabled(repoPath: string, commit: string, baseRef = "main") {
	const ref = await publicMainRef(repoPath, baseRef);
	if (!ref) return;
	const tip = await fetchPublicMain(repoPath, ref);
	if (!tip || !(await runGit(repoPath, ["merge-base", "--is-ancestor", commit, tip], { env: publicGitEnv() })).ok)
		throw new Error("无法证明候选已被 origin/main 接受。");
}
