import type { EvidenceResult, TaskEvidenceSearch } from "../core/task-evidence-search-contract";
import { appendDiagnosticEventToRotatingJsonlJournal } from "../diagnostics/rotating-jsonl-diagnostic-event-journal";

/** 只在发起端统计一次。来源是诊断线索，不参与授权；禁止记录查询、命中内容、设备、项目、身份或异常正文。 */
export async function measureEvidenceSearch(
	source: "web" | "agent" | "cli" | "unknown",
	input: TaskEvidenceSearch,
	search: (input: TaskEvidenceSearch, signal?: AbortSignal) => Promise<EvidenceResult>,
	signal?: AbortSignal,
): Promise<EvidenceResult> {
	const started = performance.now();
	let result: EvidenceResult | undefined;
	try {
		result = await search(input, signal);
		return result;
	} finally {
		appendDiagnosticEventToRotatingJsonlJournal("task-evidence-search-usage", {
			source,
			verificationRun: input.verificationRun === true,
			scope: input.allProjects ? "all_projects" : input.workspaceIds ? "selected_projects" : "same_repository",
			includeToolOutput: input.includeToolOutput,
			taskFilterMode: input.taskFilter?.mode ?? "none",
			durationMs: Math.round(performance.now() - started),
			outcome: signal?.aborted ? "cancelled" : (result?.coverageStatus ?? "failed"),
			projectsSearched: result?.coverage.filter((c) => c.searched).length,
			projectsUnavailable: result?.coverage.filter((c) => !c.searched).length,
			sessions: result?.coverage.reduce((sum, c) => sum + c.sessions, 0),
			indexed: result?.coverage.reduce((sum, c) => sum + c.indexed, 0),
			reusedSessions: result?.coverage.some((c) => c.searched && c.sessions > 0 && c.reusedSessions === undefined)
				? null
				: result?.coverage.reduce((sum, c) => sum + (c.reusedSessions ?? 0), 0),
			pendingSessions: result?.coverage.some((c) => c.searched && c.sessions > 0 && c.pendingSessions === undefined)
				? null
				: result?.coverage.reduce((sum, c) => sum + (c.pendingSessions ?? 0), 0),
			hits: result?.hits.length,
			exactHits: result?.hits.filter((hit) => hit.exact).length,
			excerptCharacters: result?.hits.reduce((total, hit) => total + hit.excerpt.length, 0),
		});
	}
}
