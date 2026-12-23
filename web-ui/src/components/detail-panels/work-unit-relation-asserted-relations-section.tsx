// dd2db 2.1：Relations 面板里的「语义关联」区块——当前卡一度邻域里生效中的断言型（参照）关系。
// 分组与标签在 work-unit-asserted-relation-neighborhood-presentation-model 里算好，这里负责渲染：
// - (a)「语义关联」：本卡断言的、或经用户 / 独立核验确认的；
// - (b)「他方单方面声明 · 未确认」：别的工作单元单方面声明的，理由按引用数据展示（那是别的 agent 写的话）；
// - 普通关联默认折叠。
// 每行的「撤销」只展开两个选项；选项按钮的 onClick 才是撤销决策（点击事件原样交给传输层，runtime 据此拒绝合成点击）。
// 刻意不用 Radix 菜单承载选项：菜单项的键盘激活走程序化 click，isTrusted 为 false，会被 runtime 当成合成事件拒绝。

import type { RelationAssertionRevocationReason } from "@runtime-inter-work-unit-relation-assertion-lifecycle-event-contract";
import { ChevronDown, ChevronRight, Undo2 } from "lucide-react";
import { type MouseEvent, type ReactElement, useState } from "react";
import {
	formatEpochMsAsUtcMinuteForRelationTooltip,
	RelationNeighborhoodSectionHeading,
	RelationNeighborWorkUnitReference,
	RelationStatusBadge,
} from "@/components/detail-panels/work-unit-relation-neighborhood-panel-neighbor-reference-and-badges";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import type { WorkUnitRelationNeighborhoodPanelController } from "@/hooks/use-work-unit-relation-neighborhood-panel-of-kanban-board-card";
import type {
	AssertedRelationDecisionSourceCategory,
	AssertedRelationRowFromPanelSubjectPerspective,
	WorkUnitAssertedRelationNeighborhoodPresentation,
} from "@/hooks/work-unit-asserted-relation-neighborhood-presentation-model";
import {
	getCompactReferenceRelationDirectionLabel,
	RELATION_GRAPH_LABELS,
} from "@/hooks/work-unit-relation-kind-display-labels";

export const ASSERTED_RELATIONS_GROUP_TITLE_FOR_ASSERTED_OR_CONFIRMED = "语义关联";
export const ASSERTED_RELATIONS_GROUP_TITLE_FOR_UNILATERAL_DECLARATIONS = "他方单方面声明 · 未确认";

const DECISION_SOURCE_BADGE_CLASS_NAME_BY_DECISION_SOURCE_CATEGORY: Record<
	AssertedRelationDecisionSourceCategory,
	string
> = {
	asserted_directly_by_user_in_web_ui: "bg-status-blue/15 text-status-blue",
	confirmed_by_user_in_web_ui: "bg-status-blue/15 text-status-blue",
	independently_verified_by_automated_verifier: "bg-status-green/15 text-status-green",
	agent_assertion_not_reviewed_by_user: "bg-surface-3 text-text-secondary",
};

const DECISION_SOURCE_DISPLAY_LABEL_ZH: Record<AssertedRelationDecisionSourceCategory, string> = {
	asserted_directly_by_user_in_web_ui: "你添加",
	confirmed_by_user_in_web_ui: "你已确认",
	independently_verified_by_automated_verifier: "独立核验通过",
	agent_assertion_not_reviewed_by_user: "Agent 声明 · 待审阅",
};

const ATTRIBUTE_LABEL_ZH_BY_KEY: Record<string, string> = {
	concernedAspectSummary: "关注方面",
	concernNature: "性质",
	claimsUnderVerification: "待核验主张",
	reusedOutputSummary: "复用产物",
	reusedOutputPointers: "复用指针",
	originatedRequirementPortionSummary: "源自需求",
	sharedCrossRepositoryContractPointer: "共享契约",
	relatednessRationaleOneSentence: "关联说明",
};

