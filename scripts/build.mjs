import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, cp, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import * as esbuild from "esbuild";
import {
	KANBAN_BUILD_STAGING_DIRECTORY_NAME_PREFIX,
	promoteStagedKanbanBuildOutputIntoDistributionDirectory,
	removeAbandonedKanbanBuildStagingDirectories,
} from "./promote-staged-kanban-build-output-into-distribution-directory.mjs";
import { assertBuildDirectory } from "./worktree-write-paths.mjs";

/**
 * 产物目录默认是 `dist`。可用 `KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY` 改到别处，
 * 例如在 dist 软链到在线 runtime 产物的 task worktree 里验证构建。
 */
const distributionDirectoryPath = resolve(process.env.KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY ?? "dist");
const builtWebUiDirectoryPath = resolve(process.env.KANBAN_WEB_UI_BUILD_OUTPUT_DIRECTORY?.trim() || "web-ui/dist");

/**
 * Runtime externals. `node-pty` is a native addon with a compiled binding
 * and a spawn-helper binary that must live on disk, so it can't be bundled.
 * Everything else esbuild can inline.
 */
const external = ["node-pty", "better-sqlite3", "@napi-rs/keyring", "sharp"];

/** 仅固定打包运行模式；Kanban telemetry 在运行时读取配置。 */
const define = {
	"process.env.NODE_ENV": '"production"',
};

/**
 * Bundled CJS dependencies call require() on Node built-ins (process, fs, etc.).
 * ESM output needs a real require() function for those calls to work.
 */
const cjsShimBanner = [
	'import { createRequire as __kanban_createRequire } from "node:module";',
	"const require = __kanban_createRequire(import.meta.url);",
].join("\n");

/** Shared esbuild options for both entry points. */
const shared = {
	bundle: true,
	format: "esm",
	platform: "node",
	target: "node20",
	external,
	define,
	sourcemap: true,
	packages: "bundle",
	banner: { js: cjsShimBanner },
};

const hookBuildOptions = {
	...shared,
	entryPoints: ["src/kanban-agent-hook-cli.ts"],
	charset: "utf8",
	outfile: join(distributionDirectoryPath, "kanban-agent-hook-cli.js"),
	metafile: true,
	banner: { js: `#!/usr/bin/env node\n${cjsShimBanner}` },
};

function verifyHookBundle(result) {
	const forbidden = Object.keys(result.metafile.inputs).filter((path) =>
		path.includes("node_modules/@sentry/") ||
		path.startsWith("src/server/") ||
		path.startsWith("src/trpc/") ||
		path === "src/core/api-contract.ts" ||
		path === "src/core/task-message-injection-ledger.ts" ||
		path === "src/terminal/claude-inbox-delivery.ts" ||
		path === "src/terminal/session-manager.ts",
	);
	if (forbidden.length > 0) throw new Error(`轻量 hook 入口引入了服务依赖：${forbidden.join(", ")}`);
	const javascript = result.outputFiles.find((file) => file.path.endsWith("kanban-agent-hook-cli.js"));
	if (!javascript || javascript.contents.length > 2_500_000) throw new Error("轻量 hook 入口超过 2.5 MB 构建预算");
	return javascript.contents.length;
}

// 日常验证与生产构建使用同一套选项和断言。先于任何输出目录操作，仅检查内存产物。
if (process.argv[2] === "--check-agent-hook") {
	const bytes = verifyHookBundle(await esbuild.build({ ...hookBuildOptions, write: false }));
	console.log(JSON.stringify({ hookBytes: bytes }));
	process.exit(0);
}

