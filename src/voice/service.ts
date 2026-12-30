import { createReadStream } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { safeForPreview } from "../chief-of-staff/board-port";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { readCockpitDecisions } from "../user-intent-records/cockpit-projection";
import { targetSchema, withLibrary } from "./library";
import { model as cloudModel, estimatedUsd, type Recognition, transcribeOpenAi } from "./openai";
import { localVoiceModel, transcribeLocal } from "./openvoice";
import { corrections, vocabulary } from "./vocabulary";

const maxBytes = 44 + 600 * 32000;
const metadata = z.strictObject({
	provider: z.enum(["openai", "openvoice"]),
	purpose: z.enum(["task_message", "cockpit_comment", "chief_conversation"]),
	deviceId: z.uuid(),
	deviceName: z
		.string()
		.regex(/^(iPhone|iPad|Mac|Android|Windows|电脑) · (主屏幕应用|Chrome|Safari|Edge|Firefox|浏览器)$/u)
		.optional(),
});
export const recordingSchema = metadata.extend({
	// 仅用户在终端语音面板发起的听写保留历史。老客户端与其他入口保持原有保留策略。
	historyTarget: targetSchema.optional(),
	// 旧卡使用长编号。输入只用于清单内定位，绝不作为关键词直接发给服务商。
	taskId: z.string().trim().min(1).max(256).optional(),
	audio: z
		.string()
		.min(60)
		.max(4 * Math.ceil(maxBytes / 3)),
});

// 只接收录音组件输出的无扩展 PCM 文件。按实际帧数计时，不信任客户端时长。
export function parseRecording(base64: string) {
	if (base64.length > 4 * Math.ceil(maxBytes / 3)) return null;
	const data = Buffer.from(base64, "base64");
	if (
		data.length <= 44 ||
		data.length > maxBytes ||
		data.length % 2 ||
		data.toString("base64") !== base64 ||
		data.toString("latin1", 0, 4) !== "RIFF" ||
		data.readUInt32LE(4) !== data.length - 8 ||
		data.toString("latin1", 8, 16) !== "WAVEfmt " ||
		data.readUInt32LE(16) !== 16 ||
		data.readUInt16LE(20) !== 1 ||
		data.readUInt16LE(22) !== 1 ||
		data.readUInt32LE(24) !== 16000 ||
		data.readUInt32LE(28) !== 32000 ||
		data.readUInt16LE(32) !== 2 ||
		data.readUInt16LE(34) !== 16 ||
		data.toString("latin1", 36, 40) !== "data" ||
		data.readUInt32LE(40) !== data.length - 44
	)
		return null;
	return {
		audio: new Blob([data], { type: "audio/wav" }),
		seconds: (data.length - 44) / 32000,
		pcm: data.subarray(44),
	};
}

// 这是漏字提示而非语音检测器。每 100 ms 取均方能量，忽略低于约 -42 dBFS 的停顿。
// 太短的回答可能只是背景噪音，保留原录音让人决定是否重试。
export function mayBeIncomplete(pcm: Buffer, text: string) {
	let activeFrames = 0;
	const samples = 1600;
	for (let offset = 0; offset + samples * 2 <= pcm.length; offset += samples * 2) {
		let energy = 0;
		for (let i = offset; i < offset + samples * 2; i += 2) energy += pcm.readInt16LE(i) ** 2;
		if (energy > samples * 250 ** 2) activeFrames++;
	}
	const activeSeconds = activeFrames / 10;
	if (activeSeconds < 3) return false;
	// 混说中的一个连续英文单词或编号按一个单位计。长段的阈值保守，只提示，不丢结果。
	const units = text.match(/\p{Script=Han}|[a-z0-9]+/giu)?.length ?? 0;
	const han = text.match(/\p{Script=Han}/gu)?.length ?? 0;
	const perSecond = 0.6 + 1.9 * Math.min(1, activeSeconds / 20) * Math.min(1, (han / Math.max(1, units)) * 1.4);
	return units < activeSeconds * perSecond;
}

export function estimateRecognitionCost(result: Recognition, seconds: number) {
	return result.ok || result.reason === "empty" ? estimatedUsd(seconds) : 0;
}

