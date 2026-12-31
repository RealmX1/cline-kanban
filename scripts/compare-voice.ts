import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { score } from "../src/voice/accuracy";
import { estimatedUsd, transcribeOpenAi } from "../src/voice/openai";
import { parseRecording } from "../src/voice/service";

const accuracy = (errors: number, count: number) =>
	count ? `${Math.max(0, 100 * (1 - errors / count)).toFixed(2)}%` : "无样本";
const failures = {
	configuration: "未配置可用的 OpenAI 档案",
	denied: "OpenAI 拒绝访问，请检查密钥或模型权限",
	limited: "OpenAI 限流或额度不足",
	network: "无法连接 OpenAI 或请求超时",
	provider: "OpenAI 返回异常",
};
class ComparisonError extends Error {}

async function files(folder: string) {
	const entries = await readdir(folder, { withFileTypes: true });
	const index = new Map<string, string>();
	for (const entry of entries) {
		if (!entry.isFile() || !/\.(?:wav|txt)$/iu.test(entry.name)) continue;
		const key = entry.name.normalize("NFC").toLowerCase();
		if (index.has(key)) throw new ComparisonError("目录里有仅大小写或 Unicode 写法不同的同名文件，请先改名。");
		index.set(key, join(folder, entry.name));
	}
	return index;
}

async function readRecording(path: string, index: number, seconds = 0) {
	// 逐个预检，再逐个读取上传，避免在内存里同时保留整个目录的录音。
	try {
		if ((await stat(path)).size <= 44 + 600 * 32000) {
			const sample = parseRecording((await readFile(path)).toString("base64"));
			if (sample) return sample;
		}
	} catch {
		// 不把可能带有录音文件名的原始异常写入输出。
	}
	throw new ComparisonError(
		`第 ${index + 1} 个样本无法读取、不符合看板 WAV 格式或超出时长限制。此前估算费用 ${estimatedUsd(seconds).toFixed(6)} 美元。`,
	);
}

export async function compareVoice(args: string[], transcribe = transcribeOpenAi) {
	const [folder, mode, ...dirs] = args;
	const online = mode === "openai" && !dirs.length;
	if (!folder || (!online && (mode !== "--offline" || !dirs.length)))
		throw new ComparisonError("请使用 样本目录 --offline 转写目录 [另一转写目录…]，或 样本目录 openai（付费上传）。");
	const source = await files(folder);
	const samples = [...source].filter(([name]) => name.endsWith(".wav")).sort(([a], [b]) => a.localeCompare(b));
	if (!samples.length) throw new ComparisonError("无样本，请提供 WAV 和同名 TXT。");
	const results = await Promise.all(dirs.map(files));
	const references: { audio: string; text: string; transcripts: string[] }[] = [];
	for (const [i, [name, audio]] of samples.entries()) {
		const key = `${name.slice(0, -4)}.txt`;
		const path = source.get(key);
		const text = path && (await readFile(path, "utf8")).trim();
		if (!text) throw new ComparisonError(`第 ${i + 1} 个样本缺少非空的同名对照文本。`);
		const transcripts = results.map((result, provider) => {
			const path = result.get(key);
			if (!path)
				throw new ComparisonError(`第 ${provider + 1} 个转写目录缺少第 ${i + 1} 个样本的结果。空转写请放空 TXT。`);
			return path;
		});
		if (online) await readRecording(audio, i);
		references.push({ audio, text, transcripts });
	}

	const summary = [];
	for (let provider = 0; provider < Math.max(1, results.length); provider++) {
		let seconds = 0,
			empty = 0,
			mixed = 0,
			wordErrors = 0,
			cards = 0,
			cardErrors = 0,
			decisions = 0,
			decisionErrors = 0;
		for (const [i, { text, transcripts, audio }] of references.entries()) {
			let output: string;
			if (!online) {
				output = (await readFile(transcripts[provider], "utf8")).trim();
			} else {
				const sample = await readRecording(audio, i, seconds);
				const result = await transcribe(sample.audio, []);
				if (!result.ok && result.reason !== "empty")
					throw new ComparisonError(
						`第 ${i + 1} 个样本失败，已停止。原因是${failures[result.reason]}。此前估算费用 ${estimatedUsd(seconds).toFixed(6)} 美元。`,
					);
				output = result.ok ? result.text.trim() : "";
				seconds += sample.seconds;
			}
			if (!output) empty++;
			const point = score(text, output);
			mixed += point.mixedUnits;
			wordErrors += point.mixedErrors;
			cards += point.cardCount;
			cardErrors += point.cardErrors;
			decisions += point.decisionCount;
			decisionErrors += point.decisionErrors;
		}
		summary.push({
			来源: online ? "OpenAI" : `离线 ${provider + 1}`,
			样本: samples.length,
			空转写: empty,
			混说单位: mixed,
			混说准确度: accuracy(wordErrors, mixed),
			卡号数: cards,
			卡号准确度: accuracy(cardErrors, cards),
			决定号数: decisions,
			决定号准确度: accuracy(decisionErrors, decisions),
			编号准确度: accuracy(cardErrors + decisionErrors, cards + decisions),
			估算美元: online ? estimatedUsd(seconds) : null,
		});
	}
	return summary;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	compareVoice(process.argv.slice(2))
		.then((rows) => {
			for (const row of rows) process.stdout.write(`${JSON.stringify(row)}\n`);
		})
		.catch((error: unknown) => {
			process.stderr.write(
				`${error instanceof ComparisonError ? error.message : "评测中断，请检查样本目录和文件读取权限。"}\n`,
			);
			process.exitCode = 1;
		});
}
