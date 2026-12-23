import {
	ASSERTED_INTER_WORK_UNIT_RELATION_KIND_REGISTRY,
	type AssertedInterWorkUnitReferenceRelationKind,
} from "@runtime-inter-work-unit-asserted-relation-kind-registry-contract";

// 关系图与卡片预览共用的简体中文品种标签；关系方向由各呈现面显式表达。
export const REFERENCE_RELATION_LABELS: Record<string, string> = {
	reference_fixes_defects_in_produced_outputs_of: "修复交付物",
	reference_diagnoses_agent_execution_trajectory_of: "Trajectory 诊断",
	reference_concerns_behavior_or_state_of: "关注行为或状态（旧关系）",
	reference_verifies_claims_of: "核验主张（旧关系）",
	reference_reuses_produced_outputs_of: "复用产物",
	reference_requirement_originates_from: "需求源自",
	reference_is_cross_repository_counterpart_with: "跨 project 对应",
	reference_is_generally_related_with: "普通关联",
};

export const MANUALLY_SELECTABLE_TASK_REFERENCE_RELATION_KINDS = [
	"reference_is_generally_related_with",
	"reference_fixes_defects_in_produced_outputs_of",
	"reference_diagnoses_agent_execution_trajectory_of",
	"reference_reuses_produced_outputs_of",
	"reference_requirement_originates_from",
	"reference_is_cross_repository_counterpart_with",
] as const satisfies readonly AssertedInterWorkUnitReferenceRelationKind[];

const REFERENCE_RELATION_DIRECTION_LABELS: Record<
	AssertedInterWorkUnitReferenceRelationKind,
	readonly [string, string]
> = {
	reference_fixes_defects_in_produced_outputs_of: ["修复其交付物 →", "← 交付物由其修复"],
	reference_diagnoses_agent_execution_trajectory_of: ["诊断其 Trajectory →", "← Trajectory 由其诊断"],
	reference_reuses_produced_outputs_of: ["复用其产物 →", "← 产物被其复用"],
	reference_requirement_originates_from: ["需求源自 →", "← 其需求源自本 Task"],
	reference_is_cross_repository_counterpart_with: ["跨 project 对应（无方向）", "跨 project 对应（无方向）"],
	reference_is_generally_related_with: ["普通关联（无方向，默认）", "普通关联（无方向，默认）"],
	reference_concerns_behavior_or_state_of: ["关注其行为或状态（旧关系）→", "← 行为或状态由其关注（旧关系）"],
	reference_verifies_claims_of: ["核验其主张（旧关系）→", "← 主张由其核验（旧关系）"],
};

export function isReferenceRelationUndirected(relationKind: string): boolean {
	return (
		ASSERTED_INTER_WORK_UNIT_RELATION_KIND_REGISTRY[relationKind as AssertedInterWorkUnitReferenceRelationKind]
			?.relationEndpointSymmetry === "symmetric_unordered_endpoint_pair"
	);
}

export function getReferenceRelationDisplayLabel(
	relationKind: string,
	assertedRelationKindSpecificAttributes?: Record<string, unknown>,
): string {
	if (
		relationKind === "reference_concerns_behavior_or_state_of" &&
		assertedRelationKindSpecificAttributes?.concernNature === "checks_scope_overlap_with"
	)
		return "工作范围重叠";
	return RELATION_GRAPH_LABELS[relationKind] ?? relationKind;
}

export function getReferenceRelationDirectionLabel(
	relationKind: AssertedInterWorkUnitReferenceRelationKind,
	currentTaskIsStatementSubject: boolean,
	assertedRelationKindSpecificAttributes?: Record<string, unknown>,
): string {
	if (
		relationKind === "reference_concerns_behavior_or_state_of" &&
		assertedRelationKindSpecificAttributes?.concernNature === "checks_scope_overlap_with"
	)
		return currentTaskIsStatementSubject ? "工作范围重叠 →" : "← 工作范围重叠";
	return REFERENCE_RELATION_DIRECTION_LABELS[relationKind][currentTaskIsStatementSubject ? 0 : 1];
}

export function getReferenceRelationDirectionSelectionValue(
	relationKind: string,
	currentTaskIsStatementSubject: boolean,
): string {
	return currentTaskIsStatementSubject || isReferenceRelationUndirected(relationKind)
		? relationKind
		: `${relationKind}:inverse`;
}
export const RELATION_GRAPH_LABELS: Record<string, string> = {
	...REFERENCE_RELATION_LABELS,
	provenance_created_by: "创建来源",
	provenance_split_from_side_conversation_of: "侧会话分出来源",
	provenance_claimed_across_kanban_instances_from: "跨设备认领接续",
	provenance_resumed_and_adopted_conversation_session_of: "续用会话来源",
	provenance_forked_conversation_session_of: "派生会话来源",
	interaction_agent_session_dispatched_or_controlled_by: "会话受其调度",
	interaction_requirements_amended_by: "需求由其修订",
	interaction_execution_configuration_changed_by: "配置由其修改",
	interaction_board_lifecycle_transitioned_by: "状态由其迁移",
	// 10d58：跨设备来源的标注（不是关系种类，记录型关系专有属性上的标记）。
	work_unit_on_other_kanban_instance: "跨设备",
	anchor_identity_declared_by_other_kanban_instance_unverified: "对方设备自述，未核实",
	creation_origin_imported_from_source_kanban_instance_at_claim: "认领导入",
	asserted_relation_imported_from_source_kanban_instance_at_claim: "认领时从来源设备导入",
};

