import type { Dirent } from "node:fs";
import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import {
	getManagedCodexConversationStorageHomeDirectoryPath,
	inferCodexHomeDirectoryPathFromTranscriptPath,
	resolveMigratedCodexConversationHome,
} from "../codex-conversation-storage/codex-conversation-storage-home";

import type {
	RuntimeAvailableAgentSessionPreviewTurn,
	RuntimeAvailableAgentSessionsRequest,
	RuntimeAvailableAgentSessionsResponse,
	RuntimeResumableAgentSessionSourceAgentId,
} from "../core/api-contract";
import { isAntigravityConversationId } from "../terminal/antigravity-terminal-status";
import { runGit } from "../workspace/git-utils";
import { buildAntigravityCliStorageRootPath, unwrapAntigravityUserInputContent } from "./antigravity-native-transcript";
import {
	encodedAgentProjectPath,
	parseTranscriptJsonRecord,
	readBoundedJsonLines,
	readTranscriptRecord,
} from "./bounded-agent-transcript-reader";
import { unwrapClaudeCodePastedContentWrappers } from "./claude-code-pasted-content-wrapper-unwrapping";
import { codexTranscriptJsonlPath } from "./codex-transcript-read-source";
import { transcriptMetadataMatchesNativeConversationIdentity } from "./persisted-agent-transcript-last-conversation-progress-probe";

interface SessionFileCandidate {
	agentId: RuntimeResumableAgentSessionSourceAgentId;
	filePath: string;
	modifiedAt: string;
	mtimeMs: number;
	size: number;
	fileVersion: string;
}

interface IndexedAvailableAgentSession {
	sourceAgentId: RuntimeResumableAgentSessionSourceAgentId;
	sourceSessionId: string;
	sessionTitle: string;
	sessionWorkingDirectoryPath: string | null;
	gitBranchName: string | null;
	modelId: string | null;
	lastUpdatedAt: string;
	previewConversationTurns: RuntimeAvailableAgentSessionPreviewTurn[];
	sourceFilePath: string;
	codexConversationStorageHomeDirectoryPath?: string;
}

interface CachedParsedSession {
	signature: string;
	session: IndexedAvailableAgentSession | null;
	transcriptWasTruncated: boolean;
}

interface ParsedSessionResult {
	session: IndexedAvailableAgentSession | null;
	transcriptWasTruncated: boolean;
}

const SESSION_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const MAX_PREVIEW_TEXT_LENGTH = 800;
const SESSION_PARSE_CONCURRENCY = 8;
const MAX_TRANSCRIPT_BYTES_PER_FILE = 1024 * 1024;
const MAX_TRANSCRIPT_BYTES_PER_SCAN = 64 * 1024 * 1024;
const SESSION_SCAN_DEADLINE_MILLISECONDS = 3_000;
const PARSED_SESSION_CACHE_MAXIMUM_ENTRIES = 2_000;
const parsedSessionCache = new Map<string, CachedParsedSession>();
const gitCommonDirectoryCache = new Map<string, Promise<string | null>>();

interface AvailableAgentSessionIndexLimits {
	maximumTranscriptBytesPerFile: number;
	maximumTranscriptBytesPerScan: number;
	sessionScanDeadlineMilliseconds: number;
	parsedSessionCacheMaximumEntries: number;
}

const defaultAvailableAgentSessionIndexLimits: AvailableAgentSessionIndexLimits = {
	maximumTranscriptBytesPerFile: MAX_TRANSCRIPT_BYTES_PER_FILE,
	maximumTranscriptBytesPerScan: MAX_TRANSCRIPT_BYTES_PER_SCAN,
	sessionScanDeadlineMilliseconds: SESSION_SCAN_DEADLINE_MILLISECONDS,
	parsedSessionCacheMaximumEntries: PARSED_SESSION_CACHE_MAXIMUM_ENTRIES,
};

let availableAgentSessionIndexLimits = defaultAvailableAgentSessionIndexLimits;

export function configureAvailableAgentSessionIndexLimitsForTests(
	overrides: Partial<AvailableAgentSessionIndexLimits> | null,
): void {
	availableAgentSessionIndexLimits = overrides
		? { ...defaultAvailableAgentSessionIndexLimits, ...overrides }
		: defaultAvailableAgentSessionIndexLimits;
}

