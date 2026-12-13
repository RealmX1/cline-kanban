import type { Command } from "commander";
import type {
	ClaudeAccountUsageAnomalyRecord,
	ClaudeAccountUsageMonitorSettingsPatch,
	ClaudeAccountUsageSampleRecord,
	RuntimeClaudeAccountUsageMonitorSnapshot,
} from "../core/claude-account-usage-monitor-contract";
import { createRuntimeTrpcClient, printJson } from "./task";

function writeLine(text: string): void {
	process.stdout.write(`${text}\n`);
}

function formatEpochMs(epochMs: number | null): string {
	if (epochMs === null) {
		return "-";
	}
	return new Date(epochMs).toLocaleString();
}

function formatPercent(value: number | null | undefined, isPrecise?: boolean): string {
	if (value === null || value === undefined) {
		return "-";
	}
	return isPrecise ? `${value.toFixed(1)}%` : `${Math.round(value)}%`;
}

function formatSnapshotText(snapshot: RuntimeClaudeAccountUsageMonitorSnapshot): string {
	const lines: string[] = [];
	lines.push(`Status: ${snapshot.status} (enabled=${snapshot.settings.enabled ? "true" : "false"})`);
	lines.push(
		`Settings: interval=${snapshot.settings.pollIntervalMinutes}m, grace=${snapshot.settings.localActivityGraceWindowMinutes}m, threshold=${snapshot.settings.minimumAlertDeltaPercent}%`,
	);
	if (snapshot.latestReading) {
		const r = snapshot.latestReading;
		const accountText =
			[r.emailAddress, r.planTier, r.organizationName].filter(Boolean).join(" · ") || r.accountUuid || "unknown";
		lines.push(`Account: ${accountText}`);
		lines.push(
			`Usage: 5h=${formatPercent(r.fiveHour?.utilizationPercent, r.fiveHour?.isPrecise)} (resets ${r.fiveHour?.resetsAtIso ?? "-"}) | 7d=${formatPercent(r.sevenDay?.utilizationPercent, r.sevenDay?.isPrecise)} (resets ${r.sevenDay?.resetsAtIso ?? "-"})`,
		);
		if (r.scopedWeeklyLimits.length > 0) {
			lines.push(
				`Scoped 7d: ${r.scopedWeeklyLimits
					.map((item) => `${item.scopeLabel}=${formatPercent(item.utilizationPercent, item.isPrecise)}`)
					.join(", ")}`,
			);
		}
		if (r.extraUsageSpend?.enabled) {
			const exp = r.extraUsageSpend.exponent ?? 2;
			const major = (r.extraUsageSpend.usedAmountMinor / 10 ** exp).toFixed(exp);
			lines.push(`Extra Usage: ${r.extraUsageSpend.currency ?? "USD"} ${major}`);
		}
		lines.push(`Reading Source: ${r.source} (fetched ${formatEpochMs(r.fetchedAtEpochMs)})`);
	} else {
		lines.push("Usage: no reading collected yet");
	}
	lines.push(
		`Last Poll: ${formatEpochMs(snapshot.lastSuccessfulPollAtEpochMs)} | Next Poll: ${formatEpochMs(snapshot.nextScheduledPollAtEpochMs)} | Probe PID: ${snapshot.probePid ?? "-"}`,
	);
	if (snapshot.backoffUntilEpochMs !== null) {
		lines.push(`Backoff Until: ${formatEpochMs(snapshot.backoffUntilEpochMs)}`);
	}
	if (snapshot.lastErrorMessage) {
		lines.push(`Last Error: ${snapshot.lastErrorMessage}`);
	}
	lines.push(`Open Anomalies: ${snapshot.openAnomalyCount}`);
	if (snapshot.latestOpenAnomaly) {
		lines.push(
			`Latest Open Anomaly: [${snapshot.latestOpenAnomaly.anomalyId}] ${formatEpochMs(snapshot.latestOpenAnomaly.detectedAtEpochMs)} — ${snapshot.latestOpenAnomaly.summaryText}`,
		);
	}
	return lines.join("\n");
}

function formatAnomalyText(anomaly: ClaudeAccountUsageAnomalyRecord): string {
	const lines = [
		`[${anomaly.anomalyId}] (${anomaly.status}) ${formatEpochMs(anomaly.detectedAtEpochMs)}`,
		`  Summary: ${anomaly.summaryText}`,
		`  Local Activity: hasActivity=${anomaly.localActivityEvidence.hasLocalClaudeActivity}, kanbanSessions=${anomaly.localActivityEvidence.kanbanActiveClaudeSessions.length}, transcripts=${anomaly.localActivityEvidence.localTranscriptUsageFiles.length}, activeProcs=${anomaly.localActivityEvidence.nonProbeActiveClaudeProcessCount}, idleProcs=${anomaly.localActivityEvidence.nonProbeIdleClaudeProcessCount}`,
	];
	if (anomaly.breakdownDeltas.length > 0) {
		lines.push(
			`  7d Breakdown Delta: ${anomaly.breakdownDeltas
				.map((d) => `${d.displayName} ${d.deltaPercentOfLimit >= 0 ? "+" : ""}${d.deltaPercentOfLimit.toFixed(1)}%`)
				.join(", ")}`,
		);
	}
	if (anomaly.note) {
		lines.push(`  Note: ${anomaly.note}`);
	}
	return lines.join("\n");
}