const event = metadata.extend({
	model: z.string(),
	seconds: z.number(),
	estimatedUsd: z.number(),
	ok: z.boolean(),
	at: z.number(),
});
export const renameSchema = z.strictObject({
	deviceId: z.uuid(),
	name: z
		.string()
		.trim()
		.min(1)
		.max(36)
		.refine((name) => safeForPreview(name) && !/[\\/\r\n]/u.test(name)),
});
function deviceFile(id: string) {
	return join(getRuntimeHomePath(), "voice", `${id}.name`);
}
export async function renameDevice(input: z.infer<typeof renameSchema>) {
	await mkdir(join(getRuntimeHomePath(), "voice"), { recursive: true, mode: 0o700 });
	await writeFile(deviceFile(input.deviceId), input.name, { mode: 0o600 });
	return true;
}
const usageFile = () => join(getRuntimeHomePath(), "voice", "usage.jsonl");
const storedEvent = event.strip();
export async function readVoiceUsage(file = usageFile(), now = new Date()) {
	const month = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
	const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1).getTime();
	let skipped = 0;
	const groups = new Map<string, Omit<z.infer<typeof event>, "ok" | "at"> & { success: number; failure: number }>();
	const stream = createReadStream(file, { encoding: "utf8" });
	try {
		for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
			if (!line.trim()) continue;
			let value: z.infer<typeof event>;
			try {
				value = storedEvent.parse(JSON.parse(line));
			} catch {
				skipped++;
				continue;
			}
			const { deviceId, deviceName, purpose, provider, model, ok, seconds, estimatedUsd, at } = value;
			if (at < month || at >= nextMonth) continue;
			const key = [deviceId, purpose, provider, model].join("/");
			const row = groups.get(key) ?? {
				deviceName,
				deviceId,
				purpose,
				provider,
				model,
				seconds: 0,
				estimatedUsd: 0,
				success: 0,
				failure: 0,
			};
			row.seconds += seconds;
			row.estimatedUsd += estimatedUsd;
			if (ok) row.success++;
			else row.failure++;
			groups.set(key, row);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("无法读取语音用量");
	} finally {
		stream.destroy();
	}
	const rows = [...groups.values()].sort((a, b) => a.deviceId.localeCompare(b.deviceId));
	if (file === usageFile())
		await Promise.all(
			rows.map(async (r) => {
				r.deviceName = await readFile(deviceFile(r.deviceId), "utf8").catch(() => r.deviceName);
			}),
		);
	return { rows, skipped };
}

function displayLabel(text: string | null | undefined, fallback: string) {
	const value = text?.trim();
	return value && !/[\r\n]|原话|额度/iu.test(value) && safeForPreview(value) ? value.slice(0, 64) : fallback;
}

export async function recognize(input: z.infer<typeof recordingSchema>, cards: Parameters<typeof vocabulary>[0]) {
	const recording = parseRecording(input.audio);
	if (!recording) return { ok: false, reason: "format" } as const;
	const decisions = await readCockpitDecisions().catch(() => null);
	const { ids, keywords, localKeywords } = vocabulary(cards, decisions?.map((d) => d.decisionId) ?? [], input.taskId);
	const { deviceId, deviceName, provider, purpose, historyTarget } = input;
	if (historyTarget && purpose !== "task_message") return { ok: false, reason: "format" } as const;
	const local = provider === "openvoice";
	const model = local ? await localVoiceModel() : cloudModel;
	if (!model) return { ok: false, reason: "configuration" } as const;
	let personal: string[] = [];
	if (historyTarget) {
		try {
			personal = withLibrary((lib) => lib.terms());
		} catch {
			/* 词库暂不可用时仍可听写。 */
		}
	}
	const hints = [...new Set([...personal, ...keywords])].slice(0, 100);
	const result = local
		? await transcribeLocal(recording.audio, [...new Set([...personal, ...localKeywords])], model)
		: await transcribeOpenAi(recording.audio, hints, recording.seconds);
	const { seconds } = recording;
	const row = event.parse({
		deviceName,
		deviceId,
		provider,
		purpose,
		model,
		seconds,
		estimatedUsd: local ? 0 : estimateRecognitionCost(result, seconds),
		ok: result.ok,
		at: Date.now(),
	});
	let accounted = true;
	try {
		await mkdir(join(getRuntimeHomePath(), "voice"), { recursive: true, mode: 0o700 });
		await appendFile(usageFile(), `${JSON.stringify(row)}\n`, { mode: 0o600 });
	} catch {
		accounted = false;
	}
	if (!result.ok) return result;
	let historyId: string | null = null;
	if (historyTarget) {
		try {
			historyId = withLibrary((lib) =>
				lib.save(historyTarget, Buffer.from(input.audio, "base64"), provider, model, result.text),
			);
		} catch {
			// 仍把识别结果交给用户，前端保留本次原音供下载。
		}
	}
	// 决定说明只用于浏览器校对，卡名按 vocabulary 的筛选规则提供提示。
	const labels = new Map<string, string>();
	for (const card of cards) {
		labels.set(card.id, labels.has(card.id) ? "多个项目有同号任务" : displayLabel(card.title, "任务名称不可用"));
	}
	for (const decision of decisions ?? []) {
		const current = decision.versions.find((v) => v.version === decision.currentVersion);
		labels.set(
			decision.decisionId,
			decision.withdrawal ? "已撤回的决定" : displayLabel(current?.content, "决定说明不可用"),
		);
	}
	return {
		...result,
		historyId,
		accounted,
		incomplete: mayBeIncomplete(recording.pcm, result.text),
		corrections: corrections(result.text, ids, labels),
	};
}
