import {
	runtimeStateStreamVersionConfirmationMessageSchema,
	runtimeStateStreamVersionedDeltaMessageSchema,
	runtimeStateStreamVersionedSnapshotMessageSchema,
} from "@runtime-contract";
import { applyRuntimeStateEntityUpdate } from "@runtime-state-stream-entity-synchronization";
import type {
	RuntimeStateStreamClientMessage,
	RuntimeStateStreamMessage,
	RuntimeStateStreamSnapshotMessage,
} from "@/runtime/types";

export const SNAPSHOT_RECOVERY_INTERVAL_MS = 5000;
export const MAX_SNAPSHOT_RECOVERY_ATTEMPTS = 3;
const INITIAL_SNAPSHOT_MISSING = "initial_snapshot_missing";

function snapshotHasWorkspaceStateIfAvailable(snapshot: RuntimeStateStreamSnapshotMessage): boolean {
	if (snapshot.currentProjectId === null || snapshot.workspaceState !== null) return true;
	const project = snapshot.projects.find((project) => project?.id === snapshot.currentProjectId);
	return project?.availability?.status === "unavailable";
}

export class RuntimeStateStreamVersionedReceiver {
	private baseline: RuntimeStateStreamSnapshotMessage | null = null;
	private hasReceivedLegacySnapshot = false;
	private runtimeGenerationId: string | null = null;
	private sequenceNumber = 0;
	private recoveryAttemptCount = 0;
	private recoverySourceFingerprint: string | null = null;
	private recoveryPending = false;
	private initialSnapshotSourceVersion: string | null = null;
	private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
	private initialSnapshotTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(
		private readonly send: (message: RuntimeStateStreamClientMessage) => void,
		private readonly reportError: (message: string, isRecoveringInitialSnapshot?: boolean) => void,
		private readonly reportInitialSnapshotRecoveryExhausted?: () => void,
		interruptedInitialSnapshotAttempts = 0,
		private readonly onVersionConfirmed?: () => void,
	) {
		this.recoveryAttemptCount = interruptedInitialSnapshotAttempts;
		if (interruptedInitialSnapshotAttempts > 0) this.recoverySourceFingerprint = INITIAL_SNAPSHOT_MISSING;
	}

	get initialSnapshotRecoveryAttempts(): number {
		return this.hasReceivedInitialSnapshot ? 0 : this.recoveryAttemptCount;
	}

	get hasReceivedInitialSnapshot(): boolean {
		return this.baseline !== null || this.hasReceivedLegacySnapshot;
	}

	// 同一轮内的 online / visibilitychange 不追加预算，也不打断尚在等待的第三次请求。
	resumeExhaustedRecovery(): boolean {
		if (
			!this.recoverySourceFingerprint ||
			this.recoveryPending ||
			this.recoveryAttemptCount < MAX_SNAPSHOT_RECOVERY_ATTEMPTS
		)
			return false;
		this.recoveryAttemptCount = 0;
		this.recover(this.recoverySourceFingerprint);
		return true;
	}

	get hasVersionedBaseline(): boolean {
		return this.runtimeGenerationId !== null;
	}

	confirmVersion(): void {
		if (this.runtimeGenerationId)
			this.send({
				type: "confirm_state_version_v2",
				runtimeGenerationId: this.runtimeGenerationId,
				sequenceNumber: this.sequenceNumber,
			});
	}

	dispose(): void {
		this.clearInitialSnapshotTimer();
		if (this.recoveryTimer !== null) clearTimeout(this.recoveryTimer);
		this.recoveryTimer = null;
	}

	waitForInitialSnapshot(): void {
		if (this.hasReceivedInitialSnapshot || this.recoveryPending || this.initialSnapshotTimer !== null) return;
		this.initialSnapshotTimer = setTimeout(() => this.recoverMissingInitialSnapshot(), SNAPSHOT_RECOVERY_INTERVAL_MS);
	}

	private clearInitialSnapshotTimer(): void {
		if (this.initialSnapshotTimer !== null) clearTimeout(this.initialSnapshotTimer);
		this.initialSnapshotTimer = null;
	}

	recoverMissingInitialSnapshot(): void {
		if (!this.hasReceivedInitialSnapshot) this.recover(INITIAL_SNAPSHOT_MISSING);
	}

	private recover(fingerprint: string): void {
		if (!this.hasReceivedInitialSnapshot) {
			this.clearInitialSnapshotTimer();
			fingerprint = INITIAL_SNAPSHOT_MISSING;
		}
		if (this.recoverySourceFingerprint !== fingerprint) {
			this.recoveryAttemptCount = 0;
			this.recoverySourceFingerprint = fingerprint;
		}
		if (this.recoveryPending) return;
		if (this.recoveryAttemptCount >= MAX_SNAPSHOT_RECOVERY_ATTEMPTS) return;
		this.recoveryPending = true;
		this.recoveryAttemptCount += 1;
		this.reportError(
			`状态同步缺少完整基线，正在自动恢复（${this.recoveryAttemptCount}/${MAX_SNAPSHOT_RECOVERY_ATTEMPTS}）`,
			!this.hasReceivedInitialSnapshot,
		);
		this.send({ type: "request_state_snapshot_v2" });
		this.recoveryTimer = setTimeout(() => {
			this.recoveryTimer = null;
			this.recoveryPending = false;
			if (this.recoveryAttemptCount < MAX_SNAPSHOT_RECOVERY_ATTEMPTS) {
				this.recover(this.recoverySourceFingerprint ?? fingerprint);
			} else if (!this.hasReceivedInitialSnapshot) {
				this.reportInitialSnapshotRecoveryExhausted?.();
			} else {
				this.reportError("状态同步恢复暂未成功，已保留现有内容；连接、源版本或订阅范围变化后自动重试");
			}
		}, SNAPSHOT_RECOVERY_INTERVAL_MS);
	}