export function resetAvailableAgentSessionIndexStateForTests(): void {
	parsedSessionCache.clear();
	gitCommonDirectoryCache.clear();
	availableAgentSessionIndexLimits = defaultAvailableAgentSessionIndexLimits;
}

export function getAvailableAgentSessionIndexCacheSizeForTests(): number {
	return parsedSessionCache.size;
}

function readString(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

function collectText(value: unknown): string {
	if (typeof value === "string") {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map(collectText).filter(Boolean).join("\n");
	}
	const record = readTranscriptRecord(value);
	if (!record) {
		return "";
	}
	return collectText(record.text ?? record.content ?? record.message);
}

function normalizePreviewText(value: unknown): string {
	return collectText(value).replace(/\s+/gu, " ").trim().slice(0, MAX_PREVIEW_TEXT_LENGTH);
}

function addPreviewTurn(
	turns: RuntimeAvailableAgentSessionPreviewTurn[],
	role: RuntimeAvailableAgentSessionPreviewTurn["role"],
	value: unknown,
	timestamp: unknown,
): void {
	const text = normalizePreviewText(value);
	if (!text) {
		return;
	}
	turns.push({ role, text, timestamp: readString(timestamp) });
	if (turns.length > 3) {
		turns.splice(0, turns.length - 3);
	}
}

function getCachedParsedSession(cacheKey: string, signature: string): CachedParsedSession | undefined {
	const cached = parsedSessionCache.get(cacheKey);
	if (cached?.signature !== signature) return undefined;
	parsedSessionCache.delete(cacheKey);
	parsedSessionCache.set(cacheKey, cached);
	return cached;
}

function cacheParsedSession(cacheKey: string, value: CachedParsedSession): void {
	parsedSessionCache.delete(cacheKey);
	parsedSessionCache.set(cacheKey, value);
	while (parsedSessionCache.size > availableAgentSessionIndexLimits.parsedSessionCacheMaximumEntries) {
		const leastRecentlyUsedCacheKey = parsedSessionCache.keys().next().value;
		if (typeof leastRecentlyUsedCacheKey !== "string") break;
		parsedSessionCache.delete(leastRecentlyUsedCacheKey);
	}
}

async function collectSessionFiles(
	rootDirectoryPath: string,
	agentId: RuntimeResumableAgentSessionSourceAgentId,
	includeFile: (filePath: string) => boolean,
): Promise<SessionFileCandidate[]> {
	const candidates: SessionFileCandidate[] = [];
	const pendingDirectories = [rootDirectoryPath];
	while (pendingDirectories.length > 0) {
		const directoryPath = pendingDirectories.pop();
		if (!directoryPath) {
			continue;
		}
		let entries: Dirent[];
		try {
			entries = await readdir(directoryPath, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			const entryPath = join(directoryPath, entry.name);
			if (entry.isDirectory()) {
				if (agentId !== "claude" || entry.name !== "subagents") {
					pendingDirectories.push(entryPath);
				}
				continue;
			}
			if (
				!entry.isFile() ||
				(extname(entry.name).toLowerCase() !== ".jsonl" &&
					!(agentId === "codex" && entry.name.endsWith(".jsonl.zst"))) ||
				!includeFile(entryPath)
			) {
				continue;
			}
			try {
				const metadata = await stat(entryPath);
				candidates.push({
					agentId,
					filePath: entryPath,
					modifiedAt: metadata.mtime.toISOString(),
					mtimeMs: metadata.mtimeMs,
					size: metadata.size,
					fileVersion: `${metadata.dev}:${metadata.ino}:${metadata.ctimeMs}`,
				});
			} catch {
				// A transcript can disappear while the agent rotates history. Ignore that race.
			}
		}
	}
	return candidates;
}

interface AntigravityConversationSummaryIndexEntry {
	title: string | null;
	workspaceDirectoryPath: string | null;
	isSubagent: boolean;
}

function parseFirstWorkspaceDirectoryFromAntigravityWorkspaceUris(rawWorkspaceUris: unknown): string | null {
	if (typeof rawWorkspaceUris !== "string" || !rawWorkspaceUris.trim()) return null;
	try {
		const parsed: unknown = JSON.parse(rawWorkspaceUris);
		if (!Array.isArray(parsed)) return null;
		for (const item of parsed) {
			if (typeof item !== "string" || !item.trim()) continue;
			if (item.startsWith("file://")) {
				try {
					const converted = fileURLToPath(item);
					if (converted.trim()) return converted;
				} catch {
					// 忽略非法 file:// URI
				}
			} else if (item.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(item)) {
				return item;
			}
		}
	} catch {
		// 非法 JSON 时降级为无工作目录
	}
	return null;
}

const ANTIGRAVITY_SUMMARY_DB_BUSY_RETRY_DELAYS_MS = [50, 100, 150] as const;

function isSqliteBusyOrLockedError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const code = "code" in error && typeof error.code === "string" ? error.code : "";
	const message = error instanceof Error ? error.message : String(error);
	return (
		code === "SQLITE_BUSY" ||
		code === "SQLITE_LOCKED" ||
		/SQLITE_BUSY|SQLITE_LOCKED|database is locked/iu.test(message)
	);
}

async function readAntigravityConversationSummaryIndex(
	warnings: string[],
): Promise<Map<string, AntigravityConversationSummaryIndexEntry>> {
	const index = new Map<string, AntigravityConversationSummaryIndexEntry>();
	const databasePath = join(buildAntigravityCliStorageRootPath(), "conversation_summaries.db");
	if (!existsSync(databasePath)) return index;
	// 使用 timeout: 0 避免 better-sqlite3 同步阻塞主线程事件循环；遇到瞬时锁竞争改走异步短退避重试。
	for (let attempt = 0; attempt <= ANTIGRAVITY_SUMMARY_DB_BUSY_RETRY_DELAYS_MS.length; attempt += 1) {
		try {
			const database = new Database(databasePath, { readonly: true, fileMustExist: true, timeout: 0 });
			try {
				const rows = database
					.prepare(
						"SELECT conversation_id, title, workspace_uris, parent_conversation_id, nesting_depth FROM conversation_summaries",
					)
					.all() as Array<{
					conversation_id?: unknown;
					title?: unknown;
					workspace_uris?: unknown;
					parent_conversation_id?: unknown;
					nesting_depth?: unknown;
				}>;
				for (const row of rows) {
					if (typeof row.conversation_id !== "string" || !isAntigravityConversationId(row.conversation_id))
						continue;
					const parentId = typeof row.parent_conversation_id === "string" ? row.parent_conversation_id.trim() : "";
					const nestingDepth = typeof row.nesting_depth === "number" ? row.nesting_depth : 0;
					index.set(row.conversation_id.toLowerCase(), {
						title: readString(row.title),
						workspaceDirectoryPath: parseFirstWorkspaceDirectoryFromAntigravityWorkspaceUris(row.workspace_uris),
						isSubagent: parentId.length > 0 || nestingDepth > 0,
					});
				}
				return index;
			} finally {
				database.close();
			}
		} catch (error) {
			const retryDelayMs = ANTIGRAVITY_SUMMARY_DB_BUSY_RETRY_DELAYS_MS[attempt];
			if (retryDelayMs !== undefined && isSqliteBusyOrLockedError(error)) {
				await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
				continue;
			}
			warnings.push(
				`Antigravity conversation_summaries.db 暂时不可读（已降级为纯转录扫描）：${error instanceof Error ? error.message : String(error)}`,
			);
			return index;
		}
	}
	return index;
}

async function discoverAntigravitySessionFiles(): Promise<SessionFileCandidate[]> {
	const storageRootPath = buildAntigravityCliStorageRootPath();
	const brainRootPath = join(storageRootPath, "brain");
	const conversationsRootPath = join(storageRootPath, "conversations");
	let entries: Dirent[];
	try {
		entries = await readdir(brainRootPath, { withFileTypes: true });
	} catch {
		return [];
	}
	const candidates: SessionFileCandidate[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory() || !isAntigravityConversationId(entry.name)) continue;
		const transcriptPath = join(brainRootPath, entry.name, ".system_generated", "logs", "transcript_full.jsonl");
		const conversationDbPath = join(conversationsRootPath, `${entry.name}.db`);
		try {
			const [metadata, dbMetadata] = await Promise.all([stat(transcriptPath), stat(conversationDbPath)]);
			if (!metadata.isFile() || !dbMetadata.isFile()) continue;
			candidates.push({
				agentId: "antigravity",
				filePath: transcriptPath,
				modifiedAt: metadata.mtime.toISOString(),
				mtimeMs: metadata.mtimeMs,
				size: metadata.size,
				fileVersion: `${metadata.dev}:${metadata.ino}:${metadata.ctimeMs}`,
			});
		} catch {
			// 该 brain 目录尚无转录文件或缺少可恢复的 conversations/<uuid>.db。
		}
	}
	return candidates;
}

