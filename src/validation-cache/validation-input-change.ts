import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type ts from "typescript";
import type { DomainIntegrationTestRule } from "../../test/affected-integration-test-mapping";
import { loadValidationTypeScript } from "../mainline-test-train/validation-typescript";
import { runReadOnlyGit, tryRunReadOnlyGit } from "./validation-cache-io";

export type ValidationInputChange =
	| { kind: "serial_membership"; changedTests: string[] }
	| {
			kind: "integration_mapping";
			previousRules: DomainIntegrationTestRule[];
			currentRules: DomainIntegrationTestRule[];
	  }
	| { kind: "static_only" | "report_only" | "scheduling_only" | "conservative" };

const conservative = { kind: "conservative" } as const;
const serialFile = "test/runtime-integration-serial-files.ts";
const mappingFile = "test/affected-integration-test-mapping.ts";
const resourceGate = "test/utilities/host-test-resource-concurrency-gate.ts";
const trainPolicy = "test/mainline-test-train-policy.json";

function validationPolicy(text: string) {
	const policy: unknown = JSON.parse(text);
	if (!policy || typeof policy !== "object" || Array.isArray(policy)) throw new Error("没有可识别的验证策略");
	const scheduling = [
		"phaseNote",
		"trainDebounceSeconds",
		"trainMaxDebounceSeconds",
		"maxStaleTrainAgeHours",
		"idleDispatchPolicy",
		"alertRemediationDispatch",
	];
	return Object.fromEntries(Object.entries(policy).filter(([name]) => !scheduling.includes(name)));
}
// 等候、提示和优先顺序不改变测试隔离。容量、租约、进程独占和 canary 仍属执行语义。
const schedulingConstants = new Set([
	"DEFAULT_POLL_INTERVAL_MS",
	"ADAPTIVE_POLL_BACKOFF_TIER1_AFTER_MS",
	"ADAPTIVE_POLL_BACKOFF_TIER1_MS",
	"ADAPTIVE_POLL_BACKOFF_TIER2_AFTER_MS",
	"ADAPTIVE_POLL_BACKOFF_TIER2_MS",
	"HIGH_PRIORITY_HEAVY_EXPLICIT_MAX_FILES",
	"HOST_TEST_PRIORITY_MAX_CONSECUTIVE_HIGH_ACQUISITIONS",
	"DEFAULT_WAIT_NOTICE_DELAY_MS",
	"DEFAULT_WAIT_NOTICE_REPEAT_INTERVAL_MS",
]);

function readSource(root: string, path: string, revision?: string) {
	if (revision === undefined) {
		const file = join(realpathSync(root), path);
		const stat = lstatSync(file);
		if (!stat.isFile() || realpathSync(file) !== file) return null;
		return { text: readFileSync(file, "utf8"), executable: Boolean(stat.mode & 0o100) };
	}
	if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(revision)) return null;
	const entry = tryRunReadOnlyGit(root, ["--no-replace-objects", "ls-tree", revision, "--", path]);
	const match = /^(100644|100755) blob ([a-f0-9]+)\t(.+)$/u.exec(entry ?? "");
	if (!match || match[3] !== path) return null;
	return {
		text: runReadOnlyGit(root, ["--no-replace-objects", "cat-file", "blob", match[2]]),
		executable: match[1] === "100755",
	};
}

