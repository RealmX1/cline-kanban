// 版本守卫：协议或磁盘 schema 的结构变了、版本常量却没升时报错。
//
// 做法：对登记表里的每个契约，取各来源文件的根声明及其在同一文件内引用到的声明（或建表 SQL），去掉注释与排版后
// 求哈希，与登记的指纹比较。结构变了而版本没变大时，要么升版本，要么在登记时写明「为什么旧版本仍能读」。
// 引用到别的文件的声明时，登记表必须把它列为来源，或写明不跟踪的理由。

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import ts from "typescript";
import { z } from "zod";
import { classifyVersionConstantName } from "../../src/cross-device-sync/deploy-impact";
import {
	VERSIONED_CONTRACT_SHAPES_FILE,
	type VersionedContract,
	type VersionedContractSource,
} from "./versioned-contract-registry";

const contractVersionSchema = z.union([z.number(), z.string().min(1)]);
const recordedContractShapeSchema = z.strictObject({
	version: contractVersionSchema,
	shapeSha256: z.string().regex(/^[0-9a-f]{64}$/u),
	/** 最近一次「结构变了但不升版本」的理由；升版本后清除。 */
	compatibleChangeReason: z.string().min(1).optional(),
});
export type RecordedContractShape = z.infer<typeof recordedContractShapeSchema>;
const recordedContractShapesSchema = z.record(z.string(), recordedContractShapeSchema);
export type RecordedContractShapes = z.infer<typeof recordedContractShapesSchema>;
export type ContractShape = Pick<RecordedContractShape, "version" | "shapeSha256">;

type ShapeDeclaration =
	| ts.InterfaceDeclaration
	| ts.TypeAliasDeclaration
	| ts.EnumDeclaration
	| ts.FunctionDeclaration
	| ts.ClassDeclaration
	| ts.VariableDeclaration;

const REDUNDANT_TRAILING_COMMA_FOLLOWERS = new Set(["}", "]", ")", ">"]);
const SQL_SCHEMA_STATEMENT_PATTERN = /\b(?:CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER|VIEW)|ALTER\s+TABLE)\b/iu;

/** 语法树叶子的文本，去掉注释、排版与多余的尾逗号，只剩结构。 */
function collectSyntaxTokens(node: ts.Node, sourceFile: ts.SourceFile): string[] {
	const tokens: string[] = [];
	const visit = (current: ts.Node): void => {
		if (ts.isJSDoc(current)) return;
		const children = current.getChildren(sourceFile);
		if (children.length === 0) {
			const text = current.getText(sourceFile);
			if (text) tokens.push(text);
			return;
		}
		for (const child of children) visit(child);
	};
	visit(node);
	return tokens.filter(
		(token, index) => !(token === "," && REDUNDANT_TRAILING_COMMA_FOLLOWERS.has(tokens[index + 1] ?? "")),
	);
}

function isBehaviorDeclaration(declaration: ShapeDeclaration): boolean {
	if (ts.isFunctionDeclaration(declaration) || ts.isClassDeclaration(declaration)) return true;
	const initializer = ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
	return Boolean(initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)));
}

function collectTopLevelDeclarations(sourceFile: ts.SourceFile): Map<string, ShapeDeclaration[]> {
	const declarations = new Map<string, ShapeDeclaration[]>();
	const add = (name: string, declaration: ShapeDeclaration): void => {
		declarations.set(name, [...(declarations.get(name) ?? []), declaration]);
	};
	for (const statement of sourceFile.statements) {
		if (
			ts.isInterfaceDeclaration(statement) ||
			ts.isTypeAliasDeclaration(statement) ||
			ts.isEnumDeclaration(statement) ||
			ts.isFunctionDeclaration(statement) ||
			ts.isClassDeclaration(statement)
		) {
			if (statement.name) add(statement.name.text, statement);
		} else if (ts.isVariableStatement(statement)) {
			for (const declaration of statement.declarationList.declarations) {
				if (ts.isIdentifier(declaration.name)) add(declaration.name.text, declaration);
			}
		}
	}
	return declarations;
}

/** 从仓库内其他文件导入的名字 → 来源文件与原名；来源统一成 `.ts` 路径。 */
function collectRelativeImports(file: string, sourceFile: ts.SourceFile): Map<string, { file: string; name: string }> {
	const imports = new Map<string, { file: string; name: string }>();
	for (const statement of sourceFile.statements) {
		if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
		const specifier = statement.moduleSpecifier.text;
		const bindings = statement.importClause?.namedBindings;
		if (!specifier.startsWith(".") || !bindings || !ts.isNamedImports(bindings)) continue;
		const importedFile = `${posix.join(posix.dirname(file), specifier).replace(/\.[cm]?[jt]s$/u, "")}.ts`;
		for (const element of bindings.elements) {
			imports.set(element.name.text, { file: importedFile, name: (element.propertyName ?? element.name).text });
		}
	}
	return imports;
}

