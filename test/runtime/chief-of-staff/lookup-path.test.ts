import { posix, win32 } from "node:path";
import { expect, it } from "vitest";
import { safeLookupReply } from "../../../src/chief-of-staff/board-port";
import { maskLocalPaths } from "../../../src/chief-of-staff/lookup-path";

const macHome = posix.join("/Users", "mock");
const linuxHome = posix.join("/home", "sample");

it("替换各平台的根目录、文件地址、盘符、转义路径和带空格文件名，只保留相邻的说明", () => {
	for (const path of [
		`${macHome}/hidden.svg`,
		"/private/fixtures/hidden",
		"~/proofs/hidden.svg",
		"/Volumes/Print Drive/hidden.svg",
		"/Volumes/City Art Studio/Proof Files/sample book.png",
		`${macHome}/notes(v1)/second proof.pdf`,
		`${macHome}/Art (Local)/drafts/page 2.png`,
		`${macHome}/O'Connor/sample photo.jpg`,
		"file:///tmp/hidden.svg",
		"file:/var/tmp/hidden.svg",
		win32.join("C:\\", "Users", "mock", "hidden.svg"),
		"D:/workspace/hidden.svg",
		"\\\\printer\\queue\\hidden.svg",
		"%2Fprivate%2Fhidden",
		"%252FUsers%252Fsample%252Fhidden",
		"%7E%2Fhidden",
		"C%3a%5Ctemp%5Chidden",
		`${linuxHome}/print\\ job/hidden.svg`,
		"/opt/studio/hidden.pdf:3:5",
	]) {
		const text = `样张在 ${path}，按绿色印。`;
		expect(safeLookupReply(text)).toBe(false);
		expect(maskLocalPaths(text)).toBe("样张在 【本机路径】，按绿色印。");
	}
	expect(maskLocalPaths(`请对照 \u0060${macHome}/dir/a b.png\u0060 和 “C:\\Print Files\\my draft.pdf” 再检查。`)).toBe(
		"请对照 \u0060【本机路径】\u0060 和 “【本机路径】” 再检查。",
	);
	expect(maskLocalPaths(`链接 https://example.org/proofs?q=%2Fprivate%2Fhidden，附于 ${macHome}/sample。`)).toBe(
		"链接 https://example.org/proofs?q=【本机路径】，附于 【本机路径】。",
	);
});

it("路径以外的斜杠原样保留，粘连的路径仍然拦住", () => {
	for (const text of [
		"运行 /check-proofs",
		"用 /release-note 确认",
		"图文 /印刷",
		"亮 /暗",
		"折页/内页",
		`https://example.org${macHome}/studio`,
		"note:\n/preview",
	]) {
		expect(maskLocalPaths(text)).toBe(text);
		expect(safeLookupReply(JSON.stringify(text))).toBe(true);
	}
	expect(maskLocalPaths("目录/tmp/test，命令 /paint。")).toBe("目录【本机路径】，命令 /paint。");
});

it("路径尾段的空格、撇号、标点和共享目录都不能留给查证", () => {
	for (const path of [
		"/Volumes/Layout Drafts",
		`${macHome}/Tall Pine Press`,
		"D:\\Print Job\\Stage One",
		`${macHome}/City & Hill/First + Second.pdf`,
		"/private/file,v2.svg",
		`${linuxHome}/项目，草稿/索引.txt`,
		"~mock/Books/sample.pdf",
		"$HOME/Private/Shelf",
		`\${HOME}/Drafts/test.pdf`,
		"smb://store.local/Print Work/Book",
		"afp://server/Mock",
		"//print-box/library/notes.txt",
	]) {
		expect(maskLocalPaths(`存到 ${path}，等通知。`)).toBe("存到 【本机路径】，等通知。");
		expect(safeLookupReply(path)).toBe(false);
	}
	expect(maskLocalPaths(`'${macHome}/D'Art/blue.pdf'，封面保留。`)).toBe("'【本机路径】'，封面保留。");
	expect(maskLocalPaths("/Volumes/Print Works/team notes.txt.")).toBe("【本机路径】.");
	expect(maskLocalPaths(`${macHome}/Page Capture 04 at 10.30.png里的预览`)).toBe("【本机路径】里的预览");
});

it("按解码后的字段识别路径，JSON 控制字符和单个反斜杠不会误报，编码路径仍被拦", () => {
	for (const text of ["Q:\n样稿", "选项 B:\t继续", "把 \\n 换为空格", "用 \\d+ 表示数字", "执行 /run 后使用 /dev"]) {
		expect(safeLookupReply(text)).toBe(true);
		expect(safeLookupReply(JSON.stringify(["原话", "W1", text]))).toBe(true);
	}
	for (const path of ["C:\\mock\\private.txt", "\\\\print-box\\shelf\\art", `${macHome}/note.txt`]) {
		expect(safeLookupReply(JSON.stringify({ answer: path }))).toBe(false);
	}
	expect(safeLookupReply('{"answer":"\\u002fUsers/mock/blue"}')).toBe(false);
});

it("只识别工作树目录里的规范卡号，不返回路径中的其他字段", () => {
	const card = "b3c4d";
	for (const path of [
		`~/worktrees/${card}/稿件/内页`,
		`D:\\worktrees\\${card}\\index`,
		`%2Fprivate%2Fworktrees%2F${card}%2Fsample`,
		`worktrees/${card}/page`,
	])
		expect(maskLocalPaths(path)).toBe(`【本机路径 · 卡 ${card}】`);
	for (const path of [
		"~/worktrees/other-file/mock",
		"~/worktrees/123456/demo",
		`~/mock/${card}/page`,
		`~/worktrees/${card}`,
	])
		expect(maskLocalPaths(path)).toBe("【本机路径】");
});

it("相对工作树和相邻的两条路径都只保留卡号", () => {
	const one = "b1b2a",
		two = "a1c2e";
	for (const prefix of ["./", "../", ".cline/", "../.cline/"])
		expect(maskLocalPaths(`${prefix}worktrees/${one}/private-demo`)).toBe(`【本机路径 · 卡 ${one}】`);
	expect(maskLocalPaths(`~/worktrees/${one}/first worktrees/${two.toUpperCase()}/next`)).toBe(
		`【本机路径 · 卡 ${one}】 【本机路径 · 卡 ${two}】`,
	);
});