// 只取顶层 const，绝不执行候选里的 TS。比较时仅忽略允许变更的字面量，逐字核对其余部分。
function parseInput(compiler: typeof ts, text: string, path: string) {
	const result = compiler.transpileModule(text, {
		fileName: path,
		reportDiagnostics: true,
		compilerOptions: { target: compiler.ScriptTarget.ESNext, module: compiler.ModuleKind.ESNext },
	});
	if (result.diagnostics?.length) throw new Error("无效的验证配置");
	const source = compiler.createSourceFile(path, text, compiler.ScriptTarget.Latest);
	const values = new Map<string, ts.Expression>();
	for (const statement of source.statements) {
		if (!compiler.isVariableStatement(statement) || !(statement.declarationList.flags & compiler.NodeFlags.Const))
			continue;
		for (const declaration of statement.declarationList.declarations) {
			if (!compiler.isIdentifier(declaration.name) || !declaration.initializer) continue;
			if (values.has(declaration.name.text)) throw new Error("重复声明");
			values.set(declaration.name.text, declaration.initializer);
		}
	}
	const without = (names: ReadonlySet<string>) => {
		let start = 0;
		let rest = "";
		for (const [name, value] of values) {
			if (!names.has(name)) continue;
			if (path === resourceGate && !compiler.isNumericLiteral(value)) throw new Error("非常量调度参数");
			rest += text.slice(start, value.getStart(source));
			start = value.end;
		}
		return rest + text.slice(start);
	};
	const strings = (value: ts.Expression | undefined, allowDist = false) => {
		if (!value || !compiler.isArrayLiteralExpression(value)) throw new Error("需要字面量数组");
		return value.elements.map((item) => {
			const resolved =
				allowDist && compiler.isIdentifier(item) && item.text === "DIST_TRIGGERED_RUNTIME_TEST"
					? values.get(item.text)
					: item;
			if (!resolved || !compiler.isStringLiteral(resolved) || !resolved.text) throw new Error("非常量条目");
			return resolved.text;
		});
	};
	const serial = () => {
		const files = strings(values.get("RUNTIME_INTEGRATION_SERIAL_FILES"), true);
		// 打包态补测总是显式指定串行项目。即使常量原文未变，移出名单也改变了执行契约。
		const packaged = values.get("DIST_TRIGGERED_RUNTIME_TEST");
		if (packaged && (!compiler.isStringLiteral(packaged) || !files.includes(packaged.text)))
			throw new Error("打包态补测不在串行项目");
		if (
			files.some(
				(file) =>
					!/^test\/(?:[\w.-]+\/)*[\w.-]+\.integration\.test\.ts$/u.test(file) ||
					file.split("/").some((part) => part === "." || part === ".."),
			)
		)
			throw new Error("串行测试路径不明确");
		if (new Set(files).size !== files.length) throw new Error("重复串行条目");
		return new Set(files);
	};
	const rules = (): DomainIntegrationTestRule[] => {
		const value = values.get("DOMAIN_INTEGRATION_TEST_RULES");
		if (!value || !compiler.isArrayLiteralExpression(value)) throw new Error("规则清单不是字面量");
		return value.elements.map((item) => {
			if (!compiler.isObjectLiteralExpression(item) || item.properties.length !== 2) throw new Error("规则格式变化");
			const fields = new Map<string, ts.Expression>();
			for (const field of item.properties) {
				if (!compiler.isPropertyAssignment(field) || !compiler.isIdentifier(field.name))
					throw new Error("动态规则");
				fields.set(field.name.text, field.initializer);
			}
			return {
				sourcePrefixes: strings(fields.get("sourcePrefixes")),
				integrationTestGlobs: strings(fields.get("integrationTestGlobs")),
			};
		});
	};
	return { source, without, serial, rules };
}

// 只在任务资格复核中使用，整树收据和增量全量仍按各自的输入判定。
// 只豁免新增且未发现调用方的辅助命令。现有入口的改写或删除有外部消费者的可能，不能只凭名字放行。
function onlyUnrelatedScripts(a: string, b: string, root: string, path: string, previous: string, current?: string) {
	const schema = (text: string) => {
		const pkg = JSON.parse(text) as Record<string, unknown>;
		const { scripts, ...rest } = pkg;
		if (
			!scripts ||
			typeof scripts !== "object" ||
			Array.isArray(scripts) ||
			Object.values(scripts).some((script) => typeof script !== "string")
		)
			throw new Error("脚本格式不可核对");
		return { rest, scripts: scripts as Record<string, string> };
	};
	const before = schema(a);
	const after = schema(b);
	if (!isDeepStrictEqual(before.rest, after.rest)) return false;
	for (const [name, command] of Object.entries(before.scripts)) {
		if (after.scripts[name] !== command) return false;
	}
	const added = Object.keys(after.scripts).filter((name) => !Object.hasOwn(before.scripts, name));
	if (!added.length) return true;
	const commands = [...Object.values(after.scripts), JSON.stringify(after.rest)];
	for (const name of added) {
		if (
			!/^[a-z0-9][a-z0-9:._-]*$/iu.test(name) ||
			/(?:^|[:._-])(?:pre|post|start|stop|restart|install|prepare|pack|publish|version|dependencies|build|lint|format|typecheck|train|sync|test|check|verify|e2e|clean|link|unlink)/iu.test(
				name,
			) ||
			commands.some((command) => command.includes(name))
		)
			return false;
	}
	// 包内引用已检查。两侧快照中的 CI、其他包或程序只要出现完整脚本名，就不自动豁免。
	// git grep 的退出码 1 且无诊断才代表未命中；缺对象或读取异常仍须重判。
	const unused = (revisions: string[]) => {
		try {
			runReadOnlyGit(root, [
				"--no-replace-objects",
				"grep",
				"--quiet",
				"--no-textconv",
				"--fixed-strings",
				...added.flatMap((name) => ["-e", name]),
				...revisions,
				"--",
				".",
				`:(top,exclude,literal)${path}`,
			]);
			return false;
		} catch (error) {
			return (
				error instanceof Error &&
				"status" in error &&
				error.status === 1 &&
				"stderr" in error &&
				String(error.stderr) === ""
			);
		}
	};
	return current ? unused([previous, current]) : unused([previous]) && unused(["--untracked", "--exclude-standard"]);
}

