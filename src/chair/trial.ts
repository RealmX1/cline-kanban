import { createHmac, randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import type { z } from "zod";
import { submittedPromptSha256 } from "../agent-session-history/codex-prompt-submission-acceptance-reconciliation";
import { queryCurrentRuntimeAgentSessionPtyHostDiagnostics } from "../agent-session-pty-host/runtime-client/agent-session-pty-host-runtime-diagnostics";
import { safeForPreview } from "../chief-of-staff/board-port";
import { launchHost, type TrialBasis, type TrialHost } from "../chief-of-staff/host";
import { lockHost } from "../chief-of-staff/hosting";
import { BrowserRecordError } from "../user-intent-records/browser-records";
import { readCockpitProgress } from "../user-intent-records/cockpit-backfill";
import {
	answerCurrentDecision,
	answerDecisionReferenceStanding,
	formatDecisionReference,
	loadDecisionLedger,
	parseDecisionReference,
	UserIntentRecordsError,
} from "../user-intent-records/decision-ledger";
import { createRecordsStorage, resolveUserIntentRecordsRootDirectory } from "../user-intent-records/records-storage";
import { isSameDependentTask, loadTaskDecisionDependencies } from "../user-intent-records/task-decision-dependencies";
import { readGateMode } from "../user-intent-records/tool-call-gate";
import { loadUtteranceIndex, sha256Hex } from "../user-intent-records/utterance-index";
import type { Credential } from "./grant";
import { LocalControl } from "./local";
import type { ChairAdministration, ChairInstallation, installChair } from "./owner";
import { CHAIR_SCHEMA_VERSION } from "./protocol";
import type { TrialOperation, TrialStore } from "./trial-config";
import type { TrialView, trialAction, trialTarget } from "./trial-contract";
import { createTrialEvidence, type TrialEvidenceScope } from "./trial-evidence";
import { AlreadyLaunchedWithoutBinding } from "./trial-owner";
import { readTrialReleases } from "./trial-release";
import { localTrialSources, trialDependency, trialPrompt } from "./trial-start";
import { readTrialWaiting } from "./trial-waiting";

type Installed = Awaited<ReturnType<typeof installChair>>;
type Writer = ReturnType<Installed["authorized"]>;
type Environment = {
	context: () => Parameters<Writer["write"]>[0];
	workspacePath: () => string | undefined | null;
	liveSummary?: TrialEvidenceScope["liveSummary"];
} & Pick<NonNullable<ChairInstallation["trial"]>, "serialize" | "live">;
type Evidence = ReturnType<typeof createTrialEvidence>;
type Engine = { host: TrialHost; mode: "readOnly" | "chat" };
type Receipt = { reports: string[]; candidate: string; received?: boolean };
type Signed = { proof: Credential; control: LocalControl; work: TrialOperation; host: TrialHost; evidence: Evidence };
function decline(text: string): never {
	throw new TRPCError({ code: "PRECONDITION_FAILED", message: text });
}
// 只识别实际写入前的拒绝。断管也可能发生在决定落盘后，不能据此推断处理结果。
const rejectedChange = new Set([
	"请核对当前试用和原消息",
	"不能重新处理这条输入",
	"决定已变",
	"找不到原输入",
	"请核对当前试用",
	"没有这项委托",
	"引用不符",
	"原决定不可用",
	"原决定已撤回",
	"缺少决定版本",
	"决定并非本次委托独有，暂停核对",
	"本人证据格式不符",
	"缺少本人操作证据",
	"本人输入证据缺失",
	"未核实本人选择",
	"预期决定已改变，请重读后判断",
	"预期决定编号不匹配",
	"同一来源或操作号的决定内容不一致",
	"主持写授权已失效",
	"主持凭证无效或已吊销",
	"未确认接管",
]);
const rejectedDecisionCodes = new Set([
	"quote_not_verified",
	"quote_required",
	"external_quote_not_allowed",
	"content_rejected",
	"content_is_empty",
	"no_such_decision",
	"decision_withdrawn",
]);
function present(text: string) {
	return safeForPreview(text) ? text : "这段内容不宜在此显示";
}
export async function canHostTrialSession() {
	const status = await queryCurrentRuntimeAgentSessionPtyHostDiagnostics();
	return (
		status.runtimeProcessStatus === "running" &&
		status.newSessionHostingMode === "independent_host" &&
		!!status.currentGenerationSocketPath &&
		status.generations.some((g) => g.socketPath === status.currentGenerationSocketPath && g.readiness === "ready")
	);
}

/** 看板是唯一签发者。持久状态只能用来恢复原委托，不能恢复写权。 */
export class Trial {
	readonly installation: ChairInstallation;
	private readonly key = randomUUID();
	private readonly storage = createRecordsStorage(resolveUserIntentRecordsRootDirectory());
	private revision: string = randomUUID();
	private generation = 0;
	private admin!: ChairAdministration;
	private board!: Installed;
	private unlock?: () => void;
	private engine?: Engine;
	private work: TrialOperation | null;
	private grant?: string;
	private signed?: Signed;
	private busy = false;
	private closed = false;
	private notice = "";
	private deliveries: string[] = [];
	private cancelled: string[] = [];
	private projection: Receipt = { reports: [], candidate: "尚未核实交付结果" };
	private next?: NodeJS.Timeout;
	private polling?: Promise<void>;
	private suspending?: Promise<void>;
	private retiring?: Promise<void>;
	// 只用来停止当前所选卡。重签和重连会换预览号，不能使尚在屏幕上的急停入口失效。
	private stopRevision = randomUUID();
	private prepared?: { at: number; revision: string; actor: string; result: Awaited<ReturnType<Trial["prepare"]>> };
	unavailable() {
		this.invalidate();
		this.recoveryOnly = true;
		this.notice = "全局 Agent 试用暂不可用，已禁止派送。请核对本机的试用记录。";
	}

	private unconfirmedFreeze = false;
	private detached = false;
	private recoveryOnly = false;
	private lastObservation = 0;
	private passive?: Evidence;
	private scheduled = false;

	constructor(
		private readonly store: TrialStore,
		private readonly env: Environment,
		private readonly drivers = { launchHost, createTrialEvidence, hostingReady: canHostTrialSession },
	) {
		const { task, creator } = store.selected;
		this.work = store.prior;
		this.installation = {
			workspaceId: task.workspaceId,
			ready: (admin) => {
				if (admin.instanceId !== store.selected.instanceId) throw new Error("试用实例不符");
				this.admin = admin;
			},
			trial: {
				task: this.selectedTask,
				creator: { ...creator, instanceId: store.selected.instanceId },
				serialize: env.serialize,
				live: env.live,
				hostingReady: () => drivers.hostingReady().catch(() => false),
				isCurrent: (id) => this.current(id),
			},
		};
	}

	private get owner() {
		if (!this.board?.trial) decline("试用尚未接通");
		return this.board.trial;
	}
	private get selectedTask() {
		const { instanceId, task } = this.store.selected;
		return { ...task, instanceId };
	}
	get connection() {
		return this.managed && this.mode !== "active" ? undefined : this.engine?.host.connection;
	}
	private current(id: string) {
		return (
			!!id &&
			!this.closed &&
			this.grant === id &&
			this.store.matches() &&
			this.work?.phase !== "ending" &&
			this.work?.phase !== "ended"
		);
	}
	private ensure(generation: number) {
		if (this.closed || generation !== this.generation || !this.store.matches()) decline("试用已暂停，请重新确认");
	}
	private persist(work: TrialOperation) {
		this.store.save(work);
		this.work = work;
	}
	private get managed() {
		return this.recoveryOnly || (!!this.work && this.work.phase !== "ended" && !this.detached);
	}
	private get mode(): TrialView["mode"] {
		if (this.work?.phase === "ending" || this.work?.phase === "ended") return this.work.phase;
		if (this.signed && this.current(this.signed.proof.grant)) return "active";
		if (this.managed) return "paused";
		return this.engine?.mode ?? "off";
	}
	async installed(board: Installed) {
		this.board = board;
		this.recoveryOnly = this.store.damaged || (!this.work && this.owner.attached());
		if (this.work?.phase === "reserved" && !this.owner.attached()) this.detached = true;
		// 启动投递器以前，旧持有者一律不可写。即便进程死在吊销之前也不能复用旧授权。
		if (this.admin.current() || this.managed) {
			await this.freeze();
			if (this.work?.phase === "ending")
				await this.end().catch(() => {
					this.notice = "归还未完成，请再次结束试用";
				});
		}
		if (this.work?.phase === "running" && this.work.reference && this.env.workspacePath()) {
			this.passive = this.evidence(this.work, this.work.reference);
			this.wake();
		}
		if (this.recoveryOnly) this.notice = "试用记录不可用，已暂停。可以结束试用拿回原卡。";
		if (this.work || this.recoveryOnly)
			await this.refreshDeliveries().catch(() => {
				this.notice = "有旧消息正在核对";
			});
	}
	private updateRevision(revision: string = randomUUID()) {
		this.prepared = undefined;
		this.revision = revision;
	}
	private invalidate() {
		this.generation++;
		this.grant = undefined;
		this.passive = this.signed?.evidence ?? this.passive;
		this.signed = undefined;
		this.scheduled = false;
		this.projection = { reports: this.projection.reports, candidate: "交付状态未知" };
		this.updateRevision();
		clearTimeout(this.next);
	}
	private async refreshDeliveries() {
		const items = await this.owner.readDeliveries();
		const proof = this.signed?.evidence ?? this.passive;
		const acknowledged = items.some((i) => i.revisionDigest)
			? await (
					proof ??
					(this.work?.reference && this.env.workspacePath()
						? this.evidence(this.work, this.work.reference)
						: undefined)
				)
					?.acknowledged()
					.catch(() => undefined)
			: undefined;
		this.cancelled = items.flatMap((item) =>
			item.status === "cancelled" && item.summary ? [present(item.summary)] : [],
		);
		this.deliveries = items.flatMap((item) =>
			(item.status === "unknown" && !acknowledged?.has(sha256Hex(item.deliveryId))) || item.status === "cancelled"
				? [
						(item.status === "unknown" ? "结果未知，已冻结" : "未送出，已取消") +
							" · " +
							present(item.summary || "消息内容待核对"),
					]
				: [],
		);
		return items;
	}
	private freeze() {
		this.invalidate();
		if (this.suspending) return this.suspending;
		this.unconfirmedFreeze = true;
		this.notice = "正在停写，尚未确认";
		// 先失效运行中许可。独立档案不与 SQLite 吊销争锁。恢复只认本次进程亲自签发的许可。
		if (this.managed && this.work) {
			try {
				this.persist({ ...this.work, pausedAt: Date.now() });
			} catch {
				this.notice = "暂停记录无法保存，已禁止写入";
			}
		}
		const revoke = async () => {
			let cancelled = false;
			for (let i = 0; i < 8; i++) {
				try {
					if (!cancelled) {
						await this.owner.suspend();
						cancelled = true;
					}
					const old = this.admin.current();
					if (old) this.admin.revoke(old);
					if (this.admin.current()) throw new Error("未核销");
					await this.refreshDeliveries();
					this.unconfirmedFreeze = false;
					this.notice = this.work?.phase === "ended" ? "已结束试用，可以直接给这张卡发消息" : "";
					return;
				} catch {
					if (this.closed || i === 7) {
						this.notice = "已经禁止派送，旧权限尚未确认收回。请重试停写。";
						return;
					}
					await new Promise<void>((done) => setTimeout(done, Math.min(1000, 40 * 2 ** i)));
				}
			}
		};
		this.suspending = revoke().finally(() => {
			this.suspending = undefined;
			this.wake();
		});
		return this.suspending;
	}
	private async disconnect() {
		const previous = this.engine;
		const release = this.unlock;
		this.engine = undefined;
		this.unlock = undefined;
		try {
			if (previous) await previous.host.close().catch(() => undefined);
		} finally {
			release?.();
		}
	}

	private async end() {
		if (this.retiring) return this.retiring;
		if (this.work?.phase === "ended") return;
		if (!this.work && !this.recoveryOnly) {
			if (this.busy) void this.freeze();
			return;
		}
		const frozen = this.freeze();
		this.passive = undefined;
		const work = this.work;
		if (work) {
			try {
				this.persist({ ...work, phase: "ending" });
			} catch {
				this.notice = "退出记录无法保存，正在归还原卡";
			}
		}
		this.retiring = (async () => {
			// 归还不等投递结果，未确认的旧操作仍有独立内容摘要及冻结记录。
			this.owner.release();
			if (!work && this.store.damaged) {
				try {
					this.store.archive();
				} catch {
					this.notice = "旧状态需人工核对";
				}
			}
			this.recoveryOnly = false;
			this.detached = true;
			if (work) {
				try {
					this.persist({ ...work, phase: "ended" });
				} catch {
					this.work = { ...work, phase: "ended" };
				}
			}
			this.updateRevision();
			void this.disconnect();
			await frozen;
			if (this.unconfirmedFreeze) this.notice = "已归还原卡，旧权限仍在核销。请重试停写。";
			else this.notice = "已结束试用，可以直接给这张卡发消息";
			await this.refreshDeliveries().catch(() => {
				this.notice = "已归还原卡，部分旧消息还未核实";
			});
		})().finally(() => {
			this.retiring = undefined;
		});
		return this.retiring;
	}
	// 预览和对话共用这次拒绝的原因。未受管还要排除未绑定的预留、失联恢复和旧投递。
	private async questionsOnly(error: unknown) {
		if (!(error instanceof AlreadyLaunchedWithoutBinding)) return false;
		const { workspaceId, taskId } = this.store.selected.task;
		try {
			if (await this.board.isManaged(workspaceId, taskId)) return false;
			const deliveries = await this.owner.readDeliveries();
			return (
				!this.work &&
				!this.recoveryOnly &&
				!this.grant &&
				!this.signed &&
				!this.suspending &&
				!this.unconfirmedFreeze &&
				!this.owner.attached() &&
				this.store.matches() &&
				!deliveries.some((d) => d.status === "queued" || d.status === "unknown")
			);
		} catch {
			return false;
		}
	}
	private async launch(readOnly: boolean, generation: number) {
		this.ensure(generation);
		if (this.engine?.mode === (readOnly ? "readOnly" : "chat")) return this.engine.host;
		await this.disconnect();
		this.ensure(generation);
		const unlock = lockHost(this.store.root);
		try {
			let child: TrialHost | undefined;
			let lost = false;
			child = await this.drivers.launchHost({
				root: this.store.root,
				instanceId: this.store.selected.instanceId,
				intentRoot: this.storage.rootDirectory,
				readOnly,
				task: this.selectedTask,
				facts: { releases: readTrialReleases, waiting: readTrialWaiting },
				configuredReference: this.store.selected.reference,
				cockpit: () => readCockpitProgress(this.storage),
				accepting: () =>
					!this.busy && !this.closed && child === this.engine?.host && (!this.managed || this.mode === "active"),
				card: () => this.owner.preview(),
				questionsOnly: (error) => this.questionsOnly(error),
				progress: async () => {
					const s = this.signed;
					if (!s || s.host !== child || !this.current(s.proof.grant) || !s.work.reference) return;
					const result = await s.evidence.projection();
					const journal = await s.control.read();
					const unchanged = (await s.control.activeReference(s.work.delegationId)) === s.work.reference;
					if (!unchanged || journal.inputs.some((i) => i.expected && ["pending", "clarify"].includes(i.result)))
						result.candidate = "交付状态未知";
					return this.signed === s && this.current(s.proof.grant) ? result : undefined;
				},
				onDisconnect: () => {
					lost = true;
					if (child && child === this.engine?.host) {
						void this.freeze();
						void this.disconnect();
					}
				},
				binding: () => {
					const s = this.signed;
					return s && s.host === child && this.current(s.proof.grant)
						? {
								control: s.control,
								delegationId: s.work.delegationId,
								discussionId: s.work.discussionId,
								revision: this.revision,
							}
						: null;
				},
				deliveryNotes: () => this.deliveries,
				cancelled: () => this.cancelled,
				followUp: async (id, text, reference, retry) => {
					const s = this.signed;
					if (!s || s.host !== child || !this.current(s.proof.grant)) decline("试用已暂停，没有派送。");
					await this.verifyReference(reference, true);
					const references = await this.references();
					if (!references.includes(reference)) {
						if (!retry) decline("执行卡尚未核对最新要求");
						await this.board.authorized(s.proof).retryRevision(s.work.delegationId, reference, id);
						await this.refreshDeliveries();
						return "revision" as const;
					}
					await this.send(s.proof, s.work, { kind: "send", operationId: id, text, references });
					await this.refreshDeliveries();
				},
			});
			if (lost || this.closed || generation !== this.generation || !this.store.matches()) {
				await child.close();
				decline("连接中断，请重新启动");
			}
			this.unlock = unlock;
			this.engine = { host: child, mode: readOnly ? "readOnly" : "chat" };
			this.updateRevision();
			return child;
		} catch (error) {
			unlock();
			throw error;
		}
	}
	private async references() {
		const { dependencies, skippedRecordCount } = await loadTaskDecisionDependencies(this.storage);
		if (skippedRecordCount) decline("工作依据未读全");
		const { task } = this.store.selected;
		return dependencies
			.filter((d) => d.task.workspaceId === task.workspaceId && isSameDependentTask(d.task, task))
			.map(formatDecisionReference)
			.sort();
	}
	private async send(
		proof: Credential,
		work: TrialOperation,
		action:
			| { kind: "register" | "start"; operationId: string; references: string[] }
			| { kind: "send"; operationId: string; references: string[]; text: string },
	) {
		const { taskId, workspaceId, taskCreatedAt } = work.selection.task;
		const workspacePath = this.env.workspacePath();
		if (!workspacePath || !this.current(proof.grant)) decline("试用已暂停");
		return this.board.authorized(proof).write(
			this.env.context(),
			{ workspaceId, workspacePath },
			{
				version: CHAIR_SCHEMA_VERSION,
				delegationId: work.delegationId,
				workspaceId,
				taskId,
				createdAt: taskCreatedAt,
				...action,
			},
		);
	}
	private async verifyReference(reference: string, requireCurrent: boolean, beforeStart = false) {
		const ref = parseDecisionReference(reference);
		if (!ref) decline("请先核对这张卡的要求");
		const index = await loadUtteranceIndex(this.storage);
		const ledger = await loadDecisionLedger(
			this.storage,
			localTrialSources(index.utterances, this.store.selected.instanceId),
		);
		const entry = answerCurrentDecision(ledger, ref.decisionId);
		if (
			!entry ||
			index.unreadableLineCount ||
			ledger.skippedChangeRecordCount ||
			entry.decision.withdrawal ||
			entry.current.status !== "有效" ||
			entry.current.quotes.some((q) => !q.verified || q.hidden) ||
			(requireCurrent && answerDecisionReferenceStanding(ledger, reference).answer !== "仍是当前版本")
		)
			decline("工作要求有变，需核实后再继续");
		trialDependency(
			{ instanceId: this.admin.instanceId, records: await loadTaskDecisionDependencies(this.storage) },
			this.selectedTask,
			ref,
			beforeStart,
		);
		return entry.current;
	}
	private async prepare(session: string) {
		const work = this.detached ? null : this.work;
		const card = await this.owner.preview();
		if (!this.store.matches() || !safeForPreview(card.title) || !safeForPreview(card.prompt))
			decline("请先核对所选任务");
		if (work && !card.started && work.fingerprint !== card.fingerprint) decline("工作内容已改变，请先结束原试用");
		if ((await readGateMode(this.storage.rootDirectory)) !== "block") decline("请先开启工作要求变更拦截");
		let basis: TrialBasis | null;
		if (!(work ? work.reference : this.store.selected.reference))
			trialDependency(
				{ instanceId: this.admin.instanceId, records: await loadTaskDecisionDependencies(this.storage) },
				this.selectedTask,
				null,
				true,
			);
		if (work) {
			// 保留最初的讨论与登记操作。重签不得把任务换到最近的一段闲聊。
			const current = work.reference
				? await this.verifyReference(work.reference, !card.started, !card.started)
				: null;
			basis = {
				inputId: work.inputId,
				discussionId: work.discussionId,
				text: current?.content ?? work.basisText,
				reference: current?.reference ?? work.reference,
			};
		} else {
			const ref = this.store.selected.reference;
			if (ref) await this.verifyReference(ref, true, true);
			basis = (await this.engine?.host.basis(ref)) ?? null;
		}
		if (!basis || !safeForPreview(basis.text))
			decline("这张卡现在要做什么？请在一条消息里完整键入要求，等全局 Agent 回复后再确认。");
		// 未登记时先按首版引用的长度核验，签发后用实际引用重算。
		if (!card.started) trialPrompt(card, basis.reference ?? "D-xxxx@1", basis.text);
		const actions = card.started ? ["follow", "receive"] : ["bind", "register", "start", "follow", "receive"];
		const preview = JSON.stringify([session, this.revision, this.store.selected, card, basis, actions]);
		return { card, basis, ticket: createHmac("sha256", this.key).update(preview).digest("hex") };
	}
	private evidence(work: TrialOperation, reference: string, initialPromptSha256?: string) {
		const workspacePath = this.env.workspacePath();
		if (!workspacePath) decline("暂时找不到所选项目");
		return this.drivers.createTrialEvidence({
			...work.selection.task,
			root: this.store.root,
			workspacePath,
			instanceId: work.selection.instanceId,
			intentRoot: this.storage.rootDirectory,
			activatedAt: work.registeredAt,
			startId: work.startId,
			initialPromptSha256,
			readDeliveries: () => this.owner.readDeliveries(),
			liveSummary: this.env.liveSummary,
			delegationId: work.delegationId,
			reference,
		});
	}
	private async sign(actor: string, ticket: string | undefined, generation: number) {
		if (!ticket || this.unconfirmedFreeze || this.grant || this.suspending || this.retiring)
			decline("请稍后重新确认");
		this.prepared = undefined;
		const { card, basis, ticket: expected } = await this.prepare(actor);
		this.ensure(generation);
		if (ticket !== expected) decline("所选工作已变化，请重新查看");
		this.updateRevision();
		const host = await this.launch(false, generation);
		if (basis.discussionId === "main" && basis.reference && this.store.selected.reference)
			await host.ensureMainThread();
		this.ensure(generation);
		if (this.admin.current()) decline("旧的主持权限还未收回，请先停写");
		const approval = { actorHash: sha256Hex(actor), previewHash: sha256Hex(ticket), at: Date.now() };
		let work: TrialOperation =
			this.work && !this.detached
				? { ...this.work, approval, pausedAt: undefined, ...(card.retryStart ? { startId: randomUUID() } : {}) }
				: {
						selection: this.store.selected,
						delegationId: randomUUID(),
						registeredAt: Date.now(),
						fingerprint: card.fingerprint,
						title: card.title,
						discussionId: basis.discussionId,
						inputId: basis.inputId,
						basisText: basis.text,
						reference: basis.reference,
						registerId: randomUUID(),
						startId: randomUUID(),
						phase: "reserved",
						approval,
					};
		this.detached = !this.owner.attached() && work.phase === "reserved";
		this.persist(work);
		let issued: Credential | undefined;
		this.admin.replace(randomUUID(), null, (value) => {
			issued = value;
		});
		if (!issued || this.admin.current() !== issued.grant) decline("没有核实签发结果");
		const proof = issued;
		this.grant = proof.grant;
		let evidence: Evidence | undefined;
		const authority = this.admin.local(proof, {
			ownerAvailable: async () => this.current(proof.grant),
			verifyReporter: async (...args) => evidence?.verifyReporter(...args) ?? null,
			readMonitoring: async () => evidence?.readMonitoring() ?? null,
			readBack: async (...args) => evidence?.readBack(...args) ?? null,
		});
		const control = new LocalControl(this.storage, authority, 2000, this.store.root);
		const reference = work.reference ?? (await host.issue(control, basis));
		this.ensure(generation);
		work = { ...work, reference };
		this.persist(work);
		const selected = await this.verifyReference(reference, !card.started, !card.started);
		if (selected.content !== basis.text) decline("工作要求与确认时不同，请先重新核对。");
		const initialPromptSha256 = card.started
			? undefined
			: submittedPromptSha256(trialPrompt(card, reference, basis.text));
		this.ensure(generation);
		const attached = await this.owner.attach(proof, {
			delegationId: work.delegationId,
			fingerprint: card.fingerprint,
			reference,
			initialPromptSha256,
			initialReceived: async () => !!(await evidence?.projection())?.received,
		});
		this.ensure(generation);
		this.detached = false;
		evidence = this.evidence(work, reference, initialPromptSha256);
		if (!attached.started) {
			if (work.phase === "running") decline("这张卡的启动记录不完整，无法重复启动");
			const registered = await this.send(proof, work, {
				kind: "register",
				operationId: work.registerId,
				references: [reference],
			});
			if (
				registered.result !== "registered" ||
				registered.references?.length !== 1 ||
				registered.references[0] !== reference
			)
				decline("未核实工作依据");
			await evidence.observe();
			this.ensure(generation);
			const started = await this.send(proof, work, {
				kind: "start",
				operationId: work.startId,
				references: registered.references,
			});
			if (started.result !== "started") decline("尚未核实执行卡是否已开始");
		}
		this.ensure(generation);
		await control.bind(work.delegationId, work.selection.task, reference);
		const nextRevision = randomUUID();
		await host.recover?.(control, work.delegationId, nextRevision);
		await control.subscribe(work.delegationId, true);
		this.ensure(generation);
		work = { ...work, phase: "running" };
		this.persist(work);
		this.passive = undefined;
		this.signed = { proof, control, work, evidence, host };
		this.notice = "";
		this.updateRevision(nextRevision);
		this.wake();
	}
	wake() {
		if (this.closed || (!this.signed && !this.passive) || this.polling || this.scheduled) return;
		this.scheduled = true;
		clearTimeout(this.next);
		this.next = setTimeout(
			() => {
				this.scheduled = false;
				const active = this.signed;
				if (this.closed || (!active && !this.passive)) return;
				this.lastObservation = Date.now();
				this.polling = (
					active ? this.observe(active) : this.passive ? this.observePaused(this.passive) : Promise.resolve()
				)
					.catch(() => {
						if (this.signed === active)
							this.projection = { reports: ["最近的回报尚未核实"], candidate: "交付状态未知" };
					})
					.finally(() => {
						this.polling = undefined;
						if ((this.signed || this.passive) && !this.closed)
							this.next = setTimeout(() => this.wake(), this.signed ? 6_000 : 30_000);
					});
			},
			Math.max(100, this.lastObservation + 2500 - Date.now()),
		);
	}
	private async observePaused(evidence: Evidence) {
		const items = await this.refreshDeliveries();
		if (this.passive === evidence) await evidence.observe(items);
	}
	private async observe(s: Signed) {
		const active = () => this.signed === s && this.current(s.proof.grant);
		if (!active()) {
			void this.freeze();
			return;
		}
		await s.evidence.observe(await this.refreshDeliveries());
		const latest = await s.evidence.projection();
		if (!active()) return;
		this.projection = latest;
		if (latest.received) await s.control.onInitialReceipt();
		await s.evidence.pump(
			s.control,
			(report) =>
				active() ? s.host.report(s.work.discussionId, report.requestId, report.text) : Promise.resolve(null),
			active,
		);
		const view = await s.evidence.projection();
		if (active()) this.projection = view;
	}
	invalidatePreview() {
		this.prepared = undefined;
	}
	private ensureServing() {
		// 交接时旧进程先停写，HTTP 请求仍可能在排空。不能把这段暂停当作新进程可确认的预览。
		if (this.closed) throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "看板正在重新连接" });
	}
	// 远端只允许打开尚未启动的对话。普通 status 会准备签发票据，act 还可能归档原卡。
	conversationStartRevision() {
		this.ensureServing();
		return this.board?.trial &&
			this.mode === "off" &&
			!this.work &&
			!this.recoveryOnly &&
			!this.busy &&
			!this.retiring &&
			!this.suspending &&
			!this.unconfirmedFreeze &&
			!this.grant &&
			!this.owner.attached() &&
			this.store.matches()
			? this.revision
			: null;
	}
	async startConversation(revision: string) {
		if (this.conversationStartRevision() !== revision) decline("试用状态已改变，请刷新");
		this.busy = true;
		try {
			await this.launch(false, this.generation);
			this.notice = "";
		} catch {
			decline("启动失败，请在主持设备核对试用状态。");
		} finally {
			this.busy = false;
		}
	}
	async status(session: string, target?: z.infer<typeof trialTarget>): Promise<TrialView | null> {
		this.ensureServing();
		const { task } = this.store.selected;
		if (
			target &&
			((!this.managed && !(this.work?.phase === "ended" && this.deliveries.length)) ||
				task.taskId !== target.taskId ||
				task.workspaceId !== target.workspaceId ||
				task.taskCreatedAt !== target.taskCreatedAtEpochMs)
		)
			return null;
		if (this.grant && !this.current(this.grant)) void this.freeze();
		const mode = this.mode;
		if ((mode === "ended" || mode === "paused") && !this.suspending && this.work)
			await this.refreshDeliveries().catch(() => undefined);
		this.ensureServing();
		const view: TrialView = {
			mode,
			revision: this.revision,
			stopRevision: this.stopRevision,
			title: this.work?.title || "所选工作",
			createdAt: task.taskCreatedAt,
			busy: this.busy,
			retryFreeze: this.unconfirmedFreeze && !this.suspending,
			reason: this.notice || undefined,
			deliveries: this.deliveries,
			reports: this.projection.reports.map(present),
			candidate: present(this.projection.candidate),
			received: this.projection.received,
		};
		if (
			target ||
			this.busy ||
			mode === "ending" ||
			mode === "active" ||
			mode === "off" ||
			mode === "readOnly" ||
			mode === "ended"
		)
			return view;
		if (this.suspending || this.unconfirmedFreeze || this.recoveryOnly) return view;
		if (this.engine?.host.busy()) {
			view.reason = "正在处理上一条消息，完成后再核对这张卡。";
			return view;
		}
		try {
			const prior = this.prepared;
			const data =
				prior && prior.actor === session && prior.revision === this.revision && Date.now() - prior.at < 12000
					? prior.result
					: await this.prepare(session);
			if (view.revision === this.revision) {
				this.prepared = {
					at: this.prepared?.result === data ? this.prepared.at : Date.now(),
					revision: this.revision,
					actor: session,
					result: data,
				};
				view.title = data.card.title;
				view.basis = data.basis.text;
				view.ticket = data.ticket;
			}
		} catch (error) {
			if (mode === "chat" && (await this.questionsOnly(error))) view.questionsOnly = true;
			else
				view.reason =
					error instanceof TRPCError && error.code === "PRECONDITION_FAILED"
						? error.message
						: "暂时无法核对所选工作";
		}
		this.ensureServing();
		return view;
	}
	async act(session: string, request: z.infer<typeof trialAction>) {
		const { action, ticket, revision } = request;
		const stopping = action === "end" || action === "freeze" || action === "stop";
		if (!this.board?.trial) decline("试用尚未接通");
		if (
			this.closed ||
			(stopping ? revision !== this.revision && revision !== this.stopRevision : revision !== this.revision)
		)
			decline("试用状态已改变，请刷新");
		if (action === "reconsider" || action === "confirmChange" || action === "keepChange") {
			const s = this.signed;
			if (!request.inputId || !s || !this.current(s.proof.grant)) decline("试用已暂停或变更，请核对当前要求");
			if (this.busy || s.host.busy())
				throw new TRPCError({ code: "CONFLICT", message: "上一轮仍在进行，请稍后再试" });
			try {
				if (action === "reconsider") await s.host.reconsider(request.inputId, revision);
				else {
					if (!request.selectionId || !session.trim()) decline("请核对原消息和当前要求");
					await s.host.confirmChange(
						request.inputId,
						revision,
						request.selectionId,
						session,
						action === "confirmChange",
					);
				}
			} catch (error) {
				if (error instanceof TRPCError && error.code === "PRECONDITION_FAILED") throw error;
				if (error instanceof Error && error.message === "上一轮仍在进行，请稍后再试")
					throw new TRPCError({ code: "CONFLICT", message: "上一轮仍在进行，请稍后再试" });
				if (
					(error instanceof BrowserRecordError && (error.reason === "filtered" || error.reason === "conflict")) ||
					(error instanceof UserIntentRecordsError && rejectedDecisionCodes.has(error.code)) ||
					(error instanceof TRPCError && error.code === "FORBIDDEN") ||
					(error instanceof Error && rejectedChange.has(error.message))
				)
					decline("请核对原消息和当前要求");
				throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "核对结果待确认，请先查看原消息。" });
			}
		} else if (action === "end") {
			await this.end();
		} else if (action === "freeze" || action === "stop") {
			void this.freeze();
			if (action === "stop") await this.disconnect();
		} else {
			if (
				this.recoveryOnly ||
				this.busy ||
				this.retiring ||
				this.work?.phase === "ending" ||
				this.grant ||
				this.engine?.host.busy()
			)
				decline("试用状态已改变，请刷新");
			const generation = this.generation;
			this.busy = true;
			try {
				if (action === "sign") await this.sign(session, ticket, generation);
				else {
					if (this.work?.phase === "ended") {
						if (this.unconfirmedFreeze || this.suspending || this.owner.attached() || !this.store.matches())
							decline("原卡还在核对");
						this.store.archive();
						this.stopRevision = randomUUID();
						this.work = null;
						this.detached = false;
					}
					await this.launch(action === "readOnly", generation);
				}
				this.notice = "";
			} catch (error) {
				if (generation === this.generation && this.grant) void this.freeze();
				if (error instanceof TRPCError && error.code === "PRECONDITION_FAILED") throw error;
				decline("暂时无法完成，请核对原卡、要求和独立终端状态");
			} finally {
				this.busy = false;
			}
		}
		return this.status(session);
	}
	async close() {
		this.closed = true;
		if (!this.board?.trial) return;
		void this.freeze();
		await this.disconnect();
		await this.suspending?.catch(() => undefined);
	}
}
