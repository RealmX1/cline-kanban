import { execFileSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { createTempDir } from "../utilities/temp-dir";

const repositoryRootPath = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const claudeSkillsDirectoryPath = join(repositoryRootPath, ".claude", "skills");
const agentsSkillsDirectoryPath = join(repositoryRootPath, ".agents", "skills");
const codexSkillsDirectoryPath = join(repositoryRootPath, ".codex", "skills");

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
		const exposedSkillNames = readdirSync(agentsSkillsDirectoryPath)
			.filter((entry) => !entry.startsWith("."))
			.sort();
		expect(exposedSkillNames.length).toBeGreaterThan(0);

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

			const exposedSkillNames = readdirSync(agentsSkillsDirectoryPath)
				.filter((entry) => !entry.startsWith("."))
				.sort();
			expect(exposedSkillNames.length).toBeGreaterThan(0);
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
