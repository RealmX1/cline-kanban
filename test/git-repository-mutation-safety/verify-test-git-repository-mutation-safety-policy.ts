import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { checkPackagedIntegrationSources } from "../packaged-integration-policy";

export type TestGitRepositoryMutationSafetyPolicyViolationCode =
	| "direct-git-binary-execution"
	| "raw-parent-environment-spread"
	| "missing-kernel-lock-preload"
	| "direct-tmux-execution-outside-owned-fixture"
	| "tmux-server-wide-cleanup"
	| "production-git-environment-used-by-test";

export interface TestGitRepositoryMutationSafetyPolicyViolation {
	code: TestGitRepositoryMutationSafetyPolicyViolationCode;
	filePath: string;
	line: number;
	column: number;
	message: string;
}

const CHILD_PROCESS_MODULE_NAMES = new Set(["node:child_process", "child_process"]);
const CHILD_PROCESS_FUNCTION_NAMES = new Set(["exec", "execFile", "execFileSync", "fork", "spawn", "spawnSync"]);
const PRODUCTION_GIT_PROCESS_ENVIRONMENT_MODULE_SUFFIX = "/src/core/git-process-env";
const GIT_FIXTURE_PATH_SUFFIX = "test/git-repository-mutation-safety/isolated-git-test-workspace-fixture.ts";
const REPOSITORY_CANARY_PATH_SUFFIX =
	"test/git-repository-mutation-safety/run-test-projects-with-invoking-repository-mutation-canary.ts";
const TMUX_FIXTURE_PATH_SUFFIX = "test/utilities/isolated-test-owned-tmux-server.ts";

function normalizePolicyPath(path: string): string {
	return path.split(sep).join("/");
}

function collectImportedChildProcessBindings(sourceFile: ts.SourceFile): {
	directFunctionNames: ReadonlySet<string>;
	namespaceNames: ReadonlySet<string>;
	productionGitEnvironmentFactoryNames: ReadonlySet<string>;
} {
	const directFunctionNames = new Set<string>();
	const namespaceNames = new Set<string>();
	const productionGitEnvironmentFactoryNames = new Set<string>();
	for (const statement of sourceFile.statements) {
		if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLike(statement.moduleSpecifier)) continue;
		const namedBindings = statement.importClause?.namedBindings;
		if (CHILD_PROCESS_MODULE_NAMES.has(statement.moduleSpecifier.text)) {
			if (namedBindings && ts.isNamespaceImport(namedBindings)) namespaceNames.add(namedBindings.name.text);
		}
		if (
			namedBindings &&
			ts.isNamedImports(namedBindings) &&
			CHILD_PROCESS_MODULE_NAMES.has(statement.moduleSpecifier.text)
		) {
			for (const specifier of namedBindings.elements) {
				const importedName = specifier.propertyName?.text ?? specifier.name.text;
				if (CHILD_PROCESS_FUNCTION_NAMES.has(importedName)) directFunctionNames.add(specifier.name.text);
			}
		}
		if (
			namedBindings &&
			ts.isNamedImports(namedBindings) &&
			statement.moduleSpecifier.text.endsWith(PRODUCTION_GIT_PROCESS_ENVIRONMENT_MODULE_SUFFIX)
		) {
			for (const specifier of namedBindings.elements) {
				const importedName = specifier.propertyName?.text ?? specifier.name.text;
				if (importedName === "createGitProcessEnv") {
					productionGitEnvironmentFactoryNames.add(specifier.name.text);
				}
			}
		}
	}
	// promisify 绑定可能写在 describe/it 或函数内部；收集完再查调用，避免先用后声明漏掉。
	const bindings = { directFunctionNames, namespaceNames, productionGitEnvironmentFactoryNames };
	const collectPromisifiedAliases = (node: ts.Node): void => {
		if (
			ts.isVariableDeclaration(node) &&
			ts.isIdentifier(node.name) &&
			node.initializer &&
			isPromisifyCallOfImportedChildProcess(node.initializer, bindings)
		) {
			directFunctionNames.add(node.name.text);
		}
		ts.forEachChild(node, collectPromisifiedAliases);
	};
	let seenBindingCount = -1;
	while (seenBindingCount !== directFunctionNames.size) {
		seenBindingCount = directFunctionNames.size;
		collectPromisifiedAliases(sourceFile);
	}
	return bindings;
}

