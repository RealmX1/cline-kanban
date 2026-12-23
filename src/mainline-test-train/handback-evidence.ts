import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { DIST_TRIGGERED_RUNTIME_TEST } from "../../test/runtime-integration-serial-files";
import { isReviewedPresentationAssertion } from "./train-conditional-scope";

export function evidenceDigest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
export const fileEvidenceSchema = z.strictObject({
	file: z.string().min(1),
	total: z.number().int().nonnegative(),
	passed: z.number().int().nonnegative(),
	skipped: z.number().int().nonnegative().optional(),
	declaredSkipped: z.number().int().nonnegative().optional(),
	failures: z.array(
		z.strictObject({
			test: digest,
			line: z.number().int().positive(),
			column: z.number().int().positive(),
			error: digest,
			source: digest,
		}),
	),
});
export type FileEvidence = z.infer<typeof fileEvidenceSchema>;
export const segmentSchema = z.strictObject({
	name: z.string().min(1),
	exitCode: z.number().int(),
	signal: z.string().nullable(),
	files: z.array(fileEvidenceSchema).nullable(),
	packagedCliSha256: digest.optional(),
});
export type HandbackSegment = z.infer<typeof segmentSchema>;

export function isPassedPackagedSegment(segment: HandbackSegment) {
	const test = segment.files?.[0];
	return (
		segment.name === "packaged" &&
		segment.exitCode === 0 &&
		segment.signal === null &&
		segment.files?.length === 1 &&
		test?.file === DIST_TRIGGERED_RUNTIME_TEST &&
		test.passed > 0 &&
		test.total === test.passed &&
		!test.skipped &&
		!test.failures.length
	);
}

export function isHandbackInterruption(segment: HandbackSegment) {
	// tsc --noEmit 的类型诊断退出 2。与资源闸门保持一致，不能当作宿主中断。
	return (
		!!segment.signal ||
		segment.exitCode >= 126 ||
		(segment.exitCode === 2 && !["typecheck", "web:typecheck", "lint", "test:policy"].includes(segment.name))
	);
}

export interface HandbackCoverage {
	// 仅用于同一冻结计划下，保留原有实绩后补齐中断分段。
	completed?: ReadonlySet<string>;
	completedStatic?: ReadonlySet<string>;
	rootFiles: string[];
	webFiles: string[];
	segments: HandbackSegment[];
}

export function exactFiles(actual: string[], expected: string[]) {
	const pending = new Set(expected);
	return (
		pending.size === expected.length && actual.length === expected.length && actual.every((f) => pending.delete(f))
	);
}

export function failureSignatures(file: FileEvidence) {
	// 与 reporter 经 schema 读取后的字段顺序一致，跨语言回读、补证不改变跟踪标记。
	return file.failures
		.map(({ test, line, column, error, source }) =>
			evidenceDigest([file.file, "assertion", { test, line, column, error, source }]),
		)
		.sort();
}

export function reviewedFailure(file: FileEvidence) {
	return (
		file.failures.length > 0 &&
		file.passed + file.failures.length === file.total &&
		file.failures.every((f) => isReviewedPresentationAssertion(file.file, f.source, f.line))
	);
}

// 每个批次使用独占输出。退出状态和 reporter 交叉核对，拒绝空跑、丢文件和矛盾回执。
export async function captureHandbackSegment<T extends { exitCode: number; signal: NodeJS.Signals | null }>(
	root: string,
	name: string,
	expected: string[],
	run: (arg: string, env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<{ result: T; segment: HandbackSegment }> {
	const dir = mkdtempSync(join(tmpdir(), "kanban-handback-"));
	const output = join(dir, "segment.json");
	try {
		const reporter = fileURLToPath(new URL("../../test/output-mode/handback-evidence-reporter.ts", import.meta.url));
		const result = await run(`--reporter=${reporter}`, {
			KANBAN_HANDBACK_REPORT: output,
			KANBAN_HANDBACK_ROOT: root,
		});
		const segment: HandbackSegment = { name, exitCode: result.exitCode, signal: result.signal, files: null };
		try {
			const { complete, files } = z
				.strictObject({ complete: z.boolean(), files: z.array(fileEvidenceSchema).min(1) })
				.parse(JSON.parse(readFileSync(output, "utf8")));
			if (
				complete &&
				!result.signal &&
				exactFiles(
					files.map((f) => f.file),
					expected,
				) &&
				result.exitCode === Number(files.some((f) => f.failures.length))
			)
				segment.files = files;
		} catch {
			// 原始命令可能因信号或基础设施故障未产出报告，保留其真实退出码。
		}
		return { result, segment };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

export function canContinueAfterFailure(segment: HandbackSegment) {
	const failures = segment.files?.filter((f) => f.failures.length);
	return !segment.signal && segment.exitCode === 1 && !!failures?.length && failures.every(reviewedFailure);
}
