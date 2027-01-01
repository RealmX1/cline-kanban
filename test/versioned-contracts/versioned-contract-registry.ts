// 带版本常量的契约登记表：版本守卫按它计算结构指纹（见 versioned-contract-shape.ts）。

export interface VersionedContractSource {
	/** 仓库相对路径。 */
	file: string;
	/**
	 * 契约结构的根声明名；指纹覆盖它们以及在同一文件里引用到的声明。跨文件的部分要另列一个来源。
	 * - `"all"`：整个文件就是契约。
	 * - `"sql-ddl"`：结构写在 SQL 里，取文件中的建表、建索引与改表语句。
	 */
	roots: "all" | "sql-ddl" | readonly string[];
	/** `"all"` 时排除的声明：只供展示、不影响协议的文案等。 */
	ignoredDeclarations?: readonly string[];
}

export interface VersionedContract {
	/** 版本常量名；归类见 `classifyVersionConstantName`。 */
	versionConstant: string;
	/** 第一个来源声明版本常量，其余是同一版本覆盖的其他契约文件。 */
	sources: readonly [VersionedContractSource, ...VersionedContractSource[]];
	/** 契约引用到、但有意不计入指纹的外部声明；它们自身变化时不会报错，所以必须写明为什么可以。 */
	untrackedImports?: ReadonlyArray<{ names: readonly string[]; reason: string }>;
}

/** 契约的唯一标识（版本常量名可能重名，带上文件）。 */
export function getVersionedContractId(contract: VersionedContract): string {
	return `${contract.sources[0].file}#${contract.versionConstant}`;
}

const API_CONTRACT = "src/core/api-contract.ts";
const BOARD_AND_SESSION_STRUCTURE_REASON = "看板与会话的公共结构，跨版本按「只增可选字段」兼容";

