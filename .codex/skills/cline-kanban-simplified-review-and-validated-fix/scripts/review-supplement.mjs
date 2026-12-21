// 可选试点只处理首报之后的派发、归档与采纳窗口。宿主选择及原生回执核对留在启动器。
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// 补充判断只在全部首报冻结后构造。不给其他席材料、风险路径或主 Agent 的预判。
function supplementPrompt(topics) {
	return [
		"仅凭刚才首审原快照的上下文，不调用工具、不重读工作树、不修改文件。只报首报之外具体可行动的增量。",
		"FULL 仅当必须交回前全量回归时，指出具体风险及局部检查和合回后列车为何都兜不住。路径命中不算依据，不列测试清单或免测理由。",
		...(topics === "all"
			? [
					"PERF 已知损害，WATCH 待真实负载验证的趋势（给出信号与变更回溯线索）。可联想 CPU/内存、磁盘与 I/O、阻塞延迟、增长扇出、并发生命周期、Token、无效轮询、大输出、重复手填或漏用工具。",
					"VALUE 对照用户收益及正确性、可维护性、可靠性和恢复性，判断整体或局部的状态、接口、维护和运行成本。可建议简化或不采用，说明保留的收益与代价。",
				]
			: []),
		"纯文本，不用 Markdown 或开场白。无需逐项作答、评分或凑数。无新增只回 NONE；否则每行一个上述英文标签、空格、位置和一句依据，中文回答。",
	].join("\n");
}

function parseSupplement(text, topics) {
	const body = text
		.trim()
		.replace(/^```[^\n]*\n([\s\S]*)\n```$/, "$1")
		.trim();
	if (/^NONE[。.]?$/.test(body)) return { status: "none" };
	if (!body) return { status: "unparsed", preview: text.trim().slice(0, 240), reason: "空回复，需核对原文 reply.md" };
	const items = [];
	for (const line of body.split(/\r?\n/)) {
		if (!line.trim()) continue;
		const plain = line
			.trim()
			.replace(/^(?:[-*+] |\d+[.)] )/, "")
			.replace(/^(?:\*\*|\x60)([A-Z]+[:：]?)(?:\*\*|\x60)/, "$1");
		const match = /^(FULL|PERF|WATCH|VALUE)(?:\s*[:：]\s*|\s+)(.+)$/.exec(plain);
		if (!match || (topics === "validation" && match[1] !== "FULL")) {
			return { status: "unparsed", preview: body.slice(0, 240), reason: "需核对原文 reply.md" };
		}
		items.push({ tag: match[1], detail: match[2] });
	}
	return { status: "advice", items };
}

async function collectReply(directory, meta, prompt, topics, timeoutMs, invoke) {
	const startedAt = Date.now();
	const path = join(directory, meta.seatName);
	mkdirSync(path, { mode: 0o700 });
	let result;
	try {
		if (existsSync(join(directory, "cutoff.json"))) result = { status: "closed" };
		else {
			const { reportText, ...receipt } = await invoke(path, meta, prompt, timeoutMs);
			if (reportText) writeFileSync(join(path, "reply.md"), reportText);
			result = receipt.status === "delivered" ? { ...receipt, ...parseSupplement(reportText, topics) } : receipt;
		}
	} catch (error) {
		result = { status: "interrupted", reason: String(error) };
	}
	const finishedAt = Date.now();
	const record = { ...result, startedAt, finishedAt, durationMs: finishedAt - startedAt };
	writeFileSync(join(path, "result.tmp"), JSON.stringify(record, null, "\t"));
	renameSync(join(path, "result.tmp"), join(path, "result.json"));
}

export async function runSupplement(round, options, freeze, invoke) {
	const topics = options.topics ?? "all";
	const timeoutMs = Number(options["timeout-ms"] ?? 120_000);
	if (
		!["all", "validation"].includes(topics) ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 120_000
	) {
		throw new Error("请指定--topics all|validation 和 1–120000 的 --timeout-ms");
	}
	const directory = join(round, "follow-up");
	if (existsSync(join(directory, "cutoff.json"))) throw new Error("采纳窗口已关闭，不重复调用");
	if (existsSync(directory)) throw new Error("本轮已有追加记录，不重复调用");
	const review = JSON.parse(readFileSync(join(round, "material", "review-snapshot.json"), "utf8"));
	if (review.label !== "review" || !review.snapshotCommit || !review.fromCommit) {
		throw new Error("只能对普通首审快照追加");
	}
	const seats = freeze(review);
	if (!seats.length) throw new Error("没有首审席位");
	// 全轮一次性占位。并发调用只有一个能创建目录；崩溃后也不自动重问已续接的原会话。
	try {
		mkdirSync(directory, { mode: 0o700 });
	} catch (error) {
		if (error.code === "EEXIST") throw new Error("已有追加或截止记录，不重复调用");
		throw error;
	}
	const manifest = {
		topics,
		timeoutMs,
		fromCommit: review.fromCommit,
		snapshotCommit: review.snapshotCommit,
		frozenAt: Date.now(),
		pid: process.pid,
		seats: seats.map(({ entry }) => entry),
	};
	const prompt = supplementPrompt(topics);
	writeFileSync(join(directory, "prompt.md"), prompt);
	writeFileSync(join(directory, "manifest.tmp"), JSON.stringify(manifest, null, "\t"));
	renameSync(join(directory, "manifest.tmp"), join(directory, "manifest.json"));
	await Promise.all(
		seats
			.filter(({ meta }) => meta)
			.map(({ meta }) => collectReply(directory, meta, prompt, topics, timeoutMs, invoke)),
	);
	// 后台静默完成，主 Agent 仅在现有决策点主动读取结果。
	return 0;
}

