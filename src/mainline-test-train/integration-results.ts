import { readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { z } from "zod";

const count = z.number().int().nonnegative();
const counts = z.object({
	files: count,
	executed: count,
	passed: count,
	failed: count,
	skipped: count,
	allSkippedFiles: count,
	partiallySkippedFiles: count,
	failingTestFiles: z.array(z.string()),
	failures: z.array(z.object({ file: z.string(), name: z.string(), message: z.string() })),
	skips: z.array(z.object({ file: z.string(), name: z.string(), reason: z.enum(["skipped", "todo", "filtered"]) })),
	durationMs: count,
});

export type IntegrationCounts = z.infer<typeof counts>;

// 独立于 v1 的严格 run、watermark 和 telemetry 格式，旧控制器无需理解此文件。
export const integrationResultsSchema = z.object({
	version: z.literal(1),
	runId: z.string(),
	targetCommitSha: z.string(),
	packagedStartedAtIso: z.string().nullable(),
	previousPackagedSuccessAtIso: z.string().nullable(),
	source: counts.nullable(),
	sourceRunId: z.string().nullable(),
	browserReused: z.boolean().nullable(),
	packaged: counts
		.extend({
			expected: count,
			missing: z.array(z.string()),
			problems: z.array(z.string()),
		})
		.nullable(),
});
export type IntegrationResults = z.infer<typeof integrationResultsSchema>;
export type PackagedResults = NonNullable<IntegrationResults["packaged"]>;

/** CLI 只列统计和异常。完整跳过清单保存在按 runId 定位的独立记录里。 */
export function integrationSummary(results: IntegrationResults | null | undefined) {
	if (!results) return null;
	const compact = (value: IntegrationCounts | null) => {
		if (!value) return null;
		const { skips, ...counts } = value;
		return { ...counts, filtered: skips.filter((s) => s.reason === "filtered").length };
	};
	return {
		...results,
		source: compact(results.source),
		packaged: compact(results.packaged),
		msSincePreviousSuccess:
			results.packagedStartedAtIso && results.previousPackagedSuccessAtIso
				? Date.parse(results.packagedStartedAtIso) - Date.parse(results.previousPackagedSuccessAtIso)
				: null,
	};
}

export function integrationResultsPath(repoStateDir: string, runId: string) {
	if (!/^[a-zA-Z0-9_-]+$/u.test(runId)) throw new Error("非法列车编号");
	return join(repoStateDir, "integration-results", `${runId}.json`);
}

export async function readIntegrationResults(repoStateDir: string, runId: string) {
	try {
		const parsed = integrationResultsSchema.parse(
			JSON.parse(await readFile(integrationResultsPath(repoStateDir, runId), "utf8")),
		);
		return parsed.runId === runId ? parsed : null;
	} catch {
		return null;
	}
}

export function emptyIntegrationCounts(): IntegrationCounts {
	return {
		files: 0,
		executed: 0,
		passed: 0,
		failed: 0,
		skipped: 0,
		allSkippedFiles: 0,
		partiallySkippedFiles: 0,
		failingTestFiles: [],
		failures: [],
		skips: [],
		durationMs: 0,
	};
}

const fileResults = z
	.array(
		z.object({
			name: z.string().min(1),
			status: z.enum(["passed", "failed", "pending", "skipped"]),
			assertionResults: z.array(
				z.object({
					fullName: z.string().min(1),
					failureMessages: z.array(z.string()).optional(),
					status: z.enum(["passed", "failed", "skipped", "pending", "todo"]),
				}),
			),
		}),
	)
	.min(1);

export const packagedReport = z.object({
	success: z.boolean(),
	numFailedTestSuites: count,
	numTotalTests: count.positive(),
	numPassedTests: count,
	numFailedTests: count,
	numPendingTests: count,
	numTodoTests: count,
	testResults: fileResults,
});

/** 按文件内的断言计数。Vitest 的 suite 数量还包含 describe，不能拿来统计文件。 */
export function countIntegrationFiles(
	stats: IntegrationCounts,
	results: z.infer<typeof fileResults>,
	worktree: string,
	filteredName?: string,
) {
	for (const result of results) {
		const file = relative(worktree, resolve(worktree, result.name)).replaceAll("\\", "/");
		stats.files++;
		const before = stats.skipped;
		let failed = result.status === "failed";
		for (const assertion of result.assertionResults) {
			if (assertion.status === "passed" || assertion.status === "failed") {
				stats.executed++;
				stats[assertion.status]++;
				if (assertion.status === "failed") {
					stats.failures.push({
						file,
						name: assertion.fullName,
						message: assertion.failureMessages?.[0]?.slice(0, 800) ?? "",
					});
				}
				failed ||= assertion.status === "failed";
			} else {
				stats.skipped++;
				stats.skips.push({
					file,
					name: assertion.fullName,
					reason:
						assertion.fullName === filteredName ? "filtered" : assertion.status === "todo" ? "todo" : "skipped",
				});
			}
		}
		if (failed) stats.failingTestFiles.push(file);
		if (stats.skipped > before) {
			if (stats.skipped - before === result.assertionResults.length) stats.allSkippedFiles++;
			else stats.partiallySkippedFiles++;
		}
	}
}

export function countSourceIntegrationSegment(
	stats: IntegrationCounts,
	results: unknown,
	worktree: string,
	durationMs: number,
) {
	const parsed = fileResults.safeParse(results);
	if (!parsed.success) return false;
	countIntegrationFiles(stats, parsed.data, worktree);
	stats.durationMs += durationMs;
	return true;
}
