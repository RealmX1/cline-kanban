import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	estimateRecognitionCost,
	mayBeIncomplete,
	parseRecording,
	readVoiceUsage,
	recordingSchema,
} from "../src/voice/service";
import { corrections, vocabulary } from "../src/voice/vocabulary";

describe("语音输入", () => {
	it("只接受有界单声道 PCM，不信任文件头", () => {
		const wav = Buffer.alloc(32044);
		wav.write("RIFF");
		wav.writeUInt32LE(wav.length - 8, 4);
		wav.write("WAVEfmt ", 8);
		wav.writeUInt32LE(16, 16);
		wav.writeUInt16LE(1, 20);
		wav.writeUInt16LE(1, 22);
		wav.writeUInt32LE(16000, 24);
		wav.writeUInt32LE(32000, 28);
		wav.writeUInt16LE(2, 32);
		wav.writeUInt16LE(16, 34);
		wav.write("data", 36);
		wav.writeUInt32LE(32000, 40);
		const audio = wav.toString("base64");
		expect(parseRecording(audio)?.seconds).toBe(1);
		for (const at of [0, 4, 8, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
			const broken = Buffer.from(wav);
			broken[at] ^= 1;
			expect(parseRecording(broken.toString("base64"))).toBeNull();
		}
		const input = { audio, provider: "openai", purpose: "task_message", deviceId: randomUUID() };
		expect(recordingSchema.safeParse(input).success).toBe(true);
		expect(recordingSchema.safeParse({ ...input, taskId: "old-project-card-2024" }).success).toBe(true);
		for (const extra of [
			{ provider: "other" },
			{ purpose: "dispatch" },
			{ url: "other" },
			{ audio: "a".repeat(25600065) },
		])
			expect(recordingSchema.safeParse({ ...input, ...extra }).success).toBe(false);
	});
	it("漏识别提示按有声音的时长判断，静音与普通停顿不算漏识别", () => {
		const audio = Buffer.alloc(32000 * 60);
		expect(mayBeIncomplete(audio, "短句")).toBe(false);
		for (let i = 0; i < 32000 * 26; i += 2) audio.writeInt16LE(Math.round(9000 * Math.sin(i / 12)), i);
		expect(mayBeIncomplete(audio, "只识别到半句话")).toBe(true);
		expect(mayBeIncomplete(audio, "这是正常的中英文混合 API 示例。".repeat(8))).toBe(false);
		expect(mayBeIncomplete(audio.subarray(0, 32000 * 4), "确认")).toBe(true);
	});
	it("空转写也按已处理的时长估算，缺少配置时不计费", () => {
		expect(estimateRecognitionCost({ ok: false, reason: "empty" }, 60)).toBeCloseTo(0.0045, 6);
		expect(estimateRecognitionCost({ ok: false, reason: "configuration" }, 60)).toBe(0);
	});
	it("只提示已核对过的卡名和编号，疑似编号不自动代换", () => {
		const { ids, keywords } = vocabulary(
			[
				{ id: "ab123", title: "混合 API", updatedAt: 1 },
				{ id: "ab124", title: "归档 /private/file", updatedAt: 2 },
				{ id: "ac124", title: "原话示例", updatedAt: 3 },
			],
			["D-z9xx", "无关"],
			"ab123",
		);
		expect(keywords[0]).toBe("ab123");
		const prompt = keywords.join(" ");
		expect(prompt).toContain("混合 API");
		expect(prompt).toContain("D-z9xx");
		expect(prompt).not.toMatch(/归档|原话|无关/u);
		expect(corrections("卡号 A B 一二三，决定 D-Z9XX，卡号 ab125。", ids)).toMatchObject([
			{ choices: ["ab123"], exact: true },
			{ choices: ["D-z9xx"], exact: true },
			{ choices: ["ab123", "ab124"], exact: false },
		]);
		expect(corrections("卡号 cd555，正常 Apple。", ids)).toEqual([]);
	});
	it("用量按设备与用途分开，失败不多计费用", async () => {
		const folder = await mkdtemp(join(tmpdir(), "voice-test-"));
		try {
			const file = join(folder, "usage.jsonl");
			const row = {
				deviceId: randomUUID(),
				model: "speech",
				provider: "openai",
				purpose: "task_message",
				at: Date.now(),
				seconds: 3,
				estimatedUsd: 0.0002,
				ok: true,
			};
			await writeFile(
				file,
				[
					row,
					{ ...row, ok: false, estimatedUsd: 0 },
					{ ...row, deviceId: randomUUID() },
					{ ...row, purpose: "cockpit_comment" },
					{ ...row, at: 0 },
				]
					.map((r) => JSON.stringify(r))
					.join("\n") +
					"\n\n{invalid\n" +
					JSON.stringify({ ...row, extension: true }),
			);
			const { rows: totals, skipped } = await readVoiceUsage(file);
			expect(skipped).toBe(1);
			expect(totals).toHaveLength(3);
			expect(totals.find((t) => t.failure)).toMatchObject({
				success: 2,
				failure: 1,
				seconds: 9,
				estimatedUsd: 0.0004,
			});
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	});
});