/** 字段名与属性访问名只是名字，不是对同名顶层声明的引用。 */
function isMemberName(node: ts.Identifier): boolean {
	const parent = node.parent;
	return (
		((ts.isPropertyAssignment(parent) ||
			ts.isPropertySignature(parent) ||
			ts.isMethodSignature(parent) ||
			ts.isMethodDeclaration(parent) ||
			ts.isEnumMember(parent)) &&
			parent.name === node) ||
		(ts.isPropertyAccessExpression(parent) && parent.name === node) ||
		(ts.isQualifiedName(parent) && parent.right === node)
	);
}

function collectDeclarationShape(
	source: VersionedContractSource,
	versionConstant: string,
	sourceFile: ts.SourceFile,
	onImportedReference: (importedFile: string, name: string) => void,
): Array<[string, string]> {
	const declarations = collectTopLevelDeclarations(sourceFile);
	const imports = collectRelativeImports(source.file, sourceFile);
	const ignored = new Set([versionConstant, ...(source.ignoredDeclarations ?? [])]);
	for (const name of source.ignoredDeclarations ?? []) {
		if (!declarations.has(name)) throw new Error(`${source.file} 里找不到要排除的声明 ${name}`);
	}
	// "all" 不含函数与类：它们只在被契约声明引用（校验函数、schema 工厂）或显式列为根（编解码器）时计入。
	const pending = Array.isArray(source.roots)
		? [...source.roots]
		: [...declarations].filter(([, matched]) => !matched.every(isBehaviorDeclaration)).map(([name]) => name);
	const shapeByName = new Map<string, string>();
	while (pending.length > 0) {
		const name = pending.pop();
		// 版本号自身单独比较，不计入结构。
		if (name === undefined || ignored.has(name) || shapeByName.has(name)) continue;
		const matched = declarations.get(name);
		if (!matched) throw new Error(`${source.file} 里找不到契约声明 ${name}`);
		shapeByName.set(
			name,
			matched.map((declaration) => collectSyntaxTokens(declaration, sourceFile).join(" ")).join("\n"),
		);
		const visit = (node: ts.Node): void => {
			if (ts.isIdentifier(node) && !isMemberName(node)) {
				const imported = imports.get(node.text);
				if (declarations.has(node.text)) pending.push(node.text);
				else if (imported) onImportedReference(imported.file, imported.name);
			}
			ts.forEachChild(node, visit);
		};
		for (const declaration of matched) visit(declaration);
	}
	return [...shapeByName];
}

function normalizeSqlStatement(statement: string): string {
	return statement
		.replace(/\s+/gu, " ")
		.replace(/ ?([(),]) ?/gu, "$1")
		.trim();
}