function formatSampleText(sample: ClaudeAccountUsageSampleRecord): string {
	const r = sample.reading;
	const fiveHour = formatPercent(r.fiveHour?.utilizationPercent, r.fiveHour?.isPrecise);
	const sevenDay = formatPercent(r.sevenDay?.utilizationPercent, r.sevenDay?.isPrecise);
	const anomalyTag = sample.anomalyId ? ` [ANOMALY ${sample.anomalyId}]` : "";
	return `${formatEpochMs(sample.sampledAtEpochMs)} | ${sample.classification} | 5h=${fiveHour} 7d=${sevenDay} | src=${r.source}${anomalyTag}`;
}

function parsePositiveIntegerFlag(raw: string, flagName: string): number {
	const parsed = Number(raw);
	if (!Number.isInteger(parsed) || parsed <= 0) {
		throw new Error(`${flagName} must be a positive integer, got "${raw}".`);
	}
	return parsed;
}

function parsePositiveNumberFlag(raw: string, flagName: string): number {
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		throw new Error(`${flagName} must be a positive number, got "${raw}".`);
	}
	return parsed;
}

export function registerClaudeUsageMonitorCommand(program: Command): void {
	const command = program
		.command("claude-usage-monitor")
		.description("Inspect and control the local Claude Code account unexpected-usage monitor");

	command
		.command("status")
		.description("Show current Claude account usage monitor status, latest reading, and open anomaly summary")
		.option("--json", "Output JSON")
		.action(async (options: { json?: boolean }) => {
			const client = createRuntimeTrpcClient(null);
			const snapshot = await client.claudeAccountUsageMonitor.getSnapshot.query();
			if (options.json) {
				printJson({ ok: true, snapshot });
				return;
			}
			writeLine(formatSnapshotText(snapshot));
		});

	command
		.command("poll")
		.description("Trigger an immediate Claude account usage check")
		.option("--force", "Bypass manual 30s cooldown and 429 backoff to force a fresh /usage probe")
		.option("--json", "Output JSON")
		.action(async (options: { force?: boolean; json?: boolean }) => {
			// 冷启动 + 刷新 + 软恢复最坏可达 ~49s，显式放大本次 tRPC 请求超时。
			const client = createRuntimeTrpcClient(null, { requestTimeoutMs: 60_000 });
			const result = await client.claudeAccountUsageMonitor.pollNow.mutate({ force: options.force === true });
			if (options.json) {
				printJson({ ok: result.outcome !== "failed", ...result });
				if (result.outcome === "failed") {
					process.exitCode = 1;
				}
				return;
			}
			writeLine(`Outcome: ${result.outcome}`);
			if (result.cooldownRemainingMs !== null) {
				writeLine(`Cooldown Remaining: ${Math.ceil(result.cooldownRemainingMs / 1_000)}s`);
			}
			if (result.sample) {
				writeLine(`Sample: ${formatSampleText(result.sample)}`);
			}
			if (result.anomaly) {
				writeLine(`ALERT: ${formatAnomalyText(result.anomaly)}`);
			}
			writeLine(formatSnapshotText(result.snapshot));
			if (result.outcome === "failed") {
				process.exitCode = 1;
			}
		});

	command
		.command("alerts")
		.description("List detected unexpected Claude account usage increase alerts")
		.option("--status <status>", "Filter by status: open | all", "open")
		.option("--limit <n>", "Maximum number of alerts to return", "50")
		.option("--json", "Output JSON")
		.action(async (options: { status: string; limit: string; json?: boolean }) => {
			if (options.status !== "open" && options.status !== "all") {
				throw new Error(`--status must be "open" or "all", got "${options.status}".`);
			}
			const limit = Math.min(200, parsePositiveIntegerFlag(options.limit, "--limit"));
			const client = createRuntimeTrpcClient(null);
			const history = await client.claudeAccountUsageMonitor.listHistory.query({
				sampleLimit: 1,
				anomalyLimit: limit,
				anomalyStatus: options.status,
			});
			if (options.json) {
				printJson({ ok: true, anomalies: history.anomalies });
				return;
			}
			if (history.anomalies.length === 0) {
				writeLine(`No ${options.status === "open" ? "open " : ""}anomalies recorded.`);
				return;
			}
			for (const anomaly of history.anomalies) {
				writeLine(formatAnomalyText(anomaly));
			}
		});

	command
		.command("ack [anomalyId]")
		.description("Acknowledge or dismiss one anomaly or all open anomalies")
		.option("--all", "Acknowledge or dismiss all currently open anomalies")
		.option("--dismiss", "Mark as dismissed instead of acknowledged")
		.option("--note <text>", "Optional operator note")
		.option("--json", "Output JSON")
		.action(
			async (
				anomalyId: string | undefined,
				options: { all?: boolean; dismiss?: boolean; note?: string; json?: boolean },
			) => {
				const status = options.dismiss ? "dismissed" : "acknowledged";
				const client = createRuntimeTrpcClient(null);
				if (options.all) {
					const result = await client.claudeAccountUsageMonitor.acknowledgeAllAnomalies.mutate({
						status,
						note: options.note,
					});
					if (options.json) {
						printJson({ ok: true, ...result });
						return;
					}
					writeLine(`Updated ${result.updatedCount} open anomaly record(s) to "${status}".`);
					return;
				}
				if (!anomalyId?.trim()) {
					throw new Error("Provide an <anomalyId> or pass --all.");
				}
				const result = await client.claudeAccountUsageMonitor.acknowledgeAnomaly.mutate({
					anomalyId: anomalyId.trim(),
					status,
					note: options.note,
				});
				if (options.json) {
					printJson({ ok: result.updated, ...result });
					if (!result.updated) {
						process.exitCode = 1;
					}
					return;
				}
				if (!result.updated) {
					throw new Error(`Anomaly "${anomalyId}" not found.`);
				}
				writeLine(`Updated anomaly "${anomalyId}" to "${status}".`);
			},
		);

	command
		.command("history")
		.description("Show recent Claude account usage sample history")
		.option("--limit <n>", "Maximum number of samples to return", "30")
		.option("--json", "Output JSON")
		.action(async (options: { limit: string; json?: boolean }) => {
			const limit = Math.min(200, parsePositiveIntegerFlag(options.limit, "--limit"));
			const client = createRuntimeTrpcClient(null);
			const history = await client.claudeAccountUsageMonitor.listHistory.query({
				sampleLimit: limit,
				anomalyLimit: 1,
				anomalyStatus: "open",
			});
			if (options.json) {
				printJson({ ok: true, samples: history.samples });
				return;
			}
			if (history.samples.length === 0) {
				writeLine("No usage samples recorded yet.");
				return;
			}
			for (const sample of history.samples) {
				writeLine(formatSampleText(sample));
			}
		});

	command
		.command("config")
		.description("View or update Claude account usage monitor settings")
		.option("--enable", "Enable background monitoring")
		.option("--disable", "Disable background monitoring and stop probe process")
		.option("--interval-minutes <n>", "Polling interval in minutes (1-60)")
		.option("--grace-minutes <n>", "Local activity attribution grace window in minutes (1-30)")
		.option("--threshold-percent <n>", "Minimum usage delta percent to trigger alert (0.1-20)")
		.option("--json", "Output JSON")
		.action(
			async (options: {
				enable?: boolean;
				disable?: boolean;
				intervalMinutes?: string;
				graceMinutes?: string;
				thresholdPercent?: string;
				json?: boolean;
			}) => {
				if (options.enable && options.disable) {
					throw new Error("Cannot pass both --enable and --disable.");
				}
				const patch: ClaudeAccountUsageMonitorSettingsPatch = {};
				if (options.enable) {
					patch.enabled = true;
				} else if (options.disable) {
					patch.enabled = false;
				}
				if (options.intervalMinutes !== undefined) {
					patch.pollIntervalMinutes = parsePositiveIntegerFlag(options.intervalMinutes, "--interval-minutes");
				}
				if (options.graceMinutes !== undefined) {
					patch.localActivityGraceWindowMinutes = parsePositiveIntegerFlag(
						options.graceMinutes,
						"--grace-minutes",
					);
				}
				if (options.thresholdPercent !== undefined) {
					patch.minimumAlertDeltaPercent = parsePositiveNumberFlag(
						options.thresholdPercent,
						"--threshold-percent",
					);
				}

				const client = createRuntimeTrpcClient(null);
				const hasMutation = Object.keys(patch).length > 0;
				const snapshot = hasMutation
					? await client.claudeAccountUsageMonitor.updateSettings.mutate(patch)
					: await client.claudeAccountUsageMonitor.getSnapshot.query();

				if (options.json) {
					printJson({ ok: true, settings: snapshot.settings, snapshot });
					return;
				}
				writeLine(formatSnapshotText(snapshot));
			},
		);
}
