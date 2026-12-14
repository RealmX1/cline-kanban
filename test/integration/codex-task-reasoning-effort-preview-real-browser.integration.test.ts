import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadWorkspaceContext } from "../../src/state/workspace-state";
import {
	createSpawnedChildProcessRegistrySigkilledAfterEachTest,
	waitForChildProcessExit,
} from "./runtime-integration-test-spawned-child-process-lifecycle";
import { createTaskEditorPackagedRuntimeBrowserTestFixture } from "./task-editor-packaged-runtime-browser-test-fixture";

const packagedCliPath = process.env.KANBAN_TASK_EDITOR_CREATION_PACKAGED_CLI_PATH;
const nativeCodexBinary = process.env.KANBAN_CODEX_NATIVE_SESSION_TEST_BINARY;
const children = createSpawnedChildProcessRegistrySigkilledAfterEachTest();
afterEach(async () => {
	await children.sigkillEveryStillRunningChildProcessAndWaitForExit();
	vi.unstubAllEnvs();
});

it.skipIf(!packagedCliPath || !nativeCodexBinary)(
	"打包浏览器预览目标项目的原生 Codex 推理档位并提交表单覆盖值",
	async () => {
		if (!packagedCliPath || !nativeCodexBinary) throw new Error("缺少打包 CLI 或原生 Codex");
		const browserFixture = await createTaskEditorPackagedRuntimeBrowserTestFixture(packagedCliPath, children);
		const { fixture, client, origin, environment } = browserFixture;
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		const createProject = async (repositoryDirectoryName: string, model: string, effortSettings: string) => {
			const { repositoryPath, commitAllRepositoryFilesAtDate } = fixture.createNonBareRepository({
				repositoryDirectoryName,
				initialBranchName: "main",
			});
			mkdirSync(join(repositoryPath, ".codex"));
			const configPath = join(repositoryPath, ".codex", "config.toml");
			writeFileSync(configPath, `model = "${model}"\n${effortSettings}`);
			commitAllRepositoryFilesAtDate({
				message: "初始化隔离配置",
				authorAndCommitterIsoDate: "2026-01-01T00:00:00Z",
			});
			const { workspaceId } = await loadWorkspaceContext(repositoryPath);
			return { repositoryPath, workspaceId, configPath };
		};
		const source = await createProject(
			"preview-source",
			"preview-source-model",
			'model_reasoning_effort = "high"\nplan_mode_reasoning_effort = "xhigh"\n',
		);
		const target = await createProject("preview-target", "preview-target-model", "");
		writeFileSync(
			join(environment.CODEX_HOME ?? "", "config.toml"),
			`check_for_update_on_startup = false\n${[source, target]
				.map(({ repositoryPath }) => `[projects.${JSON.stringify(repositoryPath)}]\ntrust_level = "trusted"\n`)
				.join("")}`,
		);
		const fixtureBinaryDirectory = join(fixture.isolatedHomeDirectoryPath, "codex-preview-fixture-binaries");
		mkdirSync(fixtureBinaryDirectory);
		const modelCatalog = ["preview-source-model", "preview-target-model"].map((slug, index) => ({
			slug,
			display_name: slug,
			visibility: "list",
			priority: index,
			default_reasoning_level: "low",
			supported_reasoning_levels: ["low", "medium", "high", "xhigh"].map((effort) => ({ effort })),
		}));
		// 固定目录的默认档位，config/read 和 Plan 预设请求交给真实 Codex。
		writeFileSync(
			join(fixtureBinaryDirectory, "codex"),
			`#!/bin/sh
if [ "$1" = debug ] && [ "$2" = models ]; then
  printf '%s\\n' "$KANBAN_CODEX_PREVIEW_TEST_MODEL_CATALOG"
else
  exec "$KANBAN_CODEX_PREVIEW_TEST_NATIVE_BINARY" "$@"
fi
`,
			{ mode: 0o700 },
		);
		environment.KANBAN_CODEX_PREVIEW_TEST_MODEL_CATALOG = JSON.stringify({ models: modelCatalog });
		environment.KANBAN_CODEX_PREVIEW_TEST_NATIVE_BINARY = nativeCodexBinary;
		environment.PATH = `${fixtureBinaryDirectory}:${environment.PATH}`;
		const runtime = await browserFixture.startRuntime(source.repositoryPath);
		try {
			const targetClient = client(target.workspaceId);
			await client(source.workspaceId).runtime.saveConfig.mutate({
				selectedAgentId: "codex",
				userInterfacePreferencesSharedAcrossBrowserOrigins: {
					taskProjectAssignmentAutomaticAnalysisEnabled: false,
				},
			});
			await targetClient.runtime.saveConfig.mutate({ selectedAgentId: "codex" });
			const browser = await browserFixture.launchBrowser();
			try {
				const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
				await page.addInitScript(() => {
					localStorage.setItem("kanban.onboarding.dialog.shown", "true");
					sessionStorage.setItem("kanban.selected-board-or-single-project-scope.v1", "board_scope_all_projects");
				});
				await page.goto(`${origin}/${source.workspaceId}`);
				const editor = page
					.getByRole("dialog")
					.filter({ has: page.getByRole("button", { name: "关闭任务编辑器" }) });
				const reasoning = editor.getByLabel("推理强度", { exact: true });
				const planMode = editor.getByRole("checkbox", { name: "以 Plan Mode 启动" });
				const openEditor = async (title: string) => {
					await page.getByRole("button", { name: "Create task", exact: true }).first().click();
					await editor.getByRole("textbox", { name: "任务名称（可选）", exact: true }).fill(title);
					await editor.getByRole("textbox", { name: "任务正文", exact: true }).fill(title);
					for (const label of [/^模型与参数/u, /^Plan Mode：/u]) {
						const expandSetting = editor.getByRole("button", { name: label });
						if (await expandSetting.isVisible()) await expandSetting.click();
					}
				};
				const pickTargetProject = async () => {
					const projectPicker = editor.getByTestId("task-creation-target-project-field").getByRole("button");
					await projectPicker.click();
					await page.getByRole("button", { name: `preview-target ${target.repositoryPath}`, exact: true }).click();
					expect(await projectPicker.textContent()).toContain("preview-target");
				};
				const expectInheritedReasoning = async (label: string) =>
					await expect
						.poll(() => reasoning.locator('option[value=""]').textContent(), { timeout: 25_000 })
						.toBe(label);
				const saveAndReadCard = async (title: string, workspaceId: string) => {
					await editor.getByRole("button", { name: "创建任务", exact: true }).click();
					await editor.waitFor({ state: "hidden" });
					const { board } = await client(workspaceId).workspace.getState.query();
					const card = board.columns.flatMap(({ cards }) => cards).find((entry) => entry.title === title);
					if (!card) throw new Error(`任务未保存：${title}`);
					return card;
				};
				await openEditor("沿用源项目配置");
				if (await planMode.isChecked()) await planMode.click();
				await expectInheritedReasoning("沿用 Codex 配置（high）");
				await planMode.click();
				await expectInheritedReasoning("沿用 Codex 配置（Extra High）");
				expect(await reasoning.inputValue()).toBe("");
				const cachedModelCatalog = await page.evaluate(() =>
					localStorage.getItem("kanban:task-agent-model-cache:terminal:codex"),
				);
				expect(cachedModelCatalog).toContain("preview-source-model");
				expect(cachedModelCatalog).not.toContain("codexStartupPreview");
				const inheritedCard = await saveAndReadCard("沿用源项目配置", source.workspaceId);
				expect(inheritedCard.startInPlanMode).toBe(true);
				expect(inheritedCard.codexReasoningEffortOverride).toBeUndefined();

				await openEditor("目标项目显式覆盖");
				if (await planMode.isChecked()) await planMode.click();
				await expectInheritedReasoning("沿用 Codex 配置（high）");
				const modelOptionsRoute = /\/api\/trpc\/[^?]*getTerminalAgentModelSelectionOptions/u;
				let releaseTargetPreview = () => {};
				const targetPreviewReleased = new Promise<void>((release) => {
					releaseTargetPreview = release;
				});
				await page.route(modelOptionsRoute, async (route) => {
					if (route.request().headers()["x-kanban-workspace-id"] === target.workspaceId)
						await targetPreviewReleased;
					await route.continue();
				});
				try {
					await pickTargetProject();
					await expectInheritedReasoning("沿用 Codex 配置");
				} finally {
					releaseTargetPreview();
					await page.unrouteAll({ behavior: "wait" });
				}
				await expectInheritedReasoning("沿用 Codex 配置（low）");
				await planMode.click();
				await expectInheritedReasoning("沿用 Codex 配置（medium）");
				await reasoning.selectOption("high");
				expect((await saveAndReadCard("目标项目显式覆盖", target.workspaceId)).codexReasoningEffortOverride).toBe(
					"high",
				);

				writeFileSync(target.configPath, "model = [");
				await openEditor("配置失败仍可创建");
				await pickTargetProject();
				const catalog = await targetClient.runtime.getTerminalAgentModelSelectionOptions.query({
					agentId: "codex",
					includeCodexStartupPreview: true,
				});
				expect(catalog.codexStartupPreview).toBeUndefined();
				expect(catalog.options).toHaveLength(2);
				await expectInheritedReasoning("沿用 Codex 配置");
				expect(await reasoning.locator('option[value="high"]').count()).toBe(1);
				expect(
					(await saveAndReadCard("配置失败仍可创建", target.workspaceId)).codexReasoningEffortOverride,
				).toBeUndefined();
			} finally {
				await browser.close();
			}
		} finally {
			runtime.kill("SIGINT");
			await waitForChildProcessExit(runtime, 30_000);
		}
	},
	90_000,
);
