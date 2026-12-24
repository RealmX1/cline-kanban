import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { compareVoice } from "../scripts/compare-voice";
import { score } from "../src/voice/accuracy";

it("中英词忽略大小写和标点，编号的误听、缺失和插入单独统计", () => {
	const expected = "检查 API ab123，决定 D-ab45@2。";
	expect(score(expected, "检查 api ab123 决定 d-ab45@2")).toMatchObject({ mixedErrors: 0, idCount: 2, idErrors: 0 });
	expect(score(expected, "检查 API ab124 决定")).toMatchObject({ idCount: 2, idErrors: 2 });
	expect(score("看看界面", "看看界面 ab123")).toMatchObject({ mixedUnits: 0, idCount: 0, idErrors: 1 });
});

it("纯中文提及编号不算中英混说，常用技术词和数值不算卡号", () => {
	for (const text of ["帮我看看 ab123 怎么了", "按 D-pcqz 办", "请查卡号 abcde", "卡号 10000", "任务号 jkwxy"]) {
		expect(score(text, text)).toMatchObject({ mixedUnits: 0, idCount: 1, idErrors: 0 });
	}
	const text = "已 added 共 10000 行，16000 Hz，arm64 win32 http2 faced 100ms";
	expect(score(text, text)).toMatchObject({ idCount: 0, idErrors: 0 });
	expect(score("卡号 jkwxy，决定号 D-q4rt@1", "JKWXY，D-q4rt@2")).toMatchObject({
		cardCount: 1,
		cardErrors: 0,
		decisionCount: 1,
		decisionErrors: 1,
	});
});

it("卡和任务后面的普通英文仍计入混说，同词兼作编号和数量时不重复算", () => {
	for (const text of ["这张卡 build 挂了", "这个任务 merge 完了", "新任务 draft 没保存"]) {
		const result = score(text, text);
		expect(result.cardCount).toBe(0);
		expect(result.mixedUnits).toBeGreaterThan(0);
	}
	expect(score("处理任务 10000 条", "处理任务 10000 条").cardCount).toBe(0);
	for (const text of ["请查卡号 10000，一共 10000 行", "看下卡号 check，再 check 一次", "统计 10000 行，卡号 10000"]) {
		expect(score(text, text)).toMatchObject({ cardCount: 1, cardErrors: 0, mixedErrors: 0 });
	}
	expect(score("卡号 10000，一共 10000 行", "一共 10000 行").cardErrors).toBe(1);
});

it("离线目录按文件名对照，缺失文件拒绝比较，空文件按整句遗漏计错", async () => {
	const dir = await mkdtemp(join(tmpdir(), "speech-score-"));
	const text = "测试 API ab123 和 D-pc2q";
	const result = join(dir, "offline");
	try {
		await mkdir(result);
		await writeFile(join(dir, "sample.WAV"), sampleWav());
		await writeFile(join(dir, "sample.TXT"), text);
		const compare = () =>
			compareVoice([dir, "--offline", result], async () => {
				throw new Error("不应调用在线识别");
			});
		await expect(compare()).rejects.toThrow("缺少第 1 个样本");
		await writeFile(join(result, "SAMPLE.txt"), "");
		expect(await compare()).toMatchObject([
			{ 空转写: 1, 混说准确度: "0.00%", 卡号准确度: "0.00%", 决定号准确度: "0.00%" },
		]);
		await writeFile(join(result, "SAMPLE.txt"), text);
		const summary = await compare();
		expect(summary).toMatchObject([{ 样本: 1, 空转写: 0, 混说准确度: "100.00%", 编号准确度: "100.00%" }]);
		expect(JSON.stringify(summary)).not.toContain("ab123");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

function sampleWav() {
	const bytes = Buffer.alloc(32044);
	bytes.write("RIFF");
	bytes.writeUInt32LE(bytes.length - 8, 4);
	bytes.write("WAVEfmt ", 8);
	bytes.writeUInt32LE(16, 16);
	bytes.writeUInt16LE(1, 20);
	bytes.writeUInt16LE(1, 22);
	bytes.writeUInt32LE(16000, 24);
	bytes.writeUInt32LE(32000, 28);
	bytes.writeUInt16LE(2, 32);
	bytes.writeUInt16LE(16, 34);
	bytes.write("data", 36);
	bytes.writeUInt32LE(32000, 40);
	return bytes;
}

it("模拟空转写计漏句、时长和费用，配置错误立即停止且不泄露内容", async () => {
	const dir = await mkdtemp(join(tmpdir(), "speech-score-"));
	try {
		for (const name of ["one", "two"]) {
			await writeFile(join(dir, `${name}.wav`), sampleWav());
			await writeFile(join(dir, `${name}.txt`), "测试 API 卡号 a9b2c");
		}
		const args = [dir, "openai"];
		const [summary] = await compareVoice(args, async () => ({ ok: false, reason: "empty" }));
		expect(summary).toMatchObject({ 样本: 2, 空转写: 2, 混说准确度: "0.00%", 编号准确度: "0.00%" });
		expect(summary?.估算美元).toBeCloseTo(0.00015, 6);
		let calls = 0;
		await expect(
			compareVoice(args, async () => {
				calls++;
				return { ok: false, reason: "configuration" };
			}),
		).rejects.toThrow("未配置可用");
		expect(calls).toBe(1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it("第二个 WAV 损坏时在首次付费调用前中止，处理途中读取失败计入此前费用", async () => {
	const dir = await mkdtemp(join(tmpdir(), "speech-score-"));
	try {
		const broken = join(dir, "two.wav");
		await writeFile(join(dir, "one.wav"), sampleWav());
		await writeFile(broken, Buffer.alloc(8));
		for (const name of ["one", "two"]) await writeFile(join(dir, `${name}.txt`), "测试 API 卡号 a9b2c");
		let calls = 0;
		const compare = () =>
			compareVoice([dir, "openai"], async () => {
				calls++;
				await rm(broken, { force: true });
				return { ok: true, text: "测试 API 卡号 a9b2c" };
			});
		await expect(compare()).rejects.toThrow(/第 2 个样本.*0\.000000/u);
		expect(calls).toBe(0);
		await writeFile(broken, sampleWav());
		await expect(compare()).rejects.toThrow(/第 2 个样本.*0\.000075/u);
		expect(calls).toBe(1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
