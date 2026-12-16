import { randomUUID } from "node:crypto";
import { chmodSync, linkSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import {
	type ClaudeAccountUsageAnomalyRecord,
	type ClaudeAccountUsageMonitorSettings,
	type ClaudeAccountUsageMonitorSettingsPatch,
	type ClaudeAccountUsageSampleRecord,
	claudeAccountUsageAnomalyRecordSchema,
	claudeAccountUsageMonitorSettingsSchema,
	claudeAccountUsageSampleRecordSchema,
	DEFAULT_CLAUDE_ACCOUNT_USAGE_MONITOR_SETTINGS,
} from "../core/claude-account-usage-monitor-contract";
import { formatUnexplainedUsageIncrease } from "./usage-delta-anomaly-evaluator";

const SETTINGS_SINGLETON_ROW_ID = 1;
const BASELINE_SINGLETON_ROW_ID = 1;
const SAMPLE_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
const MAX_RETAINED_RESOLVED_ANOMALIES = 1_000;

// 旧版每次最多生成一个 five_hour 维度。只在查询时排除纯 5h 告警，保留原始记录和用户处理状态。
const OPEN_ALERT_CONDITION = `status = 'open' AND CASE WHEN json_valid(payload_json) THEN NOT (
	json_array_length(payload_json, '$.dimensionDeltas') = 1 AND
	json_extract(payload_json, '$.dimensionDeltas[0].dimensionKey') IS 'five_hour'
) ELSE 0 END`;

function projectAnomaly(anomaly: ClaudeAccountUsageAnomalyRecord): ClaudeAccountUsageAnomalyRecord {
	if (!anomaly.dimensionDeltas.some((delta) => delta.dimensionKey === "five_hour")) {
		return anomaly;
	}
	const dimensionDeltas = anomaly.dimensionDeltas.filter((delta) => delta.dimensionKey !== "five_hour");
	if (dimensionDeltas.length === 0) return anomaly.status === "open" ? { ...anomaly, status: "historical" } : anomaly;
	return { ...anomaly, dimensionDeltas, summaryText: formatUnexplainedUsageIncrease(dimensionDeltas) };
}

export interface ClaudeAccountUsageMonitorStore {
	getSettings: () => ClaudeAccountUsageMonitorSettings;
	updateSettings: (patch: ClaudeAccountUsageMonitorSettingsPatch) => ClaudeAccountUsageMonitorSettings;
	recordSample: (sample: ClaudeAccountUsageSampleRecord, nowEpochMs?: number) => void;
	recordSampleAndAnomaly: (input: {
		sample: ClaudeAccountUsageSampleRecord;
		anomaly: ClaudeAccountUsageAnomalyRecord | null;
		updateBaselineAnchor: boolean;
		nowEpochMs?: number;
	}) => void;
	getLatestSample: () => ClaudeAccountUsageSampleRecord | null;
	getBaselineAnchorSample: () => ClaudeAccountUsageSampleRecord | null;
	clearBaseline: () => void;
	listSamples: (limit: number) => ClaudeAccountUsageSampleRecord[];
	/** 最新在前，包含边界前的最后一次采样，用于夹定窗口起点。 */
	listSamplesSinceWithPredecessor: (startEpochMs: number) => ClaudeAccountUsageSampleRecord[];
	recordAnomaly: (anomaly: ClaudeAccountUsageAnomalyRecord) => void;
	listAnomalies: (options: { status: "open" | "all"; limit: number }) => ClaudeAccountUsageAnomalyRecord[];
	countOpenAnomalies: () => number;
	getLatestOpenAnomaly: () => ClaudeAccountUsageAnomalyRecord | null;
	acknowledgeAnomaly: (input: {
		anomalyId: string;
		status: "acknowledged" | "dismissed";
		note?: string;
		acknowledgedAtEpochMs: number;
	}) => ClaudeAccountUsageAnomalyRecord | null;
	acknowledgeAllOpenAnomalies: (input: {
		status: "acknowledged" | "dismissed";
		note?: string;
		acknowledgedAtEpochMs: number;
	}) => number;
	close: () => void;
}

function initializeDatabaseSchema(database: Database.Database): void {
	database.pragma("journal_mode = WAL");
	database.pragma("busy_timeout = 5000");
	database.exec(`
		CREATE TABLE IF NOT EXISTS monitor_settings (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			settings_json TEXT NOT NULL,
			updated_at_epoch_ms INTEGER NOT NULL
		);

		CREATE TABLE IF NOT EXISTS monitor_baseline (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			sample_payload_json TEXT NOT NULL,
			updated_at_epoch_ms INTEGER NOT NULL
		);

		CREATE TABLE IF NOT EXISTS usage_samples (
			sample_id TEXT PRIMARY KEY,
			sampled_at_epoch_ms INTEGER NOT NULL,
			classification TEXT NOT NULL,
			anomaly_id TEXT,
			payload_json TEXT NOT NULL
		);

		CREATE INDEX IF NOT EXISTS idx_usage_samples_sampled_at
			ON usage_samples (sampled_at_epoch_ms DESC);

		CREATE TABLE IF NOT EXISTS usage_anomalies (
			anomaly_id TEXT PRIMARY KEY,
			detected_at_epoch_ms INTEGER NOT NULL,
			status TEXT NOT NULL,
			acknowledged_at_epoch_ms INTEGER,
			note TEXT,
			payload_json TEXT NOT NULL
		);

		CREATE INDEX IF NOT EXISTS idx_usage_anomalies_status_detected_at
			ON usage_anomalies (status, detected_at_epoch_ms DESC);
	`);
}

function parseSampleRow(payloadJson: string): ClaudeAccountUsageSampleRecord | null {
	try {
		const parsed = claudeAccountUsageSampleRecordSchema.safeParse(JSON.parse(payloadJson));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

function parseAnomalyRow(row: {
	payload_json: string;
	status: string;
	acknowledged_at_epoch_ms: number | null;
	note: string | null;
}): ClaudeAccountUsageAnomalyRecord | null {
	try {
		const raw: unknown = JSON.parse(row.payload_json);
		if (typeof raw !== "object" || raw === null) {
			return null;
		}
		const merged = {
			...(raw as Record<string, unknown>),
			status: row.status,
			acknowledgedAtEpochMs: row.acknowledged_at_epoch_ms,
			note: row.note,
		};
		const parsed = claudeAccountUsageAnomalyRecordSchema.safeParse(merged);
		return parsed.success ? projectAnomaly(parsed.data) : null;
	} catch {
		return null;
	}
}

export function createInMemoryFallbackClaudeAccountUsageMonitorStore(
	initialSettings: ClaudeAccountUsageMonitorSettings = DEFAULT_CLAUDE_ACCOUNT_USAGE_MONITOR_SETTINGS,
): ClaudeAccountUsageMonitorStore {
	let settings: ClaudeAccountUsageMonitorSettings = { ...initialSettings };
	const samples: ClaudeAccountUsageSampleRecord[] = [];
	const anomalies: ClaudeAccountUsageAnomalyRecord[] = [];
	let baselineAnchorSample: ClaudeAccountUsageSampleRecord | null = null;

	const recordSample = (sample: ClaudeAccountUsageSampleRecord, nowEpochMs: number = Date.now()): void => {
		samples.unshift(sample);
		const cutoff = Math.max(0, nowEpochMs - SAMPLE_RETENTION_MS);
		while (samples.length > 0 && (samples[samples.length - 1]?.sampledAtEpochMs ?? 0) < cutoff) {
			samples.pop();
		}
	};

	const recordAnomaly = (anomaly: ClaudeAccountUsageAnomalyRecord): void => {
		anomalies.unshift(projectAnomaly(anomaly));
		let resolvedCount = 0;
		for (let index = 0; index < anomalies.length; index += 1) {
			if (anomalies[index]?.status !== "open" && anomalies[index]?.status !== "historical") {
				resolvedCount += 1;
				if (resolvedCount > MAX_RETAINED_RESOLVED_ANOMALIES) {
					anomalies.splice(index, 1);
					index -= 1;
				}
			}
		}
	};

	return {
		getSettings: () => ({ ...settings }),
		updateSettings: (patch) => {
			settings = claudeAccountUsageMonitorSettingsSchema.parse({
				...settings,
				...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
				...(patch.pollIntervalMinutes !== undefined ? { pollIntervalMinutes: patch.pollIntervalMinutes } : {}),
				...(patch.localActivityGraceWindowMinutes !== undefined
					? { localActivityGraceWindowMinutes: patch.localActivityGraceWindowMinutes }
					: {}),
				...(patch.minimumAlertDeltaPercent !== undefined
					? { minimumAlertDeltaPercent: patch.minimumAlertDeltaPercent }
					: {}),
			});
			return { ...settings };
		},
		recordSample,
		recordSampleAndAnomaly: ({ sample, anomaly, updateBaselineAnchor, nowEpochMs }) => {
			if (anomaly) {
				recordAnomaly(anomaly);
			}
			recordSample(sample, nowEpochMs);
			if (updateBaselineAnchor || !baselineAnchorSample) {
				baselineAnchorSample = sample;
			}
		},
		getLatestSample: () => samples[0] ?? null,
		getBaselineAnchorSample: () => baselineAnchorSample,
		clearBaseline: () => {
			baselineAnchorSample = null;
		},
		listSamples: (limit) => samples.slice(0, Math.max(1, Math.min(200, Math.trunc(limit)))),
		listSamplesSinceWithPredecessor: (startEpochMs) => {
			const previous = samples.findIndex((sample) => sample.sampledAtEpochMs < startEpochMs);
			return samples.slice(0, previous < 0 ? samples.length : previous + 1);
		},
		recordAnomaly,
		listAnomalies: ({ status, limit }) => {
			const filtered = status === "open" ? anomalies.filter((item) => item.status === "open") : anomalies;
			return filtered.slice(0, Math.max(1, Math.min(200, Math.trunc(limit))));
		},
		countOpenAnomalies: () => anomalies.filter((item) => item.status === "open").length,
		getLatestOpenAnomaly: () => anomalies.find((item) => item.status === "open") ?? null,
		acknowledgeAnomaly: ({ anomalyId, status, note, acknowledgedAtEpochMs }) => {
			const index = anomalies.findIndex((item) => item.anomalyId === anomalyId);
			if (index < 0) {
				return null;
			}
			const existing = anomalies[index];
			if (!existing || existing.status === "historical") {
				return null;
			}
			const trimmedNote = note?.trim() ?? null;
			const updated: ClaudeAccountUsageAnomalyRecord = {
				...existing,
				status,
				acknowledgedAtEpochMs,
				note: trimmedNote && trimmedNote.length > 0 ? trimmedNote : existing.note,
			};
			anomalies[index] = updated;
			return updated;
		},
		acknowledgeAllOpenAnomalies: ({ status, note, acknowledgedAtEpochMs }) => {
			const trimmedNote = note?.trim() ?? null;
			let count = 0;
			for (let index = 0; index < anomalies.length; index += 1) {
				const item = anomalies[index];
				if (item && item.status === "open") {
					anomalies[index] = {
						...item,
						status,
						acknowledgedAtEpochMs,
						note: trimmedNote && trimmedNote.length > 0 ? trimmedNote : item.note,
					};
					count += 1;
				}
			}
			return count;
		},
		close: () => undefined,
	};
}

function copyPreviousDatabase(previousPath: string, temporaryPath: string): void {
	const previous = new Database(previousPath, { readonly: true, fileMustExist: true });
	try {
		previous.prepare("VACUUM INTO ?").run(temporaryPath);
	} finally {
		previous.close();
	}
}

// WSA 原有的 SQLite 可能仍有 WAL。首次启用隔离目录时取一致副本，保留旧库且不覆盖已有目标。
function seedMonitorDatabase(databasePath: string, previousPath: string, warn?: (message: string) => void): void {
	const destination = lstatSync(databasePath, { throwIfNoEntry: false });
	if (destination) {
		if (!destination.isFile()) throw new Error("监测数据库目标不是普通文件");
		return;
	}
	if (!lstatSync(previousPath, { throwIfNoEntry: false })) return;
	const temporaryPath = `${databasePath}.${randomUUID()}.tmp`;
	try {
		try {
			copyPreviousDatabase(previousPath, temporaryPath);
		} catch (error) {
			// 仅在 SQLite 明确报告损坏时启用新库。锁、权限等临时错误交给上层告警，下次启动仍可重试。
			if (
				!(
					error instanceof Database.SqliteError &&
					(error.code === "SQLITE_NOTADB" || error.code === "SQLITE_CORRUPT")
				)
			) {
				throw error;
			}
			warn?.("[claude-account-usage-monitor] 旧监测数据库损坏，已保留原文件，使用独立新库。");
			return;
		}
		chmodSync(temporaryPath, 0o600);
		try {
			linkSync(temporaryPath, databasePath);
		} catch (error) {
			// 另一启动进程可能已经原子发布了完整副本。
			if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !lstatSync(databasePath).isFile()) throw error;
		}
	} finally {
		rmSync(temporaryPath, { force: true });
	}
}

export function createClaudeAccountUsageMonitorStore(
	databasePath: string,
	previousPath?: string,
	warn?: (message: string) => void,
): ClaudeAccountUsageMonitorStore {
	mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
	if (previousPath) seedMonitorDatabase(databasePath, previousPath, warn);
	const database = new Database(databasePath);
	chmodSync(databasePath, 0o600);
	initializeDatabaseSchema(database);

	const getSettingsStmt = database.prepare<{ id: number }, { settings_json: string }>(
		"SELECT settings_json FROM monitor_settings WHERE id = @id",
	);
	const upsertSettingsStmt = database.prepare<{
		id: number;
		settingsJson: string;
		updatedAtEpochMs: number;
	}>(
		`INSERT INTO monitor_settings (id, settings_json, updated_at_epoch_ms)
		 VALUES (@id, @settingsJson, @updatedAtEpochMs)
		 ON CONFLICT(id) DO UPDATE SET
			settings_json = excluded.settings_json,
			updated_at_epoch_ms = excluded.updated_at_epoch_ms`,
	);

	const getBaselineAnchorStmt = database.prepare<{ id: number }, { sample_payload_json: string }>(
		"SELECT sample_payload_json FROM monitor_baseline WHERE id = @id",
	);
	const upsertBaselineAnchorStmt = database.prepare<{
		id: number;
		samplePayloadJson: string;
		updatedAtEpochMs: number;
	}>(
		`INSERT INTO monitor_baseline (id, sample_payload_json, updated_at_epoch_ms)
		 VALUES (@id, @samplePayloadJson, @updatedAtEpochMs)
		 ON CONFLICT(id) DO UPDATE SET
			sample_payload_json = excluded.sample_payload_json,
			updated_at_epoch_ms = excluded.updated_at_epoch_ms`,
	);

	const insertSampleStmt = database.prepare<{
		sampleId: string;
		sampledAtEpochMs: number;
		classification: string;
		anomalyId: string | null;
		payloadJson: string;
	}>(
		`INSERT OR REPLACE INTO usage_samples (sample_id, sampled_at_epoch_ms, classification, anomaly_id, payload_json)
		 VALUES (@sampleId, @sampledAtEpochMs, @classification, @anomalyId, @payloadJson)`,
	);
	const pruneOldSamplesStmt = database.prepare<{ cutoffEpochMs: number }>(
		"DELETE FROM usage_samples WHERE sampled_at_epoch_ms < @cutoffEpochMs",
	);
	const getLatestSampleStmt = database.prepare<[], { payload_json: string }>(
		"SELECT payload_json FROM usage_samples ORDER BY sampled_at_epoch_ms DESC, rowid DESC LIMIT 1",
	);
	const listSamplesStmt = database.prepare<{ limit: number }, { payload_json: string }>(
		"SELECT payload_json FROM usage_samples ORDER BY sampled_at_epoch_ms DESC, rowid DESC LIMIT @limit",
	);
	const windowSamplesStmt = database.prepare<{ startEpochMs: number }, { payload_json: string }>(
		`SELECT payload_json FROM usage_samples
		 WHERE sampled_at_epoch_ms >= COALESCE(
			(SELECT MAX(sampled_at_epoch_ms) FROM usage_samples WHERE sampled_at_epoch_ms < @startEpochMs),
			@startEpochMs
		 )
		 ORDER BY sampled_at_epoch_ms DESC, rowid DESC`,
	);

	const insertAnomalyStmt = database.prepare<{
		anomalyId: string;
		detectedAtEpochMs: number;
		status: string;
		acknowledgedAtEpochMs: number | null;
		note: string | null;
		payloadJson: string;
	}>(
		`INSERT OR REPLACE INTO usage_anomalies
			(anomaly_id, detected_at_epoch_ms, status, acknowledged_at_epoch_ms, note, payload_json)
		 VALUES (@anomalyId, @detectedAtEpochMs, @status, @acknowledgedAtEpochMs, @note, @payloadJson)`,
	);
	// 仅裁剪已确认/已忽略的历史异常；所有 open 未确认告警永久保留直至用户处理。
	const pruneExcessResolvedAnomaliesStmt = database.prepare<{ keepCount: number }>(
		`DELETE FROM usage_anomalies
		 WHERE status IN ('acknowledged', 'dismissed')
		   AND anomaly_id NOT IN (
			SELECT anomaly_id FROM usage_anomalies
			WHERE status IN ('acknowledged', 'dismissed')
			ORDER BY detected_at_epoch_ms DESC
			LIMIT @keepCount
		 )`,
	);
	const listAllAnomaliesStmt = database.prepare<
		{ limit: number },
		{ payload_json: string; status: string; acknowledged_at_epoch_ms: number | null; note: string | null }
	>(
		`SELECT payload_json, status, acknowledged_at_epoch_ms, note
		 FROM usage_anomalies
		 ORDER BY detected_at_epoch_ms DESC
		 LIMIT @limit`,
	);
	const listOpenAnomaliesStmt = database.prepare<
		{ limit: number },
		{ payload_json: string; status: string; acknowledged_at_epoch_ms: number | null; note: string | null }
	>(
		`SELECT payload_json, status, acknowledged_at_epoch_ms, note
		 FROM usage_anomalies
		 WHERE ${OPEN_ALERT_CONDITION}
		 ORDER BY detected_at_epoch_ms DESC
		 LIMIT @limit`,
	);
	const countOpenAnomaliesStmt = database.prepare<[], { count: number }>(
		`SELECT COUNT(*) AS count FROM usage_anomalies WHERE ${OPEN_ALERT_CONDITION}`,
	);
	const getAnomalyByIdStmt = database.prepare<
		{ anomalyId: string },
		{ payload_json: string; status: string; acknowledged_at_epoch_ms: number | null; note: string | null }
	>(
		`SELECT payload_json, status, acknowledged_at_epoch_ms, note
		 FROM usage_anomalies
		 WHERE anomaly_id = @anomalyId`,
	);
	const acknowledgeAnomalyStmt = database.prepare<{
		anomalyId: string;
		status: string;
		acknowledgedAtEpochMs: number;
		note: string | null;
	}>(
		`UPDATE usage_anomalies
		 SET status = @status,
			acknowledged_at_epoch_ms = @acknowledgedAtEpochMs,
			note = COALESCE(@note, note)
		 WHERE anomaly_id = @anomalyId AND (status IN ('acknowledged', 'dismissed') OR (${OPEN_ALERT_CONDITION}))`,
	);
	const acknowledgeAllOpenStmt = database.prepare<{
		status: string;
		acknowledgedAtEpochMs: number;
		note: string | null;
	}>(
		`UPDATE usage_anomalies
		 SET status = @status,
			acknowledged_at_epoch_ms = @acknowledgedAtEpochMs,
			note = COALESCE(@note, note)
		 WHERE ${OPEN_ALERT_CONDITION}`,
	);

	const getSettings = (): ClaudeAccountUsageMonitorSettings => {
		const row = getSettingsStmt.get({ id: SETTINGS_SINGLETON_ROW_ID });
		if (!row) {
			return { ...DEFAULT_CLAUDE_ACCOUNT_USAGE_MONITOR_SETTINGS };
		}
		try {
			const parsed = claudeAccountUsageMonitorSettingsSchema.safeParse(JSON.parse(row.settings_json));
			return parsed.success ? parsed.data : { ...DEFAULT_CLAUDE_ACCOUNT_USAGE_MONITOR_SETTINGS };
		} catch {
			return { ...DEFAULT_CLAUDE_ACCOUNT_USAGE_MONITOR_SETTINGS };
		}
	};

	const updateSettings = (patch: ClaudeAccountUsageMonitorSettingsPatch): ClaudeAccountUsageMonitorSettings => {
		const current = getSettings();
		const merged = claudeAccountUsageMonitorSettingsSchema.parse({
			...current,
			...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
			...(patch.pollIntervalMinutes !== undefined ? { pollIntervalMinutes: patch.pollIntervalMinutes } : {}),
			...(patch.localActivityGraceWindowMinutes !== undefined
				? { localActivityGraceWindowMinutes: patch.localActivityGraceWindowMinutes }
				: {}),
			...(patch.minimumAlertDeltaPercent !== undefined
				? { minimumAlertDeltaPercent: patch.minimumAlertDeltaPercent }
				: {}),
		});
		upsertSettingsStmt.run({
			id: SETTINGS_SINGLETON_ROW_ID,
			settingsJson: JSON.stringify(merged),
			updatedAtEpochMs: Date.now(),
		});
		return merged;
	};

	const recordSample = (sample: ClaudeAccountUsageSampleRecord, nowEpochMs: number = Date.now()): void => {
		insertSampleStmt.run({
			sampleId: sample.sampleId,
			sampledAtEpochMs: sample.sampledAtEpochMs,
			classification: sample.classification,
			anomalyId: sample.anomalyId,
			payloadJson: JSON.stringify(sample),
		});
		pruneOldSamplesStmt.run({ cutoffEpochMs: Math.max(0, nowEpochMs - SAMPLE_RETENTION_MS) });
	};

	const recordAnomaly = (anomaly: ClaudeAccountUsageAnomalyRecord): void => {
		insertAnomalyStmt.run({
			anomalyId: anomaly.anomalyId,
			detectedAtEpochMs: anomaly.detectedAtEpochMs,
			status: anomaly.status,
			acknowledgedAtEpochMs: anomaly.acknowledgedAtEpochMs,
			note: anomaly.note,
			payloadJson: JSON.stringify(anomaly),
		});
		pruneExcessResolvedAnomaliesStmt.run({ keepCount: MAX_RETAINED_RESOLVED_ANOMALIES });
	};

	const recordSampleAndAnomalyTx = database.transaction(
		(input: {
			sample: ClaudeAccountUsageSampleRecord;
			anomaly: ClaudeAccountUsageAnomalyRecord | null;
			updateBaselineAnchor: boolean;
			nowEpochMs: number;
		}) => {
			if (input.anomaly) {
				recordAnomaly(input.anomaly);
			}
			recordSample(input.sample, input.nowEpochMs);
			if (input.updateBaselineAnchor) {
				upsertBaselineAnchorStmt.run({
					id: BASELINE_SINGLETON_ROW_ID,
					samplePayloadJson: JSON.stringify(input.sample),
					updatedAtEpochMs: input.nowEpochMs,
				});
			}
		},
	);

	const getLatestSample = (): ClaudeAccountUsageSampleRecord | null => {
		const row = getLatestSampleStmt.get();
		return row ? parseSampleRow(row.payload_json) : null;
	};

	const getBaselineAnchorSample = (): ClaudeAccountUsageSampleRecord | null => {
		const row = getBaselineAnchorStmt.get({ id: BASELINE_SINGLETON_ROW_ID });
		if (row) {
			const parsed = parseSampleRow(row.sample_payload_json);
			if (parsed) {
				return parsed;
			}
		}
		return null;
	};

	const parseSamples = (rows: { payload_json: string }[]): ClaudeAccountUsageSampleRecord[] => {
		const results: ClaudeAccountUsageSampleRecord[] = [];
		for (const row of rows) {
			const parsed = parseSampleRow(row.payload_json);
			if (parsed) {
				results.push(parsed);
			}
		}
		return results;
	};

	const listAnomalies = (options: { status: "open" | "all"; limit: number }): ClaudeAccountUsageAnomalyRecord[] => {
		const boundedLimit = Math.max(1, Math.min(200, Math.trunc(options.limit)));
		const rows =
			options.status === "open"
				? listOpenAnomaliesStmt.all({ limit: boundedLimit })
				: listAllAnomaliesStmt.all({ limit: boundedLimit });
		const results: ClaudeAccountUsageAnomalyRecord[] = [];
		for (const row of rows) {
			const parsed = parseAnomalyRow(row);
			if (parsed) {
				results.push(parsed);
			}
		}
		return results;
	};

	const countOpenAnomalies = (): number => {
		const row = countOpenAnomaliesStmt.get();
		return row?.count ?? 0;
	};

	const getLatestOpenAnomaly = (): ClaudeAccountUsageAnomalyRecord | null => {
		const items = listAnomalies({ status: "open", limit: 1 });
		return items[0] ?? null;
	};

	const acknowledgeAnomaly = (input: {
		anomalyId: string;
		status: "acknowledged" | "dismissed";
		note?: string;
		acknowledgedAtEpochMs: number;
	}): ClaudeAccountUsageAnomalyRecord | null => {
		const trimmedNote = input.note?.trim() ?? null;
		const change = acknowledgeAnomalyStmt.run({
			anomalyId: input.anomalyId,
			status: input.status,
			acknowledgedAtEpochMs: input.acknowledgedAtEpochMs,
			note: trimmedNote && trimmedNote.length > 0 ? trimmedNote : null,
		});
		if (change.changes === 0) {
			return null;
		}
		const row = getAnomalyByIdStmt.get({ anomalyId: input.anomalyId });
		return row ? parseAnomalyRow(row) : null;
	};

	const acknowledgeAllOpenAnomalies = (input: {
		status: "acknowledged" | "dismissed";
		note?: string;
		acknowledgedAtEpochMs: number;
	}): number => {
		const trimmedNote = input.note?.trim() ?? null;
		const change = acknowledgeAllOpenStmt.run({
			status: input.status,
			acknowledgedAtEpochMs: input.acknowledgedAtEpochMs,
			note: trimmedNote && trimmedNote.length > 0 ? trimmedNote : null,
		});
		return change.changes;
	};

	let closed = false;
	const close = (): void => {
		if (closed) {
			return;
		}
		closed = true;
		database.close();
	};

	return {
		getSettings,
		updateSettings,
		recordSample,
		recordSampleAndAnomaly: (input) => {
			recordSampleAndAnomalyTx({
				sample: input.sample,
				anomaly: input.anomaly,
				updateBaselineAnchor: input.updateBaselineAnchor,
				nowEpochMs: input.nowEpochMs ?? Date.now(),
			});
		},
		getLatestSample,
		getBaselineAnchorSample,
		clearBaseline: () => {
			database.prepare("DELETE FROM monitor_baseline WHERE id = ?").run(BASELINE_SINGLETON_ROW_ID);
		},
		listSamples: (limit) =>
			parseSamples(listSamplesStmt.all({ limit: Math.max(1, Math.min(200, Math.trunc(limit))) })),
		listSamplesSinceWithPredecessor: (startEpochMs) => parseSamples(windowSamplesStmt.all({ startEpochMs })),
		recordAnomaly,
		listAnomalies,
		countOpenAnomalies,
		getLatestOpenAnomaly,
		acknowledgeAnomaly,
		acknowledgeAllOpenAnomalies,
		close,
	};
}