function resolveAssertedRelationBadgeToneClass(relationKind: string, isUnilateral: boolean): string {
	if (isUnilateral) return "bg-status-orange/15 text-status-orange";
	switch (relationKind) {
		case "reference_fixes_defects_in_produced_outputs_of":
			return "bg-status-purple/15 text-status-purple";
		case "reference_diagnoses_agent_execution_trajectory_of":
			return "bg-status-orange/15 text-status-orange";
		case "reference_reuses_produced_outputs_of":
			return "bg-status-cyan/15 text-status-cyan";
		case "reference_requirement_originates_from":
			return "bg-status-blue/15 text-status-blue";
		case "reference_is_cross_repository_counterpart_with":
			return "bg-status-purple/15 text-status-purple";
		default:
			return "bg-surface-3 text-text-secondary";
	}
}

// 两个撤销选项（RELATION_ASSERTION_REVOCATION_REASONS 的全部取值，顺序即展示顺序）。
const RELATION_ASSERTION_REVOCATION_CHOICES: ReadonlyArray<{
	relationAssertionRevocationReason: RelationAssertionRevocationReason;
	revocationChoiceLabel: string;
	revocationChoiceExplanation: string;
}> = [
	{
		relationAssertionRevocationReason: "relation_ended_naturally",
		revocationChoiceLabel: "关系已结束",
		revocationChoiceExplanation: "关系自然结束，不留抑制记录。",
	},
	{
		relationAssertionRevocationReason: "relation_was_incorrect",
		revocationChoiceLabel: "关系有误",
		revocationChoiceExplanation: "Kanban 会记住你的拒绝：除非提供新证据或任一方需求变化，Agent 不会再次声明。",
	},
];

function formatImportedAsserterDisplayLabelZh(rawLabel: string): string {
	if (rawLabel.startsWith("the user on ")) return `${rawLabel.slice("the user on ".length)} 上的用户`;
	if (rawLabel.startsWith("an agent on ")) return `${rawLabel.slice("an agent on ".length)} 上的 Agent`;
	if (rawLabel.startsWith("Kanban on ")) return `${rawLabel.slice("Kanban on ".length)} 上的 Kanban`;
	return rawLabel;
}

function AssertedRelationAsserterLabel({
	assertedRelationRow,
	controller,
}: {
	assertedRelationRow: AssertedRelationRowFromPanelSubjectPerspective;
	controller: WorkUnitRelationNeighborhoodPanelController;
}): ReactElement | null {
	const relationAsserter = assertedRelationRow.relationAsserter;
	switch (relationAsserter.relationAsserterKind) {
		case "web_ui_user":
			// 决策来源标签已经写着「你添加」时不重复。
			return assertedRelationRow.assertedRelationDecisionSourceCategory ===
				"asserted_directly_by_user_in_web_ui" ? null : (
				<span>你添加</span>
			);
		case "panel_subject_work_unit":
			return <span>本任务声明</span>;
		case "other_work_unit":
			return (
				<span className="inline-flex flex-wrap items-center gap-1">
					由
					<RelationNeighborWorkUnitReference
						compactInline
						neighbor={relationAsserter.relationAsserterNeighbor}
						openNeighborKanbanBoardCardInItsProject={controller.openNeighborKanbanBoardCardInItsProject}
					/>
					声明
				</span>
			);
		default:
			return (
				<span>由 {formatImportedAsserterDisplayLabelZh(relationAsserter.relationAsserterDisplayLabel)} 声明</span>
			);
	}
}

function AssertedRelationRationale({
	assertedRelationRow,
}: {
	assertedRelationRow: AssertedRelationRowFromPanelSubjectPerspective;
}): ReactElement {
	const [isExpanded, setIsExpanded] = useState(false);
	const rationaleText = assertedRelationRow.relationAssertionRationaleOneSentence.trim();
	if (!rationaleText) return <></>;
	if (assertedRelationRow.isUnilaterallyDeclaredByAnotherWorkUnitWithoutConfirmation) {
		// 别的 agent 写的话：按引用数据展示（引号 + 引用块），明确不是面板自己的说明文字。
		return (
			<figure className="mt-1">
				<figcaption className="text-[10.5px] text-text-tertiary">引用自他方任务的理由（非系统事实）：</figcaption>
				<blockquote
					className="mt-0.5 border-l-2 border-status-orange/70 pl-2 text-[11px] italic break-words text-text-secondary"
					data-quoted-rationale-from-another-work-unit=""
				>
					“{rationaleText}”
				</blockquote>
			</figure>
		);
	}
	const isLongRationale = rationaleText.length > 72;
	if (!isLongRationale) {
		return <div className="mt-0.5 break-words text-[11px] text-text-secondary">理由：{rationaleText}</div>;
	}
	return (
		<button
			type="button"
			onClick={() => setIsExpanded((current) => !current)}
			aria-expanded={isExpanded}
			className={cn(
				"mt-0.5 block w-full text-left text-[11px] text-text-secondary hover:text-text-primary",
				isExpanded ? "break-words" : "truncate",
			)}
		>
			{isExpanded ? "▾" : "▸"} 理由：{rationaleText}
		</button>
	);
}

