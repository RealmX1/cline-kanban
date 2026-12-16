import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ValidationSubtreeScope, ValidationSuiteScope } from "./shared-validation-receipt-store";

/** 一次提交要算“全量通过”必须覆盖的源码验证套件；列车执行与部署收据发现共用这一份定义。 */
export interface CoreCommitValidationSuite {
	suiteScope: Extract<ValidationSuiteScope, "typecheck" | "web:typecheck" | "lint" | "web:test" | "root-tests">;
	/** 列车签发收据时使用的首选作用域。 */
	subtreeScope: ValidationSubtreeScope;
	argv: readonly string[];
	requiresWebUiDirectory: boolean;
}

/** 顺序即列车执行顺序：便宜的静态检查在前，耗时的根测试在后。 */
export const CORE_COMMIT_VALIDATION_SUITES: readonly CoreCommitValidationSuite[] = [
	{
		suiteScope: "typecheck",
		subtreeScope: "full-tree",
		argv: ["npm", "run", "typecheck"],
		requiresWebUiDirectory: false,
	},
	{
		suiteScope: "web:typecheck",
		subtreeScope: "full-tree",
		argv: ["npm", "run", "web:typecheck"],
		requiresWebUiDirectory: true,
	},
	{ suiteScope: "lint", subtreeScope: "full-tree", argv: ["npm", "run", "lint"], requiresWebUiDirectory: false },
	{
		suiteScope: "web:test",
		subtreeScope: "web-ui-subtree",
		argv: ["npm", "run", "web:test:full"],
		requiresWebUiDirectory: true,
	},
	{
		suiteScope: "root-tests",
		subtreeScope: "full-tree",
		argv: ["npm", "run", "test:full"],
		requiresWebUiDirectory: false,
	},
];

export function hasPackagedBrowserAcceptanceHarness(repositoryPath: string): boolean {
	return existsSync(join(repositoryPath, "web-ui", "playwright.packaged.config.ts"));
}

/**
 * 候选是否声明了 Playwright 前端包；`package.json` 存在但无法解析时按“声明了”处理（fail-closed，不跳过浏览器验收）。
 */
export function declaresPlaywrightWebUi(repositoryPath: string): boolean {
	const webPackageJsonPath = join(repositoryPath, "web-ui", "package.json");
	if (!existsSync(webPackageJsonPath)) return false;
	try {
		const parsed = JSON.parse(readFileSync(webPackageJsonPath, "utf8")) as {
			dependencies?: Record<string, unknown>;
			devDependencies?: Record<string, unknown>;
		};
		return Boolean(parsed.devDependencies?.["@playwright/test"] ?? parsed.dependencies?.["@playwright/test"]);
	} catch {
		return true;
	}
}

/**
 * 历史提交可能早于打包态浏览器验收套件：此时借用宿主仓库的套件，
 * 但候选依赖与源码身份仍须由调用方严格绑定候选自身。
 */
export function resolvePackagedBrowserHarnessRepositoryRoot(
	candidateRepositoryPath: string,
	fallbackHarnessRepositoryPath: string,
): string {
	return hasPackagedBrowserAcceptanceHarness(candidateRepositoryPath)
		? candidateRepositoryPath
		: fallbackHarnessRepositoryPath;
}
