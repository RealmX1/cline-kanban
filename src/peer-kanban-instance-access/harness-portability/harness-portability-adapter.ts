// 统一 Harness 跨设备迁移 SPI（L0–L4）：
// 抽离 Claude / Codex 硬编码分支，并为 Wave 2b（bcf1d：Antigravity L3/L4、Kimi L1/L2 与
// 独立非看板会话集合差备份）和 Wave 3（异常收件箱、四维验收）提供稳定的扩展签名。

import type {
	RuntimeAgentId,
	RuntimeAgentNativeConversationSessionIdentity,
	RuntimeTaskSessionSummary,
} from "../../core/api-contract";
import type {
	HarnessLocalNativeSessionDescriptor,
	HarnessPortabilityCapabilities,
	HarnessSessionContinuationForecast,
} from "../../core/harness-portability-contract";
import type {
	PeerTaskPortableArchiveCompressionEncoding,
	PeerTaskReleaseBlocker,
	PeerTaskReleaseNotice,
} from "../../core/peer-task-claim-protocol-contract";
import type { TaskCapsuleConsistencyMode } from "../../core/task-capsule-contract";
import type { createConsistentCollapsedSqliteSnapshot } from "../task-capsule/sqlite-consistent-snapshot";

export interface HarnessReleaseBlockerContext {
	summary: RuntimeTaskSessionSummary;
	worktreePath: string | null;
}

export interface HarnessSourceTranscriptLookupContext {
	nativeSessionId: string;
	transcriptPath: string | null;
	worktreePath: string | null;
}

export interface HarnessNativeConversationExportContext {
	summary: RuntimeTaskSessionSummary;
	worktreePath: string | null;
	outputPath: string;
	scratchDirectoryPath: string;
	consistencyMode: TaskCapsuleConsistencyMode;
	sharedTaskConversationSessionIds?: readonly string[];
	archiveFormatVersion?: 1 | 2;
	compressionEncoding?: PeerTaskPortableArchiveCompressionEncoding;
	// 可选的明文总字节上限：允许适配器在流式打包归档时即刻早退拦截超限，避免先写满磁盘再报错。
	maximumTotalUncompressedBytes?: number;
	// 透传 SQLite 安全快照辅助，供 Codex 与未来 Antigravity 单会话 DB 导出复用。
	createConsistentSqliteSnapshot: typeof createConsistentCollapsedSqliteSnapshot;
}

export interface HarnessNativeConversationExportResult {
	agentId: RuntimeAgentId;
	nativeSessionId: string;
	byteLength: number;
	// 归档内写入的 metadata 对象（Claude/Codex 保持 v1 字节兼容格式；新适配器可用 adapter_generic）。
	metadata: unknown;
	readOnlyHistoryOnly?: boolean;
}

export type HarnessNativeConversationImportMode = "native_resume" | "read_only_history_only";

export interface HarnessNativeConversationImportContext {
	archivePath: string;
	targetWorktreePath: string | null;
	scratchDirectoryPath: string;
	now: number;
	expectedTaskConversationSessionId: string;
	expectedNativeSessionId: string;
	importOwnerKey: string;
	mode: HarnessNativeConversationImportMode;
	// 归档头部解析出的原始 metadata，避免重复读盘。
	archiveMetadata: unknown;
	archiveRelativePaths: readonly string[];
}

export interface HarnessNativeConversationImportResult {
	taskConversationSessionId: string;
	agentId: RuntimeAgentId;
	identity: RuntimeAgentNativeConversationSessionIdentity;
	codexConversationStorageHomeDirectoryPath?: string;
	readOnlyHistoryOnly?: boolean;
}

export interface HarnessAuxiliaryArtifactExportContext {
	exportedNativeSessions: ReadonlyArray<{
		taskConversationSessionId: string;
		agentId: RuntimeAgentId;
		nativeSessionId: string;
		transcriptPath: string | null;
	}>;
	worktreePath: string | null;
	outputPath: string;
	maximumBytes: number;
	archiveFormatVersion?: 1 | 2;
	compressionEncoding?: PeerTaskPortableArchiveCompressionEncoding;
}

