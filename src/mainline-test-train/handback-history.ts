import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type HandbackPlan, type Observations, observationsSchema } from "./handback-assessment";
import { evidenceDigest, isHandbackInterruption } from "./handback-evidence";

// 与 validationRecords、列车绿证、部署收据各自隔离。参数、复验时间、列车建议和运行编号均不构成新候选。
export function handbackSubject(plan: HandbackPlan) {
	return evidenceDigest([
		plan.binding.baseRef,
		plan.binding.fixedBaseCommitSha,
		plan.binding.candidateTreeOid,
		plan.manifest,
		plan.rootEnvironment,
		plan.webEnvironment,
		plan.platformKey,
	]);
}

function writeOnce(file: string, value: unknown) {
	writeFileSync(file, JSON.stringify(value), { flag: "wx", mode: 0o600 });
}

export function requireNewHandback(dir: string, subject: string) {
	if (existsSync(join(dir, `${subject}.revoked`))) throw new Error("决定已撤销");
	const index = join(dir, `${subject}.first`);
	if (existsSync(index))
		throw new Error(`同一候选已有记录，请复核原始摘要 ${JSON.parse(readFileSync(index, "utf8"))}`);
}

// 信号或基础设施中断前已有真实非零时，保留首次失败索引，禁止重采覆盖。
export function isInterruptedCollectionOnly(evidence: Observations) {
	return (
		(evidence.exitCode === 2 || evidence.exitCode >= 126) &&
		!evidence.segments.some((s) => s.exitCode !== 0 && !isHandbackInterruption(s))
	);
}

export function saveObservations(
	dir: string,
	source: "candidate" | "train",
	flags: string[],
	plan: HandbackPlan,
	evidence: Observations,
) {
	const subject = handbackSubject(plan);
	const record = { source, flags, plan, evidence, subject };
	const digest = evidenceDigest(record);
	writeOnce(join(dir, `${digest}.json`), record);
	if (!isInterruptedCollectionOnly(evidence)) writeOnce(join(dir, `${subject}.first`), digest);
	return digest;
}

export function readObservations(dir: string, digest: string) {
	if (!/^[a-f0-9]{64}$/u.test(digest)) throw new Error("请提供原始证据摘要");
	const raw: unknown = JSON.parse(readFileSync(join(dir, `${digest}.json`), "utf8"));
	if (evidenceDigest(raw) !== digest) throw new Error("交回证据摘要不符");
	const record = z
		.object({
			source: z.enum(["train", "candidate"]),
			flags: z.array(z.string()),
			evidence: observationsSchema,
			subject: z.string().regex(/^[a-f0-9]{64}$/u),
		})
		.parse(raw);
	if (isInterruptedCollectionOnly(record.evidence)) throw new Error("纯中断摘要仅供追溯，请恢复环境后重新 collect");
	if (record.evidence.segments.some((s) => s.name === "collection_invalidated"))
		throw new Error("采证结束时未能核实候选，保留原始失败，禁止补证与条件交回");
	if (JSON.parse(readFileSync(join(dir, `${record.subject}.first`), "utf8")) !== digest)
		throw new Error("未能核对原始交回回执");
	if (existsSync(join(dir, `${record.subject}.revoked`))) throw new Error("决定已撤销");
	const originalExitCode = record.evidence.exitCode;
	const extraPath = join(dir, `${digest}.supplement`);
	if (existsSync(extraPath)) {
		const extra = JSON.parse(readFileSync(extraPath, "utf8"));
		if (extra.parent !== digest || extra.digest !== evidenceDigest(extra.delta)) throw new Error("补证摘要不符");
		const delta = supplementSchema.parse(extra.delta);
		record.evidence = mergeSupplement(record.evidence, delta);
	}
	return { ...record, originalExitCode };
}

const supplementSchema = observationsSchema.pick({ segments: true, probes: true, advice: true });
export type Supplement = z.infer<typeof supplementSchema>;

// 保留所有已作出质量判断的分段。仅从下一次判定中排除明确中断的观察，原件仍按摘要可查。
export function mergeSupplement(first: Observations, delta: Supplement): Observations {
	if (first.advice && delta.advice) throw new Error("已有有效 AI 意见");
	const probes = structuredClone(first.probes);
	for (const item of delta.probes) {
		let prior = probes.find((p) => p.file === item.file);
		if (!prior) {
			prior = { file: item.file, candidate: [], baseline: [] };
			probes.push(prior);
		}
		for (const side of ["candidate", "baseline"] as const) {
			const kept = prior[side].filter((s) => !isHandbackInterruption(s));
			if (kept.length + item[side].length > 2) throw new Error("复验预算已用尽");
			prior[side] = [...kept, ...item[side]];
		}
	}
	const firstQualityFailure = first.segments.find((s) => s.exitCode !== 0 && !isHandbackInterruption(s));
	return {
		...first,
		// 补证后的派生结论使用最早的真实失败，首次进程的中断码仍在原件与 originalExitCode。
		exitCode: firstQualityFailure?.exitCode ?? first.exitCode,
		segments: [...first.segments.filter((s) => !isHandbackInterruption(s)), ...delta.segments],
		probes,
		advice: first.advice ?? delta.advice,
	};
}

export function saveSupplement(dir: string, parent: string, delta: Supplement) {
	const old = readObservations(dir, parent);
	const merged = mergeSupplement(old.evidence, delta);
	writeOnce(join(dir, `${parent}.supplement`), { parent, delta, digest: evidenceDigest(delta) });
	return merged;
}

export function revokeHandback(dir: string, digest: string) {
	const { subject } = readObservations(dir, digest);
	writeOnce(join(dir, `${subject}.revoked`), { revokedAtMs: Date.now(), digest });
}