async function discoverSessionFiles(
	agentId: RuntimeResumableAgentSessionSourceAgentId,
): Promise<SessionFileCandidate[]> {
	if (agentId === "claude") {
		return collectSessionFiles(join(homedir(), ".claude", "projects"), agentId, () => true);
	}
	if (agentId === "codex") {
		const codexHome = process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
		const roots = new Set([resolve(codexHome), getManagedCodexConversationStorageHomeDirectoryPath()]);
		return (
			await Promise.all([...roots].map((root) => collectSessionFiles(join(root, "sessions"), agentId, () => true)))
		).flat();
	}
	if (agentId === "antigravity") {
		return discoverAntigravitySessionFiles();
	}
	return collectSessionFiles(join(homedir(), ".cursor", "projects"), agentId, (filePath) =>
		filePath.split(/[\\/]/u).includes("agent-transcripts"),
	);
}

function buildAvailableSessionCacheSignature(
	candidate: SessionFileCandidate,
	maximumBytesToRead: number,
	antigravitySummaryEntry?: AntigravityConversationSummaryIndexEntry,
): string {
	const antigravitySummarySignature = antigravitySummaryEntry
		? `:${antigravitySummaryEntry.isSubagent ? "1" : "0"}:${antigravitySummaryEntry.title ?? ""}:${antigravitySummaryEntry.workspaceDirectoryPath ?? ""}`
		: "";
	return `${candidate.fileVersion}:${candidate.mtimeMs}:${candidate.size}:${maximumBytesToRead}${antigravitySummarySignature}`;
}