	resumeRecoveryAfterScopeChange(): void {
		if (this.hasReceivedInitialSnapshot && this.recoverySourceFingerprint) {
			this.dispose();
			this.recoveryPending = false;
			this.recoveryAttemptCount = 0;
			this.recover(this.recoverySourceFingerprint);
		}
	}

	receive(message: RuntimeStateStreamMessage): RuntimeStateStreamMessage | null {
		if (message.type === "snapshot") {
			// 旧协议允许缺少新增字段，仍须有足以呈现项目和看板的结构。
			if (
				(message.currentProjectId !== null && typeof message.currentProjectId !== "string") ||
				!Array.isArray(message.projects) ||
				(message.workspaceState !== null && !Array.isArray(message.workspaceState?.board?.columns)) ||
				!snapshotHasWorkspaceStateIfAvailable(message)
			) {
				this.recoverMissingInitialSnapshot();
				return null;
			}
			this.hasReceivedLegacySnapshot = true;
			this.dispose();
			this.recoveryPending = false;
			this.recoveryAttemptCount = 0;
			this.recoverySourceFingerprint = null;
			return message;
		}
		if (message.type === "state_snapshot_v2") {
			const parsed = runtimeStateStreamVersionedSnapshotMessageSchema.safeParse(message);
			if (!parsed.success) {
				this.recover(`${message.runtimeGenerationId}:${message.sequenceNumber}`);
				return null;
			}
			message = parsed.data;
			if (
				message.workspaceId !== message.snapshot.currentProjectId ||
				!Number.isSafeInteger(message.sequenceNumber) ||
				!snapshotHasWorkspaceStateIfAvailable(message.snapshot)
			) {
				this.recover(`${message.runtimeGenerationId}:${message.sequenceNumber}`);
				return null;
			}
			if (
				this.runtimeGenerationId === message.runtimeGenerationId &&
				message.sequenceNumber <= this.sequenceNumber &&
				!this.recoverySourceFingerprint
			)
				return null;
			this.dispose();
			this.recoveryPending = false;
			this.recoveryAttemptCount = 0;
			this.recoverySourceFingerprint = null;
			this.runtimeGenerationId = message.runtimeGenerationId;
			this.sequenceNumber = message.sequenceNumber;
			this.baseline = message.snapshot;
			return message.snapshot;
		}
		if (message.type === "state_version_v2") {
			if (!runtimeStateStreamVersionConfirmationMessageSchema.safeParse(message).success) return null;
			const fingerprint = `${message.runtimeGenerationId}:${message.sequenceNumber}`;
			if (!this.hasReceivedInitialSnapshot && this.initialSnapshotSourceVersion !== fingerprint) {
				this.initialSnapshotSourceVersion = fingerprint;
				// 首帧等待期间保持原预算。耗尽后只凭服务端明确给出的新来源版本开启下一轮。
				if (!this.recoveryPending && this.recoveryAttemptCount >= MAX_SNAPSHOT_RECOVERY_ATTEMPTS)
					this.recoveryAttemptCount = 0;
			}
			if (
				message.runtimeGenerationId !== this.runtimeGenerationId ||
				message.sequenceNumber !== this.sequenceNumber ||
				message.workspaceId !== this.baseline?.currentProjectId
			)
				this.recover(fingerprint);
			else if (!this.recoverySourceFingerprint) this.onVersionConfirmed?.();
			return null;
		}
		if (!this.hasReceivedInitialSnapshot && message.type === "projects_updated") return null;
		if (message.type !== "state_delta_v2") return message;
		const fingerprint = `${message.runtimeGenerationId}:${message.sequenceNumber}`;
		const parsed = runtimeStateStreamVersionedDeltaMessageSchema.safeParse(message);
		if (!parsed.success) {
			this.recover(fingerprint);
			return null;
		}
		message = parsed.data;
		if (
			!this.baseline ||
			this.runtimeGenerationId !== message.runtimeGenerationId ||
			message.workspaceId !== this.baseline.currentProjectId ||
			message.previousSequenceNumber !== this.sequenceNumber ||
			message.sequenceNumber !== this.sequenceNumber + 1 ||
			this.recoverySourceFingerprint
		) {
			this.recover(fingerprint);
			return null;
		}
		try {
			const next = applyRuntimeStateEntityUpdate(this.baseline, message.update);
			this.baseline = next;
			this.sequenceNumber = message.sequenceNumber;
			const update = message.update;
			if (update.type === "projects_patch")
				return {
					type: "projects_updated",
					currentProjectId: next.currentProjectId,
					projects: next.projects,
					initiatives: next.initiatives,
					initiativeSnapshotIsAuthoritative:
						update.initiativeSnapshotIsAuthoritative ?? update.initiatives !== undefined,
				};
			if (update.type === "metadata_patch")
				return {
					type: "workspace_metadata_updated",
					workspaceId: update.workspaceId,
					workspaceMetadata: next.workspaceMetadata!,
				};
			if (update.type === "sessions_patch")
				return {
					type: "task_sessions_updated",
					workspaceId: update.workspaceId,
					summaries: update.sessions.upserts,
				};
			return {
				type: "workspace_state_updated",
				workspaceId: update.workspaceId,
				workspaceState: next.workspaceState!,
			};
		} catch {
			this.recover(fingerprint);
			return null;
		}
	}
}
