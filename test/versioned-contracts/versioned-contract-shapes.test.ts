import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { getVersionedContractId, VERSIONED_CONTRACTS, type VersionedContract } from "./versioned-contract-registry";
import {
	compareContractShape,
	computeContractShape,
	findClassifiedVersionConstants,
	readRecordedContractShapes,
	updateRecordedContractShapes,
} from "./versioned-contract-shape";

const REPOSITORY_ROOT = resolve(import.meta.dirname, "../..");
const RECORD_COMMAND = "node --import tsx test/versioned-contracts/record-versioned-contract-shapes.ts";

const VERDICT_GUIDANCE = {
	unrecorded: `尚未登记，运行 ${RECORD_COMMAND}`,
	version_raised: `版本已升，重新登记：${RECORD_COMMAND}`,
	version_lowered: "版本被调低；版本常量只能升",
	shape_changed_without_version: `结构变了但版本没升。升版本常量后运行 ${RECORD_COMMAND}；确认旧版本仍能读写时改用 ${RECORD_COMMAND} --compatible <契约标识> --reason "<理由>"`,
} as const;

describe("带版本常量的契约", () => {
	it("结构变化时必须升版本，或登记兼容理由", () => {
		const recorded = readRecordedContractShapes(REPOSITORY_ROOT);
		const problems: string[] = [];
		for (const contract of VERSIONED_CONTRACTS) {
			const contractId = getVersionedContractId(contract);
			const current = computeContractShape(contract, (file) => readFileSync(join(REPOSITORY_ROOT, file), "utf8"));
			const verdict = compareContractShape(current, recorded[contractId]);
			if (verdict !== "unchanged") problems.push(`${contractId}：${VERDICT_GUIDANCE[verdict]}`);
		}
		expect(problems).toEqual([]);
		expect(Object.keys(recorded).sort()).toEqual(VERSIONED_CONTRACTS.map(getVersionedContractId).sort());
	});

	it("源码里每个会被部署影响分类器认出的版本常量都已登记", () => {
		const found = findClassifiedVersionConstants(REPOSITORY_ROOT, ["src", "packages"]);
		expect(found.map((item) => `${item.file}#${item.versionConstant}`).sort()).toEqual(
			VERSIONED_CONTRACTS.map(getVersionedContractId).sort(),
		);
	});
});