async function parseAvailableAgentSession(
	candidate: SessionFileCandidate,
	maximumBytesToRead: number,
	antigravitySummaryById?: ReadonlyMap<string, AntigravityConversationSummaryIndexEntry>,
): Promise<ParsedSessionResult> {
	let sourceSessionId = basename(candidate.filePath, ".jsonl");
	if (candidate.agentId === "antigravity") {
		sourceSessionId = basename(dirname(dirname(dirname(candidate.filePath))));
	}
	const antigravitySummaryEntry =
		candidate.agentId === "antigravity" ? antigravitySummaryById?.get(sourceSessionId.toLowerCase()) : undefined;
	const cacheKey = `${candidate.agentId}:${candidate.filePath}`;
	const signature = buildAvailableSessionCacheSignature(candidate, maximumBytesToRead, antigravitySummaryEntry);
	const cachedSession = getCachedParsedSession(cacheKey, signature);
	if (cachedSession !== undefined) {
		return {
			session: cachedSession.session,
			transcriptWasTruncated: cachedSession.transcriptWasTruncated,
		};
	}

	if (candidate.agentId === "codex") {
		const idMatch =
			/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?:_[0-9a-f-]{36})?\.jsonl$/iu.exec(
				codexTranscriptJsonlPath(candidate.filePath),
			);
		sourceSessionId = idMatch?.[1] ?? sourceSessionId;
	}
	let sessionTitle = "Untitled session";
	let firstUserTitle: string | null = null;
	let generatedTitle: string | null = antigravitySummaryEntry?.title ?? null;
	let sessionWorkingDirectoryPath: string | null = antigravitySummaryEntry?.workspaceDirectoryPath ?? null;
	let gitBranchName: string | null = null;
	let modelId: string | null = null;
	let lastUpdatedAt = candidate.modifiedAt;
	let rejectedWorkerSession = antigravitySummaryEntry?.isSubagent === true;
	let codexMetadataVerified = false;
	let antigravitySawExplicitUserInput = false;
	const previewConversationTurns: RuntimeAvailableAgentSessionPreviewTurn[] = [];
	if (rejectedWorkerSession) {
		cacheParsedSession(cacheKey, { signature, session: null, transcriptWasTruncated: false });
		return { session: null, transcriptWasTruncated: false };
	}

	const { lines, transcriptWasTruncated } = await readBoundedJsonLines(
		candidate.filePath,
		candidate.size,
		maximumBytesToRead,
		candidate.agentId,
		candidate.agentId === "codex" && SESSION_UUID_PATTERN.test(sourceSessionId) ? sourceSessionId : undefined,
	);
	for (const line of lines) {
		const record = parseTranscriptJsonRecord(line);
		if (!record) {
			continue;
		}
		const timestamp = readString(record.timestamp) ?? readString(record.created_at);
		if (timestamp) {
			lastUpdatedAt = timestamp;
		}
		if (candidate.agentId === "antigravity") {
			if (record.source === "USER_EXPLICIT" && record.type === "USER_INPUT" && typeof record.content === "string") {
				antigravitySawExplicitUserInput = true;
				const userText = unwrapAntigravityUserInputContent(record.content);
				const text = normalizePreviewText(userText);
				firstUserTitle ??= text || null;
				addPreviewTurn(previewConversationTurns, "user", userText, record.created_at ?? record.timestamp);
			} else if (record.source === "MODEL" && record.type === "PLANNER_RESPONSE") {
				modelId = readString(record.model) ?? modelId;
				if (typeof record.content === "string" && record.content.trim()) {
					addPreviewTurn(
						previewConversationTurns,
						"assistant",
						record.content,
						record.created_at ?? record.timestamp,
					);
				}
			}
			continue;
		}
		if (candidate.agentId === "claude") {
			sourceSessionId = readString(record.sessionId) ?? sourceSessionId;
			sessionWorkingDirectoryPath = readString(record.cwd) ?? sessionWorkingDirectoryPath;
			if (record.type === "custom-title") {
				sessionTitle = readString(record.customTitle) ?? sessionTitle;
			} else if (record.type === "ai-title") {
				generatedTitle = readString(record.aiTitle) ?? generatedTitle;
			} else if (record.type === "user") {
				const message = readTranscriptRecord(record.message);
				// 粘贴进来的正文带 pasted_content 包装，预览与标题显示用户实际提交的文字。
				const userText = unwrapClaudeCodePastedContentWrappers(collectText(message?.content ?? record.message));
				const text = normalizePreviewText(userText);
				firstUserTitle ??= text || null;
				addPreviewTurn(previewConversationTurns, "user", userText, record.timestamp);
			} else if (record.type === "assistant") {
				const message = readTranscriptRecord(record.message);
				modelId = readString(message?.model) ?? modelId;
				addPreviewTurn(previewConversationTurns, "assistant", message?.content ?? record.message, record.timestamp);
			}
			continue;
		}

		if (candidate.agentId === "codex") {
			const payload = readTranscriptRecord(record.payload);
			if (!payload) {
				continue;
			}
			if (record.type === "session_meta") {
				const declaredId = readString(payload.id);
				if (
					!declaredId ||
					!transcriptMetadataMatchesNativeConversationIdentity(
						{ sourceAgentId: "codex", nativeSessionId: declaredId },
						record,
					)
				) {
					rejectedWorkerSession = true;
					break;
				}
				codexMetadataVerified = true;
				sourceSessionId = readString(payload.id) ?? sourceSessionId;
				sessionTitle = readString(payload.title) ?? readString(payload.thread_name) ?? sessionTitle;
				sessionWorkingDirectoryPath = readString(payload.cwd) ?? sessionWorkingDirectoryPath;
				gitBranchName = readString(readTranscriptRecord(payload.git)?.branch) ?? gitBranchName;
			} else if (record.type === "turn_context") {
				sessionWorkingDirectoryPath = readString(payload.cwd) ?? sessionWorkingDirectoryPath;
				modelId = readString(payload.model) ?? modelId;
			} else if (record.type === "response_item" && payload.type === "message") {
				const role = payload.role === "assistant" ? "assistant" : payload.role === "user" ? "user" : null;
				if (role) {
					const text = normalizePreviewText(payload.content);
					if (role === "user") firstUserTitle ??= text || null;
					addPreviewTurn(previewConversationTurns, role, payload.content, record.timestamp);
				}
			} else if (
				record.type === "event_msg" &&
				(payload.type === "user_message" || payload.type === "agent_message")
			) {
				const role = payload.type === "user_message" ? "user" : "assistant";
				const text = normalizePreviewText(payload.message);
				if (role === "user") firstUserTitle ??= text || null;
				addPreviewTurn(previewConversationTurns, role, payload.message, record.timestamp);
			}
			continue;
		}

		const role = record.role === "assistant" ? "assistant" : record.role === "user" ? "user" : null;
		if (role) {
			const text = normalizePreviewText(record.message ?? record.content);
			if (role === "user") firstUserTitle ??= text || null;
			addPreviewTurn(previewConversationTurns, role, record.message ?? record.content, record.timestamp);
		}
	}

	if (
		rejectedWorkerSession ||
		(candidate.agentId === "codex" && !codexMetadataVerified) ||
		(candidate.agentId === "antigravity" && !antigravitySawExplicitUserInput) ||
		!SESSION_UUID_PATTERN.test(sourceSessionId) ||
		previewConversationTurns.length === 0
	) {
		cacheParsedSession(cacheKey, { signature, session: null, transcriptWasTruncated });
		return { session: null, transcriptWasTruncated };
	}
	if (sessionTitle === "Untitled session") {
		sessionTitle = generatedTitle ?? firstUserTitle ?? sessionTitle;
	}
	const session: IndexedAvailableAgentSession = {
		sourceAgentId: candidate.agentId,
		sourceSessionId,
		...(candidate.agentId === "codex"
			? {
					codexConversationStorageHomeDirectoryPath: inferCodexHomeDirectoryPathFromTranscriptPath(
						candidate.filePath,
					),
				}
			: {}),
		sessionTitle: sessionTitle.slice(0, 240),
		sessionWorkingDirectoryPath,
		gitBranchName,
		modelId,
		lastUpdatedAt,
		previewConversationTurns,
		sourceFilePath: candidate.filePath,
	};
	cacheParsedSession(cacheKey, { signature, session, transcriptWasTruncated });
	return { session, transcriptWasTruncated };
}

