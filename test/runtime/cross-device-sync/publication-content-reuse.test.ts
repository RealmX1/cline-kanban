import { describe, expect, it } from "vitest";
import { findUnexemptedHeuristicHits, scanHeuristicMatches } from "../../../src/cross-device-sync/publication-check";

// 示例凭据自身也会被公开检查扫描，所以在关键词中间插入「·」，使用前再去掉。
const plain = (text: string) => text.replaceAll("·", "");
const isSourceCode = (extension: string) => /^[cm]?[jt]sx?$/.test(extension);
// 前后各放一段隔得很远的内容，确认拦截来自附近改动，而不是文件开头或结尾。
const surround = (text: string) => `first line\n${"\n".repeat(20)}${text}\n${"\n".repeat(20)}last line\n`;

function unexempted(extension: string, before: string, after: string) {
	const scan = (text: string) => scanHeuristicMatches(plain(text), isSourceCode(extension));
	expect(scan(before).length, "基线应含命中").toBeGreaterThan(0);
	return findUnexemptedHeuristicHits(scan(before), scan(after));
}

// 每项只改 @ 处的内容，命中行多数保持不变。都是历次复审报过的漏检写法。
const reportedBypasses: Array<[name: string, extension: string, example: string]> = [
	["反斜杠续行", "ts", 'const pass·word = "demo\\\n@";'],
	["未闭合引号", "yaml", 'pass·word: "demo\n  @"'],
	["转义引号后续行", "ts", 'const pass·word = "demo\\"\\\n@";'],
	["值在下一行", "ts", 'const pass·word =\n  "@";'],
	["行尾拼接", "ts", 'const pass·word = "demo" +\n  "@";'],
	["下一行开头拼接", "ts", 'const pass·word = "demo"\n  + "@";'],
	["无引号续行", "properties", "pass·word=demoValue\\\n  @"],
	["折叠纯量", "yaml", "pass·word: demoValue\n  @"],
	["同一行第二处赋值", "ts", 'const pass·word = "demo"; const sec·ret = "demo\\\n@";'],
	["请求头拼接", "ts", 'const header = "Bea·rer demoValue" +\n  "@";'],
	["带前缀的请求头续行", "ts", "const header = `Authorization: Bea·rer demoValue\n@`;"],
	["Shell 混合引号", "sh", 'pass·word=demoValue"\n@"'],
	["模板字符串里的裸值续行", "ts", "const payload = `pass·word=demoValue\n@`;"],
	["对象取属性后拼接", "ts", 'const value = { pass·word: "demo" }.pass·word +\n  "@";'],
	["同一行复合赋值", "ts", 'let pass·word = "demo"; pass·word +=\n  "@";'],
	["逗号后反斜杠续行", "py", 'pass·word = "demo", \\\n  "@"'],
	["括号闭合后拼接", "ts", 'const header = (\n  "Bea·rer demoValue"\n) + "@";'],
	["数组闭合后 concat", "ts", 'const parts = [\n  "Bea·rer demoValue"\n].concat("@");'],
	["对象闭合后拼接", "ts", 'const value = {\n  pass·word: "demo"\n}.pass·word + "@";'],
	["下一行以运算符开头", "py", 'config = {\n  "pass·word": "demo"\n  or "@"\n}'],
	["带身份的网址拼接", "ts", 'const url = "htt·ps://user:demo@·" +\n  "@";'],
	["带身份的网址反斜杠续行", "ts", 'const url = "htt·ps://user:demo@·\\\n@";'],
	["相邻字符串带 f 前缀", "py", 'connect(pass·word="demoValue"\n  f"@")'],
	["字典里带 r 前缀", "py", '{"pass·word": "demoValue"\n  r"@"}'],
	["C++ u8 前缀", "cpp", 'pass·word = "demoValue"\n  u8"@";'],
	["宏拼接", "cpp", 'pass·word = "demoValue"\n PREFIX "@";'],
	["外层模板包住内层引号", "ts", 'const payload = `pass·word="demoValue";\n@`;'],
	["外层模板包住请求头", "ts", 'const payload = `"Bea·rer demoValue";\n@`;'],
	["外层模板包住网址", "ts", 'const payload = `"htt·ps://user:demo@·example.com";\n@`;'],
	["三引号字符串", "py", 'header = """Bea·rer demoValue";\n@"""'],
	["括号内前向拼接", "ts", 'const header = ("@"\n  + "Bea·rer demoValue");'],
	["前向拼接", "ts", 'const header = "@" +\n  "Bea·rer demoValue";'],
	["网址前向拼接", "ts", 'const url = ("@"\n  + "htt·ps://user:demo@·example.com");'],
	["数组拼接缺主机网址", "ts", 'const url = [\n  "htt·ps://user:demo@·",\n  "@",\n].join("");'],
	["数组拼接请求头", "ts", 'const header = ["Bea·rer demoValue",\n  "@"].join("");'],
	["函数实参拼接", "ts", 'const header = concat("Bea·rer demoValue",\n  "@");'],
	["YAML 流式映射带填充符", "yaml", "config: {\n    pass·word: demoValue\n  @==,\n}"],
	["YAML 流式映射无空格冒号", "yaml", "config: {\n    pass·word: demoValue\n  v2:@,\n}"],
	["空格与制表符混用续行", "ini", "  pass·word = demoValue\n\t@=="],
	["Base64 填充符续行", "txt", "sec·ret=demoValue\n@="],
	["Base64 双填充符续行", "yaml", "sec·ret: demoValue\n@=="],
	["模板插值", "ts", 'const suffix = "@";\nconst header = `Authorization: Bea·rer demoValue$·{suffix}`;'],
	["Shell 变量插值", "sh", 'TAIL="@"\npass·word="demoValue$·{TAIL}";'],
	["Ruby 插值", "rb", 'tail = "@"\nconfig = { pass·word: "demo#{tail}", }'],
	["Helm 插值", "yaml", '{{- $tail := "@" }}\npass·word: "demo{{ $tail }}"'],
	["网址片段内另起引号", "ts", 'const url = "htt·ps://user:demo"+`x@·host";\n@`;'],
	["Shell 网址另起引号", "sh", 'url="htt·ps://user:demo"\'x@·host";\n@\''],
	["请求头复合赋值", "ts", 'let header = "@";\nheader += "Bea·rer demoValue";'],
	["网址复合赋值", "ts", 'let url = "@";\nurl += "htt·ps://user:demo@·example.com";'],
	["三元表达式在数组内", "ts", 'const header = [\n  flag ? "" : "Bea·rer demoValue",\n  "@",\n].join("");'],
	["数组内赋值", "ts", 'const header = [\n  pass·word = "demoValue",\n  "@",\n].join("");'],
	["变量前向拼接", "ts", 'const value = "@";\nconst header = value +\n  (flag ? "" : "Bea·rer demoValue");'],
	["模板从上一行开始", "ts", 'const payload = `\npass·word="demoValue";\n@\n`;'],
	["模板中间有空行", "ts", 'const payload = `\npass·word="demoValue";\n\n@\n`;'],
	["三引号从上一行开始", "py", 'payload = """\npass·word="demoValue";\n@\n"""'],
	["Shell 外层单引号", "sh", "payload='pass·word=\"demoValue\";\n@'"],
	["YAML 纯量里的双斜杠", "yaml", "description:\n  // htt·ps://user:demo@·example.com\n  @"],
	["YAML 块标量", "yaml", "payload: |\n  pass·word: demoValue\n  part2: @"],
	["复合赋值写在下一行", "ts", 'let pass·word = "demo";\npass·word +=\n  "@";'],
];