// 限定在文件头新增或删除的普通独立注释行。保留指令、引用、编译器和格式化工具标记。
function withoutLeadingNotes(text: string) {
	const lines = text.split("\n");
	// 解释器行只有留在原始首行才有效。可忽略其后的普通注释，不能把原本位于第二行的 #! 提到首行。
	const interpreter = lines[0]?.startsWith("#!") ? lines.shift() : undefined;
	let index = 0;
	while (index < lines.length) {
		const line = lines[index].trim();
		if (
			line &&
			(!line.startsWith("// ") ||
				/[@#!]|biome|eslint|prettier|istanbul|v8 ignore|c8 ignore|tslint|reference|sourceMappingURL|deno-lint|region/iu.test(
					line,
				))
		)
			break;
		index++;
	}
	return { interpreter, body: lines.slice(index).join("\n") };
}

/** 混合职责文件必须有可读旧原件。省略 currentRevision 时使用工作树，供包含未提交修复的增量账本使用。 */
export function classifyValidationInputChange(options: {
	repositoryRootPath: string;
	previousRevision: string;
	currentRevision?: string;
	handback?: boolean;
	path: string;
}): ValidationInputChange {
	const { path, previousRevision, currentRevision, repositoryRootPath: root } = options;
	if (path === "biome.json" || /^grit\/[\w.-]+\.grit$/u.test(path)) return { kind: "static_only" };
	// 仅列车的旁路性能数据。交回用的证据 reporter、结果解析和收据写入均不在此列。
	if (path === "scripts/train-profile.ts" || path === "scripts/train-vitest-reporter.ts")
		return { kind: "report_only" };
	const runtimeSource =
		/^src\/(?:[\w.-]+\/)*[\w.-]+\.ts$/u.test(path) && !path.split("/").some((part) => part === "." || part === "..");
	const pkg = options.handback && (path === "package.json" || path === "web-ui/package.json");
	const script =
		options.handback &&
		/^(?:scripts\/[\w.-]+|(?:web-ui\/)?(?:vite|vitest)\.config)\.ts$/u.test(path) &&
		path.split("/").every((name) => name !== ".." && name !== ".");
	if (
		!pkg &&
		!script &&
		!runtimeSource &&
		path !== serialFile &&
		path !== mappingFile &&
		path !== resourceGate &&
		path !== trainPolicy
	)
		return conservative;
	try {
		const old = readSource(root, path, previousRevision);
		const now = readSource(root, path, currentRevision);
		if (
			!old ||
			!now ||
			old.executable !== now.executable ||
			old.text.includes("\uFFFD") ||
			now.text.includes("\uFFFD")
		)
			return conservative;
		if (pkg)
			return onlyUnrelatedScripts(old.text, now.text, root, path, previousRevision, currentRevision)
				? { kind: "report_only" }
				: conservative;
		if (script)
			return isDeepStrictEqual(withoutLeadingNotes(old.text), withoutLeadingNotes(now.text))
				? { kind: "report_only" }
				: conservative;
		if (path === trainPolicy)
			return isDeepStrictEqual(validationPolicy(old.text), validationPolicy(now.text))
				? { kind: "scheduling_only" }
				: conservative;
		const compiler = loadValidationTypeScript(root);
		const before = parseInput(compiler, old.text, path);
		const after = parseInput(compiler, now.text, path);
		if (runtimeSource) {
			const declarationsOnly = (file: ts.SourceFile) =>
				file.statements.length > 0 &&
				file.statements.every(
					(node) => compiler.isTypeAliasDeclaration(node) || compiler.isInterfaceDeclaration(node),
				);
			return declarationsOnly(before.source) && declarationsOnly(after.source)
				? { kind: "static_only" }
				: conservative;
		}
		if (path === resourceGate) {
			return before.without(schedulingConstants) === after.without(schedulingConstants)
				? { kind: "scheduling_only" }
				: conservative;
		}
		const names = new Set([
			path === serialFile ? "RUNTIME_INTEGRATION_SERIAL_FILES" : "DOMAIN_INTEGRATION_TEST_RULES",
		]);
		if (before.without(names) !== after.without(names)) return conservative;
		if (path === mappingFile)
			return { kind: "integration_mapping", previousRules: before.rules(), currentRules: after.rules() };
		const previous = before.serial();
		const current = after.serial();
		const changedTests = [...new Set([...previous, ...current])]
			.filter((path) => previous.has(path) !== current.has(path))
			.sort();
		return { kind: "serial_membership", changedTests };
	} catch {
		return conservative;
	}
}