async function resolveGitCommonDirectory(pathValue: string): Promise<string | null> {
	const normalizedPath = resolve(pathValue);
	let cached = gitCommonDirectoryCache.get(normalizedPath);
	if (!cached) {
		cached = runGit(normalizedPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).then((result) =>
			result.ok && result.stdout ? resolve(result.stdout) : null,
		);
		gitCommonDirectoryCache.set(normalizedPath, cached);
	}
	return cached;
}

function addCurrentWorkspacePathToMatchingCursorSession(
	session: IndexedAvailableAgentSession,
	workspacePath: string,
): IndexedAvailableAgentSession {
	if (session.sourceAgentId !== "cursor" || session.sessionWorkingDirectoryPath) {
		return session;
	}
	const cursorProjectDirectory = basename(dirname(dirname(dirname(session.sourceFilePath))));
	return cursorProjectDirectory === encodedAgentProjectPath(workspacePath)
		? { ...session, sessionWorkingDirectoryPath: workspacePath }
		: session;
}

async function belongsToCurrentRepository(
	session: IndexedAvailableAgentSession,
	workspacePath: string,
	workspaceGitCommonDirectory: string | null,
): Promise<boolean> {
	if (session.sessionWorkingDirectoryPath && workspaceGitCommonDirectory) {
		return (await resolveGitCommonDirectory(session.sessionWorkingDirectoryPath)) === workspaceGitCommonDirectory;
	}
	if (session.sourceAgentId === "cursor") {
		const cursorProjectDirectory = basename(dirname(dirname(dirname(session.sourceFilePath))));
		return (
			cursorProjectDirectory === encodedAgentProjectPath(workspacePath) ||
			cursorProjectDirectory.endsWith(`-${basename(workspacePath)}`)
		);
	}
	return false;
}