export interface HarnessAuxiliaryArtifactExportResult {
	byteLength: number;
	notices?: PeerTaskReleaseNotice[];
}

export interface HarnessAuxiliaryArtifactImportContext {
	archivePath: string;
	importedNativeSessionIds: ReadonlySet<string>;
	targetWorkspaceId: string;
	targetTaskId: string;
	targetWorktreePath: string | null;
}

export interface HarnessAuxiliaryArtifactImportResult {
	notices: PeerTaskReleaseNotice[];
}

// L4 适配器专属附属资产（例如 Claude 的 claude_file_history，或未来 Antigravity 的 brain artifacts）。
export interface HarnessAuxiliaryArtifactSpec {
	readonly sideStoreLabel: string;
	readonly displayName: string;
	readonly failureExportNoticeCode: string;
	readonly failureImportNoticeCode: string;
	exportArchive(ctx: HarnessAuxiliaryArtifactExportContext): Promise<HarnessAuxiliaryArtifactExportResult | null>;
	importArchive(ctx: HarnessAuxiliaryArtifactImportContext): Promise<HarnessAuxiliaryArtifactImportResult>;
}

export interface HarnessLocalSessionEnumerationContext {
	// 可选按项目路径过滤；不传时枚举该 harness 在本机上的全部已知会话（供 Wave 2b 独立非看板会话备份集合差使用）。
	workingDirectoryPathFilter?: string | null;
	limit?: number;
}

export interface HarnessPortabilityAdapter {
	readonly agentId: RuntimeAgentId;
	readonly capabilities: HarnessPortabilityCapabilities;

	// ① 原生会话 ID 校验（不再全局硬编码 UUID，允许 Wave 2b Kimi 等非 UUID 格式）
	validateNativeSessionId(nativeSessionId: string): boolean;

	// ② 预检续接预测（带 L0–L4 级别与 Wave 3 降级摘要）
	forecastSessionContinuation(
		summary: RuntimeTaskSessionSummary,
		role?: "main" | "side",
	): HarnessSessionContinuationForecast;

	// ③ 迁出前阻塞项检查（例如 Claude /background、已退役 cline）
	inspectReleaseBlockers?(ctx: HarnessReleaseBlockerContext): Promise<PeerTaskReleaseBlocker[]>;

	// ④ 预检 CLI 版本探测与差异提示（例如 Codex 版本差异）
	readCliVersionForPreview?(): Promise<string | null>;
	describeCliVersionMismatchNotice?(sourceVersion: string | null, targetVersion: string | null): string | null;

	// ⑤ 源端转录枚举（供 Canonical Plan Store 与 Handover 采集器统一调用）
	listSourceTranscriptFilePaths(ctx: HarnessSourceTranscriptLookupContext): Promise<string[]>;

	// ⑥ 单会话精准导出（严禁夹带其他会话的 DB 行或全局目录）
	exportNativeConversation?(
		ctx: HarnessNativeConversationExportContext,
	): Promise<HarnessNativeConversationExportResult>;

	// ⑦ 冲突安全导入（支持 native_resume 与 read_only_history_only / Done 无工作树只读导入）
	// 合同要求：禁止覆盖不同内容的既有目标会话；真实分叉须抛 HarnessNativeConversationDivergedError。
	importNativeConversation?(
		ctx: HarnessNativeConversationImportContext,
	): Promise<HarnessNativeConversationImportResult>;

	// ⑧ L4 专属附属资产 spec（如 Claude file-history、未来 Antigravity brain artifacts）
	readonly auxiliaryArtifactSpecs?: readonly HarnessAuxiliaryArtifactSpec[];

	// ⑨ 预留给 Wave 2b (bcf1d) 独立非看板会话集合差备份的可选枚举插槽
	listLocalNativeSessions?(ctx: HarnessLocalSessionEnumerationContext): Promise<HarnessLocalNativeSessionDescriptor[]>;
}