describe("公开检查只在附近内容未变时复用存量命中", () => {
	// 「@·」是示例网址里的字面 @，其余 @ 是每次替换的位置。
	const fill = (example: string, value: string) => surround(example.replace(/@(?!·)/g, value));

	it.each(reportedBypasses)("%s：改动命中行以外的值仍拦截", (_, extension, example) => {
		const before = fill(example, "Placeholder");
		expect(unexempted(extension, before, fill(example, "ChangedFixtureValue")).length).toBeGreaterThan(0);
		// 同一写法原样保留时，单行命中可复用，跨行命中仍拦截。
		const crossLine = scanHeuristicMatches(plain(before), isSourceCode(extension)).filter((hit) => !hit.reuseKey);
		expect(unexempted(extension, before, before.replace("last line", "edited line"))).toHaveLength(crossLine.length);
	});

	const hit = 'const pass·word = "demoValue";';
	const at = (distance: number, text: string) => surround(`${hit}${"\n".repeat(distance)}${text}`);

	it("前后各 10 行内的增删改都拦截，更远的改动不影响复用", () => {
		expect(unexempted("ts", at(10, "old"), at(10, "new"))).toHaveLength(1);
		expect(unexempted("ts", at(11, "old"), at(11, "new"))).toEqual([]);
		const above = (distance: number, text: string) => surround(`${text}${"\n".repeat(distance)}${hit}`);
		expect(unexempted("ts", above(10, "old"), above(10, "new"))).toHaveLength(1);
		expect(unexempted("ts", above(11, "old"), above(11, "new"))).toEqual([]);
		// 插入或删除空行也算改动。
		expect(unexempted("ts", at(5, "same"), at(4, "same"))).toHaveLength(1);
	});

	it("命中所在的连续非空行整段算入，再远也拦截", () => {
		const rows = (last: string) =>
			surround([hit, ...Array.from({ length: 40 }, (_, i) => `row${i}`), last].join("\n"));
		expect(unexempted("ts", rows("old"), rows("new"))).toHaveLength(1);
		expect(unexempted("ts", rows("same"), rows("same").replace("first line", "edited line"))).toEqual([]);
	});

	it("命中靠近文件首尾时，追加或删去相邻内容也拦截", () => {
		expect(unexempted("ts", hit, `${hit}\n`)).toHaveLength(1);
		expect(unexempted("ts", `${hit}\n`, `${hit}\nadded`)).toHaveLength(1);
		expect(unexempted("ts", `removed\n${hit}`, hit)).toHaveLength(1);
		expect(unexempted("ts", hit, hit)).toEqual([]);
	});

	it("连同附近内容一起复制仍算新增，诊断只含行号、规则和存量标记", () => {
		const block = `${hit}\n${"\n".repeat(12)}`;
		const before = `${"\n".repeat(12)}${block}`;
		expect(unexempted("ts", before, `${before}${block}`)).toEqual([
			{ line: 26, ruleId: "credential_assignment_or_bearer", preexistingOnBase: false },
		]);
	});

	it("附近有改动的存量命中标为存量，并排在新增命中之后", () => {
		const added = `${hit}\nconst sec·ret = "FixtureValue";`;
		expect(unexempted("ts", surround(hit), surround(added)).map((entry) => entry.preexistingOnBase)).toEqual([
			false,
			true,
		]);
	});

	it("邮箱核对附近内容，本机路径只要求命中行原样保留", () => {
		const email = (next: string) => surround(`contact: someone@·corp.example.net.cn\n${next}`);
		expect(unexempted("md", email("old"), email("new"))).toHaveLength(1);
		const path = (line: string, next: string) => surround(`cwd: /Us·ers/${line}\n${next}`);
		expect(unexempted("md", path("someone/a", "old"), path("someone/a", "new"))).toEqual([]);
		expect(unexempted("md", path("someone/a", "old"), path("someone/b", "old"))).toHaveLength(1);
	});

	it.each([
		["无参数", "readValue()", 0],
		["成员访问", "readValue(req.headers.cookie)", 0],
		["多个标识符", "readValue(value, sha256Digest)", 0],
		["字符串实参", 'readValue("FixtureArgument")', 1],
		["模板实参", "readValue(`FixtureArgument`)", 1],
		["数字实参", "readValue(value, 1234567890)", 1],
		["末尾续接", 'readValue(value) + "FixtureArgument"', 1],
		["链式字面量", 'readValue(value).concat("FixtureArgument")', 1],
	])("新增的函数调用赋值：%s", (_, call, expected) => {
		expect(scanHeuristicMatches(plain(`const pass·word = ${call};`), true)).toHaveLength(expected);
	});
});