function AssertedRelationRow({
	assertedRelationRow,
	panelSubjectSelfReferenceInSentence,
	controller,
}: {
	assertedRelationRow: AssertedRelationRowFromPanelSubjectPerspective;
	panelSubjectSelfReferenceInSentence: string;
	controller: WorkUnitRelationNeighborhoodPanelController;
}): ReactElement {
	const [isRevocationChoiceListExpanded, setIsRevocationChoiceListExpanded] = useState(false);
	const isRevocationInFlight = controller.relationIdsWithAssertionRevocationInFlight.has(
		assertedRelationRow.relationId,
	);
	const isUnilateral = assertedRelationRow.isUnilaterallyDeclaredByAnotherWorkUnitWithoutConfirmation;
	const currentTaskIsSubject =
		assertedRelationRow.panelSubjectRoleInRelationStatement === "relation_statement_subject";
	const compactDirectionLabel = getCompactReferenceRelationDirectionLabel(
		assertedRelationRow.relationKind,
		currentTaskIsSubject,
		assertedRelationRow.rawAssertedRelationKindSpecificAttributes,
	);
	const relationDirectionLabel =
		compactDirectionLabel ??
		`${panelSubjectSelfReferenceInSentence} ${assertedRelationRow.readingPhraseFromPanelSubjectPerspective}`;
	return (
		<div
			className={cn(
				"group rounded-md border border-border bg-surface-2 px-2.5 py-1.5 transition-colors hover:border-border-bright",
				isUnilateral && "border-l-2 border-l-status-orange bg-status-orange/5",
			)}
			data-asserted-relation-id={assertedRelationRow.relationId}
			title={`首次 ${formatEpochMsAsUtcMinuteForRelationTooltip(assertedRelationRow.relationFirstEstablishedAt)} · 最近 ${formatEpochMsAsUtcMinuteForRelationTooltip(assertedRelationRow.relationLastUpdatedAt)}`}
		>
			<div className="flex items-start gap-1.5">
				<div className="min-w-0 flex-1 text-xs leading-5">
					<div className="flex flex-wrap items-center gap-1.5">
						<RelationStatusBadge
							className={resolveAssertedRelationBadgeToneClass(assertedRelationRow.relationKind, isUnilateral)}
						>
							{relationDirectionLabel}
						</RelationStatusBadge>
						<RelationNeighborWorkUnitReference
							neighbor={assertedRelationRow.counterpartNeighbor}
							openNeighborKanbanBoardCardInItsProject={controller.openNeighborKanbanBoardCardInItsProject}
						/>
					</div>
					<div className="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-text-tertiary">
						<RelationStatusBadge
							className={
								DECISION_SOURCE_BADGE_CLASS_NAME_BY_DECISION_SOURCE_CATEGORY[
									assertedRelationRow.assertedRelationDecisionSourceCategory
								]
							}
						>
							{DECISION_SOURCE_DISPLAY_LABEL_ZH[assertedRelationRow.assertedRelationDecisionSourceCategory]}
						</RelationStatusBadge>
						{assertedRelationRow.importedFromSourceKanbanInstanceDisplayName ? (
							// 两张卡都认领到了本机：关系照来源上的决定重建，决策来源标签显示的是来源上的决定。
							<RelationStatusBadge className="bg-status-purple/15 text-status-purple">
								{RELATION_GRAPH_LABELS.asserted_relation_imported_from_source_kanban_instance_at_claim}：
								{assertedRelationRow.importedFromSourceKanbanInstanceDisplayName}
							</RelationStatusBadge>
						) : null}
						<AssertedRelationAsserterLabel assertedRelationRow={assertedRelationRow} controller={controller} />
						{assertedRelationRow.otherAgentWorkUnitNeighborsThatMergedContentByReassertion.length > 0 ? (
							// 对称关系被对端 agent 重断言并入过内容：如实列出，免得整条关系看起来只归首个断言方。
							<span className="inline-flex flex-wrap items-center gap-1">
								· 另由
								{assertedRelationRow.otherAgentWorkUnitNeighborsThatMergedContentByReassertion.map(
									(neighbor) => (
										<RelationNeighborWorkUnitReference
											compactInline
											key={neighbor.neighborWorkUnitKey}
											neighbor={neighbor}
											openNeighborKanbanBoardCardInItsProject={
												controller.openNeighborKanbanBoardCardInItsProject
											}
										/>
									),
								)}
								声明
							</span>
						) : null}
						{assertedRelationRow.isRelationKindRecognizedByThisWebUi ? null : (
							<RelationStatusBadge className="bg-status-orange/15 text-status-orange">
								本版界面不认识这个关系种类
							</RelationStatusBadge>
						)}
					</div>
					{assertedRelationRow.assertedRelationKindSpecificAttributeSummaryEntries.map((attributeSummaryEntry) => (
						<div
							key={attributeSummaryEntry.attributeKey}
							className="mt-0.5 break-words text-[11px] text-text-secondary"
						>
							<span className="text-text-tertiary">
								{ATTRIBUTE_LABEL_ZH_BY_KEY[attributeSummaryEntry.attributeKey] ??
									attributeSummaryEntry.attributeDisplayLabel}
								：
							</span>
							{attributeSummaryEntry.attributeDisplayValues.join("；")}
						</div>
					))}
					{assertedRelationRow.relationAssertionEvidencePointers.length > 0 ? (
						<div className="mt-0.5 break-words text-[11px] text-text-secondary">
							<span className="text-text-tertiary">证据：</span>
							{assertedRelationRow.relationAssertionEvidencePointers.join(", ")}
						</div>
					) : null}
					<AssertedRelationRationale assertedRelationRow={assertedRelationRow} />
				</div>
				<Button
					variant="ghost"
					size="xs"
					className="shrink-0 opacity-75 group-hover:opacity-100"
					icon={isRevocationInFlight ? <Spinner size={11} /> : <Undo2 size={12} />}
					aria-label="撤销这条关系"
					aria-expanded={isRevocationChoiceListExpanded}
					title="撤销这条关系"
					disabled={isRevocationInFlight}
					onClick={() => setIsRevocationChoiceListExpanded((current) => !current)}
				/>
			</div>
			{isRevocationChoiceListExpanded ? (
				<div
					role="group"
					aria-label="为什么撤销这条关系？"
					className="mt-1.5 flex flex-col gap-1.5 rounded-md border border-border-bright bg-surface-1 p-2 text-[11px]"
				>
					{RELATION_ASSERTION_REVOCATION_CHOICES.map((revocationChoice) => {
						const revocationChoiceClickHandler =
							controller.createEffectiveRelationAssertionRevocationChoiceClickHandler(
								assertedRelationRow.relationId,
								revocationChoice.relationAssertionRevocationReason,
							);
						return (
							<div key={revocationChoice.relationAssertionRevocationReason} className="flex items-start gap-1.5">
								<Button
									variant={
										revocationChoice.relationAssertionRevocationReason === "relation_was_incorrect"
											? "danger"
											: "default"
									}
									size="xs"
									className="shrink-0 px-1.5"
									onClick={(revocationChoiceClickEvent: MouseEvent<HTMLButtonElement>) => {
										setIsRevocationChoiceListExpanded(false);
										revocationChoiceClickHandler(revocationChoiceClickEvent);
									}}
								>
									{revocationChoice.revocationChoiceLabel}
								</Button>
								<span className="text-text-secondary">{revocationChoice.revocationChoiceExplanation}</span>
							</div>
						);
					})}
					<div>
						<Button variant="ghost" size="xs" onClick={() => setIsRevocationChoiceListExpanded(false)}>
							取消
						</Button>
					</div>
				</div>
			) : null}
		</div>
	);
}