assertBuildDirectory(process.cwd(), distributionDirectoryPath);
// 全部产物先写进 dist 内的暂存目录（同一文件系统，换入时 rename 才是原子的），再逐文件换入。
// 构建或上传失败时 dist 保持原样。
if (!existsSync(join(builtWebUiDirectoryPath, "index.html"))) {
	console.error(`${builtWebUiDirectoryPath}/index.html is missing; run \`npm run web:build\` first.`);
	process.exit(1);
}
await mkdir(distributionDirectoryPath, { recursive: true });
await removeAbandonedKanbanBuildStagingDirectories(distributionDirectoryPath);
const stagingDirectoryPath = join(
	distributionDirectoryPath,
	`${KANBAN_BUILD_STAGING_DIRECTORY_NAME_PREFIX}${process.pid}-${randomUUID()}`,
);

/**
 * esbuild 按最终路径（dist 下）计算 sourcemap 里的相对 sources，所以 outfile 写最终路径、`write: false`，
 * 再把内存里的产物写进暂存目录的对应位置。直接以暂存目录为 outfile 会让 sources 多出一层 `../`。
 */
async function buildBundleIntoStagingDirectory(buildOptions) {
	const result = await esbuild.build({ ...buildOptions, write: false });
	for (const outputFile of result.outputFiles) {
		const stagedOutputFilePath = join(stagingDirectoryPath, relative(distributionDirectoryPath, outputFile.path));
		await mkdir(dirname(stagedOutputFilePath), { recursive: true });
		await writeFile(stagedOutputFilePath, outputFile.contents);
	}
	return result;
}

/**
 * agent session PTY host 的依赖闭包只允许这些源文件（node:* 与 external 的 node-pty 不进 metafile.inputs）。
 * 理由：host bundle 的内容决定 build identity，identity 一变就开新 generation、旧 host 要排空才退出。
 * 闭包若混进 runtime 其他模块，runtime 的任何改动都会无谓地换掉 host generation。
 */
const AGENT_SESSION_PTY_HOST_BUNDLE_ALLOWED_SOURCE_PATH_PREFIXES = [
	"src/agent-session-pty-host/host-process/",
	"src/agent-session-pty-host/wire-protocol/",
	"src/terminal/pty-process-group-termination-signal-policy.ts",
];

function assertAgentSessionPtyHostBundleImportsOnlyAllowedSources(metafile) {
	const disallowedInputPaths = Object.keys(metafile.inputs).filter(
		(inputPath) =>
			!AGENT_SESSION_PTY_HOST_BUNDLE_ALLOWED_SOURCE_PATH_PREFIXES.some((allowedPrefix) =>
				inputPath.startsWith(allowedPrefix),
			),
	);
	if (disallowedInputPaths.length > 0) {
		throw new Error(
			`agent session pty host bundle imports modules outside its allowed closure:\n  ${disallowedInputPaths.join("\n  ")}`,
		);
	}
}