describe("契约结构指纹", () => {
	const contract: VersionedContract = {
		versionConstant: "EXAMPLE_SCHEMA_VERSION",
		sources: [
			{ file: "example.ts", roots: ["fileSchema"] },
			{ file: "wire.ts", roots: "all", ignoredDeclarations: ["LABELS"] },
		],
	};
	const exampleSource = `
export const EXAMPLE_SCHEMA_VERSION = 1 as const;
const KINDS = ["a", "b"] as const;
function isValid(value: string): boolean { return value.length > 0; }
const entrySchema = z.object({ kind: z.enum(KINDS), unrelated: z.string().refine(isValid) });
export const fileSchema = z.object({ schemaVersion: z.literal(EXAMPLE_SCHEMA_VERSION), entry: entrySchema });
const unrelated = "a";
`;
	const wireSource = `
export interface Message { type: "hello"; }
export const LABELS = { hello: "你好" };
export function format(): string { return "x"; }
`;
	const shapeOf = (edit: { example?: [string, string]; wire?: [string, string] } = {}) =>
		computeContractShape(contract, (file) => {
			const [source, replacement] = file === "example.ts" ? [exampleSource, edit.example] : [wireSource, edit.wire];
			if (!replacement) return source;
			expect(source).toContain(replacement[0]);
			return source.replace(replacement[0], replacement[1]);
		});
	const baseline = shapeOf();

	it("注释、排版、展示文案、与字段同名的无关常量、未被引用的函数不影响指纹", () => {
		expect(baseline.version).toBe(1);
		expect(
			shapeOf({ example: ["{ kind: z.enum(KINDS),", "{\n\t// 说明\n\tkind: z.enum(\n\t\tKINDS,\n\t),"] }),
		).toEqual(baseline);
		expect(shapeOf({ example: ['const unrelated = "a"', 'const unrelated = "b"'] })).toEqual(baseline);
		expect(shapeOf({ wire: ["你好", "您好"] })).toEqual(baseline);
		expect(shapeOf({ wire: ['return "x"', 'return "y"'] })).toEqual(baseline);
	});

	it("间接引用的常量、被引用的校验函数与其他来源文件的变化都会改变指纹", () => {
		expect(shapeOf({ example: ['["a", "b"]', '["a", "b", "c"]'] }).shapeSha256).not.toBe(baseline.shapeSha256);
		expect(shapeOf({ example: ["length > 0", "length > 1"] }).shapeSha256).not.toBe(baseline.shapeSha256);
		expect(shapeOf({ wire: ['"hello"; }', '"hello"; id: string; }'] }).shapeSha256).not.toBe(baseline.shapeSha256);
	});

	it("版本按数值比较：等值改写不算升版，调低不放行", () => {
		const changed = (version: string) => {
			const shape = shapeOf({ example: ["= 1 as const", `= ${version}`] });
			return compareContractShape({ ...shape, shapeSha256: "f".repeat(64) }, baseline);
		};
		expect(changed("1.0")).toBe("shape_changed_without_version");
		expect(changed("(1)")).toBe("shape_changed_without_version");
		expect(changed("0")).toBe("version_lowered");
		expect(changed("2")).toBe("version_raised");
		expect(compareContractShape(baseline, baseline)).toBe("unchanged");
		expect(compareContractShape(baseline, undefined)).toBe("unrecorded");
		expect(() => changed("BASE + 1")).toThrow(/字面量/u);
	});

	it("SQL 契约只看建表语句，不看 SQL 注释与查询", () => {
		const sqlContract: VersionedContract = {
			versionConstant: "SCHEMA_VERSION",
			sources: [{ file: "worker.mjs", roots: "sql-ddl" }],
		};
		const shapeOfSql = (columns: string, query: string) =>
			computeContractShape(
				sqlContract,
				() =>
					`const SCHEMA_VERSION = 1;\ndb.exec(\`CREATE TABLE IF NOT EXISTS t (${columns});\nPRAGMA user_version = \${SCHEMA_VERSION};\`);\ndb.prepare("${query}");\n`,
			);
		const sqlBaseline = shapeOfSql("id TEXT", "SELECT id FROM t");
		expect(shapeOfSql("\n  id TEXT -- 主键\n", "SELECT * FROM t")).toEqual(sqlBaseline);
		expect(shapeOfSql("id TEXT, name TEXT", "SELECT id FROM t").shapeSha256).not.toBe(sqlBaseline.shapeSha256);
	});

	it("编解码函数与类可以显式列为根，实现变化会改变指纹", () => {
		const codecContract: VersionedContract = {
			versionConstant: "EXAMPLE_WIRE_PROTOCOL_VERSION",
			sources: [{ file: "codec.ts", roots: ["encode", "Decoder"] }],
		};
		const shapeOfCodec = (write: string, read: string) =>
			computeContractShape(
				codecContract,
				() => `const EXAMPLE_WIRE_PROTOCOL_VERSION = 1;
function encode(b: Buffer) { b.${write}(1, 0); }
class Decoder { read(b: Buffer) { return b.${read}(0); } }`,
			).shapeSha256;
		const codecBaseline = shapeOfCodec("writeUInt32BE", "readUInt32BE");
		expect(shapeOfCodec("writeUInt32LE", "readUInt32BE")).not.toBe(codecBaseline);
		expect(shapeOfCodec("writeUInt32BE", "readUInt32LE")).not.toBe(codecBaseline);
	});

	it("引用别的文件的声明时，必须列为来源或写明不跟踪的理由", () => {
		const files: Record<string, string> = {
			"src/store.ts":
				'import { entrySchema as entry } from "./shared/entry.js";\nconst A_SCHEMA_VERSION = 1;\nconst file = z.array(entry);',
			"src/shared/entry.ts": "export const entrySchema = z.string();",
		};
		const read = (file: string) => files[file] ?? "";
		const store = { file: "src/store.ts", roots: ["file"] };
		const of = (extra: Partial<VersionedContract>): VersionedContract => ({
			versionConstant: "A_SCHEMA_VERSION",
			sources: [store],
			...extra,
		});
		const untrackedImports = [{ names: ["entrySchema"], reason: "公共结构" }];
		expect(() => computeContractShape(of({}), read)).toThrow(/entrySchema（src\/shared\/entry\.ts）/u);
		expect(computeContractShape(of({ untrackedImports }), read).version).toBe(1);
		const tracked = of({ sources: [store, { file: "src/shared/entry.ts", roots: ["entrySchema"] }] });
		const before = computeContractShape(tracked, read);
		files["src/shared/entry.ts"] = "export const entrySchema = z.number();";
		expect(computeContractShape(tracked, read).shapeSha256).not.toBe(before.shapeSha256);
		// 已经列为来源后，多余的豁免要清掉
		expect(() => computeContractShape({ ...tracked, untrackedImports }, read)).toThrow(/不再被引用/u);
	});

	it("登记的版本常量、根声明或排除项不存在时报错，不静默放行", () => {
		const read = (file: string) => (file === "example.ts" ? exampleSource : wireSource);
		const [example, wire] = contract.sources;
		expect(() =>
			computeContractShape({ ...contract, sources: [{ ...example, roots: ["renamedSchema"] }] }, read),
		).toThrow(/renamedSchema/u);
		expect(() => computeContractShape({ ...contract, versionConstant: "GONE_VERSION" }, read)).toThrow(
			/GONE_VERSION/u,
		);
		expect(() =>
			computeContractShape(
				{ ...contract, sources: [example, { file: "wire.ts", roots: "all", ignoredDeclarations: ["GONE"] }] },
				read,
			),
		).toThrow(/GONE/u);
		expect(wire?.file).toBe("wire.ts");
	});
});