function collectSqlSchemaShape(source: VersionedContractSource, sourceFile: ts.SourceFile): Array<[string, string]> {
	const statements: string[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
			const sql = node
				.getText(sourceFile)
				.slice(1, -1)
				.replace(/--[^\n]*/gu, "");
			for (const statement of sql.split(";")) {
				if (SQL_SCHEMA_STATEMENT_PATTERN.test(statement)) statements.push(normalizeSqlStatement(statement));
			}
			return;
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
	if (statements.length === 0) throw new Error(`${source.file} 里找不到建表或改表语句`);
	return statements.sort().map((statement, index) => [`sql:${index}`, statement]);
}

function readContractVersion(contract: VersionedContract, sourceFile: ts.SourceFile): number | string {
	const declaration = collectTopLevelDeclarations(sourceFile).get(contract.versionConstant)?.[0];
	let expression = declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
	while (expression && (ts.isAsExpression(expression) || ts.isParenthesizedExpression(expression))) {
		expression = expression.expression;
	}
	if (expression && ts.isNumericLiteral(expression)) return Number(expression.text);
	if (expression && ts.isStringLiteral(expression)) return expression.text;
	throw new Error(`${contract.sources[0].file} 里找不到以字面量声明的版本常量 ${contract.versionConstant}`);
}

/**
 * 计算契约当前的版本与结构指纹；登记的常量、声明或建表语句不存在时抛错。
 * 引用了别的文件的声明，而登记表既没把它列为来源、也没写明不跟踪的理由时，同样抛错。
 */
export function computeContractShape(contract: VersionedContract, readSource: (file: string) => string): ContractShape {
	const unaccounted = new Set<string>();
	const untracked = new Set((contract.untrackedImports ?? []).flatMap((item) => item.names));
	const usedUntracked = new Set<string>();
	const onImportedReference = (file: string, name: string): void => {
		const isTracked = contract.sources.some(
			(source) =>
				source.file === file &&
				(Array.isArray(source.roots) ? source.roots.includes(name) : source.roots === "all"),
		);
		if (isTracked) return;
		if (untracked.has(name)) usedUntracked.add(name);
		else unaccounted.add(`${name}（${file}）`);
	};
	const parse = (file: string) => ts.createSourceFile(file, readSource(file), ts.ScriptTarget.Latest, true);
	const canonicalShape = contract.sources.map((source) => {
		const sourceFile = parse(source.file);
		const shape =
			source.roots === "sql-ddl"
				? collectSqlSchemaShape(source, sourceFile)
				: collectDeclarationShape(source, contract.versionConstant, sourceFile, onImportedReference);
		return [source.file, shape.sort(([left], [right]) => (left < right ? -1 : 1))];
	});
	if (unaccounted.size > 0) {
		throw new Error(
			`${contract.versionConstant} 引用了未登记的外部声明：${[...unaccounted].sort().join("、")}。在登记表里列为来源，或写进 untrackedImports 并说明理由。`,
		);
	}
	const stale = [...untracked].filter((name) => !usedUntracked.has(name));
	if (stale.length > 0)
		throw new Error(`${contract.versionConstant} 的 untrackedImports 已不再被引用：${stale.join("、")}`);
	return {
		version: readContractVersion(contract, parse(contract.sources[0].file)),
		shapeSha256: createHash("sha256").update(JSON.stringify(canonicalShape)).digest("hex"),
	};
}

export type ContractShapeVerdict =
	| "unchanged"
	| "unrecorded"
	| "version_raised"
	| "version_lowered"
	| "shape_changed_without_version";

export function compareContractShape(
	current: ContractShape,
	recorded: RecordedContractShape | undefined,
): ContractShapeVerdict {
	if (!recorded) return "unrecorded";
	if (recorded.version !== current.version) {
		const isLowered =
			typeof recorded.version === "number" &&
			(typeof current.version !== "number" || current.version < recorded.version);
		return isLowered ? "version_lowered" : "version_raised";
	}
	return recorded.shapeSha256 === current.shapeSha256 ? "unchanged" : "shape_changed_without_version";
}

export function readRecordedContractShapes(repositoryRoot: string): RecordedContractShapes {
	return recordedContractShapesSchema.parse(
		JSON.parse(readFileSync(join(repositoryRoot, VERSIONED_CONTRACT_SHAPES_FILE), "utf8")),
	);
}

/** 找出源码里所有会被部署影响分类器认作协议或磁盘版本的常量，范围与分类器一致。 */
export function findClassifiedVersionConstants(
	repositoryRoot: string,
	sourceDirectories: readonly string[],
): Array<{ versionConstant: string; file: string }> {
	const found: Array<{ versionConstant: string; file: string }> = [];
	const pendingDirectories = [...sourceDirectories];
	while (pendingDirectories.length > 0) {
		const directory = pendingDirectories.pop() ?? "";
		for (const entry of readdirSync(join(repositoryRoot, directory), { withFileTypes: true })) {
			const path = `${directory}/${entry.name}`;
			if (entry.isDirectory()) {
				if (!["node_modules", "dist", "out", "build"].includes(entry.name)) pendingDirectories.push(path);
				continue;
			}
			if (!entry.isFile() || !/\.[cm]?[jt]sx?$/u.test(path) || /\.(?:test|spec|d)\.[cm]?[jt]sx?$/u.test(path)) {
				continue;
			}
			for (const match of readFileSync(join(repositoryRoot, path), "utf8").matchAll(
				/^[ \t]*(?:export\s+)?(?:const|let|var)\s+([A-Z][A-Z0-9_]*_VERSION)\s*(?::[^=]*)?=(?!=)/gmu,
			)) {
				const versionConstant = match[1] ?? "";
				if (classifyVersionConstantName(versionConstant)) found.push({ versionConstant, file: path });
			}
		}
	}
	return found;
}

/** 合成新的登记内容：需要理由而没有理由的契约保留旧记录，守卫继续报错。 */
export function updateRecordedContractShapes(input: {
	current: Readonly<Record<string, ContractShape>>;
	recorded: RecordedContractShapes;
	compatibleChange: { contractId: string; reason: string } | null;
}): { next: RecordedContractShapes; refused: string[] } {
	const next: RecordedContractShapes = {};
	const refused: string[] = [];
	let compatibleChangeApplied = false;
	for (const [contractId, current] of Object.entries(input.current).sort(([left], [right]) =>
		left < right ? -1 : 1,
	)) {
		const previous = input.recorded[contractId];
		const verdict = compareContractShape(current, previous);
		if (!previous || verdict === "version_raised") {
			next[contractId] = current;
		} else if (verdict === "unchanged") {
			next[contractId] = previous;
		} else if (verdict === "shape_changed_without_version" && input.compatibleChange?.contractId === contractId) {
			next[contractId] = { ...current, compatibleChangeReason: input.compatibleChange.reason };
			compatibleChangeApplied = true;
		} else {
			next[contractId] = previous;
			refused.push(contractId);
		}
	}
	if (input.compatibleChange && !compatibleChangeApplied) {
		throw new Error(
			`${input.compatibleChange.contractId} 不在登记表里，或没有「结构变了而版本没升」的改动，不需要登记兼容理由。`,
		);
	}
	return { next, refused };
}
