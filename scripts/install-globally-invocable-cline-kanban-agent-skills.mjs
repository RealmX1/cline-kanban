#!/usr/bin/env node
// 把本仓库中「需要在任意仓库里按名调用」的 agent skill 幂等符号链接进各 harness 的全局 skill 目录。
//
// 只有跨仓库消费的 skill 才进这个白名单；仅在本仓库内使用的 skill 继续走 .claude/skills 与 .agents/skills 项目内链接，
// 同一个 skill 不得同时占据 project 与 personal 两个 scope。

import {
	existsSync,
	lstatSync,
	mkdirSync,
	readlinkSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse as parsePath, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const GLOBALLY_INVOCABLE_SKILL_NAMES = ["cline-kanban-survey-sibling-task-work-in-same-workspace"];
const ALWAYS_INSTALLED_HARNESS_HOME_DIRECTORY_NAMES = [".claude", ".codex"];
const INSTALLED_ONLY_IF_HARNESS_HOME_EXISTS_DIRECTORY_NAMES = [".hermes"];
const PROJECT_LOCAL_SKILL_LINK_DIRECTORIES = [
	[".claude", "skills"],
	[".agents", "skills"],
];
const CLINE_TASK_WORKTREE_PATH_FRAGMENT = `${sep}.cline${sep}worktrees${sep}`;

const repositoryRootPath = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dryRun = process.argv.includes("--dry-run");

function fail(message) {
	process.stderr.write(`AGENT_SKILL_INSTALL_STATUS=REFUSED\n${message}\n`);
	process.exit(2);
}

// 全局链接指向一个 checkout；若从任务 worktree 安装，链接会指向随时会消失的临时目录。
// 这个失误在本机已经反复发生过，所以在这里 fail closed 而不是提示一句了事。
function assertInstallingFromDurableMainCheckout() {
	const gitEntryPath = join(repositoryRootPath, ".git");
	if (!existsSync(gitEntryPath)) fail(`不是 git checkout: ${repositoryRootPath}`);
	if (!lstatSync(gitEntryPath).isDirectory()) {
		fail(`${repositoryRootPath} 是 linked git worktree（.git 是文件）。必须从 cline-kanban 主 checkout 运行本安装器。`);
	}
	if (`${repositoryRootPath}${sep}`.includes(CLINE_TASK_WORKTREE_PATH_FRAGMENT)) {
		fail(`${repositoryRootPath} 位于 cline 任务 worktree 下。必须从 cline-kanban 主 checkout 运行本安装器。`);
	}
}

function lstatSafe(candidatePath) {
	try {
		return lstatSync(candidatePath);
	} catch {
		return null;
	}
}

function isExistingDirectory(candidatePath) {
	try {
		return statSync(candidatePath).isDirectory();
	} catch {
		return false;
	}
}

// 逐段解析路径并跟踪每一层符号链接（含尚未创建目标的悬空软链），
// 确保预先存在的 `~/.agents/skills -> ~/.gemini/config/skills` 等重定向也能在写入前被拦截。
function resolveCanonicalPathFollowingSymlinks(candidatePath, remainingDepth = 40) {
	const absoluteCandidatePath = resolve(candidatePath);
	const parsed = parsePath(absoluteCandidatePath);
	const relativeFromRoot = relative(parsed.root, absoluteCandidatePath);
	const segments = relativeFromRoot ? relativeFromRoot.split(sep).filter(Boolean) : [];
	let currentPath = parsed.root;
	for (let index = 0; index < segments.length; index += 1) {
		const segment = segments[index];
		const nextPath = join(currentPath, segment);
		const stat = lstatSafe(nextPath);
		if (stat?.isSymbolicLink()) {
			if (remainingDepth <= 0) {
				fail(`解析路径时遇到过深或循环符号链接: ${candidatePath}`);
			}
			const linkTarget = readlinkSync(nextPath);
			const resolvedTarget = resolve(currentPath, linkTarget);
			const remainder = segments.slice(index + 1);
			return resolveCanonicalPathFollowingSymlinks(
				remainder.length > 0 ? join(resolvedTarget, ...remainder) : resolvedTarget,
				remainingDepth - 1,
			);
		}
		currentPath = nextPath;
	}
	return currentPath;
}

function isSameOrDescendantPath(candidatePath, rootPath) {
	const rel = relative(rootPath, candidatePath);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isAntigravityCliPresent(homeDirectoryPath) {
	return (
		isExistingDirectory(join(homeDirectoryPath, ".gemini", "config")) ||
		isExistingDirectory(join(homeDirectoryPath, ".gemini", "antigravity-cli"))
	);
}

function assertTargetNotRedirectedToSharedAgentsPool(targetSkillDirectoryPath, homeDirectoryPath) {
	const sharedAgentsSkillsPath = join(homeDirectoryPath, ".agents", "skills");
	const canonicalSharedAgentsSkillsPath = resolveCanonicalPathFollowingSymlinks(sharedAgentsSkillsPath);
	const canonicalTargetSkillDirectoryPath = resolveCanonicalPathFollowingSymlinks(targetSkillDirectoryPath);
	if (
		isSameOrDescendantPath(canonicalTargetSkillDirectoryPath, canonicalSharedAgentsSkillsPath) ||
		isSameOrDescendantPath(canonicalSharedAgentsSkillsPath, canonicalTargetSkillDirectoryPath)
	) {
		fail(
			`${targetSkillDirectoryPath} 与跨工具公共技能目录 ${sharedAgentsSkillsPath}` +
				`（解析为 ${canonicalSharedAgentsSkillsPath}）重叠，拒绝写入 ~/.agents/skills。`,
		);
	}
}

function resolveValidatedAntigravitySkillDirectoryPath(homeDirectoryPath) {
	const geminiConfigPath = join(homeDirectoryPath, ".gemini", "config");
	if (lstatSafe(geminiConfigPath) && !isExistingDirectory(geminiConfigPath)) {
		fail(`${geminiConfigPath} 已存在但不是目录，无法安全安装 Antigravity 全局技能。`);
	}
	const antigravitySkillDirectoryPath = join(geminiConfigPath, "skills");
	if (lstatSafe(antigravitySkillDirectoryPath) && !isExistingDirectory(antigravitySkillDirectoryPath)) {
		fail(`${antigravitySkillDirectoryPath} 已存在但不是目录，无法安全安装 Antigravity 全局技能。`);
	}
	return antigravitySkillDirectoryPath;
}

function resolveHarnessSkillDirectoryPaths() {
	const homeDirectoryPath = homedir();
	const harnessSkillDirectoryPaths = [];
	for (const harnessHomeDirectoryName of ALWAYS_INSTALLED_HARNESS_HOME_DIRECTORY_NAMES) {
		harnessSkillDirectoryPaths.push(join(homeDirectoryPath, harnessHomeDirectoryName, "skills"));
	}
	for (const harnessHomeDirectoryName of INSTALLED_ONLY_IF_HARNESS_HOME_EXISTS_DIRECTORY_NAMES) {
		const harnessHomePath = join(homeDirectoryPath, harnessHomeDirectoryName);
		if (isExistingDirectory(harnessHomePath)) harnessSkillDirectoryPaths.push(join(harnessHomePath, "skills"));
	}
	// Antigravity CLI 仅从 ~/.gemini/config/skills 加载用户级技能（绝不写入 ~/.agents/skills/ 跨工具公共池）。
	if (isAntigravityCliPresent(homeDirectoryPath)) {
		harnessSkillDirectoryPaths.push(resolveValidatedAntigravitySkillDirectoryPath(homeDirectoryPath));
	}
	for (const harnessSkillDirectoryPath of harnessSkillDirectoryPaths) {
		assertTargetNotRedirectedToSharedAgentsPool(harnessSkillDirectoryPath, homeDirectoryPath);
	}
	return harnessSkillDirectoryPaths;
}

function installSkillLink(skillSourcePath, skillLinkPath, backupSuffix) {
	const existingEntryStat = lstatSafe(skillLinkPath);
	if (!existingEntryStat) {
		if (!dryRun) symlinkSync(skillSourcePath, skillLinkPath);
		return "LINKED";
	}
	if (existingEntryStat.isSymbolicLink()) {
		const currentTargetPath = resolve(dirname(skillLinkPath), readlinkSync(skillLinkPath));
		if (currentTargetPath === skillSourcePath) return "ALREADY_LINKED";
		if (!dryRun) {
			rmSync(skillLinkPath);
			symlinkSync(skillSourcePath, skillLinkPath);
		}
		return "RELINKED";
	}
	if (!dryRun) {
		renameSync(skillLinkPath, `${skillLinkPath}.bak.${backupSuffix}`);
		symlinkSync(skillSourcePath, skillLinkPath);
	}
	return "BACKED_UP_AND_LINKED";
}

assertInstallingFromDurableMainCheckout();
// 在执行任何文件系统写入前先完成全部目标目录与 single-scope 校验，确保 fail-closed 不留半安装状态。
const harnessSkillDirectoryPaths = resolveHarnessSkillDirectoryPaths();
const validatedSkills = GLOBALLY_INVOCABLE_SKILL_NAMES.map((skillName) => {
	const skillSourcePath = join(repositoryRootPath, ".codex", "skills", skillName);
	if (!existsSync(join(skillSourcePath, "SKILL.md"))) fail(`缺少 skill 源目录: ${skillSourcePath}`);
	for (const projectLocalSkillLinkDirectorySegments of PROJECT_LOCAL_SKILL_LINK_DIRECTORIES) {
		const projectLocalLinkPath = join(repositoryRootPath, ...projectLocalSkillLinkDirectorySegments, skillName);
		if (lstatSafe(projectLocalLinkPath)) {
			fail(
				`${relative(repositoryRootPath, projectLocalLinkPath)} 与全局安装冲突：` +
					"同一个 skill 不得同时以 project 与 personal scope 出现，请先删除项目内链接。",
			);
		}
	}
	return { skillName, skillSourcePath };
});

const backupSuffix = new Date().toISOString().replace(/[:.]/g, "-");
process.stdout.write(`INSTALL_SOURCE_CHECKOUT=${repositoryRootPath}\n`);
process.stdout.write(`DRY_RUN=${dryRun ? "1" : "0"}\n`);

for (const { skillName, skillSourcePath } of validatedSkills) {
	for (const harnessSkillDirectoryPath of harnessSkillDirectoryPaths) {
		if (!dryRun) mkdirSync(harnessSkillDirectoryPath, { recursive: true });
		const skillLinkPath = join(harnessSkillDirectoryPath, skillName);
		const outcome = installSkillLink(skillSourcePath, skillLinkPath, backupSuffix);
		process.stdout.write(`${outcome}: ${skillLinkPath} -> ${skillSourcePath}\n`);
	}
}

process.stdout.write("AGENT_SKILL_INSTALL_STATUS=COMPLETED\n");