export const VERSIONED_CONTRACTS: readonly VersionedContract[] = [
	// session-continuity
	{
		versionConstant: "AGENT_SESSION_PTY_HOST_WIRE_PROTOCOL_VERSION",
		sources: [
			{
				file: "src/agent-session-pty-host/wire-protocol/agent-session-pty-host-wire-protocol-messages.ts",
				roots: "all",
			},
			{ file: "src/agent-session-pty-host/wire-protocol/agent-session-pty-host-wire-frame-codec.ts", roots: "all" },
			{
				// 二进制帧的字节布局写在编解码实现里。
				file: "src/agent-session-pty-host/wire-protocol/agent-session-pty-host-wire-frame-codec.ts",
				roots: [
					"encodeJsonControlMessageFrame",
					"encodeHostedSessionOutputBytesFrame",
					"encodeHostedSessionInputBytesFrame",
					"AgentSessionPtyHostWireFrameDecoder",
				],
			},
			{
				file: "src/agent-session-pty-host/wire-protocol/hosted-session-terminal-mode-checkpoint.ts",
				roots: ["HostedSessionTerminalModeCheckpoint"],
			},
		],
	},
	// peer-protocol
	{
		versionConstant: "PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION",
		sources: [
			{
				file: "src/core/peer-kanban-instance-access-contract.ts",
				roots: "all",
				ignoredDeclarations: ["PEER_KANBAN_INSTANCE_ACCESS_PERMISSION_LEVEL_SUMMARIES"],
			},
			{
				file: "src/core/peer-kanban-instance-access-contract.ts",
				roots: ["encodePeerKanbanInstancePairingCode", "decodePeerKanbanInstancePairingCode"],
			},
			{
				file: "src/core/peer-kanban-instance-qualified-workspace-id.ts",
				roots: ["PERSISTENT_KANBAN_INSTANCE_ID_PATTERN"],
			},
			{
				file: "src/core/inter-work-unit-asserted-relation-kind-registry-contract.ts",
				roots: ["ASSERTED_INTER_WORK_UNIT_REFERENCE_RELATION_KINDS"],
			},
			{
				file: "src/core/inter-work-unit-recorded-relation-projection-contract.ts",
				roots: ["RECORDED_INTER_WORK_UNIT_RELATION_KINDS"],
			},
			{
				file: "src/core/task-topics-contract.ts",
				roots: ["topicSourceSchema", "taskTopicSnapshotSchema", "topicCorrectionSchema"],
			},
			{
				file: "src/file-exchange/file-exchange-contract.ts",
				roots: [
					"peerFileExchangeInboundMetadataHeaderSchema",
					"peerFileExchangeInboundHttpResponseSchema",
					"fileExchangeListRequestSchema",
					"fileExchangeListResponseSchema",
					"fileExchangeListTaskOutboxRequestSchema",
					"fileExchangeListTaskOutboxResponseSchema",
					"fileExchangeInspectRequestSchema",
					"fileExchangeInspectResponseSchema",
					"fileExchangeGetInboundTransferStatusRequestSchema",
					"fileExchangeGetInboundTransferStatusResponseSchema",
					"fileExchangeWorkspaceInboxSettingsResponseSchema",
				],
			},
			{ file: "src/core/peer-kanban-instance-terminal-websocket-close-codes.ts", roots: "all" },
			{ file: "src/core/peer-kanban-instance-state-stream-contract.ts", roots: "all" },
			{ file: "src/core/peer-kanban-instance-project-catalog-contract.ts", roots: "all" },
			{
				file: "src/core/task-evidence-search-contract.ts",
				roots: ["evidenceQuerySchema", "workspaceEvidenceSchema"],
			},
			{ file: "src/core/peer-kanban-instance-originated-task-message-contract.ts", roots: "all" },
			{ file: "src/core/peer-kanban-instance-originated-backlog-task-creation-contract.ts", roots: "all" },
			{ file: "src/core/task-title.ts", roots: ["normalizeTaskTitleWhitespace"] },
			{
				file: "src/core/device-account-usage-contract.ts",
				roots: ["localDeviceUsageSchema", "peerClaudeActivityRequestSchema", "peerClaudeActivityResultSchema"],
			},
			{
				file: "src/core/claude-account-usage-monitor-contract.ts",
				roots: ["claudeAccountUsageMonitorStatusSchema", "claudeAccountUsageWindowMetricSchema"],
			},
			{ file: "src/core/subscription-quota-contract.ts", roots: ["subscriptionQuotaProviderIdSchema"] },
			{
				file: API_CONTRACT,
				roots: [
					"runtimeProjectUnavailableReasonSchema",
					"runtimeTaskAgentPermissionModeSchema",
					"runtimeTaskAutoReviewModeSchema",
					"runtimeTaskSubtitleSchema",
					"runtimeTaskWorktreeModeSchema",
				],
			},
			{
				file: "src/core/kanban-web-ui-page-load-request-origin-nonce.ts",
				roots: ["webUiBoardMutationInitiatorSchema"],
			},
		],
		untrackedImports: [
			{
				names: ["runtimeAgentIdSchema", "RuntimeAgentId", "getRuntimeLaunchSupportedAgentCatalog"],
				reason: "agent 列表只增不减",
			},
			{
				names: [
					"runtimeBoardCardSchema",
					"runtimeLiveTaskResourceUsageSnapshotSchema",
					"runtimeProjectSummarySchema",
					"runtimeQueuedTaskPromptDeliveryProjectionsByTaskIdSchema",
					"runtimeStateEntityUpdateSchema",
					"runtimeTaskSessionSummarySchema",
					"runtimeWorkspaceStateResponseSchema",
				],
				reason: BOARD_AND_SESSION_STRUCTURE_REASON,
			},
		],
	},
	{
		versionConstant: "PEER_TASK_CLAIM_PROTOCOL_VERSION",
		sources: [
			{ file: "src/core/peer-task-claim-contract.ts", roots: "all" },
			{ file: "src/core/peer-task-claim-protocol-contract.ts", roots: "all" },
			{
				file: "src/core/inter-work-unit-relation-ledger-event-contract.ts",
				roots: [
					"interWorkUnitRelationWorkUnitReferenceSchema",
					"kanbanBoardCardWorkUnitQualifiedReferenceSchema",
					"kanbanWorkUnitOnOtherKanbanInstanceReferenceSchema",
				],
			},
			{ file: "src/core/peer-kanban-instance-access-contract.ts", roots: ["persistentKanbanInstanceIdSchema"] },
			{ file: "src/core/task-closure-contract.ts", roots: ["taskClosureOutcomeSchema"] },
			{
				file: "src/core/peer-kanban-instance-qualified-workspace-id.ts",
				roots: ["PERSISTENT_KANBAN_INSTANCE_ID_PATTERN"],
			},
			{ file: API_CONTRACT, roots: ["runtimeBoardColumnIdSchema"] },
		],
	},
	// state-migration
	{
		versionConstant: "FILE_EXCHANGE_MANIFEST_SCHEMA_VERSION",
		sources: [
			{
				file: "src/file-exchange/file-exchange-contract.ts",
				roots: ["fileExchangeOutboxManifestSchema", "fileExchangeInboxManifestSchema"],
			},
		],
	},
	{
		versionConstant: "PACKAGED_BROWSER_ACCEPTANCE_RECEIPT_SCHEMA_VERSION",
		sources: [
			{
				file: "src/core/packaged-browser-acceptance-receipt-contract.ts",
				roots: ["packagedBrowserAcceptanceReceiptSchema"],
			},
		],
	},
	{
		versionConstant: "TASK_CAPSULE_SCHEMA_VERSION",
		sources: [
			{ file: "src/core/task-capsule-contract.ts", roots: "all" },
			{
				file: "src/core/harness-portability-contract.ts",
				roots: ["harnessPortabilityTierSchema", "harnessSessionContinuationExpectationSchema"],
			},
			{
				file: "src/core/peer-task-claim-contract.ts",
				roots: ["peerInstanceDisplayReferenceSchema", "peerInstanceTaskIncarnationReferenceSchema"],
			},
			{
				file: "src/core/peer-task-claim-protocol-contract.ts",
				roots: [
					"peerTaskPortableArchiveCompressionEncodingSchema",
					"peerTaskReleaseGitMaterialSchema",
					"peerTaskReleaseMaterialBlobSchema",
					"peerTaskReleaseNoticeSchema",
					"peerTaskReleaseTransferModeSchema",
				],
			},
			{ file: "src/core/task-closure-contract.ts", roots: ["taskClosureOutcomeSchema"] },
			{ file: "src/core/peer-kanban-instance-access-contract.ts", roots: ["persistentKanbanInstanceIdSchema"] },
			{
				file: "src/core/peer-kanban-instance-qualified-workspace-id.ts",
				roots: ["PERSISTENT_KANBAN_INSTANCE_ID_PATTERN"],
			},
			{
				file: API_CONTRACT,
				roots: [
					"runtimeBoardColumnIdSchema",
					"runtimeLastAgentConversationUserHandoffObservationSchema",
					"runtimeLastEffectiveAgentConversationActivityObservationSchema",
				],
			},
		],
	},
	{
		// 这个版本只描述三个 facet；会话摘要的其余字段靠「只增可选字段」兼容，不由它管。
		versionConstant: "SESSION_SUMMARY_SCHEMA_VERSION",
		sources: [
			{ file: "src/core/session-activity.ts", roots: ["SessionFacets"] },
			{
				file: API_CONTRACT,
				roots: ["RuntimeTaskSessionTurnOwner", "RuntimeTaskSessionLiveness", "RuntimeTaskSessionUserTurnKind"],
			},
		],
	},
	{
		versionConstant: "TERMINAL_SESSION_ADOPTION_RECORD_SCHEMA_VERSION",
		sources: [
			{
				file: "src/terminal/terminal-session-adoption-record-for-runtime-restart.ts",
				roots: ["TerminalSessionAdoptionRecord"],
			},
		],
		untrackedImports: [
			{ names: ["RuntimeTaskSessionSummary"], reason: BOARD_AND_SESSION_STRUCTURE_REASON },
			{
				names: ["ActiveProcessState"],
				reason: "携带哪些字段已由本文件的字段名清单计入指纹；完整的进程状态含大量不落盘的内存字段",
			},
		],
	},
	{
		versionConstant: "MIGRATION_COVERAGE_EXCLUSION_POLICY_SCHEMA_VERSION",
		sources: [
			{
				file: "src/peer-kanban-instance-access/migration-coverage-exclusion-policy.ts",
				roots: ["MigrationCoverageExclusionPolicyDocument"],
			},
		],
	},
	{
		versionConstant: "INTER_WORK_UNIT_RELATION_LEDGER_SCHEMA_VERSION",
		sources: [
			{
				file: "src/inter-work-unit-relation-ledger/inter-work-unit-relation-ledger-database-worker.mjs",
				roots: "sql-ddl",
			},
		],
	},
	{
		versionConstant: "SCHEMA_VERSION",
		sources: [
			{ file: "src/task-incident-event-archive/task-incident-event-archive-database-worker.mjs", roots: "sql-ddl" },
		],
	},
	{
		versionConstant: "INDEX_VERSION",
		sources: [{ file: "src/state/workspace-state.ts", roots: ["workspaceIndexFileSchema"] }],
	},
	{
		versionConstant: "AGENT_SESSION_IDLE_COMPACTION_STORE_SCHEMA_VERSION",
		sources: [
			{
				file: "src/state/agent-session-idle-compaction-store.ts",
				roots: ["persistedAgentSessionIdleCompactionFileSchema"],
			},
		],
		untrackedImports: [{ names: ["runtimeAgentIdSchema"], reason: "agent 列表只增不减" }],
	},
	{
		versionConstant: "AGENT_SESSION_RECLAMATION_DEADLINE_SCHEMA_VERSION",
		sources: [
			{
				file: "src/state/agent-session-reclamation-deadline-store.ts",
				roots: ["persistedAgentSessionReclamationDeadlineFileSchema"],
			},
			{
				file: API_CONTRACT,
				roots: ["runtimeAgentResponseGenerationStopSignalConfidenceSchema", "runtimeAgentSessionTransportSchema"],
			},
		],
		untrackedImports: [{ names: ["runtimeAgentIdSchema"], reason: "agent 列表只增不减" }],
	},
	{
		versionConstant: "EXPLORATORY_FINDINGS_SCHEMA_VERSION",
		sources: [
			{ file: "src/state/exploratory-findings-store.ts", roots: ["workspaceExploratoryFindingsStateFileSchema"] },
			{ file: API_CONTRACT, roots: ["runtimeExploratoryFindingEntrySchema"] },
		],
	},
	{
		versionConstant: "AGENT_RAISED_PENDING_USER_DECISION_SCHEMA_VERSION",
		sources: [
			{
				file: "src/state/agent-raised-pending-user-decision-store.ts",
				roots: ["persistedAgentRaisedPendingUserDecisionFileSchema"],
			},
			{ file: "src/core/cockpit-contract.ts", roots: ["cockpitEvidenceSchema", "optionCommentsSchema"] },
			{
				file: API_CONTRACT,
				roots: [
					"injectionLedgerTerminalDeliveryReceiptSchema",
					"runtimeAgentConversationPromptSubmissionAcceptanceSchema",
					"runtimeAgentRaisedDecisionQuestionSchema",
					"runtimeAgentRaisedPendingUserDecisionAnswerDraftSchema",
					"runtimeAgentSessionTransportSchema",
				],
			},
		],
		untrackedImports: [{ names: ["runtimeAgentIdSchema"], reason: "agent 列表只增不减" }],
	},
	{
		versionConstant: "QUEUED_TASK_PROMPT_DELIVERY_HISTORY_RECORD_SCHEMA_VERSION",
		sources: [
			{
				file: "src/state/queued-task-prompt-delivery-history-archive.ts",
				roots: ["queuedTaskPromptDeliveryHistoryRecordSchema"],
			},
			{ file: API_CONTRACT, roots: ["queuedTaskPromptDeliveryEntrySchema"] },
		],
	},
	{
		versionConstant: "PERSISTED_SESSION_CACHE_SCHEMA_VERSION",
		sources: [
			{
				file: "src/agent-session-history/task-conversation-history-cache-store.ts",
				roots: ["persistedSessionCacheDocumentSchema"],
			},
			{ file: API_CONTRACT, roots: ["runtimeCachedTaskConversationHistorySessionSchema"] },
		],
	},
	{
		versionConstant: "TASK_COMMIT_INTEGRATION_PROVENANCE_SCHEMA_VERSION",
		sources: [
			{
				file: "src/workspace/task-commit-integration-provenance.ts",
				roots: ["taskCommitIntegrationProvenanceFileSchema"],
			},
			{
				file: API_CONTRACT,
				roots: [
					"runtimeTaskRetainedCommittedLineChangeHistorySchema",
					"runtimeTaskRetainedCommittedLineChangeCommitSchema",
				],
			},
			{
				file: "src/workspace/task-retained-committed-line-change-statistics.ts",
				roots: ["cachedTaskCommitLineChangeStatisticsSchema"],
			},
		],
	},
	{
		// 投影逻辑（而不只是结构）变化也要升这个版本，指纹只能覆盖结构部分，其余靠 AGENTS.md 的关系账本规则。
		versionConstant: "RECORDED_INTER_WORK_UNIT_RELATION_PROJECTION_TABLE_VERSION",
		sources: [
			{
				file: "src/inter-work-unit-relation-ledger/recorded-inter-work-unit-relation-projection-from-ledger-events.ts",
				roots: ["RecordedInterWorkUnitRelationProjectionState"],
			},
			{
				file: "src/inter-work-unit-relation-ledger/asserted-inter-work-unit-relation-projection-from-ledger-events.ts",
				roots: ["AssertedInterWorkUnitRelationProjectionState"],
			},
			{
				file: "src/inter-work-unit-relation-ledger/conversation-session-ownership-period-projection-from-ledger-events.ts",
				roots: ["ConversationSessionOwnershipProjectionState"],
			},
			{
				file: "src/inter-work-unit-relation-ledger/kanban-board-card-identity-projection-from-ledger-events.ts",
				roots: ["KanbanBoardCardIdentityProjectionState"],
			},
			{
				file: "src/core/inter-work-unit-recorded-relation-projection-contract.ts",
				roots: ["RecordedInterWorkUnitRelation"],
			},
			{
				file: "src/core/inter-work-unit-asserted-relation-kind-registry-contract.ts",
				roots: ["AssertedInterWorkUnitRelation"],
			},
			{ file: API_CONTRACT, roots: ["runtimeTaskAgentSessionInitializationReuseModeSchema"] },
		],
		untrackedImports: [
			{
				names: [
					"AgentConversationSessionIdentityKey",
					"CommittedInterWorkUnitRelationLedgerEvent",
					"InterWorkUnitRelationWorkUnitReference",
					"KanbanActor",
					"KanbanBoardCardWorkUnitQualifiedReference",
					"KanbanWorkUnitOnOtherKanbanInstanceReference",
					"TaskCreationRecord",
					"interWorkUnitRelationWorkUnitReferenceSchema",
					"recordedInterWorkUnitRelationEndpointWorkUnitReferenceSchema",
				],
				reason: "投影原样携带账本事件里的内容；账本只追加，旧事件必须一直可读，不随投影表版本变",
			},
		],
	},
	{
		versionConstant: "DEPLOY_IMPACT_DECLARATION_SCHEMA_VERSION",
		sources: [{ file: "src/cross-device-sync/deploy-impact.ts", roots: ["deployImpactDeclarationSchema"] }],
	},
	{
		versionConstant: "GREEN_ATTESTATION_SCHEMA_VERSION",
		sources: [{ file: "src/cross-device-sync/deploy-impact.ts", roots: ["greenAttestationSchema"] }],
	},
	{
		versionConstant: "RED_CLAIM_SCHEMA_VERSION",
		sources: [{ file: "src/cross-device-sync/coordination.ts", roots: ["redClaimSchema"] }],
	},
	{
		versionConstant: "MAINLINE_TEST_TRAIN_SCHEMA_VERSION",
		sources: [
			{
				file: "src/mainline-test-train/mainline-test-train-watermark-store.ts",
				roots: [
					"mainlineTrainRunRecordSchema",
					"platformWatermarkSlotFileSchema",
					"mainlineTrainWatermarksFileSchema",
				],
			},
		],
	},
	{
		versionConstant: "MAINLINE_TRAIN_TELEMETRY_SIDECAR_SCHEMA_VERSION",
		sources: [
			{
				file: "src/mainline-test-train/mainline-test-train-telemetry-sidecar.ts",
				roots: ["mainlineTrainRunTelemetrySidecarSchema"],
			},
		],
	},
	{
		versionConstant: "TRIAGE_DEPLOY_IMPACT_EVIDENCE_SCHEMA_VERSION",
		sources: [
			{ file: "src/mainline-test-train/triage-deploy-impact-evidence.ts", roots: ["deployImpactEvidenceSchema"] },
			{ file: "src/cross-device-sync/deploy-impact.ts", roots: ["deployImpactCategorySchema"] },
		],
	},
	{
		versionConstant: "REVERIFY_BUDGET_SCHEMA_VERSION",
		sources: [
			{
				file: "src/mainline-test-train/mainline-test-train-health-and-reverify.ts",
				roots: ["reverifyBudgetStoreSchema"],
			},
		],
	},
	{
		versionConstant: "SHARED_VALIDATION_RECEIPT_SCHEMA_VERSION",
		sources: [
			{ file: "src/validation-cache/shared-validation-receipt-store.ts", roots: ["sharedValidationReceiptSchema"] },
		],
	},
	{
		versionConstant: "PENDING_ITEM_FORMAT_VERSION",
		sources: [
			{
				file: "src/dispatched-work-monitoring/pending-item.ts",
				roots: ["PENDING_ITEM_FORMAT_VERSION", "pendingItemSchema"],
			},
			{ file: "src/dispatched-work-monitoring/monitoring-store.ts", roots: ["pendingItemsFileSchema"] },
		],
	},
	{
		versionConstant: "MONITORING_HEARTBEAT_FORMAT_VERSION",
		sources: [{ file: "src/dispatched-work-monitoring/monitoring-store.ts", roots: ["monitoringHeartbeatSchema"] }],
	},
	{
		versionConstant: "SCORECARD_FORMAT_VERSION",
		sources: [{ file: "src/dispatched-work-monitoring/scorecard.ts", roots: ["monitoringScorecardSchema"] }],
	},
	{
		versionConstant: "MONITORING_SUBSCRIPTIONS_FORMAT_VERSION",
		sources: [
			{
				file: "src/dispatched-work-monitoring/subscriptions.ts",
				roots: ["MONITORING_SUBSCRIPTIONS_FORMAT_VERSION", "monitoringSubscriptionsFileSchema"],
			},
		],
	},
	{
		versionConstant: "INCREMENTAL_LEDGER_SCHEMA_VERSION",
		sources: [
			{ file: "src/validation-cache/incremental-full-suite-ledger.ts", roots: ["incrementalFullSuiteLedgerSchema"] },
		],
	},
	{
		versionConstant: "LOCAL_DELEGATION_SCHEMA_VERSION",
		sources: [
			{ file: "src/chair/local.ts", roots: ["journal"] },
			{ file: "src/dispatched-work-monitoring/subscriptions.ts", roots: ["roleSubscriptionSchema"] },
		],
	},
	{
		versionConstant: "CHIEF_TRIAL_SCHEMA_VERSION",
		untrackedImports: [
			{
				names: ["PERSISTENT_KANBAN_INSTANCE_ID_PATTERN", "parseDecisionReference"],
				reason: "现有持久实例标识与决定编号只用于校验本地选择。",
			},
		],
		sources: [
			{ file: "src/chair/trial-config.ts", roots: ["operation"] },
			{ file: "src/chair/trial-owner.ts", roots: "sql-ddl" },
			{ file: "src/chair/trial-evidence.ts", roots: ["evidenceSchema"] },
			{ file: "src/chair/trial-evidence-native.ts", roots: ["windowSchema"] },
			{ file: "src/chair/trial-candidate.ts", roots: ["candidateSchema"] },
		],
	},
	{
		versionConstant: "CHAIR_SCHEMA_VERSION",
		sources: [
			{ file: "src/chair/protocol.ts", roots: ["chairRequest", "receipt"] },
			{ file: "src/chair/owner.ts", roots: "sql-ddl" },
		],
	},
	{
		versionConstant: "CHIEF_HOSTING_SCHEMA_VERSION",
		untrackedImports: [
			{
				names: ["CHIEF_HOSTING_SCHEMA_VERSION", "binding"],
				reason: "board-port 仅转导出这两个声明，实际定义已在同一契约的 grant.ts 来源中登记。",
			},
		],
		sources: [
			{ file: "src/chair/grant.ts", roots: ["binding", "credential"] },
			{ file: "src/chief-of-staff/hosting.ts", roots: ["roster"] },
			{ file: "src/chair/grant.ts", roots: "sql-ddl" },
		],
	},
	{
		versionConstant: "CHIEF_BACKLOG_SCHEMA_VERSION",
		sources: [{ file: "src/chief-of-staff/board-port.ts", roots: "sql-ddl" }],
	},
	{
		versionConstant: "CHIEF_CONVERSATION_SCHEMA_VERSION",
		sources: [
			{ file: "src/chief-of-staff/conversation.ts", roots: ["conversationSchema"] },
			{ file: "src/chief-of-staff/topics.ts", roots: ["topic", "brief", "reservation", "requestCard"] },
		],
	},
	{
		versionConstant: "SELF_REFLECTION_SCHEMA_VERSION",
		sources: [
			{ file: "src/core/self-reflection-contract.ts", roots: ["reflectionConfigSchema", "reflectionReportSchema"] },
			{ file: "src/self-reflection/store.ts", roots: "sql-ddl" },
		],
	},
	{
		versionConstant: "BROWSER_UTTERANCE_SCHEMA_VERSION",
		sources: [{ file: "src/user-intent-records/browser-records.ts", roots: ["browserRecordSchema"] }],
	},
	{
		// 「原话与决定」的本机记录：目录布局和每一类只追加记录的形状。
		versionConstant: "USER_INTENT_RECORDS_FORMAT_VERSION",
		sources: [
			{ file: "src/user-intent-records/records-storage.ts", roots: ["recordsPaths"] },
			{ file: "src/user-intent-records/cockpit-backfill.ts", roots: ["progressSchema"] },
			{
				file: "src/user-intent-records/utterance-index.ts",
				roots: ["utteranceRecordSchema", "utteranceRetractionRecordSchema"],
			},
			{ file: "src/user-intent-records/decision-ledger.ts", roots: ["decisionChangeRecordSchema"] },
			{ file: "src/user-intent-records/task-decision-dependencies.ts", roots: ["dependencyRecordSchema"] },
			{ file: "src/user-intent-records/revision-notifications.ts", roots: ["notificationRecordSchema"] },
			{ file: "src/user-intent-records/pending-items.ts", roots: ["pendingItemRecordSchema"] },
			{ file: "src/user-intent-records/utterance-collector.ts", roots: ["UtteranceCoverageFile"] },
			{ file: "src/user-intent-records/utterance-collection.ts", roots: ["UtteranceExclusionReason"] },
		],
	},
];

/** 已登记的结构指纹；由 record-versioned-contract-shapes.ts 写入，不手改。 */
export const VERSIONED_CONTRACT_SHAPES_FILE = "test/versioned-contracts/versioned-contract-shapes.json";
