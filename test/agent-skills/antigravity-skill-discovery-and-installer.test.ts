import { execFileSync } from "node:child_process";
import {
	copyFileSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { createTempDir } from "../utilities/temp-dir";

const repositoryRootPath = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const claudeSkillsDirectoryPath = join(repositoryRootPath, ".claude", "skills");
const agentsSkillsDirectoryPath = join(repositoryRootPath, ".agents", "skills");
const codexSkillsDirectoryPath = join(repositoryRootPath, ".codex", "skills");
const agentSkillInstallerScriptPath = join(
	repositoryRootPath,
	"scripts",
	"install-globally-invocable-cline-kanban-agent-skills.mjs",
);

const GLOBAL_ONLY_SKILL_NAME = "cline-kanban-survey-sibling-task-work-in-same-workspace";
const ANTIGRAVITY_SKILL_BODY_MAX_BYTES = 24_000;
const KEBAB_CASE_SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function parseFrontmatterNameAndBody(skillMarkdown: string): { name: string | null; body: string } {
	const frontmatterMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(skillMarkdown);
	if (!frontmatterMatch) {
		return { name: null, body: skillMarkdown };
	}
	const frontmatter = frontmatterMatch[1] ?? "";
	const body = frontmatterMatch[2] ?? "";
	const nameMatch = /^name:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(frontmatter);
	return { name: nameMatch?.[1]?.trim() ?? null, body };
}

function isAgyBinaryAvailable(): boolean {
	try {
		execFileSync("agy", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

interface InstallerRunResult {
	exitCode: number;
	stdout: string;
	stderr: string;
	combinedOutput: string;
}

function createIsolatedMainCheckoutFixture(rootDirectoryPath: string): {
	checkoutPath: string;
	installerScriptPath: string;
	globalSkillSourcePath: string;
} {
	const checkoutPath = join(rootDirectoryPath, "cline-kanban-main");
	mkdirSync(join(checkoutPath, ".git"), { recursive: true });
	mkdirSync(join(checkoutPath, "scripts"), { recursive: true });
	const installerScriptPath = join(
		checkoutPath,
		"scripts",
		"install-globally-invocable-cline-kanban-agent-skills.mjs",
	);
	copyFileSync(agentSkillInstallerScriptPath, installerScriptPath);

	const globalSkillSourcePath = join(checkoutPath, ".codex", "skills", GLOBAL_ONLY_SKILL_NAME);
	mkdirSync(globalSkillSourcePath, { recursive: true });
	copyFileSync(
		join(codexSkillsDirectoryPath, GLOBAL_ONLY_SKILL_NAME, "SKILL.md"),
		join(globalSkillSourcePath, "SKILL.md"),
	);
	return { checkoutPath, installerScriptPath, globalSkillSourcePath };
}

function runInstaller(options: {
	installerScriptPath: string;
	homeDirectoryPath: string;
	args?: string[];
}): InstallerRunResult {
	try {
		const stdout = execFileSync(process.execPath, [options.installerScriptPath, ...(options.args ?? [])], {
			encoding: "utf8",
			env: { PATH: process.env.PATH ?? "", HOME: options.homeDirectoryPath },
		});
		return { exitCode: 0, stdout, stderr: "", combinedOutput: stdout };
	} catch (error) {
		const failure = error as { status?: number; stdout?: string; stderr?: string };
		const stdout = failure.stdout ?? "";
		const stderr = failure.stderr ?? "";
		return { exitCode: failure.status ?? -1, stdout, stderr, combinedOutput: `${stdout}${stderr}` };
	}
}

describe("Antigravity project-local .agents/skills discovery contracts", () => {
	it("exposes the exact same project-local skill set as .claude/skills via repo-contained relative symlinks", () => {
		// `.gitignore` 忽略自动生成的 `.claude/skills/gitnexus/` 等本机目录，因此仅比对提交的项目级软链。
		const claudeEntries = readdirSync(claudeSkillsDirectoryPath)
			.filter(
				(entry) =>
					!entry.startsWith(".") &&
					entry !== "gitnexus" &&
					lstatSync(join(claudeSkillsDirectoryPath, entry)).isSymbolicLink(),
			)
			.sort();
		const agentsEntries = readdirSync(agentsSkillsDirectoryPath)
			.filter((entry) => !entry.startsWith("."))
			.sort();

		expect(agentsEntries.length).toBeGreaterThan(0);
		expect(agentsEntries).toEqual(claudeEntries);
		expect(agentsEntries).not.toContain(GLOBAL_ONLY_SKILL_NAME);

		const canonicalRepositoryRootPath = realpathSync(repositoryRootPath);
		for (const skillName of agentsEntries) {
			const linkPath = join(agentsSkillsDirectoryPath, skillName);
			const linkStat = lstatSync(linkPath);
			expect(linkStat.isSymbolicLink()).toBe(true);

			const rawLinkTarget = readlinkSync(linkPath);
			expect(isAbsolute(rawLinkTarget)).toBe(false);
			expect(rawLinkTarget).toBe(`../../.codex/skills/${skillName}`);

			const resolvedTargetPath = realpathSync(linkPath);
			const relativeToRepo = relative(canonicalRepositoryRootPath, resolvedTargetPath);
			expect(relativeToRepo.startsWith("..")).toBe(false);
			expect(isAbsolute(relativeToRepo)).toBe(false);
			expect(existsSync(join(resolvedTargetPath, "SKILL.md"))).toBe(true);
		}
	});

	it("keeps every Antigravity-exposed skill compliant with frontmatter name and body byte budget", () => {
		const exposedSkillNames = [
			...readdirSync(agentsSkillsDirectoryPath).filter((entry) => !entry.startsWith(".")),
			GLOBAL_ONLY_SKILL_NAME,
		];

		for (const skillName of exposedSkillNames) {
			const skillMarkdownPath = join(codexSkillsDirectoryPath, skillName, "SKILL.md");
			const skillMarkdown = readFileSync(skillMarkdownPath, "utf8");
			const { name, body } = parseFrontmatterNameAndBody(skillMarkdown);

			expect(name).toBe(skillName);
			expect(name).toMatch(KEBAB_CASE_SKILL_NAME_PATTERN);
			expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(ANTIGRAVITY_SKILL_BODY_MAX_BYTES);
		}
	});

	it.skipIf(!isAgyBinaryAvailable())(
		"passes `agy plugin validate --strict --json` for all Antigravity-exposed skills",
		() => {
			const temporaryDirectory = createTempDir("kanban-agy-skill-validate-");
			onTestFinished(() => temporaryDirectory.cleanup());

			const pluginRootPath = join(temporaryDirectory.path, "plugin");
			const pluginSkillsRootPath = join(pluginRootPath, "skills");
			mkdirSync(join(pluginRootPath, ".antigravity-plugin"), { recursive: true });
			mkdirSync(pluginSkillsRootPath, { recursive: true });
			writeFileSync(
				join(pluginRootPath, ".antigravity-plugin", "plugin.json"),
				JSON.stringify(
					{
						name: "cline-kanban-skills-contract-test",
						version: "0.0.1",
						description: "Temporary plugin manifest for validating cline-kanban Antigravity skills.",
					},
					null,
					2,
				),
			);

			const exposedSkillNames = [
				...readdirSync(agentsSkillsDirectoryPath).filter((entry) => !entry.startsWith(".")),
				GLOBAL_ONLY_SKILL_NAME,
			];
			for (const skillName of exposedSkillNames) {
				cpSync(join(codexSkillsDirectoryPath, skillName), join(pluginSkillsRootPath, skillName), {
					recursive: true,
				});
			}

			const stdout = execFileSync("agy", ["plugin", "validate", "--strict", "--json", pluginRootPath], {
				encoding: "utf8",
			});
			const validationReport = JSON.parse(stdout) as {
				findings?: Array<{ severity?: string; message?: string }>;
				components?: { skills?: number };
			};
			const blockingFindings = (validationReport.findings ?? []).filter(
				(finding) => finding.severity === "error" || finding.severity === "warning",
			);
			expect(blockingFindings).toEqual([]);
			expect(validationReport.components?.skills).toBe(exposedSkillNames.length);
		},
	);
});

describe("Antigravity global skill installer integration", () => {
	it("links into ~/.gemini/config/skills when only ~/.gemini/antigravity-cli exists, stays idempotent, and never writes ~/.agents/skills", () => {
		const temporaryDirectory = createTempDir("kanban-agy-installer-cli-only-");
		onTestFinished(() => temporaryDirectory.cleanup());

		const fakeHomePath = join(temporaryDirectory.path, "home");
		mkdirSync(join(fakeHomePath, ".gemini", "antigravity-cli"), { recursive: true });
		const fixture = createIsolatedMainCheckoutFixture(temporaryDirectory.path);

		const dryRunResult = runInstaller({
			installerScriptPath: fixture.installerScriptPath,
			homeDirectoryPath: fakeHomePath,
			args: ["--dry-run"],
		});
		expect(dryRunResult.exitCode).toBe(0);
		expect(dryRunResult.stdout).toContain("AGENT_SKILL_INSTALL_STATUS=COMPLETED");
		expect(dryRunResult.stdout).toContain(
			`LINKED: ${join(fakeHomePath, ".gemini", "config", "skills", GLOBAL_ONLY_SKILL_NAME)}`,
		);
		expect(existsSync(join(fakeHomePath, ".gemini", "config"))).toBe(false);
		expect(existsSync(join(fakeHomePath, ".agents"))).toBe(false);

		const firstInstall = runInstaller({
			installerScriptPath: fixture.installerScriptPath,
			homeDirectoryPath: fakeHomePath,
		});
		expect(firstInstall.exitCode).toBe(0);
		expect(firstInstall.stdout).toContain("AGENT_SKILL_INSTALL_STATUS=COMPLETED");

		const agySkillLinkPath = join(fakeHomePath, ".gemini", "config", "skills", GLOBAL_ONLY_SKILL_NAME);
		expect(lstatSync(agySkillLinkPath).isSymbolicLink()).toBe(true);
		expect(realpathSync(resolve(dirname(agySkillLinkPath), readlinkSync(agySkillLinkPath)))).toBe(
			realpathSync(fixture.globalSkillSourcePath),
		);
		expect(existsSync(join(fakeHomePath, ".agents"))).toBe(false);

		const secondInstall = runInstaller({
			installerScriptPath: fixture.installerScriptPath,
			homeDirectoryPath: fakeHomePath,
		});
		expect(secondInstall.exitCode).toBe(0);
		expect(secondInstall.stdout).toContain(`ALREADY_LINKED: ${agySkillLinkPath}`);
	});

	it("skips ~/.gemini/config/skills when neither ~/.gemini/config nor ~/.gemini/antigravity-cli exists", () => {
		const temporaryDirectory = createTempDir("kanban-agy-installer-no-agy-");
		onTestFinished(() => temporaryDirectory.cleanup());

		const fakeHomePath = join(temporaryDirectory.path, "home");
		mkdirSync(fakeHomePath, { recursive: true });
		const fixture = createIsolatedMainCheckoutFixture(temporaryDirectory.path);

		const result = runInstaller({
			installerScriptPath: fixture.installerScriptPath,
			homeDirectoryPath: fakeHomePath,
		});
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("AGENT_SKILL_INSTALL_STATUS=COMPLETED");
		expect(existsSync(join(fakeHomePath, ".gemini"))).toBe(false);
		expect(existsSync(join(fakeHomePath, ".claude", "skills", GLOBAL_ONLY_SKILL_NAME))).toBe(true);
		expect(existsSync(join(fakeHomePath, ".codex", "skills", GLOBAL_ONLY_SKILL_NAME))).toBe(true);
	});

	it("refuses installation with exit code 2 when the global skill also has a project-local .agents/skills symlink", () => {
		const temporaryDirectory = createTempDir("kanban-agy-installer-conflict-");
		onTestFinished(() => temporaryDirectory.cleanup());

		const fakeHomePath = join(temporaryDirectory.path, "home");
		mkdirSync(join(fakeHomePath, ".gemini", "config"), { recursive: true });
		const fixture = createIsolatedMainCheckoutFixture(temporaryDirectory.path);

		mkdirSync(join(fixture.checkoutPath, ".agents", "skills"), { recursive: true });
		symlinkSync(
			`../../.codex/skills/${GLOBAL_ONLY_SKILL_NAME}`,
			join(fixture.checkoutPath, ".agents", "skills", GLOBAL_ONLY_SKILL_NAME),
		);

		const result = runInstaller({
			installerScriptPath: fixture.installerScriptPath,
			homeDirectoryPath: fakeHomePath,
		});
		expect(result.exitCode).toBe(2);
		expect(result.combinedOutput).toContain("AGENT_SKILL_INSTALL_STATUS=REFUSED");
		expect(result.combinedOutput).toContain(join(".agents", "skills", GLOBAL_ONLY_SKILL_NAME));
	});

	it("treats regular files at ~/.gemini/config or ~/.gemini/antigravity-cli as absent instead of directories", () => {
		const temporaryDirectory = createTempDir("kanban-agy-installer-regular-file-");
		onTestFinished(() => temporaryDirectory.cleanup());

		const fakeHomePath = join(temporaryDirectory.path, "home");
		mkdirSync(join(fakeHomePath, ".gemini"), { recursive: true });
		writeFileSync(join(fakeHomePath, ".gemini", "config"), "not-a-directory\n");
		writeFileSync(join(fakeHomePath, ".gemini", "antigravity-cli"), "not-a-directory\n");
		const fixture = createIsolatedMainCheckoutFixture(temporaryDirectory.path);

		const result = runInstaller({
			installerScriptPath: fixture.installerScriptPath,
			homeDirectoryPath: fakeHomePath,
		});
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("AGENT_SKILL_INSTALL_STATUS=COMPLETED");
		expect(result.stdout).not.toContain(join(".gemini", "config", "skills"));
		expect(existsSync(join(fakeHomePath, ".claude", "skills", GLOBAL_ONLY_SKILL_NAME))).toBe(true);
		expect(existsSync(join(fakeHomePath, ".codex", "skills", GLOBAL_ONLY_SKILL_NAME))).toBe(true);
	});

	it("fails closed before writing any harness link when ~/.gemini/antigravity-cli exists but ~/.gemini/config is a file", () => {
		const temporaryDirectory = createTempDir("kanban-agy-installer-config-file-conflict-");
		onTestFinished(() => temporaryDirectory.cleanup());

		const fakeHomePath = join(temporaryDirectory.path, "home");
		mkdirSync(join(fakeHomePath, ".gemini", "antigravity-cli"), { recursive: true });
		writeFileSync(join(fakeHomePath, ".gemini", "config"), "not-a-directory\n");
		const fixture = createIsolatedMainCheckoutFixture(temporaryDirectory.path);

		const result = runInstaller({
			installerScriptPath: fixture.installerScriptPath,
			homeDirectoryPath: fakeHomePath,
		});
		expect(result.exitCode).toBe(2);
		expect(result.combinedOutput).toContain("AGENT_SKILL_INSTALL_STATUS=REFUSED");
		expect(existsSync(join(fakeHomePath, ".claude"))).toBe(false);
		expect(existsSync(join(fakeHomePath, ".codex"))).toBe(false);
	});

	it("fails closed before writing any harness link when ~/.gemini/config/skills symlinks into ~/.agents/skills", () => {
		const temporaryDirectory = createTempDir("kanban-agy-installer-shared-pool-symlink-");
		onTestFinished(() => temporaryDirectory.cleanup());

		const fakeHomePath = join(temporaryDirectory.path, "home");
		const sharedAgentsSkillsPath = join(fakeHomePath, ".agents", "skills");
		mkdirSync(sharedAgentsSkillsPath, { recursive: true });
		const preExistingSharedSkillPath = join(sharedAgentsSkillsPath, GLOBAL_ONLY_SKILL_NAME);
		writeFileSync(preExistingSharedSkillPath, "sentinel\n");

		mkdirSync(join(fakeHomePath, ".gemini", "config"), { recursive: true });
		symlinkSync(sharedAgentsSkillsPath, join(fakeHomePath, ".gemini", "config", "skills"));
		const fixture = createIsolatedMainCheckoutFixture(temporaryDirectory.path);

		const result = runInstaller({
			installerScriptPath: fixture.installerScriptPath,
			homeDirectoryPath: fakeHomePath,
		});
		expect(result.exitCode).toBe(2);
		expect(result.combinedOutput).toContain("AGENT_SKILL_INSTALL_STATUS=REFUSED");
		expect(readFileSync(preExistingSharedSkillPath, "utf8")).toBe("sentinel\n");
		expect(existsSync(join(fakeHomePath, ".claude"))).toBe(false);
		expect(existsSync(join(fakeHomePath, ".codex"))).toBe(false);
	});

	it("fails closed when ~/.agents/skills is a dangling symlink to ~/.gemini/config/skills or when ~/.codex/skills symlinks to ~/.agents/skills", () => {
		const danglingTempDir = createTempDir("kanban-agy-installer-dangling-shared-pool-");
		onTestFinished(() => danglingTempDir.cleanup());
		const danglingHome = join(danglingTempDir.path, "home");
		mkdirSync(join(danglingHome, ".gemini", "antigravity-cli"), { recursive: true });
		mkdirSync(join(danglingHome, ".agents"), { recursive: true });
		symlinkSync(join(danglingHome, ".gemini", "config", "skills"), join(danglingHome, ".agents", "skills"));
		const danglingFixture = createIsolatedMainCheckoutFixture(danglingTempDir.path);

		const danglingResult = runInstaller({
			installerScriptPath: danglingFixture.installerScriptPath,
			homeDirectoryPath: danglingHome,
		});
		expect(danglingResult.exitCode).toBe(2);
		expect(danglingResult.combinedOutput).toContain("AGENT_SKILL_INSTALL_STATUS=REFUSED");
		expect(existsSync(join(danglingHome, ".gemini", "config"))).toBe(false);
		expect(existsSync(join(danglingHome, ".claude"))).toBe(false);
		expect(existsSync(join(danglingHome, ".codex"))).toBe(false);

		const codexSymlinkTempDir = createTempDir("kanban-agy-installer-codex-shared-pool-");
		onTestFinished(() => codexSymlinkTempDir.cleanup());
		const codexHome = join(codexSymlinkTempDir.path, "home");
		const sharedPool = join(codexHome, ".agents", "skills");
		mkdirSync(sharedPool, { recursive: true });
		mkdirSync(join(codexHome, ".codex"), { recursive: true });
		symlinkSync(sharedPool, join(codexHome, ".codex", "skills"));
		const codexFixture = createIsolatedMainCheckoutFixture(codexSymlinkTempDir.path);

		const codexResult = runInstaller({
			installerScriptPath: codexFixture.installerScriptPath,
			homeDirectoryPath: codexHome,
		});
		expect(codexResult.exitCode).toBe(2);
		expect(codexResult.combinedOutput).toContain("AGENT_SKILL_INSTALL_STATUS=REFUSED");
		expect(existsSync(join(sharedPool, GLOBAL_ONLY_SKILL_NAME))).toBe(false);
		expect(existsSync(join(codexHome, ".claude"))).toBe(false);
	});
});