const COMPACT_REFERENCE_RELATION_DIRECTION_LABELS: Record<
	AssertedInterWorkUnitReferenceRelationKind,
	readonly [string, string]
> = {
	reference_fixes_defects_in_produced_outputs_of: ["修复交付物 →", "← 交付物由其修复"],
	reference_diagnoses_agent_execution_trajectory_of: ["诊断 Trajectory →", "← Trajectory 由其诊断"],
	reference_reuses_produced_outputs_of: ["复用产物 →", "← 产物被其复用"],
	reference_requirement_originates_from: ["需求源自 →", "← 需求源自本任务"],
	reference_is_cross_repository_counterpart_with: ["跨 project 对应", "跨 project 对应"],
	reference_is_generally_related_with: ["普通关联", "普通关联"],
	reference_concerns_behavior_or_state_of: ["关注行为或状态 →", "← 行为或状态由其关注"],
	reference_verifies_claims_of: ["核验主张 →", "← 主张由其核验"],
};

const RECORDED_RELATION_DIRECTION_LABELS: Record<string, readonly [string, string]> = {
	provenance_created_by: ["← 创建来源", "创建了 →"],
	provenance_split_from_side_conversation_of: ["← 侧会话分出", "分出侧会话 →"],
	provenance_claimed_across_kanban_instances_from: ["← 跨设备认领接续", "跨设备被认领 →"],
	provenance_resumed_and_adopted_conversation_session_of: ["← 续用会话", "会话被续用 →"],
	provenance_forked_conversation_session_of: ["← 派生会话", "派生出会话 →"],
	interaction_agent_session_dispatched_or_controlled_by: ["← 会话受其调度", "调度其会话 →"],
	interaction_requirements_amended_by: ["← 需求由其修订", "修订其需求 →"],
	interaction_execution_configuration_changed_by: ["← 配置由其修改", "修改其配置 →"],
	interaction_board_lifecycle_transitioned_by: ["← 状态由其迁移", "迁移其状态 →"],
};

export function getCompactReferenceRelationDirectionLabel(
	relationKind: string,
	currentTaskIsStatementSubject: boolean,
	assertedRelationKindSpecificAttributes?: Record<string, unknown>,
): string | null {
	if (
		relationKind === "reference_concerns_behavior_or_state_of" &&
		assertedRelationKindSpecificAttributes?.concernNature === "checks_scope_overlap_with"
	)
		return currentTaskIsStatementSubject ? "工作范围重叠 →" : "← 工作范围重叠";
	const pair = COMPACT_REFERENCE_RELATION_DIRECTION_LABELS[relationKind as AssertedInterWorkUnitReferenceRelationKind];
	if (!pair) return null;
	return pair[currentTaskIsStatementSubject ? 0 : 1];
}

export function getRecordedRelationDirectionLabel(
	relationKind: string,
	currentTaskIsStatementSubject: boolean,
): string {
	const pair = RECORDED_RELATION_DIRECTION_LABELS[relationKind];
	if (!pair) return RELATION_GRAPH_LABELS[relationKind] ?? relationKind;
	return pair[currentTaskIsStatementSubject ? 0 : 1];
}

export interface RelationBoardStagePresentation {
	label: string;
	dotColorCssVar: string;
	pillClassName: string;
	isMutedTerminal: boolean;
}

export function resolveRelationBoardStagePresentation(input: {
	lastKnownBoardColumnId: string | null | undefined;
	isTombstone?: boolean;
}): RelationBoardStagePresentation | null {
	if (input.isTombstone) {
		return {
			label: "墓碑 · 已永久删除",
			dotColorCssVar: "var(--color-status-red)",
			pillClassName: "border-status-red/30 bg-status-red/12 text-status-red",
			isMutedTerminal: true,
		};
	}
	switch (input.lastKnownBoardColumnId) {
		case "backlog":
			return {
				label: "Backlog",
				dotColorCssVar: "var(--color-text-tertiary)",
				pillClassName: "border-border-bright bg-surface-3 text-text-secondary",
				isMutedTerminal: false,
			};
		case "in_progress":
			return {
				label: "In Progress",
				dotColorCssVar: "var(--color-status-blue)",
				pillClassName: "border-status-blue/30 bg-status-blue/12 text-status-blue",
				isMutedTerminal: false,
			};
		case "review":
			return {
				label: "Review",
				dotColorCssVar: "var(--color-status-orange)",
				pillClassName: "border-status-orange/30 bg-status-orange/14 text-status-orange",
				isMutedTerminal: false,
			};
		case "validation":
			return {
				label: "Validation",
				dotColorCssVar: "var(--color-status-cyan)",
				pillClassName: "border-status-cyan/30 bg-status-cyan/12 text-status-cyan",
				isMutedTerminal: false,
			};
		case "trash":
			return {
				label: "Done",
				dotColorCssVar: "var(--color-status-green)",
				pillClassName: "border-status-green/30 bg-status-green/12 text-status-green",
				isMutedTerminal: true,
			};
		default:
			return null;
	}
}