export function WorkUnitRelationAssertedRelationsSection({
	assertedRelationNeighborhoodPresentation,
	panelSubjectSelfReferenceInSentence,
	controller,
}: {
	assertedRelationNeighborhoodPresentation: WorkUnitAssertedRelationNeighborhoodPresentation;
	panelSubjectSelfReferenceInSentence: string;
	controller: WorkUnitRelationNeighborhoodPanelController;
}): ReactElement | null {
	const [isCollapsedByDefaultGroupExpanded, setIsCollapsedByDefaultGroupExpanded] = useState(false);
	const {
		assertedByPanelSubjectOrConfirmedRelationRows,
		unilaterallyDeclaredByAnotherWorkUnitRelationRows,
		collapsedByDefaultRelationRows,
	} = assertedRelationNeighborhoodPresentation;
	if (assertedRelationNeighborhoodPresentation.effectiveAssertedRelationCount === 0) {
		return null;
	}
	const renderAssertedRelationRow = (assertedRelationRow: AssertedRelationRowFromPanelSubjectPerspective) => (
		<AssertedRelationRow
			key={assertedRelationRow.relationId}
			assertedRelationRow={assertedRelationRow}
			panelSubjectSelfReferenceInSentence={panelSubjectSelfReferenceInSentence}
			controller={controller}
		/>
	);
	return (
		<section aria-label="语义关联" className="flex flex-col gap-2">
			{unilaterallyDeclaredByAnotherWorkUnitRelationRows.length > 0 ? (
				<section aria-label={ASSERTED_RELATIONS_GROUP_TITLE_FOR_UNILATERAL_DECLARATIONS}>
					<RelationNeighborhoodSectionHeading>
						<span className="text-status-orange">
							{ASSERTED_RELATIONS_GROUP_TITLE_FOR_UNILATERAL_DECLARATIONS}（
							{unilaterallyDeclaredByAnotherWorkUnitRelationRows.length}）
						</span>
					</RelationNeighborhoodSectionHeading>
					<div className="flex flex-col gap-1.5">
						{unilaterallyDeclaredByAnotherWorkUnitRelationRows.map(renderAssertedRelationRow)}
					</div>
				</section>
			) : null}
			{assertedByPanelSubjectOrConfirmedRelationRows.length > 0 ? (
				<section aria-label={ASSERTED_RELATIONS_GROUP_TITLE_FOR_ASSERTED_OR_CONFIRMED}>
					<RelationNeighborhoodSectionHeading>
						<span>
							{ASSERTED_RELATIONS_GROUP_TITLE_FOR_ASSERTED_OR_CONFIRMED}（
							{assertedByPanelSubjectOrConfirmedRelationRows.length}）
						</span>
					</RelationNeighborhoodSectionHeading>
					<div className="flex flex-col gap-1.5">
						{assertedByPanelSubjectOrConfirmedRelationRows.map(renderAssertedRelationRow)}
					</div>
				</section>
			) : null}
			{collapsedByDefaultRelationRows.length > 0 ? (
				<section aria-label="默认折叠的普通关联">
					<button
						type="button"
						onClick={() => setIsCollapsedByDefaultGroupExpanded((current) => !current)}
						aria-expanded={isCollapsedByDefaultGroupExpanded}
						aria-label={`默认折叠的普通关联：${collapsedByDefaultRelationRows.length} 条`}
						className="inline-flex items-center gap-1 rounded-full border border-border bg-surface-2 px-2.5 py-0.5 text-[11px] text-text-secondary hover:border-border-bright hover:bg-surface-3 hover:text-text-primary"
					>
						{isCollapsedByDefaultGroupExpanded ? (
							<ChevronDown size={11} className="shrink-0 text-text-tertiary" />
						) : (
							<ChevronRight size={11} className="shrink-0 text-text-tertiary" />
						)}
						<span>普通关联 · {collapsedByDefaultRelationRows.length}</span>
					</button>
					{isCollapsedByDefaultGroupExpanded ? (
						<div className="mt-1.5 flex flex-col gap-1.5">
							{collapsedByDefaultRelationRows.map(renderAssertedRelationRow)}
						</div>
					) : null}
				</section>
			) : null}
		</section>
	);
}
