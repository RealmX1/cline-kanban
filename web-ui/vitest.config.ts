import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { AgentReporter } from "vitest/node";

import { developmentValidationReporters } from "../test/output-mode/development-validation-reporter.js";
import { resolveTestOutputMode } from "../test/output-mode/test-output-mode.js";
import { createCompactVitestReporter } from "../test/output-mode/vitest-compact-reporter.js";

const require = createRequire(import.meta.url);
const rootPkg = JSON.parse(readFileSync(resolve(__dirname, "../package.json"), "utf-8")) as { version: string };
const outputMode = resolveTestOutputMode(process.env);
const developmentReporters = developmentValidationReporters(resolve(__dirname, ".."));
// web:test* 默认分流至 medium-test / light-test（不设 KANBAN_TEST_HEAVY_SLOT_EXCLUSIVE，以保守 2 worker 运行防队头阻塞）；
// 仅当显式覆写进入独占 heavy-test 槽位且核数 >= 8 时才放大至 4 worker。
const webVitestMaxWorkers = process.env.KANBAN_TEST_HEAVY_SLOT_EXCLUSIVE === "1" && availableParallelism() >= 8 ? 4 : 2;

export default defineConfig({
	plugins: [react()],
	// 私有测试checkout可能位于.git/worktrees内，保留敏感文件屏蔽，允许读取测试源码。
	server: { fs: { deny: [".env", ".env.*", "*.{crt,pem}"] } },
	define: {
		__APP_VERSION__: JSON.stringify(rootPkg.version),
	},
	resolve: {
		alias: {
			"@runtime-contract": resolve(__dirname, "../src/core/api-contract.ts"),
			"@runtime-peer-kanban-instance-terminal-websocket-close-codes": resolve(
				__dirname,
				"../src/core/peer-kanban-instance-terminal-websocket-close-codes.ts",
			),
			"@runtime-agent-system-prompt-contract": resolve(__dirname, "../src/core/agent-system-prompt-contract.ts"),
			"@runtime-state-stream-entity-synchronization": resolve(
				__dirname,
				"../src/core/runtime-state-stream-entity-synchronization.ts",
			),
			"@runtime-agent-session-pty-host-diagnostics-contract": resolve(
				__dirname,
				"../src/core/agent-session-pty-host-diagnostics-contract.ts",
			),
			"@runtime-task-closure-contract": resolve(__dirname, "../src/core/task-closure-contract.ts"),
			"@runtime-agent-prompt-image-attachment-reference": resolve(
				__dirname,
				"../src/core/agent-prompt-image-attachment-reference.ts",
			),
			"@runtime-task-editor-creation-submission-contract": resolve(
				__dirname,
				"../src/core/task-editor-creation-submission-contract.ts",
			),
			"@runtime-work-unit-relation-modeling-api-contract": resolve(
				__dirname,
				"../src/core/work-unit-relation-modeling-api-contract.ts",
			),
			// 模型只由插件间接依赖；统一身份以允许离线测试替换模型。
			"@tensorflow-models/universal-sentence-encoder": require.resolve(
				"@tensorflow-models/universal-sentence-encoder",
				{ paths: [require.resolve("@orama/plugin-embeddings")] },
			),
			"@": resolve(__dirname, "src"),
			"@runtime-project-visual-identity": resolve(__dirname, "../src/core/project-visual-identity.ts"),
			"@runtime-daily-work-progress-work-day": resolve(__dirname, "../src/core/daily-work-progress-work-day.ts"),
			"@runtime-parse-additional-agent-startup-arguments": resolve(
				__dirname,
				"../src/core/parse-additional-agent-startup-arguments.ts",
			),
			"@runtime-agent-catalog": resolve(__dirname, "../src/core/agent-catalog.ts"),
			"@runtime-agent-session-transport-selection": resolve(
				__dirname,
				"../src/core/agent-session-transport-selection.ts",
			),
			"@runtime-agent-conversation-tool-call-display": resolve(
				__dirname,
				"../src/agent-conversation/agent-conversation-tool-call-display.ts",
			),
			"@runtime-spoken-form": resolve(
				__dirname,
				"../src/notifications/notification-speech-technical-text-to-spoken-form.ts",
			),
			"@runtime-agent-conversation-timeline-grouping": resolve(
				__dirname,
				"../src/agent-conversation/agent-conversation-timeline-grouping.ts",
			),
			// dd2db 1b Relations 面板要用 kind 注册表（值引用），所以 tsconfig / vite / vitest 三处同步。
			"@runtime-inter-work-unit-recorded-relation-projection-contract": resolve(
				__dirname,
				"../src/core/inter-work-unit-recorded-relation-projection-contract.ts",
			),
			// dd2db 2.1 断言型关系：「添加关系」对话框列 kind、面板按决策来源分组都是值引用，同样三处同步。
			"@runtime-inter-work-unit-asserted-relation-kind-registry-contract": resolve(
				__dirname,
				"../src/core/inter-work-unit-asserted-relation-kind-registry-contract.ts",
			),
			"@runtime-inter-work-unit-relation-assertion-lifecycle-event-contract": resolve(
				__dirname,
				"../src/core/inter-work-unit-relation-assertion-lifecycle-event-contract.ts",
			),
			"@runtime-kanban-web-ui-page-load-request-origin-nonce": resolve(
				__dirname,
				"../src/core/kanban-web-ui-page-load-request-origin-nonce.ts",
			),
			"@runtime-last-conversation-progress-observation": resolve(
				__dirname,
				"../src/core/last-conversation-progress-observation.ts",
			),
			"@runtime-notification-intelligence-purpose-binding-problems": resolve(
				__dirname,
				"../src/core/notification-intelligence-purpose-binding-problems.ts",
			),
			"@runtime-post-deploy-verification-done-entry-closure-contract": resolve(
				__dirname,
				"../src/core/post-deploy-verification-done-entry-closure-contract.ts",
			),
			"@runtime-post-deploy-verification-task-closed-and-awaiting-verification-predicates": resolve(
				__dirname,
				"../src/core/post-deploy-verification-task-closed-and-awaiting-verification-predicates.ts",
			),
			"@runtime-cross-project-recently-active-task-switcher-section-assignment": resolve(
				__dirname,
				"../src/core/cross-project-recently-active-task-switcher-section-assignment.ts",
			),
			"@runtime-viewing-system-task-section-grouping": resolve(
				__dirname,
				"../src/core/viewing-system-task-section-grouping.ts",
			),
			"@runtime-cross-project-task-switcher-entry-projection": resolve(
				__dirname,
				"../src/core/cross-project-task-switcher-entry-projection.ts",
			),
			"@runtime-agent-conversation-activity-observation": resolve(
				__dirname,
				"../src/core/agent-conversation-activity-observation.ts",
			),
			"@runtime-session-activity": resolve(__dirname, "../src/core/session-activity.ts"),
			"@runtime-task-interruption": resolve(__dirname, "../src/core/task-interruption.ts"),
			"@runtime-state-stream-workspace-metadata-probe-scope-declaration": resolve(
				__dirname,
				"../src/core/runtime-state-stream-workspace-metadata-probe-scope-declaration.ts",
			),
			"@runtime-shortcuts": resolve(__dirname, "../src/config/shortcut-utils.ts"),
			"@runtime-task-agent-permission-mode": resolve(__dirname, "../src/core/task-agent-permission-mode.ts"),
			"@runtime-task-card-action-board-column-transitions": resolve(
				__dirname,
				"../src/core/task-card-action-board-column-transitions.ts",
			),
			"@runtime-task-create-base-ref-resolution": resolve(
				__dirname,
				"../src/core/task-create-base-ref-resolution.ts",
			),
			"@runtime-task-id": resolve(__dirname, "../src/core/task-id.ts"),
			"@runtime-peer-kanban-instance-qualified-workspace-id": resolve(
				__dirname,
				"../src/core/peer-kanban-instance-qualified-workspace-id.ts",
			),
			"@runtime-git-remote-repository-identity": resolve(__dirname, "../src/core/git-remote-repository-identity.ts"),
			"@runtime-task-creation-origin-contract": resolve(__dirname, "../src/core/task-creation-origin-contract.ts"),
			"@runtime-peer-kanban-instance-ingress-procedure-classification": resolve(
				__dirname,
				"../src/core/peer-kanban-instance-ingress-procedure-classification.ts",
			),
			"@runtime-task-pinboard-pinning": resolve(__dirname, "../src/core/task-pinboard-pinning.ts"),
			"@runtime-task-title": resolve(__dirname, "../src/core/task-title.ts"),
			"@runtime-task-worktree-path": resolve(__dirname, "../src/workspace/task-worktree-path.ts"),
			"@runtime-task-state": resolve(__dirname, "../src/core/task-board-mutations.ts"),
		},
		conditions: ["import", "module", "browser", "default"],
	},
	test: {
		server: { deps: { inline: ["@orama/plugin-embeddings"] } },
		environment: "jsdom",
		// Node 26 的内置 Web Storage 会遮住 jsdom 的 Storage 原型及事件。仅在测试 worker 内关闭它。
		...(process.allowedNodeEnvironmentFlags.has("--no-experimental-webstorage")
			? { execArgv: ["--no-experimental-webstorage"] }
			: {}),
		maxWorkers: webVitestMaxWorkers,
		include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
		passWithNoTests: true,
		setupFiles: ["./vitest.setup.ts"],
		...((outputMode || developmentReporters.length > 0) && {
			reporters: [
				...developmentReporters,
				...(process.env.GITHUB_ACTIONS === "true" ? (["github-actions"] as const) : []),
				outputMode === "compact" ? createCompactVitestReporter(AgentReporter) : "default",
			],
			silent: outputMode === "compact" ? "passed-only" : false,
		}),
	},
});
