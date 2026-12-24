import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { submittedPromptSha256 } from "../agent-session-history/codex-prompt-submission-acceptance-reconciliation";
import { fingerprintBacklogTaskStartReadinessInput } from "../backlog-task-start-readiness/backlog-task-start-readiness-evidence";
import { readBacklogTaskStartReadinessOperation } from "../backlog-task-start-readiness/backlog-task-start-readiness-operation-store";
import type { RuntimeBoardCard, RuntimeTaskSessionSummary } from "../core/api-contract";
import { isTaskCardMainSessionNeverSuccessfullyLaunched } from "../core/session-activity";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";
import { readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture } from "../inter-work-unit-relation-ledger/kanban-runtime-inter-work-unit-relation-ledger-live-capture-activation";
import {
	assembleTaskCreationOriginOfKanbanBoardCardIdentity,
	findKanbanBoardCardIdentityForTaskCreationOrigin,
} from "../inter-work-unit-relation-ledger/task-creation-origin-projection";
import { readWorkspaceQueuedTaskPromptDeliverySnapshot } from "../state/queued-task-prompt-delivery-store";
import {
	loadPersistedWorkspaceStateById,
	resolveRegisteredWorkspaceScopeByIdWithoutGitProbe,
} from "../state/workspace-state";
import { createTaskConversationSessionOperationStore } from "../task-conversation-sessions/task-conversation-session-operation-store";
import { readTaskEditorCreationExplicitStopAtLaunchBoundary } from "../task-editor-creation/task-editor-creation-submission-store";
import type { AgentIdleGatedProgrammaticTaskChatMessageQueueDependencies } from "../trpc/agent-idle-gated-programmatic-task-chat-message-enqueue";
import type { DependentTask } from "../user-intent-records/task-decision-dependencies";
import { sha256Hex } from "../user-intent-records/utterance-index";
import { type Credential, openDatabase, type RoleAuthority } from "./grant";
import type { ChairRequest } from "./protocol";
import { TrialDeliveries } from "./trial-owner-deliveries";
import { assertDirectTrialStart, assertTrialHandedPrompt, type TrialTask, trialPrompt } from "./trial-start";

export interface TrialInstallation {
	task: TrialTask;
	creator: TrialTask;
	isCurrent(grantId: string): boolean;
	hostingReady(): boolean | Promise<boolean>;
	serialize<T>(run: () => Promise<T>): Promise<T>;
	live(): RuntimeTaskSessionSummary | null | undefined;
}
interface Binding {
	delegation: string;
	fingerprint: string;
	grant_id: string;
	reference: string;
	start_operation: string | null;
	started: number;
}

/** 已有首启证据且无试用绑定。仍是同一项预览拒绝，写入口不能据此放行。 */
export class AlreadyLaunchedWithoutBinding extends TRPCError {
	constructor() {
		super({ code: "PRECONDITION_FAILED", message: "首启情况未核实，不能重复启动。" });
	}
}

function refuse(message = "试用卡、授权或操作已变，请重新核对。"): never {
	throw new TRPCError({ code: "PRECONDITION_FAILED", message });
}

function identity(task: DependentTask) {
	return {
		workUnitType: "kanban_board_card" as const,
		workspaceId: task.workspaceId,
		taskId: task.taskId,
		taskIncarnationCreatedAtEpochMs: task.taskCreatedAt,
	};
}

async function verifyOrigin(instanceId: string, task: DependentTask, creator: DependentTask) {
	const origin = await readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture(
		({ projectionState }) =>
			assembleTaskCreationOriginOfKanbanBoardCardIdentity(
				projectionState,
				findKanbanBoardCardIdentityForTaskCreationOrigin(projectionState, identity(task)),
				{
					localKanbanInstance: { persistentKanbanInstanceId: instanceId, displayName: "" },
				},
			),
	);
	const source = origin.derivationSource;
	const anchor = source?.derivedFromWorkUnit;
	if (
		origin.recordState !== "recorded" ||
		origin.creationOriginSource !== "owning_kanban_instance_ledger" ||
		origin.migrationHistory.length ||
		origin.creator?.creatorCategory !== "agent" ||
		origin.creator.declaredByOtherKanbanInstanceUnverified ||
		origin.creationKanbanInstance?.verification !== "recorded_by_owning_kanban_instance_ledger" ||
		origin.creationKanbanInstance.persistentKanbanInstanceId !== instanceId ||
		source?.derivationKind !== "created_by_acting_work_unit" ||
		!source.provenanceRelationId ||
		source.declaredByOtherKanbanInstanceUnverified ||
		anchor?.workUnitType !== "kanban_board_card" ||
		anchor.workspaceId !== creator.workspaceId ||
		anchor.taskId !== creator.taskId ||
		anchor.taskIncarnationCreatedAtEpochMs !== creator.taskCreatedAt
	)
		refuse("没有核实这张卡由指定编排者在本机直接创建。");
}

