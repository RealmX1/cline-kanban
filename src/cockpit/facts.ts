import type { CockpitItem, CockpitTarget } from "../core/api-contract";
import { isPostDeployVerificationTaskAwaitingVerification } from "../core/post-deploy-verification-task-closed-and-awaiting-verification-predicates";
import {
	findActiveDeploymentGroupOfWorkspace,
	findPostDeployVerificationTaskFollowingCarriedForwardChain,
	getLegacyGuidedVerificationStatePath,
	getPostDeployVerificationStatePath,
	readPostDeployVerificationStateSnapshot,
} from "../deployment/post-deploy-verification-state";
import { postDeployVerificationDeploymentGroupContentVersion } from "../deployment/post-deploy-verification-workspace-overview";
import type { readCockpitPatrol } from "../user-intent-records/cockpit-projection";
import {
	DECISION_STRENGTH_LABELS,
	type DecisionVersionView,
	type DecisionView,
} from "../user-intent-records/decision-ledger";
import { fileExists } from "../user-intent-records/records-storage";
import { base, identity } from "./projection";

type Entry = NonNullable<Awaited<ReturnType<typeof readCockpitPatrol>>>[number];
export function patrolItem({ p, notification: n }: Entry, instanceId: string | null, now: number): CockpitItem {
	const { occurrenceCount, firstObservedAt, lastObservedAt, observedAt: _observedAt, ...facts } = p;
	const item = base("patrol", instanceId, p.itemId, p.itemId, identity(facts, n?.notificationId), now);
	item.headline = p.summary;
	item.eventAt = Date.parse(firstObservedAt);
	item.sourceRef.decisionReferences = n ? [n.dependedReference, n.changedTo] : p.decisionRequest?.basisReferences;
	item.workspaceId = p.subject.workspaceId;
	item.taskId = p.subject.taskId;
	item.conversationSessionId = p.subject.sessionId;
	item.sourceStatus = p.state;
	item.confidence = p.confidence;
	item.nextStep = p.nextStep;
	item.section = p.closure ? "handled" : p.category === "要决定" ? "review" : "notice";
	item.waitingOn = p.waitingOn;
	item.earliestSignAt = p.earliestSignAt ? Date.parse(p.earliestSignAt) : null;
	item.question = p.decisionRequest?.question ?? null;
	item.recommendation = p.decisionRequest?.recommendation ?? null;
	if (!p.closure && p.category === "要决定") item.risk = "巡查没有可核验的原生答复入口，请回来源确认。";
	item.evidence = [
		{ partId: "source", label: "巡查", text: `${p.itemId} · ${p.source} · ${p.state}` },
		{
			partId: "observations",
			label: "观察",
			text: `${occurrenceCount} 次\n首次 ${firstObservedAt}\n最近 ${lastObservedAt}`,
		},
		{ partId: "basis", label: "依据", text: p.evidence },
		{ partId: "mitigation", label: "临时处置", text: p.mitigation },
	];
	if (p.closure) item.evidence.push({ partId: "closure", label: p.closure.basis, text: p.closure.note });
	if (p.decisionRequest)
		item.evidence.push({
			partId: "references",
			label: "决定依据",
			text: p.decisionRequest.basisReferences.join("、") || "缺少依据",
		});
	if (p.mergeKey.startsWith("revision-notification:")) {
		item.deliveryOutcome = !n
			? "unknown"
			: n.state === "read_in_recipient_session"
				? "delivered"
				: n.state === "not_sent_recipient_absent" && !n.sendAttempts.length
					? "pending"
					: n.state === "not_delivered" &&
							n.sendAttempts.length > 0 &&
							n.sendAttempts.every((a) => a.accepted === false)
						? "not_delivered"
						: "unknown";
		if (n) {
			item.taskCreatedAt = n.task.taskCreatedAt;
			item.evidence.push({
				partId: "notification",
				label: "改口通知",
				text: `${n.dependedReference} → ${n.changedTo} · ${n.sendAttempts.length} 次尝试 · ${n.stateObservedAt ?? "尚未回读"}`,
			});
		}
	}
	return item;
}

