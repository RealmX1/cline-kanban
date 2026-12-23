import { existsSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { ZodError } from "zod";
import { replay } from "./analysis";
import { draft, InputError } from "./sources";

const decisions: Record<string, string> = {
	initial: "首次",
	after_failure: "前次失败后再验",
	mandated: "明确要求",
	candidate_changed: "候选变更",
	necessary: "必要重验",
	suspected_non_reuse: "疑似未复用",
	eligibility_gap: "未签发",
	reused: "已复用",
	review_only: "只复核",
	unknown: "未知",
};
const duration = (value: number | null) => (value == null ? "未知" : `${value} ms`);
export function formatSummary({ report, metrics }: ReturnType<typeof replay>) {
	const s = report.summary;
	const lines = [
		`ADE 交回验证离线回放 · ${s.selection === "census" ? "独立清单" : "选例，仅限个案"}`,
		`交回清单 ${s.listed}，归属已核实 ${s.verified}，放弃 ${s.abandoned}。另列单向吸收 ${s.absorbs}，不计入交回。`,
		`尝试 ${s.attempts}，可归属执行 ${s.executions}，已证实重验 ${s.confirmedRepeats ?? "未知"}。清单覆盖${s.complete ? "完整" : "不足以推广"}。`,
	];
	const labels: Record<string, string> = {
		passed: "通过",
		failed: "失败",
		unconfirmed: "零退出未确认",
		interrupted: "中断",
		unresolved: "退出待核实",
	};
	if (s.notStarted) lines.push(`其中 ${s.notStarted} 条有明确的未启动记录，单列在执行之外。`);
	const summaries = report.operations.flatMap((op) => (op.upstream ? [op.upstream] : []));
	if (summaries.length)
		lines.push(
			`上游汇总中 ${summaries.filter((item) => item.consistent).length}/${summaries.length} 次操作的尝试清单与原件一致。汇总不另计执行。`,
		);
	if (s.executions)
		lines.push(
			`归属执行结果 · ${Object.entries(s.exits)
				.map(([key, n]) => `${labels[key]} ${n}`)
				.join("，")}`,
		);
	for (const layer of s.layers) {
		const counts = Object.entries(layer.decisions)
			.map(([k, n]) => `${decisions[k]} ${n}`)
			.join("，");
		lines.push(
			`${layer.capability} · ${layer.verifiedOperations}/${layer.operations} 次操作归属已核实，${layer.targets} 个目标，${layer.unassigned} 条缺目标或判据 · ${counts || "无尝试"}`,
		);
	}
	lines.push(
		`命令累计已知 ${duration(s.actual.commandMs)}，缺耗时 ${s.actual.missingDuration}。疑似机会中有证据的计算时长 ${duration(s.potential.computeMs)}。实际收益待证。`,
	);
	const delays = summarizeDelays(report.operations.filter((op) => op.role === "handback"));
	lines.push(delays);
	if (s.rejected) lines.push(`有 ${s.rejected} 条清单项缺身份或格式无效，需清单提供方核实。`);
	const providers: Record<string, string> = {
		inventory: "清单提供方",
		validator: "验证器",
		receipt: "收据提供方",
		host: "宿主",
		executor: "执行器",
	};
	if (s.needs.length)
		lines.push(
			`补证项（含对照） · ${s.needs
				.slice(0, 5)
				.map((g) => `${providers[g.provider]} ${g.code} × ${g.count}`)
				.join("，")}。定位见 --json。`,
		);
	if (s.confirmedRepeats === null) lines.push("没有可解释的交回重验，本批不能判断真实重测原因。");
	if (s.decisions.eligibility_gap) lines.push("向收据提供方核对未签发条件，不能按复用遗漏计。");
	if (s.potential.candidates) lines.push("先复核同目标反例和当时可见的严格收据，再决定是否持续观察。");
	lines.push(`本次读取 ${metrics.filesRead} 个文件，${metrics.bytesRead} 字节，耗时 ${metrics.elapsedMs} ms。`);
	return lines.join("\n");
}

function summarizeDelays(operations: ReturnType<typeof replay>["report"]["operations"]) {
	const labels: Record<string, string> = {
		queue: "排队",
		compute: "计算",
		delivery: "就绪至接受",
		resume: "接受至恢复",
		blocked: "已证阻塞",
	};
	return (
		"各操作内区间并集合计 · " +
		Object.entries(labels)
			.map(([key, label]) => {
				const values = operations.map((op) => op.timing[key]);
				const known = values.flatMap((row) => (row.unionMs === null ? [] : [row.unionMs]));
				const ms = known.length ? known.reduce((a, b) => a + b, 0) : null;
				return `${label} ${duration(ms)}（缺 ${values.reduce((n, t) => n + t.missing, 0)}）`;
			})
			.join("，")
	);
}

const usage =
	"npm run --silent analyze:handback -- <本地清单.json> [--json]\nnpm run --silent analyze:handback -- --draft <来源代号> <操作状态.json>…";
function message(error: unknown) {
	if (error instanceof InputError) return `原件读取失败（${error.message}），请核对文件、权限和格式。\n`;
	if (error instanceof ZodError)
		return `输入字段无效（${error.issues
			.slice(0, 4)
			.map((issue) => issue.path.join(".") || "schema")
			.join("、")}）。\n`;
	return "无法打开输入或处理该批次，请核对本地文件。\n";
}
if (
	process.argv[1] &&
	existsSync(process.argv[1]) &&
	import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
	const args = process.argv.slice(2);
	if (args.length === 1 && args[0] === "--help") process.stdout.write(`${usage}\n`);
	else if (args[0] === "--draft" && args.length >= 3) {
		try {
			process.stdout.write(`${JSON.stringify(draft(args[1], args.slice(2)), null, 2)}\n`);
		} catch (error) {
			process.stderr.write(message(error));
			process.exitCode = 1;
		}
	} else if (!args[0] || args[0].startsWith("-") || args.length > 2 || (args.length === 2 && args[1] !== "--json")) {
		process.stderr.write(`${usage}\n`);
		process.exitCode = 2;
	} else {
		try {
			const result = replay(args[0]);
			process.stdout.write(`${args[1] ? JSON.stringify(result) : formatSummary(result)}\n`);
		} catch (error) {
			process.stderr.write(message(error));
			process.exitCode = 1;
		}
	}
}