try {
	await Promise.all([
		// CLI binary
		buildBundleIntoStagingDirectory({
			...shared,
			entryPoints: ["src/cli.ts"],
			outfile: join(distributionDirectoryPath, "cli.js"),
			banner: { js: `#!/usr/bin/env node\n${cjsShimBanner}` },
		}),
		// Hook 独立入口：依赖闭包本身就是每次工具调用的固定成本。
		buildBundleIntoStagingDirectory(hookBuildOptions).then(verifyHookBundle),
		// 独立部署执行器不依赖被替换的 runtime 或 Agent 进程。
		buildBundleIntoStagingDirectory({
			...shared,
			entryPoints: ["src/deployment/local-deployment-execution-command-line.ts"],
			target: "node22",
			outfile: join(distributionDirectoryPath, "local-deployment-execution.js"),
		}),
		// Library export
		buildBundleIntoStagingDirectory({
			...shared,
			entryPoints: ["src/index.ts"],
			outfile: join(distributionDirectoryPath, "index.js"),
		}),
		buildBundleIntoStagingDirectory({
			...shared,
			entryPoints: ["src/chief-of-staff/model-host-entry.ts"],
			outfile: join(distributionDirectoryPath, "chief-model-host.js"),
		}),
		// Codex 控制宿主监督进程；由该会话 PTY 持有，不进入通用 PTY host 的 build identity。
		buildBundleIntoStagingDirectory({
			...shared,
			entryPoints: ["src/codex-native-session-control-host/codex-native-session-control-host-process-entry.ts"],
			outfile: join(distributionDirectoryPath, "codex-native-session-control-host.js"),
		}),
		// agent session PTY host（独立长驻进程，持有 agent 会话的 PTY master）
		buildBundleIntoStagingDirectory({
			...shared,
			entryPoints: ["src/terminal/codex-draft-stash-editor-process-entry.ts"],
			outfile: join(distributionDirectoryPath, "codex-draft-stash-editor.js"),
		}),
		buildBundleIntoStagingDirectory({
			...shared,
			entryPoints: ["src/agent-session-pty-host/host-process/agent-session-pty-host-process-entry.ts"],
			outfile: join(distributionDirectoryPath, "agent-session-pty-host.js"),
			metafile: true,
		}).then((result) => assertAgentSessionPtyHostBundleImportsOnlyAllowedSources(result.metafile)),
	]);

	console.log(
		"esbuild：已打包 cli.js、kanban-agent-hook-cli.js、index.js、chief-model-host.js、agent-session-pty-host.js、codex-native-session-control-host.js 和 codex-draft-stash-editor.js",
	);

	await copyFile(
		"src/notifications/notification-lifecycle-database-worker.mjs",
		join(stagingDirectoryPath, "notification-lifecycle-database-worker.mjs"),
	);
	await copyFile("src/task-closure/task-closure-storage-protocol-capabilities.json", join(stagingDirectoryPath, "task-closure-storage-protocol-capabilities.json"));
	await copyFile(
		"src/inter-work-unit-relation-ledger/inter-work-unit-relation-ledger-database-worker.mjs",
		join(stagingDirectoryPath, "inter-work-unit-relation-ledger-database-worker.mjs"),
	);
	await copyFile(
		"src/task-incident-event-archive/task-incident-event-archive-database-worker.mjs",
		join(stagingDirectoryPath, "task-incident-event-archive-database-worker.mjs"),
	);
	await copyFile(
		".codex/skills/cline-kanban-local-deploy/scripts/prepare-source-validation-with-evidence-reuse.mjs",
		join(stagingDirectoryPath, "local-redeployment-source-validation-preparer.mjs"),
	);
	// dereference：task worktree 的 `web-ui/dist` 是软链接，必须复制它指向的真实文件，不能把软链接本身放进产物。
	await cp(builtWebUiDirectoryPath, join(stagingDirectoryPath, "web-ui"), { recursive: true, dereference: true });
	await cp("docs/agent-guidance", join(stagingDirectoryPath, "agent-guidance"), { recursive: true });
	await chmod(join(stagingDirectoryPath, "cli.js"), 0o755);
	await chmod(join(stagingDirectoryPath, "kanban-agent-hook-cli.js"), 0o755);

	// sentry-cli 的 inject 会改写产物本身，必须在换入前对暂存目录做。
	const sentryUpload = spawnSync(process.execPath, ["scripts/upload-sentry-sourcemaps.mjs"], {
		env: { ...process.env, KANBAN_SENTRY_SOURCEMAP_UPLOAD_DISTRIBUTION_DIRECTORY: stagingDirectoryPath },
		stdio: "inherit",
	});
	if (sentryUpload.status !== 0) {
		throw new Error(`upload-sentry-sourcemaps exited with ${sentryUpload.status ?? sentryUpload.signal}`);
	}

	const { promotedRelativeFilePathsInPromotionOrder, removedStaleRelativeFilePaths } =
		await promoteStagedKanbanBuildOutputIntoDistributionDirectory({ stagingDirectoryPath, distributionDirectoryPath });
	console.log(
		`build: promoted ${promotedRelativeFilePathsInPromotionOrder.length} files into ${distributionDirectoryPath}, removed ${removedStaleRelativeFilePaths.length} stale web-ui files`,
	);
} finally {
	await rm(stagingDirectoryPath, { recursive: true, force: true });
}