function decisionItem(d: DecisionView, v: DecisionVersionView, instanceId: string | null, now: number): CockpitItem {
	const item = base(
		"decision",
		instanceId,
		d.decisionId,
		v.reference,
		identity(v.reference, v.content, v.strength, v.recordedAt),
		now,
	);
	item.sourceRef.version = v.reference;
	item.headline = v.content;
	item.eventAt = Date.parse(d.withdrawal?.recordedAt ?? v.recordedAt);
	item.section = "decisions";
	item.sourceStatus = v.status;
	item.historical = v.version !== d.currentVersion;
	item.evidence = [
		{
			partId: "standing",
			label: "效力",
			text: `${v.reference} · ${v.status} · ${DECISION_STRENGTH_LABELS[v.strength]}`,
		},
		{ partId: "when", label: "登记", text: v.recordedAt },
		{ partId: "basis", label: "依据", text: v.statusBasis },
		...v.quotes.map((q, i) => ({ partId: `quote-${i}`, label: q.verified ? "原话" : "待核验", text: q.sourceQuote })),
		...v.confirmations.map((c, i) => ({ partId: `confirmation-${i}`, label: "确认", text: c.quote.sourceQuote })),
	];
	if (d.withdrawal)
		item.evidence.push({
			partId: "withdrawal",
			label: "撤回",
			text: `${d.withdrawal.recordedAt} · ${d.withdrawal.quote.sourceQuote}`,
		});
	if (!instanceId) item.risk = "尚无所属实例编号，仅供本机核对。";
	return item;
}
export function decisionItems(
	decisions: DecisionView[],
	instanceId: string | null,
	now: number,
	target?: CockpitTarget,
) {
	return decisions.map((d) => {
		const latest = d.versions.at(-1);
		if (!latest) throw new Error("决定没有版本");
		let current = decisionItem(d, latest, instanceId, now);
		if (target?.itemId === current.itemId && target.revision)
			current =
				d.versions.map((v) => decisionItem(d, v, instanceId, now)).find((i) => i.revision === target.revision) ??
				current;
		if (current.historical) {
			const after = decisionItem(d, latest, instanceId, now);
			current.currentRevision = after.revision;
			current.comparison = {
				before: current.headline,
				after: after.headline,
				beforeRevision: current.sourceRef.version,
				afterRevision: latest.reference,
			};
			return current;
		}
		const prior = d.versions.at(-2);
		if (prior) {
			const before = decisionItem(d, prior, instanceId, now);
			current.comparison = {
				before: prior.content,
				after: current.headline,
				beforeRevision: prior.reference,
				afterRevision: current.sourceRef.version,
				previousHref: before.href,
			};
		}
		return current;
	});
}

export async function readVerification() {
	if (
		!(await fileExists(getPostDeployVerificationStatePath())) &&
		!(await fileExists(getLegacyGuidedVerificationStatePath()))
	)
		return null;
	return await readPostDeployVerificationStateSnapshot(true);
}