function isPromisifyCallOfImportedChildProcess(
	expression: ts.Expression,
	bindings: ReturnType<typeof collectImportedChildProcessBindings>,
): boolean {
	if (!ts.isCallExpression(expression) || !ts.isIdentifier(expression.expression)) return false;
	if (expression.expression.text !== "promisify") return false;
	const target = expression.arguments[0];
	if (!target) return false;
	if (ts.isIdentifier(target)) return bindings.directFunctionNames.has(target.text);
	return (
		ts.isPropertyAccessExpression(target) &&
		ts.isIdentifier(target.expression) &&
		bindings.namespaceNames.has(target.expression.text) &&
		CHILD_PROCESS_FUNCTION_NAMES.has(target.name.text)
	);
}

function isImportedChildProcessCall(
	node: ts.CallExpression,
	bindings: ReturnType<typeof collectImportedChildProcessBindings>,
): boolean {
	if (ts.isIdentifier(node.expression)) return bindings.directFunctionNames.has(node.expression.text);
	return (
		ts.isPropertyAccessExpression(node.expression) &&
		ts.isIdentifier(node.expression.expression) &&
		bindings.namespaceNames.has(node.expression.expression.text) &&
		CHILD_PROCESS_FUNCTION_NAMES.has(node.expression.name.text)
	);
}

function isDirectPromisifyChildProcessInvocation(
	node: ts.CallExpression,
	bindings: ReturnType<typeof collectImportedChildProcessBindings>,
): boolean {
	return isPromisifyCallOfImportedChildProcess(node.expression, bindings);
}

function literalCommandFragments(expression: ts.Expression): readonly string[] {
	if (ts.isStringLiteralLike(expression)) return [expression.text];
	if (!ts.isArrayLiteralExpression(expression)) return [];
	return expression.elements.flatMap((element) => (ts.isStringLiteralLike(element) ? [element.text] : []));
}