function supplementCutoff(directory, seats, close) {
	// 只收录裁量时已经原子发布的结果。即便同一毫秒到达，也不会倒灌到已关闭的建议中。
	const cutoffPath = join(directory, "cutoff.json");
	if (close && !existsSync(cutoffPath)) {
		const absent = mkdirSync(directory, { recursive: true, mode: 0o700 }) !== undefined;
		const visible = seats.filter((seat) => seat.finishedAt).map((seat) => seat.seatName);
		const tmp = join(directory, `cutoff-${randomUUID()}.tmp`);
		writeFileSync(tmp, JSON.stringify({ closedAt: Date.now(), visible, absent }));
		try {
			linkSync(tmp, cutoffPath);
		} catch (error) {
			if (error.code !== "EEXIST") throw error;
		} finally {
			rmSync(tmp);
		}
	}
	return existsSync(cutoffPath) ? JSON.parse(readFileSync(cutoffPath, "utf8")) : null;
}

export function runSupplementSummary(round, options, isProcessAlive) {
	const directory = join(round, "follow-up");
	const manifestPath = join(directory, "manifest.json");
	if (!existsSync(manifestPath)) {
		const cutoff = supplementCutoff(directory, [], options.close);
		const status = cutoff?.absent || !existsSync(directory) ? "absent" : "not_frozen";
		process.stdout.write(
			options.json
				? JSON.stringify({ status, closedAt: cutoff?.closedAt ?? null, seats: [] }) + "\n"
				: `追加判断：${status}\n`,
		);
		return 0;
	}
	const {
		topics,
		snapshotCommit,
		fromCommit,
		frozenAt,
		pid,
		seats: entries,
	} = JSON.parse(readFileSync(manifestPath, "utf8"));
	const seats = entries.map((entry) => {
		if (entry.status) return entry;
		const path = join(directory, entry.seatName, "result.json");
		if (existsSync(path)) return { ...entry, ...JSON.parse(readFileSync(path, "utf8")) };
		return { ...entry, status: isProcessAlive(pid) ? "running" : "interrupted" };
	});
	const cutoff = supplementCutoff(directory, seats, options.close);
	for (const seat of seats) {
		seat.late = Boolean(cutoff && seat.status !== "closed" && seat.finishedAt && !cutoff.visible.includes(seat.seatName));
	}
	const fixPath = join(round, "material", "fix-snapshot.json");
	const fix = existsSync(fixPath) ? JSON.parse(readFileSync(fixPath, "utf8")) : null;
	const fixStatus = !fix
		? "unknown"
		: fix.fromCommit !== snapshotCommit
			? "unrelated"
			: fix.changedPaths?.length === 0
				? "unchanged"
				: "changed";
	const advice = seats.filter((seat) => !seat.late && seat.status === "advice");
	const sessions = advice.length;
	const families = new Set(advice.map((seat) => seat.family).filter(Boolean)).size;
	const result = {
		topics,
		fromCommit,
		snapshotCommit,
		frozenAt,
		closedAt: cutoff?.closedAt ?? null,
		fixCommit: fix?.snapshotCommit ?? null,
		fixStatus,
		adviceSessions: sessions,
		adviceFamilies: families,
		seats,
	};
	if (options.json) process.stdout.write(JSON.stringify(result, null, "\t") + "\n");
	else {
		const lines = [
			`补充判断（${topics}）原快照 ${snapshotCommit}；修复差量 ${fixStatus}。${sessions} 会话、${families} 个已知家族有及时增量，须逐项核实当前适用性。`,
		];
		for (const seat of seats) {
			lines.push(
				`- ${seat.seatName} ${seat.family ?? "?"} · ${seat.status}${seat.late ? "（迟到，仅归档）" : ""} ${seat.durationMs ?? "?"}ms · Token 入/缓存/出 ${seat.usage?.inputTokens ?? "?"}/${seat.usage?.cachedInputTokens ?? "?"}/${seat.usage?.outputTokens ?? "?"}`,
			);
			if (seat.reason) lines.push("  " + seat.reason.slice(0, 240));
			if (seat.archiveWarning) lines.push("  归档警告 " + seat.archiveWarning);
			if (seat.preview) lines.push("  " + seat.preview);
			if (seat.costUsd != null) lines.push("  增量估价 $" + seat.costUsd.toFixed(4));
			for (const item of seat.items ?? []) lines.push(`  ${item.tag} ${item.detail}`);
		}
		process.stdout.write(lines.join("\n") + "\n");
	}
	return 0;
}