describe("登记结构指纹", () => {
	const shape = (version: number, digit: string) => ({ version, shapeSha256: digit.repeat(64) });

	it("两个契约同时有兼容改动时可以逐个登记，没写理由的保留旧记录", () => {
		const recorded = { a: shape(1, "a"), b: shape(1, "b"), c: shape(1, "c") };
		const current = { a: shape(1, "0"), b: shape(1, "1"), c: shape(2, "2") };
		const first = updateRecordedContractShapes({
			current,
			recorded,
			compatibleChange: { contractId: "a", reason: "只增可选字段" },
		});
		expect(first).toEqual({
			next: { a: { ...current.a, compatibleChangeReason: "只增可选字段" }, b: recorded.b, c: current.c },
			refused: ["b"],
		});
		const second = updateRecordedContractShapes({
			current,
			recorded: first.next,
			compatibleChange: { contractId: "b", reason: "只增可选字段" },
		});
		expect(second.refused).toEqual([]);
		expect(second.next.a).toEqual(first.next.a);
	});

	it("版本调低不写入；给没有变化的契约登记理由会报错", () => {
		const recorded = { a: shape(2, "a") };
		expect(updateRecordedContractShapes({ current: { a: shape(1, "b") }, recorded, compatibleChange: null })).toEqual(
			{ next: recorded, refused: ["a"] },
		);
		expect(() =>
			updateRecordedContractShapes({
				current: recorded,
				recorded,
				compatibleChange: { contractId: "a", reason: "x" },
			}),
		).toThrow(/不需要登记兼容理由/u);
	});
});
