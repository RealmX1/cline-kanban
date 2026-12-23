import { assertBuildDirectory, assertInstallDirectories } from "./worktree-write-paths.mjs";

const root = process.cwd();
switch (process.argv[2]) {
	case "build":
		assertBuildDirectory(root, process.env.KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY ?? "dist");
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