export type Cards = Map<string, { repoPath: string; taskCreatedAt: number }>;
export function verificationItems(
	state: NonNullable<Awaited<ReturnType<typeof readVerification>>>,
	instanceId: string | null,
	now: number,
	cards: Cards,
) {
	const items: CockpitItem[] = [];
	const seen = new Set<string>();
	for (const group of state.deploymentGroups) {
		const { workspaceId, deploymentId } = group;
		const active = findActiveDeploymentGroupOfWorkspace(state, workspaceId) === group;
		const groupVersion = postDeployVerificationDeploymentGroupContentVersion(group);
		for (const t of group.tasks) {
			if (t.checklist.length === 0) continue;
			const owner = cards.get(identity(workspaceId, t.taskId));
			if (
				!owner ||
				(t.taskIncarnationCreatedAtEpochMs !== undefined &&
					owner.taskCreatedAt !== t.taskIncarnationCreatedAtEpochMs)
			)
				continue;
			const known = t.taskIncarnationCreatedAtEpochMs === owner.taskCreatedAt;
			const key = identity(
				workspaceId,
				deploymentId,
				t.taskId,
				t.taskIncarnationCreatedAtEpochMs,
				t.postDeployVerificationTaskInstanceId,
			);
			if (seen.has(key) || new Set(t.checklist.map((c) => c.id)).size !== t.checklist.length)
				throw new Error("核验身份重复");
			seen.add(key);
			const version = identity(
				key,
				group.deployedSourceCommit,
				group.previousDeployedSourceCommit,
				group.deployedAtIso,
				group.foldedAtIso,
				t,
			);
			const item = base("verification", instanceId, key, deploymentId, version, now);
			item.eventAt = Date.parse(group.deployedAtIso);
			if (!Number.isFinite(item.eventAt)) throw new Error("部署时间不可核对");
			item.workspaceId = workspaceId;
			item.taskId = t.taskId;
			item.taskCreatedAt = known ? owner.taskCreatedAt : null;
			item.section = "materials";
			item.sourceRef.version = groupVersion;
			item.sourceRef.candidate = group.deployedSourceCommit;
			item.sourceRef.deploymentId = deploymentId;
			const chain = findPostDeployVerificationTaskFollowingCarriedForwardChain(state, deploymentId, t.taskId);
			const carried = !!t.carriedForwardIntoDeploymentId;
			if (
				known &&
				carried &&
				chain &&
				chain.group.workspaceId === workspaceId &&
				chain.group.deploymentId !== deploymentId &&
				chain.task.taskIncarnationCreatedAtEpochMs === owner.taskCreatedAt &&
				!chain.task.carriedForwardIntoDeploymentId
			)
				item.sourceRef.continuedTo = chain.group.deploymentId;
			const waiting = active && known && isPostDeployVerificationTaskAwaitingVerification(t);
			const status = carried
				? chain && chain.group.deploymentId !== deploymentId && !chain.task.carriedForwardIntoDeploymentId
					? `已延续至 ${chain.group.deploymentId}`
					: "延续目标待核对"
				: t.droppedReason
					? "已移除"
					: t.includedAsReadOnlyBecauseTaskAlreadyInDoneColumnWhenDeploymentRecorded
						? "只读"
						: t.verifiedAt
							? "全部通过"
							: t.postDeployVerificationClosure
								? "带原因结案"
								: !active
									? "已折叠"
									: !known
										? "任务代际未知"
										: waiting
											? "待核验"
											: "未知";
			item.historical =
				!active ||
				!known ||
				carried ||
				!!t.droppedReason ||
				t.includedAsReadOnlyBecauseTaskAlreadyInDoneColumnWhenDeploymentRecorded;
			item.sourceStatus = status;
			const done = t.checklist.filter((c) => c.checked).length;
			item.headline = `部署核验 · ${status} · 已勾选 ${done}/${t.checklist.length}`;
			item.nextStep = waiting ? "请在部署后验证面板逐件核对。这里的评论不会勾选或结案。" : null;
			item.evidence = [
				{ partId: "deployment", label: "部署", text: `${deploymentId} · ${group.deployedAtIso}` },
				{ partId: "candidate", label: "提交", text: group.deployedSourceCommit },
				...[...t.checklist]
					.sort((a, b) => Number(a.checked) - Number(b.checked))
					.map((c) => ({ partId: identity(key, c.id), label: c.checked ? "已勾选" : "未勾选", text: c.label })),
			];
			if (group.previousDeployedSourceCommit)
				item.comparison = {
					before: group.previousDeployedSourceCommit,
					after: group.deployedSourceCommit,
					beforeRevision: "上次部署",
					afterRevision: deploymentId,
				};
			items.push(item);
		}
	}
	return items;
}
