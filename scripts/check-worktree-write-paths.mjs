import { assertBuildDirectory, assertInstallDirectories, distributionOutputDirectory } from "./worktree-write-paths.mjs";

const root = process.cwd();
try {
	switch (process.argv[2]) {
		case "build":
			assertBuildDirectory(root, distributionOutputDirectory());
			assertBuildDirectory(root, process.env.KANBAN_WEB_UI_BUILD_OUTPUT_DIRECTORY?.trim() || "web-ui/dist");
			break;
		case "desktop":
			assertBuildDirectory(root, "dist");
			break;
		case "install":
			assertInstallDirectories(root, process.argv.slice(3));
			break;
		default:
			throw new Error("请指定 build、desktop 或 install。");
	}
} catch (error) {
	console.error(error.message);
	process.exitCode = 1;
}