function matchesSearchQuery(session: IndexedAvailableAgentSession, query: string): boolean {
	if (!query) return true;
	const searchableText = [
		session.sourceSessionId,
		session.sessionTitle,
		session.sessionWorkingDirectoryPath,
		session.gitBranchName,
		session.modelId,
		...session.previewConversationTurns.map((turn) => turn.text),
	]
		.filter(Boolean)
		.join(" ")
		.toLowerCase();
	return query
		.toLowerCase()
		.split(/\s+/u)
		.filter(Boolean)
		.every((term) => searchableText.includes(term));
}

export async function listAvailableAgentSessions(
	workspacePath: string,
	request: RuntimeAvailableAgentSessionsRequest,
): Promise<RuntimeAvailableAgentSessionsResponse> {
	const scanStartedAt = Date.now();
	const scanDeadlineAt = scanStartedAt + availableAgentSessionIndexLimits.sessionScanDeadlineMilliseconds;
	if (request.forceRefresh) {
		for (const key of [...parsedSessionCache.keys()]) {
			if (key.startsWith(`${request.agentId}:`)) parsedSessionCache.delete(key);
		}
	}
	const warnings: string[] = [];
	let candidates: SessionFileCandidate[] = [];
	try {
		candidates = await discoverSessionFiles(request.agentId);
	} catch (error) {
		warnings.push(error instanceof Error ? error.message : String(error));
	}
	candidates.sort((left, right) => right.mtimeMs - left.mtimeMs);
	const currentAgentCacheKeys = new Set(candidates.map((candidate) => `${candidate.agentId}:${candidate.filePath}`));
	for (const key of [...parsedSessionCache.keys()]) {
		if (key.startsWith(`${request.agentId}:`) && !currentAgentCacheKeys.has(key)) {
			parsedSessionCache.delete(key);
		}
	}
	const antigravitySummaryById =
		request.agentId === "antigravity" ? await readAntigravityConversationSummaryIndex(warnings) : undefined;
	const parsed: IndexedAvailableAgentSession[] = [];
	let candidateIndex = 0;
	let remainingTranscriptReadBytes = availableAgentSessionIndexLimits.maximumTranscriptBytesPerScan;
	let boundedTranscriptCount = 0;
	let scanStoppedByReadBudget = false;
	let scanStoppedByDeadline = false;
	while (candidateIndex < candidates.length) {
		if (Date.now() >= scanDeadlineAt) {
			scanStoppedByDeadline = true;
			break;
		}
		const batch: Array<{ candidate: SessionFileCandidate; maximumBytesToRead: number }> = [];
		while (batch.length < SESSION_PARSE_CONCURRENCY && candidateIndex < candidates.length) {
			const candidate = candidates[candidateIndex];
			candidateIndex += 1;
			const desiredMaximumBytesToRead = Math.min(
				candidate.agentId === "codex" && candidate.filePath.endsWith(".jsonl.zst")
					? Number.POSITIVE_INFINITY
					: candidate.size,
				availableAgentSessionIndexLimits.maximumTranscriptBytesPerFile,
			);
			const cacheKey = `${candidate.agentId}:${candidate.filePath}`;
			const antigravitySummaryEntry =
				candidate.agentId === "antigravity"
					? antigravitySummaryById?.get(basename(dirname(dirname(dirname(candidate.filePath)))).toLowerCase())
					: undefined;
			const desiredSignature = buildAvailableSessionCacheSignature(
				candidate,
				desiredMaximumBytesToRead,
				antigravitySummaryEntry,
			);
			const hasDesiredCachedResult = parsedSessionCache.get(cacheKey)?.signature === desiredSignature;
			if (hasDesiredCachedResult) {
				batch.push({ candidate, maximumBytesToRead: desiredMaximumBytesToRead });
				continue;
			}
			if (remainingTranscriptReadBytes <= 0) {
				scanStoppedByReadBudget = true;
				candidateIndex -= 1;
				break;
			}
			const maximumBytesToRead = Math.min(desiredMaximumBytesToRead, remainingTranscriptReadBytes);
			remainingTranscriptReadBytes -= maximumBytesToRead;
			batch.push({ candidate, maximumBytesToRead });
			if (maximumBytesToRead < desiredMaximumBytesToRead) {
				scanStoppedByReadBudget = true;
				break;
			}
		}
		if (batch.length === 0) break;
		const batchResults = await Promise.all(
			batch.map(async ({ candidate, maximumBytesToRead }) => {
				try {
					return await parseAvailableAgentSession(candidate, maximumBytesToRead, antigravitySummaryById);
				} catch (error) {
					warnings.push(
						`${basename(candidate.filePath)}: ${error instanceof Error ? error.message : String(error)}`,
					);
					return { session: null, transcriptWasTruncated: false };
				}
			}),
		);
		for (const result of batchResults) {
			if (result.transcriptWasTruncated) boundedTranscriptCount += 1;
			if (result.session) parsed.push(result.session);
		}
		if (scanStoppedByReadBudget) break;
	}
	if (boundedTranscriptCount > 0) {
		warnings.unshift(
			`${boundedTranscriptCount} session transcript${boundedTranscriptCount === 1 ? " was" : "s were"} previewed from bounded head/tail data.`,
		);
	}
	if (scanStoppedByReadBudget) {
		warnings.unshift(
			`Session history scan stopped after reaching the ${availableAgentSessionIndexLimits.maximumTranscriptBytesPerScan}-byte read budget; showing the newest indexed sessions.`,
		);
	} else if (scanStoppedByDeadline) {
		warnings.unshift(
			`Session history scan stopped after ${availableAgentSessionIndexLimits.sessionScanDeadlineMilliseconds}ms; showing the newest indexed sessions.`,
		);
	}

	const parsedWithKnownCursorWorkspacePaths = parsed.map((session) =>
		addCurrentWorkspacePathToMatchingCursorSession(session, workspacePath),
	);
	const authoritativeSessions = await Promise.all(
		parsedWithKnownCursorWorkspacePaths.map(async (session) => {
			const home = session.codexConversationStorageHomeDirectoryPath;
			if (session.sourceAgentId !== "codex" || !home) return session;
			try {
				return (await resolveMigratedCodexConversationHome(home, session.sourceSessionId)) === home
					? session
					: null;
			} catch {
				warnings.push(`Codex ${session.sourceSessionId} 的存储绑定无法核验，暂不列出该副本。`);
				return null;
			}
		}),
	);
	const uniqueByIdentity = new Map<string, IndexedAvailableAgentSession>();
	const ambiguousIdentities = new Set<string>();
	for (const session of authoritativeSessions) {
		if (!session) continue;
		const key = `${session.sourceAgentId}:${session.sourceSessionId}`;
		const previous = uniqueByIdentity.get(key);
		if (
			previous &&
			session.sourceAgentId === "codex" &&
			previous.codexConversationStorageHomeDirectoryPath !== session.codexConversationStorageHomeDirectoryPath
		) {
			ambiguousIdentities.add(key);
			warnings.push(`Codex ${session.sourceSessionId} 在两个目录均无明确绑定，暂不列出以免接错副本。`);
		}
		// 候选按更新时间降序到达，同目录的重复项保留较新者。
		if (!previous) uniqueByIdentity.set(key, session);
	}
	const uniqueParsedSessions = [...uniqueByIdentity.entries()]
		.filter(([key]) => !ambiguousIdentities.has(key))
		.map(([, session]) => session);
	const workspaceGitCommonDirectory = await resolveGitCommonDirectory(workspacePath);
	const scoped =
		request.searchScope === "all_local_sessions"
			? uniqueParsedSessions
			: (
					await Promise.all(
						uniqueParsedSessions.map(async (session) => ({
							session,
							matches: await belongsToCurrentRepository(session, workspacePath, workspaceGitCommonDirectory),
						})),
					)
				)
					.filter((entry) => entry.matches)
					.map((entry) => entry.session);
	const matching = scoped
		.filter((session) => matchesSearchQuery(session, request.query))
		.sort((left, right) => Date.parse(right.lastUpdatedAt) - Date.parse(left.lastUpdatedAt));
	const pageStart = request.pageCursor;
	const pageEnd = pageStart + request.pageSize;
	return {
		sessions: matching.slice(pageStart, pageEnd).map(({ sourceFilePath: _sourceFilePath, ...session }) => session),
		nextPageCursor: pageEnd < matching.length ? pageEnd : null,
		totalMatchingSessions: matching.length,
		scanWarnings: warnings.slice(0, 20),
	};
}