export function trialSettings(card: RuntimeBoardCard) {
	return sha256Hex(
		JSON.stringify([
			fingerprintBacklogTaskStartReadinessInput(card),
			card.backlogTaskStartReadinessExecutionRevision,
		]),
	);
}

type Journal = ReturnType<typeof openDatabase>;

/** 授权的明文仅由本机组合根持有。记录可跨重启读取，但写资格必须由本次进程重新签发。 */
export class TrialOwner {
	readonly deliveries: TrialDeliveries;
	private active: string | null = null;
	private previousStart?: string;
	private launch?: { operation: string; prompt: string };
	private approved?: { initialPromptSha256?: string; initialReceived: () => Promise<boolean> };
	private generation = 0;
	private readonly scope: string;
	constructor(
		private readonly config: TrialInstallation,
		private readonly journal: string,
		private readonly authority: RoleAuthority,
		private readonly currentGrant: () => string | null,
		private readonly assertPrompt: (text: string) => void,
		queue?: Pick<AgentIdleGatedProgrammaticTaskChatMessageQueueDependencies, "notifyQueueMutated">,
	) {
		const { task, creator } = config;
		this.scope = sha256Hex(JSON.stringify([identity(task), identity(creator)]));
		this.use((db) =>
			db.exec(`
			CREATE TABLE IF NOT EXISTS trial_binding(singleton INTEGER PRIMARY KEY CHECK(singleton=1), scope TEXT NOT NULL, delegation TEXT NOT NULL, grant_id TEXT NOT NULL, fingerprint TEXT NOT NULL, start_operation TEXT);
			CREATE TABLE IF NOT EXISTS trial_outgoing(id TEXT PRIMARY KEY, task TEXT NOT NULL, created INTEGER NOT NULL, grant_id TEXT NOT NULL, digest TEXT NOT NULL, summary TEXT NOT NULL);
			CREATE TABLE IF NOT EXISTS trial_enqueue_rejections(id TEXT PRIMARY KEY);
		`),
		);
		this.deliveries = new TrialDeliveries(config.task, journal, assertPrompt, queue);
	}
	private use<T>(f: (db: Journal) => T): T {
		const db = openDatabase(this.journal);
		try {
			return f(db);
		} finally {
			db.close();
		}
	}
	private binding(db: Journal): Binding | undefined {
		const row = db
			.prepare(
				"SELECT t.*,d.started,p.reference FROM trial_binding t LEFT JOIN delegations d ON d.id=t.delegation LEFT JOIN prelaunch p ON p.delegation=t.delegation",
			)
			.get() as (Binding & { scope: string }) | undefined;
		if (row && (row.scope !== this.scope || row.started == null || !row.reference))
			refuse("请先核对上一次试用的卡和委托记录。");
		return row;
	}
	attached() {
		return this.use(
			(db) => !!db.prepare("SELECT 1 FROM trial_binding WHERE singleton=1 AND scope=?").get(this.scope),
		);
	}
	isCurrent(grant: string) {
		return this.active === grant && this.config.isCurrent(grant) && this.currentGrant() === grant;
	}
	matches(t: DependentTask) {
		const { task } = this.config;
		return t.workspaceId === task.workspaceId && t.taskId === task.taskId && t.taskCreatedAt === task.taskCreatedAt;
	}
	async preview() {
		const { task, creator } = this.config;
		const { workspaceId, taskId, taskCreatedAt } = task;
		const binding = this.use((db) => this.binding(db));
		await verifyOrigin(this.authority.board, task, creator);
		const [state, registered, record] = await Promise.all([
			loadPersistedWorkspaceStateById(workspaceId),
			resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(workspaceId),
			readBacklogTaskStartReadinessOperation(workspaceId, taskId, taskCreatedAt),
		]);
		const column = state.board.columns.find((c) => c.cards.some((t) => t.id === taskId));
		const card = column?.cards.find((t) => t.id === taskId);
		if (
			!registered ||
			registered.workspaceId !== workspaceId ||
			!card ||
			card.createdAt !== taskCreatedAt ||
			card.agentId !== "codex" ||
			card.taskShelvingState?.isShelved ||
			card.taskPeerInstanceOwnershipTransfer ||
			column?.id === "trash"
		)
			refuse("选中的本机 Codex 卡已不可用。");
		const id = resolveMainTaskConversationSessionId(card);
		const store = await createTaskConversationSessionOperationStore().read({
			workspaceId,
			workspacePath: registered.repoPath,
		});
		if (
			store.explicitlyStoppedSessionIds.includes(id) ||
			store.explicitlyStoppedSessionIds.includes(taskId) ||
			readTaskEditorCreationExplicitStopAtLaunchBoundary(workspaceId, taskId, taskCreatedAt) !== null ||
			record?.review.phase === "stopped"
		)
			refuse("这张卡已停止。");
		const fingerprint = trialSettings(card);
		const launched =
			!isTaskCardMainSessionNeverSuccessfullyLaunched(card, state.sessions[id]) ||
			!isTaskCardMainSessionNeverSuccessfullyLaunched(card, this.config.live());
		const started =
			binding?.started === 1 ||
			(binding?.started === -1 &&
				launched &&
				!!record?.agentProcessLaunchConfirmedAtEpochMs &&
				record.acceptedRequestOriginEvidence.verifiedChairOperation === binding.start_operation);
		// 只有原受管意图、确认无进程且写前证据为空时，才允许本人重签并发起一次新尝试。
		// 缺记录、原生首发可能已开始以及同卡的其他启动意图一律留待核实。
		const retryStart = !!(
			!started &&
			!launched &&
			binding?.start_operation &&
			record &&
			record.acceptedRequestOriginEvidence.verifiedChairOperation === binding.start_operation &&
			record.agentProcessLaunchMayHaveBegunAtEpochMs === null &&
			!record.agentProcessLaunchConfirmedAtEpochMs &&
			!record.launchingSessionSnapshot &&
			!record.startRequestedByTaskEditorCreationSubmission &&
			record.review.phase !== "started" &&
			record.review.phase !== "launching" &&
			(column?.id === "backlog" || column?.id === "in_progress")
		);
		if (
			!started &&
			((!retryStart && (binding?.started === -1 || column?.id !== "backlog" || record?.startRequested)) ||
				launched ||
				id !== taskId ||
				card.backlogTaskStartReadinessExecutionRevision ||
				card.independentTaskCreationProvenance)
		) {
			if (launched && !binding) throw new AlreadyLaunchedWithoutBinding();
			refuse("首启情况未核实，不能重复启动。");
		}
		if (!started) assertDirectTrialStart(card);
		if (!started && !(await this.config.hostingReady())) refuse("需要先启用独立终端托管并确认可用。");
		if (!started && binding && binding.fingerprint !== fingerprint) refuse("原卡内容或启动设置已变，请先结束试用。");
		const title = card.title || "未命名任务";
		this.assertPrompt(title);
		this.assertPrompt(card.prompt);
		return {
			title,
			prompt: card.prompt,
			...(card.images?.length
				? { imageNames: card.images.filter((image) => image.data.trim()).map((image) => image.name ?? "") }
				: {}),
			fingerprint: started ? binding.fingerprint : fingerprint,
			started,
			...(retryStart ? { retryStart: true as const } : {}),
		};
	}
	async attach(
		proof: Credential,
		input: {
			delegationId: string;
			reference: string;
			fingerprint: string;
			initialPromptSha256?: string;
			initialReceived: () => Promise<boolean>;
		},
	) {
		const generation = this.generation;
		return this.config.serialize(async () => {
			const preview = await this.preview();
			if (
				this.generation !== generation ||
				!this.config.isCurrent(proof.grant) ||
				preview.fingerprint !== input.fingerprint
			)
				refuse();
			const { taskId, taskCreatedAt } = this.config.task;
			const id = z.string().uuid().parse(input.delegationId);
			this.authority.withGrant(proof, () =>
				this.use((db) =>
					db
						.transaction(() => {
							const old = this.binding(db);
							if (old) {
								if (old.delegation !== id || (!preview.started && old.reference !== input.reference)) refuse();
								if (preview.started && old.started === -1)
									db.prepare("UPDATE delegations SET started=1 WHERE id=?").run(id);
								if (preview.retryStart) db.prepare("UPDATE delegations SET started=0 WHERE id=?").run(id);
								db.prepare("UPDATE trial_binding SET grant_id=? WHERE singleton=1").run(proof.grant);
							} else {
								if (preview.started) refuse();
								db.prepare("INSERT INTO delegations(id,task,created,settings) VALUES (?,?,?,?)").run(
									id,
									taskId,
									taskCreatedAt,
									preview.fingerprint,
								);
								db.prepare("INSERT INTO prelaunch(delegation,reference) VALUES (?,?)").run(id, input.reference);
								db.prepare(
									"INSERT INTO trial_binding(singleton,scope,delegation,grant_id,fingerprint) VALUES (1,?,?,?,?)",
								).run(this.scope, id, proof.grant, preview.fingerprint);
							}
						})
						.immediate(),
				),
			);
			this.active = proof.grant;
			this.approved = { initialPromptSha256: input.initialPromptSha256, initialReceived: input.initialReceived };
			return { started: preview.started };
		});
	}
	guard(proof: Credential, input: ChairRequest) {
		if (
			!this.isCurrent(proof.grant) ||
			input.kind === "create" ||
			input.kind === "reissue" ||
			!this.matches({ workspaceId: input.workspaceId, taskId: input.taskId, taskCreatedAt: input.createdAt })
		)
			refuse();
		const b = this.use((db) => this.binding(db));
		if (!b || b.grant_id !== proof.grant || b.delegation !== input.delegationId) refuse();
		if (
			input.kind === "register" &&
			(b.started !== 0 || input.references.length !== 1 || input.references[0] !== b.reference)
		)
			refuse();
	}
	async hasReceived(grant: string) {
		return this.isCurrent(grant) && !!(await this.approved?.initialReceived()) && this.isCurrent(grant);
	}
	prepareStart(card: RuntimeBoardCard, reference: string, content: string) {
		assertDirectTrialStart(card);
		const imageNames = card.images?.filter((image) => image.data.trim()).map((image) => image.name ?? "");
		const prompt = trialPrompt({ ...card, imageNames }, reference, content);
		if (this.approved?.initialPromptSha256 !== submittedPromptSha256(prompt))
			refuse("要求与确认时不同，请重新核对。");
		return prompt;
	}
	reserveStart(db: Journal, op: string, prompt: string) {
		this.previousStart = this.binding(db)?.start_operation ?? undefined;
		this.launch = { operation: op, prompt };
		db.prepare("UPDATE trial_binding SET start_operation=? WHERE singleton=1").run(op);
	}
	assertStart(workspace: string, id: string, op?: string, card?: RuntimeBoardCard) {
		const { task } = this.config;
		if (workspace !== task.workspaceId || id !== task.taskId || (card && card.createdAt !== task.taskCreatedAt)) {
			if (op) refuse();
			return;
		}
		const b = this.use((db) => this.binding(db));
		if (!b && !op) return;
		if (!op || !b || b.start_operation !== op || b.started !== -1 || !this.isCurrent(b.grant_id))
			refuse("请由试用委托首启，或先结束试用。");
		if (
			!card ||
			card.taskShelvingState?.isShelved ||
			card.taskPeerInstanceOwnershipTransfer ||
			trialSettings(card) !== b.fingerprint
		)
			refuse();
		assertDirectTrialStart(card);
		if (!this.launch || this.launch.operation !== op) refuse();
		const { prompt } = this.launch;
		const count = card.images?.filter((image) => image.data.trim()).length ?? 0;
		return {
			previousStart: this.previousStart,
			prompt,
			checkHanded: (actual: string) => assertTrialHandedPrompt(actual, prompt, count),
		};
	}
	async suspend() {
		this.generation++;
		this.active = null;
		this.launch = undefined;
		this.approved = undefined;
		await this.deliveries.cancelQueued();
	}
	release() {
		this.generation++;
		this.active = null;
		this.launch = undefined;
		this.approved = undefined;
		this.use((db) =>
			db
				.transaction(() => {
					// 归还不依赖可用的工作区、启动状态或完整的 prelaunch 行，只认原审批目标。
					const b = db.prepare("SELECT scope,delegation FROM trial_binding WHERE singleton=1").get() as
						| (Pick<Binding, "delegation"> & { scope: string })
						| undefined;
					if (!b) return;
					if (b.scope !== this.scope) refuse();
					db.prepare("DELETE FROM trial_binding WHERE singleton=1").run();
					db.prepare("DELETE FROM prelaunch WHERE delegation=?").run(b.delegation);
					db.prepare("DELETE FROM delegations WHERE id=?").run(b.delegation);
				})
				.immediate(),
		);
	}
	async finish() {
		this.release();
		await this.deliveries.cancelQueued();
	}
	async readDeliveries() {
		return this.deliveries.read((grant) => this.isCurrent(grant));
	}
	async assertMessage(workspace: string, id: string, text: string) {
		if (workspace === this.config.task.workspaceId && id === this.config.task.taskId)
			await this.deliveries.assertNew(text);
	}
	async assertRetry(workspace: string, id: string, queueEntryId: string) {
		if (workspace !== this.config.task.workspaceId) return;
		const queue = await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspace);
		const entry = queue.entriesByTaskId[id]?.find((e) => e.queueEntryId === queueEntryId);
		if (entry) await this.assertMessage(workspace, entry.workspaceTaskId ?? id, entry.text);
	}
}