function textInvokesLiteralTmux(text: string): boolean {
	return /(?:^|\/)tmux(?:\s|$)/u.test(text) || /(?:^|[;&|`\n]|&&|\|\|)\s*(?:[\w.+-]+\/)*tmux(?:\s|$)/u.test(text);
}

function textCleansUpEntireTmuxServer(text: string): boolean {
	return /\bkill-server\b/u.test(text);
}

function isWholeProcessEnvironment(node: ts.Node): boolean {
	return (
		ts.isPropertyAccessExpression(node) &&
		ts.isIdentifier(node.expression) &&
		node.expression.text === "process" &&
		node.name.text === "env"
	);
}

function findChildProcessEnvironmentInitializer(node: ts.CallExpression): ts.Expression | null {
	const optionsObject = node.arguments.find(ts.isObjectLiteralExpression);
	if (!optionsObject) return null;
	for (const property of optionsObject.properties) {
		if (ts.isShorthandPropertyAssignment(property) && property.name.text === "env") return property.name;
		if (ts.isPropertyAssignment(property) && propertyName(property) === "env") return property.initializer;
	}
	return null;
}

function propertyName(property: ts.PropertyAssignment): string | undefined {
	return ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name) ? property.name.text : undefined;
}

function childProcessCallPassesWholeParentEnvironment(node: ts.CallExpression): boolean {
	const environmentInitializer = findChildProcessEnvironmentInitializer(node);
	if (!environmentInitializer) return false;
	if (isWholeProcessEnvironment(environmentInitializer)) return true;
	return (
		ts.isObjectLiteralExpression(environmentInitializer) &&
		environmentInitializer.properties.some(
			(property) => ts.isSpreadAssignment(property) && isWholeProcessEnvironment(property.expression),
		)
	);
}

// 仅展开当前作用域内的直接声明。函数参数和动态返回值由 fixture 的父子进程争锁测试覆盖。
function localInitializer(value: ts.Expression): ts.Expression {
	if (!ts.isIdentifier(value)) return value;
	for (let scope = value.parent; scope; scope = scope.parent) {
		if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
		for (const statement of scope.statements) {
			if (statement.pos >= value.pos) break;
			if (!ts.isVariableStatement(statement)) continue;
			for (const declaration of statement.declarationList.declarations) {
				if (ts.isIdentifier(declaration.name) && declaration.name.text === value.text)
					return declaration.initializer ?? value;
			}
		}
	}
	return value;
}

function referencesNodeOptions(value: ts.Node): boolean {
	return (
		(ts.isPropertyAccessExpression(value) && value.name.text === "NODE_OPTIONS") ||
		!!ts.forEachChild(value, (child) => referencesNodeOptions(child) || undefined)
	);
}

// 按最终赋值判断，保留 fixture 已追加的 PTY 预加载，不能用父进程的原值覆盖它。
function preservesPreload(env: ts.ObjectLiteralExpression): boolean {
	let inherited = false;
	for (const property of env.properties) {
		if (ts.isPropertyAssignment(property) && propertyName(property) === "NODE_OPTIONS")
			inherited = referencesNodeOptions(property.initializer);
		if (!ts.isSpreadAssignment(property)) continue;
		const source = localInitializer(property.expression);
		if (ts.isObjectLiteralExpression(source)) {
			for (const entry of source.properties)
				if (ts.isPropertyAssignment(entry) && propertyName(entry) === "NODE_OPTIONS")
					inherited = referencesNodeOptions(entry.initializer);
		} else if (isWholeProcessEnvironment(source) || ts.isCallExpression(source) || ts.isIdentifier(source)) {
			inherited = true;
		}
	}
	return inherited;
}

function missingKernelLockPreload(node: ts.CallExpression): boolean {
	const [executable, args] = node.arguments;
	const fork = /(?:^|\.)fork$/u.test(node.expression.getText());
	if (!fork) {
		if (
			!args ||
			!(
				executable.getText() === "process.execPath" ||
				(ts.isStringLiteralLike(executable) && executable.text === "node")
			)
		)
			return false;
		const argv = localInitializer(args);
		if (
			!ts.isArrayLiteralExpression(argv) ||
			!argv.elements.some(
				(item) =>
					(ts.isStringLiteralLike(item) && (item.text === "--input-type=module" || item.text === "tsx")) ||
					/\bcli\.js\b|(?:^|[A-Z])\w*cliPath\b/iu.test(localInitializer(item).getText()),
			)
		)
			return false;
	}
	const env = findChildProcessEnvironmentInitializer(node);
	if (!env) return false;
	const initializer = localInitializer(env);
	return ts.isObjectLiteralExpression(initializer) && !preservesPreload(initializer);
}

function childProcessCallUsesProductionGitEnvironment(
	node: ts.CallExpression,
	productionGitEnvironmentFactoryNames: ReadonlySet<string>,
): boolean {
	const environmentInitializer = findChildProcessEnvironmentInitializer(node);
	return (
		environmentInitializer !== null &&
		ts.isCallExpression(environmentInitializer) &&
		ts.isIdentifier(environmentInitializer.expression) &&
		productionGitEnvironmentFactoryNames.has(environmentInitializer.expression.text)
	);
}

function createViolation(
	sourceFile: ts.SourceFile,
	filePath: string,
	node: ts.Node,
	code: TestGitRepositoryMutationSafetyPolicyViolationCode,
	message: string,
): TestGitRepositoryMutationSafetyPolicyViolation {
	const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
	return { code, filePath, line: position.line + 1, column: position.character + 1, message };
}

export function analyzeTestSourceGitRepositoryMutationSafetyPolicy(options: {
	filePath: string;
	sourceText: string;
}): TestGitRepositoryMutationSafetyPolicyViolation[] {
	const normalizedFilePath = normalizePolicyPath(options.filePath);
	const sourceFile = ts.createSourceFile(
		options.filePath,
		options.sourceText,
		ts.ScriptTarget.Latest,
		true,
		options.filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
	);
	const childProcessBindings = collectImportedChildProcessBindings(sourceFile);
	const trustedGitImplementation =
		normalizedFilePath.endsWith(GIT_FIXTURE_PATH_SUFFIX) ||
		normalizedFilePath.endsWith(REPOSITORY_CANARY_PATH_SUFFIX);
	const violations: TestGitRepositoryMutationSafetyPolicyViolation[] = [];

	function visit(node: ts.Node): void {
		if (ts.isCallExpression(node)) {
			const recognizedChildProcessCall = isImportedChildProcessCall(node, childProcessBindings);
			// 直接 promisify(execFile)(...) 没有具名绑定，只对它检查 tmux 和锁预加载。
			const childProcessCall =
				recognizedChildProcessCall || isDirectPromisifyChildProcessInvocation(node, childProcessBindings);
			if (childProcessCall) {
				if (missingKernelLockPreload(node)) {
					violations.push(
						createViolation(
							sourceFile,
							options.filePath,
							node,
							"missing-kernel-lock-preload",
							"Node 测试子进程应保留隔离 fixture 的 NODE_OPTIONS；手写环境须继承预加载，避免写入账号锁目录。",
						),
					);
				}
				const commandFragments = node.arguments.flatMap((argument) => literalCommandFragments(argument));
				if (
					!normalizedFilePath.endsWith(TMUX_FIXTURE_PATH_SUFFIX) &&
					commandFragments.some((text) => textInvokesLiteralTmux(text))
				) {
					violations.push(
						createViolation(
							sourceFile,
							options.filePath,
							node,
							"direct-tmux-execution-outside-owned-fixture",
							"测试必须经 isolated-test-owned-tmux-server 显式绑定私有 socket 并校验清理归属。",
						),
					);
				}
				if (commandFragments.some((text) => textCleansUpEntireTmuxServer(text))) {
					violations.push(
						createViolation(
							sourceFile,
							options.filePath,
							node,
							"tmux-server-wide-cleanup",
							"测试禁止 kill-server；仅清理已核验归属的自有 session。",
						),
					);
				}
			}
			if (
				recognizedChildProcessCall &&
				!trustedGitImplementation &&
				childProcessCallPassesWholeParentEnvironment(node)
			) {
				violations.push(
					createViolation(
						sourceFile,
						options.filePath,
						node,
						"raw-parent-environment-spread",
						"测试不得把完整 process.env 交给子进程；请显式构造已清除 GIT_* 的环境。",
					),
				);
			}
			if (
				recognizedChildProcessCall &&
				!trustedGitImplementation &&
				ts.isStringLiteralLike(node.arguments[0]) &&
				node.arguments[0].text === "git"
			) {
				violations.push(
					createViolation(
						sourceFile,
						options.filePath,
						node,
						"direct-git-binary-execution",
						"测试不得直接执行 Git binary；请使用 isolated Git fixture。",
					),
				);
				if (
					childProcessCallUsesProductionGitEnvironment(
						node,
						childProcessBindings.productionGitEnvironmentFactoryNames,
					)
				) {
					violations.push(
						createViolation(
							sourceFile,
							options.filePath,
							node,
							"production-git-environment-used-by-test",
							"真实测试 Git 命令不得使用 production createGitProcessEnv。",
						),
					);
				}
			}
		}
		ts.forEachChild(node, visit);
	}
	visit(sourceFile);
	return violations;
}

function collectTypeScriptFiles(directoryPath: string): string[] {
	return readdirSync(directoryPath, { withFileTypes: true }).flatMap((entry) => {
		const path = resolve(directoryPath, entry.name);
		return entry.isDirectory()
			? collectTypeScriptFiles(path)
			: entry.isFile() && /\.tsx?$/u.test(entry.name)
				? [path]
				: [];
	});
}

export function analyzeRepositoryTestGitRepositoryMutationSafetyPolicy(
	repositoryRootDirectoryPath: string,
	integrationSources?: Map<string, string>,
): TestGitRepositoryMutationSafetyPolicyViolation[] {
	const repositoryRoot = resolve(repositoryRootDirectoryPath);
	return collectTypeScriptFiles(resolve(repositoryRoot, "test")).flatMap((path) => {
		const filePath = normalizePolicyPath(relative(repositoryRoot, path));
		const sourceText = readFileSync(path, "utf8");
		if (filePath.startsWith("test/integration/") && filePath.endsWith(".integration.test.ts"))
			integrationSources?.set(filePath, sourceText);
		return analyzeTestSourceGitRepositoryMutationSafetyPolicy({ filePath, sourceText });
	});
}

function runPolicyCommand(): void {
	const integrationSources = new Map<string, string>();
	const violations = analyzeRepositoryTestGitRepositoryMutationSafetyPolicy(process.cwd(), integrationSources);
	// 部分最小仓库夹具借用宿主的绝对路径运行 Git 安全检查，不能套用宿主的打包清单。
	const localPolicy = realpathSync(process.cwd()) === realpathSync(resolve(import.meta.dirname, "../.."));
	const packagedErrors = localPolicy ? checkPackagedIntegrationSources(integrationSources) : [];
	if (violations.length === 0 && packagedErrors.length === 0) {
		process.stdout.write("Git 测试安全策略检查通过。\n");
		if (localPolicy) process.stdout.write("打包集成测试标题和条件文件登记检查通过。\n");
		return;
	}
	for (const violation of violations) {
		process.stderr.write(
			`${violation.filePath}:${violation.line}:${violation.column} [${violation.code}] ${violation.message}\n`,
		);
	}
	for (const error of packagedErrors) process.stderr.write(`[packaged-integration] ${error}\n`);
	process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) runPolicyCommand();
