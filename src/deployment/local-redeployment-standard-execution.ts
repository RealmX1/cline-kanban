import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, open, readdir, readFile, realpath, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as waitForRuntimeReadiness } from "node:timers/promises";
import { z } from "zod";
import {
	assertMacOSGraphicalSession,
	readMacOSLoginSession,
} from "../agent-session-pty-host/host-process/macos-login-session";
import { macOSLoginSessionSchema } from "../core/agent-session-pty-host-diagnostics-contract";
import {
	type AuthorizedUnretainableHandoverSession,
	authorizedUnretainableHandoverSessionSchema,
	authorizedUnretainableSessionHandoverSchema,
} from "../core/api-contract";
import { getRuntimeFetch } from "../core/runtime-endpoint";
import { inspectRequirements } from "../cross-device-sync/configuration-requirements";
import { assertDeployFollowAuthorization } from "../cross-device-sync/deploy-follow-state";
import { assertDeployPeerCompatibility } from "../cross-device-sync/deploy-impact";
import { trainConflictBlocker, trainDeploymentBlocker } from "../cross-device-sync/train-lease";
import { lockedFileSystem } from "../fs/locked-file-system";
import {
	liveRuntimeAcceptsPlannedHandoverRestartWithAuthorizedUnretainableSessions,
	plannedRedeploymentHandoverDispatch,
} from "../server/authorized-unretainable-session-handover";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import {
	loadPersistedWorkspaceSessionsById,
	readRegisteredWorkspaceRawSnapshot,
	resolveRegisteredWorkspaceScopeByIdWithoutGitProbe,
} from "../state/workspace-state";
import { assertTaskClosureStorageProtocolCompatibleWithDistribution } from "../task-closure/task-closure-storage-protocol-compatibility";
import {
	readProcessIdentity,
	readSystemBootIdentity,
} from "../task-command-execution/task-command-execution-supervisor";
import {
	type HostedSessionRuntimeAdoptionAcceptanceReceipt,
	hostedSessionAdoptionReceiptMatchesDeploymentRestart,
	hostedSessionRuntimeAdoptionAcceptanceReceiptDirectory,
	hostedSessionRuntimeAdoptionAcceptanceReceiptSchema,
} from "../terminal/hosted-session-runtime-adoption-acceptance-receipt";
import { resolvePackagedBrowserHarnessRepositoryRoot } from "../validation-cache/core-commit-validation-suite-catalog";
import { readDeployMarker } from "./deploy-marker";
import { inspectFilesystemLockProtocolTransitionPreflight } from "./filesystem-lock-protocol-transition-preflight";
import {
	fingerprintLocalDeploymentDistribution,
	localDeploymentGlobalCliLinkMatchesPublishedEntrypoint,
	localDeploymentPublishedCliEntrypointIsExecutable,
	verifyLocalDeploymentPublishedFiles,
} from "./local-deployment-distribution-manifest";
import { initializeLocalDeploymentExecution, readLocalDeploymentExecution } from "./local-deployment-execution";
import {
	LOCAL_DEPLOYMENT_IRREVERSIBLE_STAGES,
	LOCAL_DEPLOYMENT_STAGES_IN_EXECUTION_ORDER,
	type LocalDeploymentStage,
	localDeploymentCommandOriginalSchema,
	localDeploymentExecutionManifestSchema,
	localRedeploymentRevocationSchema,
} from "./local-deployment-execution-contract";
import {
	localDeploymentNativeProcessIdentitySchema,
	proveLocalDeploymentProcessChanged,
	readLocalDeploymentNativeProcessIdentity,
	resolveLocalDeploymentDarwinNativeProbe,
} from "./local-deployment-process-identity";
import { observeLocalDeploymentRecoveryEvidence } from "./local-deployment-recovery-evidence";
import { assertRecordedDeploymentRuntimeGeneration } from "./local-deployment-registration-runtime";
import {
	isClosedLocalDeploymentPreservationCancellation,
	type LocalDeploymentTargetStageRecoveryBudget,
	readLocalDeploymentTargetStageRecoveryBudget,
} from "./local-deployment-target-stage-recovery-budget";
import { observeCancelledQualityFailure } from "./local-redeployment-cancelled-quality-failure";
import { verifyEmergencyDeploymentAuthorization } from "./local-redeployment-emergency-authorization";
import { emergencyPublicationAlreadyApplied } from "./local-redeployment-emergency-recovery";
import { registerLocalRedeploymentRebuildableArtifact } from "./local-redeployment-failed-attempt-artifact-cleanup";
import { observeLocalRedeploymentBlockingFailureRecovery } from "./local-redeployment-failure-recovery-evidence";
import {
	isPathEqualOrInside,
	readTargetVerifiedBackupBaseline,
	resolveCanonicalPathHandlingMissingTail,
	writeTargetVerifiedBackupBaseline,
} from "./local-redeployment-incremental-backup";
import { observeLegacyDependencyRecovery } from "./local-redeployment-legacy-dependencies";
import {
	captureLocalRedeploymentLivePaths,
	compareLocalRedeploymentLivePaths,
	type LocalRedeploymentLiveSessionBinding,
	localRedeploymentLivePathInventorySchema,
	readLocalRedeploymentPriorAffectedTaskBindings,
	readLocalRedeploymentVerifiedPathRemovals,
	resolveLocalRedeploymentAffectedTasks,
} from "./local-redeployment-live-paths";
import { readBoundMissingGitParentWorktreeVerificationCheck } from "./local-redeployment-missing-git-parent-worktree";
import {
	clearLocalRedeploymentFilesystemEvidenceRequests,
	observeLocalRedeploymentFilesystemEvidence,
	readLocalRedeploymentMachineEvidenceRequests,
	reuseLocalRedeploymentCheck,
} from "./local-redeployment-persistent-checks";
import {
	assertLocalRedeploymentNotRevoked,
	assertLocalRedeploymentOwnerStillEligible,
	chooseBoundDeploymentValidationProfile,
	createBoundLocalRedeploymentSourceValidationArguments,
	executeLocalRedeploymentFile,
	type FrozenLocalRedeploymentRequest,
	LOCAL_REDEPLOYMENT_AUTHORIZED_OWNER_INTERRUPTION_FILENAME,
	LOCAL_REDEPLOYMENT_SESSION_CONTINUITY_PREFLIGHT_FILENAME,
	LocalRedeploymentIdentityMismatch,
	LocalRedeploymentQualityFailure,
	localRedeploymentAuthorizedOwnerInterruptionSchema,
	localRedeploymentRuntimeBaselineSchema,
	localRedeploymentSha256,
	readBoundPreviousLocalRedeployment,
	readFrozenLocalRedeploymentRequest,
	readLocalRedeploymentJson,
	readLocalRedeploymentSessionInterruptionAuthorization,
	writeLocalRedeploymentJson,
} from "./local-redeployment-preparation";
import {
	observePublicationPredecessorRecovery,
	publicationPredecessorChanged,
	publicationPredecessorIsCurrent,
} from "./local-redeployment-publication-predecessor";
import { observeLocalRedeploymentRepairValidationEligibility } from "./local-redeployment-repair-continuation";
import { observeReverifiedTrain } from "./local-redeployment-reverified-train";
import { preserveLocalRedeploymentRuntimeRestartAcceptance } from "./local-redeployment-runtime-restart-acceptance";
import {
	backupLocalRedeploymentRuntimeState,
	captureLocalRedeploymentState,
	observeBoundWorktreeWithMissingGitParent,
	queryLocalRedeploymentRuntime,
	verifyLocalRedeploymentBoundMissingGitParentWorktreePreservation,
} from "./local-redeployment-state-preservation";
import {
	assessLocalRedeploymentStorageCompatibility,
	type LocalRedeploymentObservedWriterInventory,
	type LocalRedeploymentStorageCompatibilityBinding,
	localRedeploymentStorageAdmissionReceiptSchema,
} from "./local-redeployment-storage-compatibility";
import {
	runMainlineTrainBeforePublication,
	smokeLocalRedeploymentPackagedRelease,
	smokeLocalRedeploymentStagedCandidate,
	verifyLocalRedeploymentLegacyRuntimeDependencies,
	verifySourceValidationForPublication,
	writeLocalRedeploymentBackgroundValidationIntent,
	writeLocalRedeploymentValidationPlans,
} from "./local-redeployment-validation";
import {
	acceptBoundVersionedRelease,
	prepareBoundVersionedRelease,
	publishBoundVersionedRelease,
	readBoundVersionedRelease,
	readVerifiedVersionedRuntime,
	verifyBoundVersionedReleaseLauncher,
	versionedReleaseStorageIdentity,
} from "./local-redeployment-versioned-release";

export { LocalRedeploymentQualityFailure };

export function extractLocalDeploymentManifestRequestFields(request: FrozenLocalRedeploymentRequest["request"]) {
	const {
		serviceLaunch: _serviceLaunch,
		recoveryEvidenceCheckoutPath: _recoveryCheckout,
		sourceValidationEvidenceFilePaths: _sourceEvidence,
		previousDeploymentExecution: _previousExecution,
		nonPreservableSessionInterruptionAuthorization: _sessionInterruptionAuthorization,
		versionedRelease: _versionedRelease,
		sourceValidationProfile: _sourceValidationProfile,
		emergencyAuthorizationUtteranceId: _emergencyAuthorizationUtteranceId,
		packagedBrowserAcceptanceEvidenceFilePaths: _packagedBrowserAcceptanceEvidenceFilePaths,
		packagedBrowserAcceptancePolicy: _packagedBrowserAcceptancePolicy,
		...manifestFields
	} = request;
	return manifestFields;
}

export function localRedeploymentStageCommandStatus(
	error: unknown,
): "quality_validation_failed" | "human_decision_required" | "machine_evidence_pending" {
	if (error instanceof LocalRedeploymentIdentityMismatch) return "human_decision_required";
	if (error instanceof LocalRedeploymentQualityFailure) return "quality_validation_failed";
	return "machine_evidence_pending";
}
const normalizeStart = (value: string): string => value.trim().replace(/\s+/gu, " ");

class LocalRedeploymentStandardCommandFailure extends Error {
	readonly stdout: string;
	readonly exitCode: number | null;
	constructor(name: string, original: string, stdout: string, exitCode: number | null) {
		super(`标准部署命令未成功：${name}；原件 ${original}`);
		this.name = "LocalRedeploymentStandardCommandFailure";
		this.stdout = stdout;
		this.exitCode = exitCode;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object";
}

export function canonicalizeInterruptedSessionsForHandover(
	blockingSessions: readonly unknown[],
): { ok: true; interruptedSessions: AuthorizedUnretainableHandoverSession[] } | { ok: false; reason: string } {
	const interruptedSessions: AuthorizedUnretainableHandoverSession[] = [];
	for (const session of blockingSessions) {
		if (!isRecord(session)) return { ok: false, reason: "不可保留会话清单含无法识别的条目" };
		const { workspaceId, conversationSessionId } = session;
		if (typeof workspaceId !== "string" || workspaceId.length === 0) {
			return { ok: false, reason: "不可保留会话缺少工作区身份" };
		}
		if (typeof conversationSessionId !== "string" || conversationSessionId.length === 0) {
			return { ok: false, reason: "不可保留会话缺少会话身份" };
		}
		const processId =
			session.processId === null
				? null
				: typeof session.processId === "number" && Number.isInteger(session.processId) && session.processId > 0
					? session.processId
					: undefined;
		if (processId === undefined) return { ok: false, reason: "不可保留会话缺少可核对的进程身份" };
		const nativeConversationSessionId =
			typeof session.nativeConversationSessionId === "string" ? session.nativeConversationSessionId : null;
		const runtimeSessionIncarnationId =
			typeof session.runtimeSessionIncarnationId === "string" ? session.runtimeSessionIncarnationId : null;
		const sessionKind =
			session.sessionTransport === "acp_stdio_subprocess" || session.sessionTransport === "in_process_cline_sdk"
				? session.sessionTransport
				: session.ownership === "runtime_process"
					? "runtime_process_pty"
					: session.ownership === "ownership_unknown"
						? "ownership_unknown_pty"
						: null;
		if (!sessionKind) return { ok: false, reason: "不可保留会话缺少可绑定的通道或归属" };
		interruptedSessions.push({
			workspaceId,
			conversationSessionId,
			processId,
			nativeConversationSessionId,
			runtimeSessionIncarnationId,
			sessionKind,
		});
	}
	return { ok: true, interruptedSessions };
}

export function resolveAuthorizedOwnerSessionFromBlockingInventory(input: {
	blockingSessions: readonly unknown[];
	workspaceId: string;
	owner: {
		conversationSessionId: string;
		nativeSessionId: string;
		runtimeSessionIncarnationId: string | null;
	};
	persistedOwnerSummary: {
		nativeSessionId: string | null;
		runtimeSessionIncarnationId: string | null;
	} | null;
}):
	| {
			status: "matched";
			session: {
				workspaceId: string;
				conversationSessionId: string;
				nativeConversationSessionId: string;
				runtimeSessionIncarnationId: string | null;
			};
	  }
	| { status: "not_present" }
	| { status: "unconfirmed" } {
	let sawUnconfirmedOwner = false;
	for (const session of input.blockingSessions) {
		if (!isRecord(session)) continue;
		if (session.workspaceId !== input.workspaceId) continue;
		if (session.conversationSessionId !== input.owner.conversationSessionId) continue;
		const identityOnDiagnostic = "nativeConversationSessionId" in session || "runtimeSessionIncarnationId" in session;
		if (identityOnDiagnostic) {
			const native = session.nativeConversationSessionId;
			const incarnation = session.runtimeSessionIncarnationId ?? null;
			if (native === input.owner.nativeSessionId && incarnation === input.owner.runtimeSessionIncarnationId) {
				return {
					status: "matched",
					session: {
						workspaceId: input.workspaceId,
						conversationSessionId: input.owner.conversationSessionId,
						nativeConversationSessionId: input.owner.nativeSessionId,
						runtimeSessionIncarnationId: input.owner.runtimeSessionIncarnationId,
					},
				};
			}
			continue;
		}
		if (session.sessionTransport !== "acp_stdio_subprocess" && session.sessionTransport !== "in_process_cline_sdk") {
			sawUnconfirmedOwner = true;
			continue;
		}
		const persisted = input.persistedOwnerSummary;
		if (
			persisted?.nativeSessionId === input.owner.nativeSessionId &&
			persisted.runtimeSessionIncarnationId === input.owner.runtimeSessionIncarnationId
		) {
			return {
				status: "matched",
				session: {
					workspaceId: input.workspaceId,
					conversationSessionId: input.owner.conversationSessionId,
					nativeConversationSessionId: input.owner.nativeSessionId,
					runtimeSessionIncarnationId: input.owner.runtimeSessionIncarnationId,
				},
			};
		}
		sawUnconfirmedOwner = true;
	}
	return sawUnconfirmedOwner ? { status: "unconfirmed" } : { status: "not_present" };
}

function readNativeHandoverOutcome(stdout: string): {
	outcome?: string;
	runtimeProcessId?: number;
	runtimeProcessStartTimeText?: string;
	authorizedUnretainableSessionHandoverBound?: boolean;
	authorizedUnretainableSessionsAtHandoverAcceptance?: AuthorizedUnretainableHandoverSession[];
} | null {
	const trimmed = stdout.trim();
	if (!trimmed) return null;
	try {
		const parsed = JSON.parse(trimmed) as {
			outcome?: unknown;
			runtimeProcessId?: unknown;
			runtimeProcessStartTimeText?: unknown;
			authorizedUnretainableSessionHandoverBound?: unknown;
			authorizedUnretainableSessionsAtHandoverAcceptance?: unknown;
		};
		if (!parsed || typeof parsed !== "object") return null;
		return {
			outcome: typeof parsed.outcome === "string" ? parsed.outcome : undefined,
			runtimeProcessId: typeof parsed.runtimeProcessId === "number" ? parsed.runtimeProcessId : undefined,
			runtimeProcessStartTimeText:
				typeof parsed.runtimeProcessStartTimeText === "string" ? parsed.runtimeProcessStartTimeText : undefined,
			authorizedUnretainableSessionHandoverBound: parsed.authorizedUnretainableSessionHandoverBound === true,
			authorizedUnretainableSessionsAtHandoverAcceptance: authorizedUnretainableHandoverSessionSchema
				.array()
				.safeParse(parsed.authorizedUnretainableSessionsAtHandoverAcceptance).data,
		};
	} catch {
		return null;
	}
}
const candidateCheckout = (directory: string) => join(directory, "candidate-source-checkout");
const frozenExecutor = (directory: string) => join(directory, "frozen-local-redeployment-executor.mjs");
const usesBackgroundSourceValidation = (request: FrozenLocalRedeploymentRequest["request"]) =>
	request.sourceValidationProfile === "fast_then_background";

interface LocalRedeploymentRuntimeDiagnostic {
	macOSLoginSession?: unknown;
	runtimeProcessId: number;
	runtimeProcessStartTimeText: string;
	runtimeLoadedEntrypointSha256?: string;
	runtimeIdentity: { runtimeHomeDirectoryPath: string; runtimePort: number };
}

// 历史实例没有会话诊断。只阻止依赖原 runner 的交接，不妨碍查询、取消或离线恢复。
function assertMacOSDeploymentSession(value: unknown, owner: string): void {
	const parsed = macOSLoginSessionSchema.safeParse(value);
	if (!parsed.success)
		throw new LocalRedeploymentIdentityMismatch(
			`${owner}缺少 macOS 登录会话证据，无法确认 Aqua。请保留现有会话，在获准的维护窗口从图形桌面启动绑定服务。`,
		);
	if (parsed.data.manager === "unknown" && parsed.data.loginKeychain !== "interaction_not_allowed")
		throw new Error(owner + " 图形会话探测暂不可用，等待恢复后重查");
	try {
		assertMacOSGraphicalSession(parsed.data);
	} catch (error) {
		throw new LocalRedeploymentIdentityMismatch(`${owner} ${String(error)}`);
	}
}

function matchesDeploymentRuntimeTarget(
	report: LocalRedeploymentRuntimeDiagnostic,
	target: FrozenLocalRedeploymentRequest["request"]["runtimeIdentity"],
): boolean {
	return (
		report.runtimeIdentity.runtimeHomeDirectoryPath === target.runtimeHomeDirectoryPath &&
		report.runtimeIdentity.runtimePort === target.runtimePort
	);
}

async function readSingleDeploymentRuntimeListener(port: number): Promise<number | null> {
	const binary = process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof";
	try {
		const { stdout } = await executeLocalRedeploymentFile(binary, ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"], {
			timeout: 3_000,
		});
		const listeners = [...new Set([...stdout.matchAll(/^p([1-9]\d*)$/gmu)].map((item) => Number(item[1])))];
		return listeners.length === 1 ? listeners[0] : null;
	} catch {
		return null;
	}
}

export async function observeLocalRedeploymentRuntimeBaseline(
	frozen: FrozenLocalRedeploymentRequest,
	expectedLoadedEntrypointSha256?: string,
	sessionCheck?: "before_launch",
) {
	const request = frozen.request;
	try {
		const readReport = () =>
			queryLocalRedeploymentRuntime(
				request,
				"runtime.getAgentSessionPtyHostDiagnostics",
			) as Promise<LocalRedeploymentRuntimeDiagnostic>;
		const report = await readReport();
		if (!matchesDeploymentRuntimeTarget(report, request.runtimeIdentity))
			throw new Error("监听实例 home 或端口与冻结目标不匹配");
		if (process.platform === "darwin" && sessionCheck)
			assertMacOSDeploymentSession(report.macOSLoginSession, "监听实例");
		if (
			expectedLoadedEntrypointSha256 !== undefined &&
			report.runtimeLoadedEntrypointSha256 !== expectedLoadedEntrypointSha256
		)
			return localRedeploymentRuntimeBaselineSchema.parse({
				state: "unknown",
				runtimeBefore: null,
				reason: "监听实例已加载的入口与待登记候选不一致",
			});
		const [current, nativeIdentity] = await Promise.all([
			readProcessIdentity(report.runtimeProcessId),
			readLocalDeploymentNativeProcessIdentity(report.runtimeProcessId),
		]);
		if (
			!current ||
			!normalizeStart(current.startAndCommand).startsWith(`${normalizeStart(report.runtimeProcessStartTimeText)} `)
		) {
			// 旧诊断包含启动时本地时区的 lstart。严格绑定监听者与两次原生代际，可在时区切换后继续验证。
			if (
				!nativeIdentity ||
				(await readSingleDeploymentRuntimeListener(request.runtimeIdentity.runtimePort)) !== report.runtimeProcessId
			)
				throw new Error("监听实例原生进程代际尚未核实");
			const repeated = await readReport();
			const repeatedListener = await readSingleDeploymentRuntimeListener(request.runtimeIdentity.runtimePort);
			const repeatedIdentity = await readLocalDeploymentNativeProcessIdentity(report.runtimeProcessId);
			if (
				!matchesDeploymentRuntimeTarget(repeated, request.runtimeIdentity) ||
				repeated.runtimeProcessId !== report.runtimeProcessId ||
				repeated.runtimeProcessStartTimeText !== report.runtimeProcessStartTimeText ||
				repeated.runtimeLoadedEntrypointSha256 !== report.runtimeLoadedEntrypointSha256 ||
				repeatedListener !== report.runtimeProcessId ||
				repeatedIdentity?.systemBootIdentity !== nativeIdentity.systemBootIdentity ||
				repeatedIdentity.nativeProcessGenerationIdentity !== nativeIdentity.nativeProcessGenerationIdentity
			)
				throw new Error("监听实例在旧诊断原生补证期间变化");
		}
		return localRedeploymentRuntimeBaselineSchema.parse({
			state: "verified_online",
			runtimeBefore: {
				processId: report.runtimeProcessId,
				processStartTimeText: report.runtimeProcessStartTimeText,
				...(nativeIdentity ? { nativeIdentity } : {}),
			},
		});
	} catch (error) {
		if (error instanceof LocalRedeploymentIdentityMismatch) throw error;
		let refused = false;
		try {
			await (await getRuntimeFetch())(
				`http://${request.runtimeIdentity.runtimeHost === "::1" ? "[::1]" : request.runtimeIdentity.runtimeHost}:${request.runtimeIdentity.runtimePort}`,
				{ signal: AbortSignal.timeout(2_000) },
			);
		} catch (connectionError) {
			refused =
				connectionError instanceof Error &&
				"cause" in connectionError &&
				(connectionError.cause as NodeJS.ErrnoException)?.code === "ECONNREFUSED";
		}
		if (refused) {
			try {
				let noListener = false;
				const listenerProbeArguments = ["-nP", `-iTCP:${request.runtimeIdentity.runtimePort}`, "-sTCP:LISTEN"];
				const listenerProbeBinaries = process.platform === "darwin" ? ["lsof", "/usr/sbin/lsof"] : ["lsof"];
				for (const binary of listenerProbeBinaries) {
					try {
						await executeLocalRedeploymentFile(binary, listenerProbeArguments, { timeout: 3_000 });
						noListener = false;
						break;
					} catch (nativeError) {
						const code = (nativeError as { code?: number | string }).code;
						if (code === "ENOENT") continue;
						noListener = code === 1;
						break;
					}
				}
				const systemBootIdentity = await readSystemBootIdentity();
				if (noListener && systemBootIdentity)
					return localRedeploymentRuntimeBaselineSchema.parse({
						state: "verified_offline",
						runtimeBefore: null,
						listenerObservation: "connection_refused_and_no_listener",
						systemBootIdentity,
					});
			} catch {
				/* 原生证据不可读时保留未知，不能用超时冒充离线。 */
			}
		}
		return localRedeploymentRuntimeBaselineSchema.parse({
			state: "unknown",
			runtimeBefore: null,
			reason: String(error),
		});
	}
}

type ObservedLocalRedeploymentRuntimeBaseline = Awaited<ReturnType<typeof observeLocalRedeploymentRuntimeBaseline>>;

async function observeLocalRedeploymentSessionContinuity(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	baseline: ObservedLocalRedeploymentRuntimeBaseline,
) {
	const { request } = frozen;
	if (baseline.state !== "verified_online")
		return {
			status: baseline.state === "verified_offline" ? "offline" : "unavailable",
			blockingReasons: baseline.state === "unknown" ? [baseline.reason] : [],
			blockingSessions: [],
			readiness: null,
		};
	let output: string;
	let readinessCommandSucceeded = false;
	const authorization = await readLocalRedeploymentSessionInterruptionAuthorization(directory, frozen);
	try {
		const darwinNativeProbe = await resolveLocalDeploymentDarwinNativeProbe();
		output = (
			await executeLocalRedeploymentFile(
				request.deploymentNodeBinaryPath,
				[
					join(candidateCheckout(directory), "scripts/verify-agent-session-pty-host-runtime-readiness.mjs"),
					"--candidate-source-commit",
					request.candidateSourceCommit,
					...(authorization ? [] : ["--before-runtime-restart"]),
					"--expected-runtime-process-id",
					String(baseline.runtimeBefore.processId),
				],
				{
					timeout: 10_000,
					maxBuffer: 4_194_304,
					env: {
						...process.env,
						KANBAN_DEPLOYMENT_DARWIN_NATIVE_PROBE: darwinNativeProbe ?? undefined,
						KANBAN_RUNTIME_HOST: request.runtimeIdentity.runtimeHost,
						KANBAN_RUNTIME_PORT: String(request.runtimeIdentity.runtimePort),
					},
				},
			)
		).stdout;
		readinessCommandSucceeded = true;
	} catch (error) {
		output = error instanceof Error && "stdout" in error && typeof error.stdout === "string" ? error.stdout : "";
	}
	try {
		const readiness = JSON.parse(output) as Record<string, unknown>;
		const runtimeIdentity = readiness.runtimeIdentity as Partial<typeof request.runtimeIdentity> | undefined;
		const currentGenerationMatches =
			readiness.runtimeProcessId === baseline.runtimeBefore.processId &&
			normalizeStart(String(readiness.runtimeProcessStartTimeText)) ===
				normalizeStart(baseline.runtimeBefore.processStartTimeText) &&
			runtimeIdentity?.runtimeHomeDirectoryPath === request.runtimeIdentity.runtimeHomeDirectoryPath &&
			runtimeIdentity.runtimePort === request.runtimeIdentity.runtimePort;
		const blockingSessions = Array.isArray(readiness.blockingSessions) ? readiness.blockingSessions : [];
		const blockingReasons = Array.isArray(readiness.failures)
			? readiness.failures.filter((reason: unknown): reason is string => typeof reason === "string")
			: [];
		if (!currentGenerationMatches) blockingReasons.push("连续性诊断尚未核对当前运行代际");
		if (readiness.ok === true && !readinessCommandSucceeded) blockingReasons.push("连续性诊断未成功退出");
		const ready = currentGenerationMatches && readiness.ok === true && readinessCommandSucceeded;
		return {
			status: ready ? "ready" : currentGenerationMatches && readiness.ok === false ? "blocked" : "unavailable",
			blockingReasons,
			blockingSessions,
			readiness: ready
				? { ...readiness, blockingSessions, nonPreservableSessionInterruptionAuthorization: authorization }
				: null,
		};
	} catch {
		return {
			status: "unavailable",
			blockingReasons: ["会话连续性诊断暂不可读"],
			blockingSessions: [],
			readiness: null,
		};
	}
}

async function recordLocalRedeploymentSessionContinuity(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	baseline: ObservedLocalRedeploymentRuntimeBaseline,
) {
	const observation = await observeLocalRedeploymentSessionContinuity(directory, frozen, baseline);
	const checkedAtEpochMs = Date.now();
	const waiting = observation.status === "blocked" || observation.status === "unavailable";
	const receipt = {
		requestSha256: frozen.requestSha256,
		runtimeBaseline: baseline,
		status: observation.status,
		blockingReasons: observation.blockingReasons,
		blockingSessions: observation.blockingSessions,
		checkedAtEpochMs,
		nextCheckAtEpochMs: waiting ? checkedAtEpochMs + 30_000 : null,
		recoveryCondition: waiting
			? "阻塞会话自然退出、登记已获准的会话中断，或当前实例诊断恢复后，重新核验会话与运行代际"
			: null,
	};
	const firstObservationPath = join(directory, "initial-session-continuity-preflight.json");
	if (!existsSync(firstObservationPath)) await writeLocalRedeploymentJson(firstObservationPath, receipt);
	await writeLocalRedeploymentJson(join(directory, LOCAL_REDEPLOYMENT_SESSION_CONTINUITY_PREFLIGHT_FILENAME), receipt);
	return observation;
}

async function requireLocalRedeploymentSessionContinuity(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	baseline: ObservedLocalRedeploymentRuntimeBaseline,
) {
	const observation = await recordLocalRedeploymentSessionContinuity(directory, frozen, baseline);
	await assertLocalRedeploymentOwnerStillEligible(directory, frozen);
	if (observation.status !== "ready" && observation.status !== "offline")
		throw Object.assign(new Error("会话连续性门禁待证，等待会话自然结束或诊断恢复"), {
			verificationCheckKey: "session-readiness",
		});
	return observation.readiness;
}

export async function runLocalRedeploymentStandardCommand(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	name: string,
	command: string[],
	cwd: string,
	acceptCompletedOriginal?: (resultPath: string) => void,
	candidateBuildInputsSha256?: string,
): Promise<string> {
	assertLocalRedeploymentNotRevoked(directory);
	const original = join(directory, "standard-command-originals", `${name}-${randomUUID()}`);
	await mkdir(original, { recursive: true });
	const stdout = await open(join(original, "stdout.txt"), "wx", 0o600);
	const stderr = await open(join(original, "stderr.txt"), "wx", 0o600);
	const startedAtEpochMs = Date.now();
	await writeLocalRedeploymentJson(join(original, "intent.json"), {
		requestSha256: frozen.requestSha256,
		command,
		cwd,
		startedAtEpochMs,
	});
	let exitCode: number | null = null;
	let candidateDistributionVerificationError: unknown;
	try {
		const darwinNativeProbe =
			name === "current-runtime-readiness" ? await resolveLocalDeploymentDarwinNativeProbe() : null;
		assertLocalRedeploymentNotRevoked(directory);
		exitCode = await new Promise<number | null>((resolve, reject) => {
			const child = spawn(command[0], command.slice(1), {
				cwd,
				stdio: ["ignore", stdout.fd, stderr.fd],
				env: {
					...process.env,
					...(darwinNativeProbe ? { KANBAN_DEPLOYMENT_DARWIN_NATIVE_PROBE: darwinNativeProbe } : {}),
					...(name === "start-bound-service-in-new-tmux-window"
						? {
								KANBAN_OWNED_COMMAND_EXECUTION_NONCE: undefined,
								KANBAN_LOCAL_DEPLOYMENT_EXECUTION_ID: undefined,
							}
						: {}),
					...(name === "source-validation"
						? {
								KANBAN_LOCAL_DEPLOYMENT_EXECUTION_ID: frozen.request.executionId,
								KANBAN_LOCAL_DEPLOYMENT_STAGE: undefined,
								KANBAN_LOCAL_DEPLOYMENT_STAGE_ATTEMPT_NUMBER: undefined,
							}
						: {}),
					PATH: `${dirname(frozen.request.deploymentNodeBinaryPath)}:${process.env.PATH ?? ""}`,
					HUSKY: "0",
					KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY: join(candidateCheckout(directory), "dist"),
					KANBAN_WEB_UI_BUILD_OUTPUT_DIRECTORY:
						name === "production-build" ? join(candidateCheckout(directory), "web-ui", "dist") : undefined,
					...boundRuntimeEnvironment(frozen),
				},
			});
			child.once("error", reject);
			child.once("close", resolve);
		});
	} finally {
		await stdout.sync();
		await stderr.sync();
		await stdout.close();
		await stderr.close();
		let completedCandidateBuild: { inputsSha256: string; candidateDistributionSha256: string } | undefined;
		if (exitCode === 0 && candidateBuildInputsSha256) {
			try {
				const expectedDistribution = join(cwd, "dist");
				const distribution = await fingerprintLocalDeploymentDistribution(expectedDistribution);
				if (distribution.distributionDirectoryPath === expectedDistribution)
					completedCandidateBuild = {
						inputsSha256: candidateBuildInputsSha256,
						candidateDistributionSha256: distribution.candidateDistributionSha256,
					};
				else
					candidateDistributionVerificationError = new LocalRedeploymentIdentityMismatch(
						"命令的私有分发目录已改写为外部路径",
					);
			} catch (error) {
				candidateDistributionVerificationError = error;
			}
		}
		await writeLocalRedeploymentJson(join(original, "result.json"), {
			requestSha256: frozen.requestSha256,
			command,
			cwd,
			startedAtEpochMs,
			exitCode,
			finishedAtEpochMs: Date.now(),
			...(completedCandidateBuild ? { completedCandidateBuild } : {}),
			...(candidateDistributionVerificationError
				? { candidateDistributionVerificationError: String(candidateDistributionVerificationError) }
				: {}),
		});
	}
	if (candidateDistributionVerificationError) throw candidateDistributionVerificationError;
	const output = await readFile(join(original, "stdout.txt"), "utf8");
	if (exitCode !== 0) {
		if (name === "source-validation" && output.includes('"quality_validation_failed"'))
			throw new LocalRedeploymentQualityFailure(`源码验证真实失败，读取 ${original}`);
		throw new LocalRedeploymentStandardCommandFailure(name, original, output, exitCode);
	}
	assertLocalRedeploymentNotRevoked(directory);
	acceptCompletedOriginal?.(join(original, "result.json"));
	return output;
}

const importedCandidateBuildOriginalFilename = "previous-candidate-build-command-result.json";
const importedCandidateBuildAcceptanceFilename = "previous-candidate-build-import-receipt.json";

export async function readCompletedCandidateBuildCommandOriginal(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	commandName: string,
	command: string[],
	inputsSha256: string,
): Promise<string | null> {
	const originals = join(directory, "standard-command-originals");
	const checkout = candidateCheckout(directory);
	const results = [];
	const originalEntries = await readdir(originals, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [];
		throw error;
	});
	for (const entry of originalEntries) {
		if (!entry.isDirectory() || !entry.name.startsWith(`${commandName}-`)) continue;
		const path = join(originals, entry.name, "result.json");
		const result = (await readLocalRedeploymentJson(path)) as {
			requestSha256: string;
			command: string[];
			cwd: string;
			exitCode: number | null;
			startedAtEpochMs: number;
			finishedAtEpochMs: number;
			completedCandidateBuild?: { inputsSha256: string; candidateDistributionSha256: string };
		} | null;
		if (
			result?.exitCode === 0 &&
			result.requestSha256 === frozen.requestSha256 &&
			result.cwd === checkout &&
			JSON.stringify(result.command) === JSON.stringify(command) &&
			Number.isFinite(result.finishedAtEpochMs) &&
			result.completedCandidateBuild?.inputsSha256 === inputsSha256 &&
			/^[a-f0-9]{64}$/u.test(result.completedCandidateBuild.candidateDistributionSha256) &&
			(await realpath(path)) === path
		) {
			const intentPath = join(originals, entry.name, "intent.json");
			const intent = (await readLocalRedeploymentJson(intentPath)) as Pick<
				NonNullable<typeof result>,
				"requestSha256" | "command" | "cwd" | "startedAtEpochMs"
			> | null;
			if (
				intent?.requestSha256 !== result.requestSha256 ||
				intent.cwd !== result.cwd ||
				JSON.stringify(intent.command) !== JSON.stringify(command) ||
				!Number.isFinite(result.startedAtEpochMs) ||
				intent.startedAtEpochMs !== result.startedAtEpochMs ||
				result.finishedAtEpochMs < result.startedAtEpochMs ||
				(await realpath(intentPath)) !== intentPath
			)
				continue;
			results.push({ path, result, digest: result.completedCandidateBuild.candidateDistributionSha256 });
		}
	}
	let completed: { path: string; digest: string } | undefined = results.sort(
		(a, b) => b.result.finishedAtEpochMs - a.result.finishedAtEpochMs,
	)[0];
	if (!completed && commandName === "production-build" && frozen.request.previousDeploymentExecution) {
		const acceptance = (await readLocalRedeploymentJson(
			join(directory, importedCandidateBuildAcceptanceFilename),
		)) as {
			requestSha256: string;
			buildCommandResultSha256: string;
		} | null;
		if (acceptance) {
			const path = join(directory, importedCandidateBuildOriginalFilename);
			const bytes = await readFile(path).catch((error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return null;
				throw error;
			});
			if (!bytes) return null;
			const result = JSON.parse(bytes.toString("utf8"));
			if (
				acceptance.requestSha256 !== frozen.requestSha256 ||
				acceptance.buildCommandResultSha256 !== localRedeploymentSha256(bytes) ||
				(await realpath(path)) !== path ||
				result?.exitCode !== 0 ||
				JSON.stringify(result.command) !== JSON.stringify(command) ||
				result.completedCandidateBuild?.inputsSha256 !== inputsSha256 ||
				!/^[a-f0-9]{64}$/u.test(result.completedCandidateBuild.candidateDistributionSha256)
			)
				throw new LocalRedeploymentIdentityMismatch("已接受的前序构建原件与当前冻结请求或构建输入不匹配");
			completed = { path, digest: result.completedCandidateBuild.candidateDistributionSha256 };
		}
	}
	if (!completed) return null;
	const distribution = await fingerprintLocalDeploymentDistribution(join(checkout, "dist"));
	if (
		distribution.distributionDirectoryPath !== join(checkout, "dist") ||
		distribution.candidateDistributionSha256 !== completed.digest
	)
		throw new LocalRedeploymentIdentityMismatch("已完成命令绑定的私有分发产物发生变化");
	return completed.path;
}

interface LocalRedeploymentCandidateBuildReceipt {
	requestSha256: string;
	inputsSha256: string;
	candidateDistributionSha256: string;
	distributionDirectoryPath: string;
	buildCommandResultPath: string;
	buildCommandResultSha256: string;
	nativeAbiResultPath: string;
	nativeAbiResultSha256: string;
}

async function fingerprintLocalRedeploymentCandidateBuildInputs(
	candidate: string,
	frozen: FrozenLocalRedeploymentRequest,
	directory: string,
) {
	const validation = (await readLocalRedeploymentJson(
		join(directory, "source-validation", "source-validation-evidence-reuse-report.json"),
	)) as {
		candidateSourceCommit: string;
		treeOid: string;
		contentManifestSha256: string;
		validationEnvironmentIdentity: unknown;
	} | null;
	if (
		validation?.candidateSourceCommit !== frozen.request.candidateSourceCommit ||
		!validation.treeOid ||
		!validation.contentManifestSha256
	)
		throw new Error("构建缺少与冻结候选匹配的完整源码验证输入");
	const localBuildConfiguration = await Promise.all(
		[".", "web-ui"].flatMap((project) =>
			[".env", ".env.local", ".env.production", ".env.production.local"].map(async (filename) => {
				const path = join(candidate, project, filename);
				const bytes = await readFile(path).catch((error: NodeJS.ErrnoException) => {
					if (error.code === "ENOENT") return null;
					throw error;
				});
				return [project, filename, bytes ? localRedeploymentSha256(bytes) : null];
			}),
		),
	);
	const environment = Object.entries(process.env)
		.filter(
			([key]) =>
				![
					"KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY",
					"KANBAN_WEB_UI_BUILD_OUTPUT_DIRECTORY",
					"KANBAN_OWNED_COMMAND_EXECUTION_NONCE",
					"KANBAN_COMMAND_EXECUTION_ID",
					"KANBAN_COMMAND_EXECUTION_REVOCATION_FILE",
					"PWD",
					"OLDPWD",
					"SHLVL",
					"_",
				].includes(key),
		)
		.sort(([left], [right]) => left.localeCompare(right));
	return localRedeploymentSha256(
		JSON.stringify({
			tree: validation.treeOid,
			content: validation.contentManifestSha256,
			validationEnvironment: validation.validationEnvironmentIdentity,
			environment,
			localBuildConfiguration,
			nodeSha256: localRedeploymentSha256(await readFile(frozen.request.deploymentNodeBinaryPath)),
			npmSha256: localRedeploymentSha256(await readFile(frozen.npmCliEntrypointPath)),
		}),
	);
}

export async function verifyLocalRedeploymentCandidateBuildReceipt(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	receipt: LocalRedeploymentCandidateBuildReceipt,
) {
	const checkout = candidateCheckout(directory);
	const expectedDistribution = join(checkout, "dist");
	if (
		receipt.requestSha256 !== frozen.requestSha256 ||
		receipt.distributionDirectoryPath !== expectedDistribution ||
		(await realpath(expectedDistribution)) !== expectedDistribution ||
		(await fingerprintLocalDeploymentDistribution(expectedDistribution)).candidateDistributionSha256 !==
			receipt.candidateDistributionSha256
	)
		throw new LocalRedeploymentIdentityMismatch("已绑定的候选产物位置或完整摘要变化");
	await verifyLocalRedeploymentCandidateBuildCommandResults(directory, frozen, receipt);
}

async function verifyLocalRedeploymentCandidateBuildCommandResults(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	receipt: LocalRedeploymentCandidateBuildReceipt,
) {
	const checkout = candidateCheckout(directory);
	for (const [path, digest, commandName, expectedCommand] of [
		[
			receipt.buildCommandResultPath,
			receipt.buildCommandResultSha256,
			"production-build",
			[frozen.request.deploymentNodeBinaryPath, frozen.npmCliEntrypointPath, "run", "build"],
		],
		[
			receipt.nativeAbiResultPath,
			receipt.nativeAbiResultSha256,
			"candidate-native-abi",
			[
				frozen.request.deploymentNodeBinaryPath,
				join(checkout, "scripts/verify-notification-archive-native-runtime.mjs"),
			],
		],
	] as const) {
		const bytes = await readFile(path);
		const result = JSON.parse(bytes.toString("utf8"));
		const originalParent = dirname(path);
		const directlyProduced =
			dirname(originalParent) === join(directory, "standard-command-originals") &&
			originalParent.startsWith(join(directory, "standard-command-originals", `${commandName}-`)) &&
			path === join(originalParent, "result.json") &&
			result?.requestSha256 === frozen.requestSha256 &&
			result.cwd === checkout &&
			JSON.stringify(result.command) === JSON.stringify(expectedCommand);
		const importedProductionProof =
			commandName === "production-build" &&
			!!frozen.request.previousDeploymentExecution &&
			path === join(directory, importedCandidateBuildOriginalFilename) &&
			JSON.stringify(result?.command) === JSON.stringify(expectedCommand);
		if (
			(!directlyProduced && !importedProductionProof) ||
			(await realpath(path)) !== path ||
			result?.exitCode !== 0 ||
			localRedeploymentSha256(bytes) !== digest ||
			result.completedCandidateBuild?.inputsSha256 !== receipt.inputsSha256 ||
			result.completedCandidateBuild?.candidateDistributionSha256 !== receipt.candidateDistributionSha256
		)
			throw new LocalRedeploymentIdentityMismatch("构建或原生 ABI 的成功原件与候选回执的输入、分发或归属不匹配");
	}
}

async function useExtendedLocalRedeploymentChecks(directory: string, frozen: FrozenLocalRedeploymentRequest) {
	if (!usesBackgroundSourceValidation(frozen.request)) return false;
	const path = join(directory, "source-validation-scope.json");
	const scopeSchema = z.object({ requestSha256: z.string(), extended: z.boolean() });
	const existing = await readLocalRedeploymentJson(path);
	if (existing) {
		const scope = scopeSchema.parse(existing);
		if (scope.requestSha256 !== frozen.requestSha256)
			throw new LocalRedeploymentIdentityMismatch("快验覆盖与冻结请求不一致");
		return scope.extended;
	}
	const previous = await readDeployMarker({ requireValid: true });
	let extended = true;
	if (previous && !frozen.request.versionedRelease) {
		try {
			const { stdout } = await executeLocalRedeploymentFile(
				"git",
				[
					"--no-optional-locks",
					"diff",
					"--name-only",
					"--no-renames",
					"-z",
					previous.deployedSourceCommit,
					frozen.request.candidateSourceCommit,
					"--",
				],
				{ cwd: candidateCheckout(directory), timeout: 5_000 },
			);
			extended = stdout
				.split("\0")
				.some((file) =>
					/^(?:src\/(?:deployment|task-command-execution|task-closure|agent-session-pty-host|fs|state|terminal|server|trpc)\/|src\/commands\/deployment-|src\/core\/(?:api-contract|task-command-execution-contract|agent-session-pty-host-diagnostics-contract)\.|scripts\/(?:build\.|agent-session-pty-host|promote-staged-kanban-build-output)|\.codex\/skills\/cline-kanban-local-deploy\/|package(?:-lock)?\.json$)/u.test(
						file,
					),
				);
		} catch {
			// 前驱源或改动范围读取失败时前移完整的发布和热交接相关检查。
		}
	}
	await writeLocalRedeploymentJson(path, { requestSha256: frozen.requestSha256, extended });
	return extended;
}

async function preparePrivateCandidate(directory: string, frozen: FrozenLocalRedeploymentRequest): Promise<void> {
	const request = frozen.request;
	const candidate = candidateCheckout(directory);
	chooseBoundDeploymentValidationProfile(request);
	await verifyEmergencyDeploymentAuthorization(request);
	if (usesBackgroundSourceValidation(request) && !frozen.owner)
		throw new LocalRedeploymentIdentityMismatch("延后完整验证必须先绑定可交接的任务会话");
	await lockedFileSystem.withLock({ path: join(directory, "candidate-preparation-single-flight") }, async () => {
		if (!existsSync(join(candidate, ".git"))) {
			await runLocalRedeploymentStandardCommand(
				directory,
				frozen,
				"private-source-checkout",
				[
					"git",
					"-c",
					"core.hooksPath=/dev/null",
					"-C",
					request.sourceCheckoutPath,
					"worktree",
					"add",
					"--detach",
					candidate,
					request.candidateSourceCommit,
				],
				request.sourceCheckoutPath,
			);
		}
		const head = (
			await executeLocalRedeploymentFile("git", ["--no-optional-locks", "-C", candidate, "rev-parse", "HEAD"])
		).stdout.trim();
		if (head !== request.candidateSourceCommit) throw new Error("私有源码候选与冻结 commit 不一致");
		await recordLocalRedeploymentSessionContinuity(
			directory,
			frozen,
			await observeLocalRedeploymentRuntimeBaseline(frozen),
		);
		for (const path of ["dist", "web-ui/dist", "node_modules", "web-ui/node_modules"]) {
			if (existsSync(join(candidate, path)) && (await lstat(join(candidate, path))).isSymbolicLink())
				throw new Error(`私有构建拒绝共享软链接：${path}`);
		}
		for (const [key, workingDirectory] of [
			["root-dependencies", candidate],
			["web-dependencies", join(candidate, "web-ui")],
		]) {
			const receipt = join(directory, `${key}-receipt.json`);
			if ((await readLocalRedeploymentJson(receipt)) && existsSync(join(workingDirectory, "node_modules"))) continue;
			await runLocalRedeploymentStandardCommand(
				directory,
				frozen,
				key,
				[request.deploymentNodeBinaryPath, frozen.npmCliEntrypointPath, "ci", "--no-audit", "--no-fund"],
				workingDirectory,
			);
			await writeLocalRedeploymentJson(receipt, {
				requestSha256: frozen.requestSha256,
				node: request.deploymentNodeBinaryPath,
			});
		}
		const { sourceValidationPlanPath } = await writeLocalRedeploymentValidationPlans(directory, frozen, {
			fast: usesBackgroundSourceValidation(request),
			extended: await useExtendedLocalRedeploymentChecks(directory, frozen),
		});
		if (!usesBackgroundSourceValidation(request)) {
			await runMainlineTrainBeforePublication(directory, frozen, sourceValidationPlanPath);
			assertLocalRedeploymentNotRevoked(directory);
		}
		await runLocalRedeploymentStandardCommand(
			directory,
			frozen,
			"source-validation",
			[
				request.deploymentNodeBinaryPath,
				...(await createBoundLocalRedeploymentSourceValidationArguments(directory, frozen)),
				"--validation-plan",
				sourceValidationPlanPath,
			],
			candidate,
		);
		const buildReceiptPath = join(directory, "candidate-build-receipt.json");
		const buildReceipt = (await readLocalRedeploymentJson(
			buildReceiptPath,
		)) as LocalRedeploymentCandidateBuildReceipt | null;
		const inputsSha256 = await fingerprintLocalRedeploymentCandidateBuildInputs(candidate, frozen, directory);
		if (buildReceipt) {
			await verifyLocalRedeploymentCandidateBuildReceipt(directory, frozen, buildReceipt);
			if (buildReceipt.inputsSha256 !== inputsSha256)
				throw new LocalRedeploymentIdentityMismatch("同一执行的构建输入已变化");
			return;
		}
		const buildCommand = [request.deploymentNodeBinaryPath, frozen.npmCliEntrypointPath, "run", "build"];
		const nativeAbiCommand = [
			request.deploymentNodeBinaryPath,
			join(candidate, "scripts/verify-notification-archive-native-runtime.mjs"),
		];
		let buildCommandResultPath = await readCompletedCandidateBuildCommandOriginal(
			directory,
			frozen,
			"production-build",
			buildCommand,
			inputsSha256,
		);
		const predecessor = buildCommandResultPath ? null : await readBoundPreviousLocalRedeployment(directory, frozen);
		const previousDirectory = request.previousDeploymentExecution?.executionDirectory;
		if (!buildCommandResultPath && request.previousDeploymentExecution && !predecessor)
			await writeLocalRedeploymentJson(join(directory, "candidate-build-reuse-observation.json"), {
				previousExecutionId: request.previousDeploymentExecution.executionId,
				status: "previous_execution_ownership_unverified",
				reason: "前序执行缺少本任务代际及工作树实体归属原件，当前执行独立验证、构建和保全",
			});
		if (!buildCommandResultPath && previousDirectory && predecessor) {
			const previousReceipt = (await readLocalRedeploymentJson(
				join(previousDirectory, "candidate-build-receipt.json"),
			)) as LocalRedeploymentCandidateBuildReceipt | null;
			if (previousReceipt?.inputsSha256 === inputsSha256) {
				await verifyLocalRedeploymentCandidateBuildReceipt(previousDirectory, predecessor, previousReceipt);
				const privateDistribution = join(candidate, "dist");
				const alreadyImported = existsSync(privateDistribution);
				const privateCopy = alreadyImported
					? privateDistribution
					: join(directory, `candidate-distribution-import-${randomUUID()}`);
				if (!alreadyImported)
					await cp(previousReceipt.distributionDirectoryPath, privateCopy, {
						recursive: true,
						dereference: false,
					});
				if (
					(await fingerprintLocalDeploymentDistribution(privateCopy)).candidateDistributionSha256 !==
					previousReceipt.candidateDistributionSha256
				)
					throw new LocalRedeploymentIdentityMismatch("私有候选分发清单与前序原件不同");
				if (!alreadyImported) await rename(privateCopy, privateDistribution);
				const previousBuildBytes = await readFile(previousReceipt.buildCommandResultPath);
				const buildCommandResultSha256 = localRedeploymentSha256(previousBuildBytes);
				if (buildCommandResultSha256 !== previousReceipt.buildCommandResultSha256)
					throw new LocalRedeploymentIdentityMismatch("前序构建原件在导入期间发生变化");
				buildCommandResultPath = join(directory, importedCandidateBuildOriginalFilename);
				await writeLocalRedeploymentJson(join(directory, importedCandidateBuildAcceptanceFilename), {
					requestSha256: frozen.requestSha256,
					buildCommandResultSha256,
				});
				await lockedFileSystem.writeTextFileAtomic(buildCommandResultPath, previousBuildBytes.toString("utf8"), {
					durable: true,
					fileMode: 0o600,
				});
			}
			await writeLocalRedeploymentJson(join(directory, "candidate-build-reuse-observation.json"), {
				previousExecutionId: predecessor.request.executionId,
				status: buildCommandResultPath ? "candidate_distribution_reused" : "build_inputs_unmatched",
				reason: buildCommandResultPath ? null : "缺少绑定构建输入的前序回执，或完整树、Node、依赖和构建环境有变化",
			});
		}
		if (!buildCommandResultPath)
			await runLocalRedeploymentStandardCommand(
				directory,
				frozen,
				"production-build",
				buildCommand,
				candidate,
				(path) => {
					buildCommandResultPath = path;
				},
				inputsSha256,
			);
		const distributionBeforeAbi = await fingerprintLocalDeploymentDistribution(join(candidate, "dist"));
		let nativeAbiResultPath = await readCompletedCandidateBuildCommandOriginal(
			directory,
			frozen,
			"candidate-native-abi",
			nativeAbiCommand,
			inputsSha256,
		);
		if (!nativeAbiResultPath)
			await runLocalRedeploymentStandardCommand(
				directory,
				frozen,
				"candidate-native-abi",
				nativeAbiCommand,
				candidate,
				(path) => {
					nativeAbiResultPath = path;
				},
				inputsSha256,
			);
		if (!buildCommandResultPath || !nativeAbiResultPath) throw new Error("构建或 ABI 核验缺少成功原件");
		const distribution = await fingerprintLocalDeploymentDistribution(join(candidate, "dist"));
		if (
			distribution.candidateDistributionSha256 !== distributionBeforeAbi.candidateDistributionSha256 ||
			distribution.distributionDirectoryPath !== join(candidate, "dist")
		)
			throw new LocalRedeploymentIdentityMismatch("ABI 核验时私有分发发生变化");
		const completedBuildReceipt = {
			requestSha256: frozen.requestSha256,
			inputsSha256,
			buildCommandResultPath,
			buildCommandResultSha256: localRedeploymentSha256(await readFile(buildCommandResultPath)),
			nativeAbiResultPath,
			nativeAbiResultSha256: localRedeploymentSha256(await readFile(nativeAbiResultPath)),
			...distribution,
		};
		await verifyLocalRedeploymentCandidateBuildCommandResults(directory, frozen, completedBuildReceipt);
		await writeLocalRedeploymentJson(buildReceiptPath, completedBuildReceipt);
	});
}

export async function initializeStandardLocalRedeployment(directory: string): Promise<void> {
	const frozen = await readFrozenLocalRedeploymentRequest(directory);
	await assertLocalRedeploymentOwnerStillEligible(directory, frozen);
	assertLocalRedeploymentNotRevoked(directory);
	if (
		getRuntimeHomePath() !== frozen.request.runtimeIdentity.runtimeHomeDirectoryPath &&
		(await realpath(getRuntimeHomePath())) !==
			(await realpath(frozen.request.runtimeIdentity.runtimeHomeDirectoryPath))
	)
		throw new Error("独立执行宿主 HOME 与冻结 runtime home 不一致");
	if (existsSync(join(directory, "local-deployment-execution.json"))) return;
	const baselinePath = join(directory, "runtime-starting-state-evidence.json");
	let baseline = localRedeploymentRuntimeBaselineSchema.safeParse(await readLocalRedeploymentJson(baselinePath));
	if (!baseline.success || baseline.data.state === "unknown") {
		await writeLocalRedeploymentJson(baselinePath, await observeLocalRedeploymentRuntimeBaseline(frozen));
		baseline = localRedeploymentRuntimeBaselineSchema.safeParse(await readLocalRedeploymentJson(baselinePath));
	}
	await preparePrivateCandidate(directory, frozen);
	if (!baseline.success || baseline.data.state === "unknown")
		throw Object.assign(new Error("实例起点身份仍未知，候选已保留，等待原生监听证据恢复"), {
			verificationCheckKey: "native_listener_and_boot_identity",
		});
	const marker = await readDeployMarker({ requireValid: true });
	const candidateDistributionDirectoryPath = join(candidateCheckout(directory), "dist");
	const manifestFields = extractLocalDeploymentManifestRequestFields(frozen.request);
	const manifest = localDeploymentExecutionManifestSchema.parse({
		...manifestFields,
		schemaVersion: 2,
		sourceCheckoutPath: candidateCheckout(directory),
		previousDeployedSourceCommit: marker?.deployedSourceCommit ?? null,
		previousDeploymentId: marker?.deploymentId ?? null,
		candidateDistributionDirectoryPath,
		candidateDistributionSha256: (await fingerprintLocalDeploymentDistribution(candidateDistributionDirectoryPath))
			.candidateDistributionSha256,
		runtimeBefore: baseline.data.runtimeBefore,
		runtimeStartingState: baseline.data.state,
		runtimeStartingStateEvidenceFilePath: baselinePath,
		redeploymentRequestSha256: frozen.requestSha256,
		stages: LOCAL_DEPLOYMENT_STAGES_IN_EXECUTION_ORDER.map((stage) => ({
			stage,
			command: [
				frozen.request.deploymentNodeBinaryPath,
				frozenExecutor(directory),
				"redeployment-stage",
				"--execution-directory",
				directory,
				"--stage",
				stage,
			],
			...(LOCAL_DEPLOYMENT_IRREVERSIBLE_STAGES.has(stage)
				? {
						effectVerificationCommand: [
							frozen.request.deploymentNodeBinaryPath,
							frozenExecutor(directory),
							stage === "build_publication"
								? "verify-publication"
								: stage === "runtime_restart"
									? "verify-runtime-restart"
									: "verify-deployment-record",
							"--execution-directory",
							directory,
						],
						idempotentEffectRecoveryCommand: [
							frozen.request.deploymentNodeBinaryPath,
							frozenExecutor(directory),
							"redeployment-stage",
							"--execution-directory",
							directory,
							"--stage",
							stage,
						],
					}
				: {}),
			recoveryEvidenceFilePaths: [join(directory, "source-validation/source-validation-evidence-reuse-report.json")],
			recoveryEvidenceObservationMode: "semantic_observation_only",
			readOnlyRecoveryEvidenceObservationCommand: [
				frozen.request.deploymentNodeBinaryPath,
				frozenExecutor(directory),
				"observe-redeployment-stage",
				"--execution-directory",
				directory,
				"--stage",
				stage,
			],
		})),
	});
	await initializeLocalDeploymentExecution(directory, manifest);
	await clearLocalRedeploymentFilesystemEvidenceRequests(directory, "candidate_bootstrap");
}

async function verifyBoundFilesystemLockProtocolBeforePublication(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
): Promise<void> {
	const originalCli = await readFile(join(directory, "preserved-previous-distribution/cli.js"), "utf8");
	const candidateCli = await readFile(join(candidateCheckout(directory), "dist/cli.js"), "utf8");
	const originalUsesKernelLocks = originalCli.includes("filesystem-kernel-write-locks");
	const candidateUsesKernelLocks = candidateCli.includes("filesystem-kernel-write-locks");
	if (originalUsesKernelLocks === candidateUsesKernelLocks) return;
	const inventoryPath = join(directory, "filesystem-lock-protocol-retiring-writer-inventory.json");
	if (!existsSync(inventoryPath))
		throw Object.assign(
			new Error("锁协议切换等待既有迁移 producer 的真实退休写入者清单；不凭 HTTP 健康捏造 admission closed"),
			{ verificationCheckKey: "filesystem-lock-protocol-transition" },
		);
	await runLocalRedeploymentStandardCommand(
		directory,
		frozen,
		"filesystem-lock-protocol-preflight",
		[
			frozen.request.deploymentNodeBinaryPath,
			"--import",
			"tsx",
			join(candidateCheckout(directory), "scripts/verify-filesystem-lock-protocol-transition-preflight.ts"),
			"--retiring-writer-inventory",
			inventoryPath,
			"--evidence-file",
			join(directory, "filesystem-lock-protocol-preflight-readiness.json"),
			"--candidate-source-commit",
			frozen.request.candidateSourceCommit,
			"--runtime-home",
			frozen.request.runtimeIdentity.runtimeHomeDirectoryPath,
			...(!candidateUsesKernelLocks ? ["--rollback-to-legacy-locks"] : []),
		],
		candidateCheckout(directory),
	);
	const evidence = (await readLocalRedeploymentJson(
		join(directory, "filesystem-lock-protocol-preflight-readiness.json"),
	)) as { status?: string } | null;
	if (evidence?.status !== "ready_for_protocol_switch")
		throw Object.assign(new Error("锁协议切换仍待原生补证，禁止发布"), {
			verificationCheckKey: "filesystem-lock-protocol-transition",
		});
}

async function verifyCandidateRuntimeReadiness(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
): Promise<Record<string, unknown>> {
	const arguments_ = [
		frozen.request.deploymentNodeBinaryPath,
		join(candidateCheckout(directory), "scripts/verify-agent-session-pty-host-runtime-readiness.mjs"),
		"--candidate-source-commit",
		frozen.request.candidateSourceCommit,
	];
	const output = await runLocalRedeploymentStandardCommand(
		directory,
		frozen,
		"current-runtime-readiness",
		arguments_,
		candidateCheckout(directory),
	).catch((error: unknown) => {
		throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
			verificationCheckKey: "session-readiness",
		});
	});
	const evidence = JSON.parse(output) as Record<string, unknown>;
	if (evidence.ok !== true)
		throw Object.assign(new Error("会话连续性门禁未通过，等待自然结束或等价补证"), {
			verificationCheckKey: "session-readiness",
		});
	if (
		evidence.runtimeLoadedEntrypointSha256 !==
		localRedeploymentSha256(await readFile(join(candidateCheckout(directory), "dist/cli.js")))
	)
		throw new Error("监听进程实际载入的入口与候选产物不一致");
	await verifyMacOSRuntimeAndCurrentHost(frozen, evidence.runtimeProcessId);
	return evidence;
}

export async function verifyMacOSRuntimeAndCurrentHost(
	frozen: FrozenLocalRedeploymentRequest,
	expectedProcessId: unknown,
): Promise<void> {
	if (process.platform === "darwin") {
		const report = await queryLocalRedeploymentRuntime(frozen.request, "runtime.getAgentSessionPtyHostDiagnostics");
		if (!isRecord(report) || !report.runtimeProcessId || report.runtimeProcessId !== expectedProcessId)
			throw new Error("图形会话核验期间监听实例已变化");
		assertMacOSDeploymentSession(report.macOSLoginSession, "新运行时");
		if (report.newSessionHostingMode === "independent_host") {
			const current: unknown =
				Array.isArray(report.generations) &&
				report.generations.find(
					(entry: unknown) => isRecord(entry) && entry.socketPath === report.currentGenerationSocketPath,
				);
			const host = isRecord(current) && isRecord(current.hostStatus) ? current.hostStatus : null;
			if (
				!isRecord(current) ||
				current.observationSource === "unavailable" ||
				(current.observationSource === "own_controller_connection" && !host?.macOSLoginSession)
			)
				throw new Error("当前 PTY 宿主只读诊断暂不可用，等待恢复后重新核验图形会话");
			assertMacOSDeploymentSession(host?.macOSLoginSession, "接收新会话的 PTY 宿主");
		}
	}
}

function boundRuntimeEnvironment(frozen: FrozenLocalRedeploymentRequest) {
	return {
		KANBAN_3484_SERVICE_NODE_EXECUTABLE: frozen.request.deploymentNodeBinaryPath,
		KANBAN_3484_SERVICE_REPOSITORY_DIRECTORY: frozen.request.sourceCheckoutPath,
		KANBAN_3484_SERVICE_CLI_ENTRYPOINT: join(frozen.request.distributionDirectoryPath, "cli.js"),
		KANBAN_3484_SERVICE_RUNTIME_PORT: String(frozen.request.runtimeIdentity.runtimePort),
		KANBAN_RUNTIME_HOST: frozen.request.runtimeIdentity.runtimeHost,
		KANBAN_RUNTIME_PORT: String(frozen.request.runtimeIdentity.runtimePort),
	};
}

// 桌面新建的 tmux 也可能落入 Background。服务应由 gui 域持有，不能作为部署监督器的后代运行。
// 只注册本次图形会话的一次性任务。临时 plist 不写入登录启动目录，也不复制执行者环境。
async function startBoundRunnerInAqua(directory: string, frozen: FrozenLocalRedeploymentRequest, label: string) {
	const { request } = frozen;
	const uid = process.getuid?.();
	if (uid === undefined) throw new Error("无法确认图形会话所属用户");
	const plist = join(directory, `${label}.plist`);
	await writeLocalRedeploymentJson(plist, {
		Label: label,
		ProgramArguments: request.serviceLaunch.command,
		WorkingDirectory: request.sourceCheckoutPath,
		LimitLoadToSessionType: "Aqua",
		RunAtLoad: true,
		LaunchOnlyOnce: true,
		EnvironmentVariables: {
			...boundRuntimeEnvironment(frozen),
			HOME: homedir(),
			PATH: `${dirname(request.deploymentNodeBinaryPath)}:${process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin"}`,
		},
	});
	try {
		await executeLocalRedeploymentFile("/usr/bin/plutil", ["-convert", "xml1", plist], { timeout: 5000 });
		await runLocalRedeploymentStandardCommand(
			directory,
			frozen,
			"start-bound-service-in-aqua",
			["/bin/launchctl", "bootstrap", `gui/${uid}`, plist],
			request.sourceCheckoutPath,
		);
	} finally {
		await rm(plist, { force: true });
	}
}

export async function startBoundLocalRedeploymentService(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
): Promise<void> {
	assertLocalRedeploymentNotRevoked(directory);
	if (
		localRedeploymentSha256(await readFile(frozen.request.serviceLaunch.command[0])) !==
		frozen.serviceExecutableSha256
	)
		throw new Error("冻结服务启动入口内容变化");
	const current = await observeLocalRedeploymentRuntimeBaseline(frozen);
	if (current.state === "verified_online") return;
	if (current.state !== "verified_offline") throw new Error("监听归属仍未知，禁止另起实例");
	const session =
		frozen.request.serviceLaunch.tmuxSessionName ?? `kanban-${frozen.request.runtimeIdentity.runtimePort}`;
	let sessionExists = false;
	if (process.platform !== "darwin") {
		try {
			await executeLocalRedeploymentFile("tmux", ["has-session", "-t", session]);
			sessionExists = true;
		} catch (error) {
			if ((error as { code?: number }).code !== 1) throw error;
		}
	}
	let hasLivingStartupPane = false;
	if (sessionExists) {
		const panes = (
			await executeLocalRedeploymentFile("tmux", [
				"list-panes",
				"-s",
				"-t",
				session,
				"-F",
				"#{window_name}\t#{pane_dead}",
			])
		).stdout;
		hasLivingStartupPane = panes
			.split("\n")
			.some((line) => line === `redeploy-${frozen.request.executionId.slice(0, 8)}\t0`);
	}
	const intentPath = join(directory, "service-start-attempts.json");
	const attempts = ((await readLocalRedeploymentJson(intentPath)) ?? []) as Array<{
		systemBootIdentity: string | null;
		state: string;
		launchAgentLabel?: string;
	}>;
	const systemBootIdentity = await readSystemBootIdentity();
	const lastLabel = attempts.at(-1)?.launchAgentLabel;
	let runnerLive = false;
	if (process.platform === "darwin" && lastLabel) {
		// list 不带参数时只返回 PID、退出状态和标签，不取包含环境变量的单项详情。
		const { stdout } = await executeLocalRedeploymentFile("/bin/launchctl", ["list"], { timeout: 3000 });
		runnerLive = stdout.split("\n").some((line) => {
			const [pid, , label] = line.trim().split(/\s+/u);
			return label === lastLabel && Number(pid) > 0;
		});
	}
	if (!hasLivingStartupPane && !runnerLive) {
		if (process.platform === "darwin") assertMacOSDeploymentSession(await readMacOSLoginSession(), "离线启动执行者");
		if (attempts.filter((attempt) => attempt.systemBootIdentity === systemBootIdentity).length >= 2)
			throw new LocalRedeploymentQualityFailure("本 boot 的两次服务启动均未成功；保留启动原件供 Agent 修复");
		const attempt: (typeof attempts)[number] = { systemBootIdentity, state: "dispatch_intent_persisted" };
		if (process.platform === "darwin") attempt.launchAgentLabel = `local.kanban.runtime.${randomUUID()}`;
		attempts.push(attempt);
		await writeLocalRedeploymentJson(intentPath, attempts);
		if (attempt.launchAgentLabel) {
			await startBoundRunnerInAqua(directory, frozen, attempt.launchAgentLabel);
			attempt.state = "launch_agent_submitted";
			await writeLocalRedeploymentJson(intentPath, attempts);
		} else {
			await runLocalRedeploymentStandardCommand(
				directory,
				frozen,
				"start-bound-service-in-new-tmux-window",
				[
					"tmux",
					...(sessionExists ? ["new-window", "-d", "-t", session] : ["new-session", "-d", "-s", session]),
					"-n",
					`redeploy-${frozen.request.executionId.slice(0, 8)}`,
					"--",
					...frozen.request.serviceLaunch.command,
				],
				frozen.request.sourceCheckoutPath,
			);
		}
	}
	const readinessDeadlineAtEpochMs = Date.now() + 30_000;
	while (Date.now() < readinessDeadlineAtEpochMs) {
		assertLocalRedeploymentNotRevoked(directory);
		if ((await observeLocalRedeploymentRuntimeBaseline(frozen)).state === "verified_online") return;
		await waitForRuntimeReadiness(1_000);
	}
	throw new Error(
		process.platform === "darwin"
			? "GUI LaunchAgent 提交后绑定服务尚未就绪。请核实 runner 对工作目录的访问权限、运行环境和启动原件。"
			: "绑定服务尚未就绪，保留启动原件",
	);
}

async function validateHistoricalSessionAdoption(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
): Promise<void> {
	const before = (await readLocalRedeploymentJson(join(directory, "before-runtime-restart.json"))) as {
		validatedHostedSessions?: Array<Record<string, unknown>>;
	} | null;
	const originals = before?.validatedHostedSessions ?? [];
	const root = hostedSessionRuntimeAdoptionAcceptanceReceiptDirectory(
		frozen.request.runtimeIdentity.runtimeHomeDirectoryPath,
	);
	const receipts: Array<HostedSessionRuntimeAdoptionAcceptanceReceipt & { originalFilePath: string }> = [];
	if (existsSync(root))
		for (const name of await readdir(root)) {
			if (!name.endsWith(".json")) continue;
			const parsed = hostedSessionRuntimeAdoptionAcceptanceReceiptSchema.safeParse(
				await readLocalRedeploymentJson(join(root, name)),
			);
			if (parsed.success) receipts.push({ ...parsed.data, originalFilePath: join(root, name) });
		}
	const binding = await readLocalDeploymentExecution(directory);
	const restartTargetBaseline = localRedeploymentRuntimeBaselineSchema.safeParse(
		await readLocalRedeploymentJson(join(directory, "runtime-restart-target-baseline.json")),
	);
	const restartIntent = binding.observations.find(
		(observation) =>
			observation.stage === "runtime_restart" && observation.kind === "command_execution_intent_persisted",
	);
	const candidateCliSha256 = localRedeploymentSha256(
		await readFile(join(binding.manifest.candidateDistributionDirectoryPath, "cli.js")),
	);
	const restartAcceptance = (await readLocalRedeploymentJson(join(directory, "runtime-restart-acceptance.json"))) as {
		executionId?: string;
		candidateDistributionSha256?: string;
		observedAtEpochMs?: number;
		runtime?: Record<string, unknown>;
	} | null;
	const accepted = originals.map((original) => {
		const receipt = restartIntent
			? receipts.find((receipt) =>
					hostedSessionAdoptionReceiptMatchesDeploymentRestart({
						receipt,
						originalSession: original,
						candidateEntrypointSha256: candidateCliSha256,
						restartIntentAtEpochMs: restartIntent.observedAtEpochMs,
						previousRuntimeProcessId:
							(restartTargetBaseline.success ? restartTargetBaseline.data.runtimeBefore?.processId : null) ??
							binding.manifest.runtimeBefore?.processId ??
							null,
					}),
				)
			: undefined;
		if (receipt) return { evidenceKind: "structured_runtime_adoption_acceptance", receipt };
		const acceptedRuntime = restartAcceptance?.runtime;
		const acceptedSessions = acceptedRuntime?.validatedHostedSessions;
		const equivalent =
			restartIntent &&
			restartAcceptance?.executionId === binding.manifest.executionId &&
			restartAcceptance.candidateDistributionSha256 === binding.manifest.candidateDistributionSha256 &&
			typeof restartAcceptance.observedAtEpochMs === "number" &&
			restartAcceptance.observedAtEpochMs >= restartIntent.observedAtEpochMs &&
			acceptedRuntime?.runtimeLoadedEntrypointSha256 === candidateCliSha256 &&
			Array.isArray(acceptedSessions) &&
			acceptedSessions.some((session) =>
				[
					"workspaceId",
					"conversationSessionId",
					"hostedSessionKey",
					"hostSocketPath",
					"processId",
					"processStartedAtEpochMs",
					"runtimeSessionIncarnationId",
					"nativeConversationSessionId",
					"hostProcessId",
					"hostProcessStartTimeText",
				].every((field) => original[field] !== undefined && session[field] === original[field]),
			);
		if (equivalent)
			return {
				evidenceKind: "bound_restart_readiness_snapshot",
				originalFilePath: join(directory, "runtime-restart-acceptance.json"),
				originalSession: original,
				exactOriginalAdoptionEventTime: null,
			};
		throw new Error(`原会话历史接管证据待补：${original.workspaceId}/${original.conversationSessionId}`);
	});
	await writeLocalRedeploymentJson(join(directory, "historical-session-adoption-evidence.json"), {
		executionId: frozen.request.executionId,
		candidateSourceCommit: frozen.request.candidateSourceCommit,
		candidateDistributionSha256: binding.manifest.candidateDistributionSha256,
		status: originals.length ? "historical_acceptance_verified" : "not_applicable_without_hosted_baseline",
		accepted,
		naturalInputOutputContinuity: "unknown_until_natural_activity_observed",
	});
}

async function verifyTerminatedStatePreservationExecution(
	candidateDirectory: string,
	expectedExecutionId: string,
	expectedRequestSha256: string,
): Promise<boolean> {
	const stage = "state_preservation";
	const record = await readLocalDeploymentExecution(candidateDirectory).catch(() => null);
	const latest = record?.observations
		.filter(
			(item) =>
				item.stage === stage &&
				["command_execution_intent_persisted", "command_succeeded", "command_failed"].includes(item.kind),
		)
		.at(-1);
	if (
		record?.manifest.schemaVersion !== 2 ||
		record.manifest.executionId !== expectedExecutionId ||
		record.manifest.redeploymentRequestSha256 !== expectedRequestSha256 ||
		!latest ||
		!["command_succeeded", "command_failed"].includes(latest.kind) ||
		latest.commandOutputDirectory !==
			join(candidateDirectory, "stage-command-originals", stage, `attempt-${latest.attemptNumber}`)
	)
		return false;
	const command = localDeploymentCommandOriginalSchema.safeParse(
		await readLocalRedeploymentJson(join(latest.commandOutputDirectory, "command-result.json")).catch(() => null),
	);
	return (
		command.success &&
		command.data.processWasStarted &&
		command.data.cwd === candidateCheckout(candidateDirectory) &&
		Boolean(command.data.processId) &&
		(command.data.exitCode !== null || Boolean(command.data.signal)) &&
		command.data.attemptIdentity?.executionId === expectedExecutionId &&
		command.data.attemptIdentity.attemptNumber === latest.attemptNumber &&
		command.data.attemptIdentity.stage === stage &&
		command.data.attemptIdentity.commandOutputDirectory === latest.commandOutputDirectory &&
		JSON.stringify(command.data.command) ===
			JSON.stringify(record.manifest.stages.find((item) => item.stage === stage)?.command)
	);
}

export async function readVerifiedPredecessorBackupDirectories(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
): Promise<string[]> {
	const verifiedDirectories: string[] = [];
	const canonicalCurrentDirectory = await realpath(directory).catch(() => resolve(directory));
	const visitedDirectories = new Set([directory, canonicalCurrentDirectory]);
	const visitedExecutionIds = new Set([frozen.request.executionId]);
	let successorDirectory = directory;
	let successor = frozen;
	while (successor.request.previousDeploymentExecution) {
		const { executionDirectory: predecessorDirectory, executionId: predecessorExecutionId } =
			successor.request.previousDeploymentExecution;
		if (
			successorDirectory !== directory &&
			(visitedDirectories.has(predecessorDirectory) || visitedExecutionIds.has(predecessorExecutionId))
		)
			break;
		const predecessor = await readBoundPreviousLocalRedeployment(successorDirectory, successor).catch(
			(error: unknown) => {
				if (successorDirectory !== directory && error instanceof LocalRedeploymentIdentityMismatch) return null;
				throw error;
			},
		);
		if (!predecessor) break;
		if (
			!(await verifyTerminatedStatePreservationExecution(
				predecessorDirectory,
				predecessor.request.executionId,
				predecessor.requestSha256,
			))
		)
			break;
		verifiedDirectories.push(predecessorDirectory);
		visitedDirectories.add(predecessorDirectory);
		const canonicalPredecessor = await realpath(predecessorDirectory).catch(() => null);
		if (canonicalPredecessor) visitedDirectories.add(canonicalPredecessor);
		visitedExecutionIds.add(predecessorExecutionId);
		successorDirectory = predecessorDirectory;
		successor = predecessor;
	}
	const canonicalRuntimeHome = await realpath(frozen.request.runtimeIdentity.runtimeHomeDirectoryPath).catch(
		() => null,
	);
	if (canonicalRuntimeHome) {
		const baseline = await readTargetVerifiedBackupBaseline(directory, {
			runtimeHomeDirectoryPath: canonicalRuntimeHome,
			runtimeHost: frozen.request.runtimeIdentity.runtimeHost,
			runtimePort: frozen.request.runtimeIdentity.runtimePort,
		});
		if (baseline) {
			const verifyBaselineCandidate = async (
				candidateDirectory: string,
				expectedExecutionId?: string,
			): Promise<{
				canonicalCandidate: string;
				executionId: string;
				referencedBackupOwnerDirectories: string[];
			} | null> => {
				const canonicalCandidate = await realpath(candidateDirectory).catch(() => null);
				if (
					!canonicalCandidate ||
					canonicalCandidate !== candidateDirectory ||
					isPathEqualOrInside(canonicalCandidate, canonicalRuntimeHome) ||
					visitedDirectories.has(canonicalCandidate)
				) {
					return null;
				}
				const candidateFrozen = await readFrozenLocalRedeploymentRequest(canonicalCandidate).catch(() => null);
				if (!candidateFrozen || visitedExecutionIds.has(candidateFrozen.request.executionId)) return null;
				const candidateRuntimeHome = await realpath(
					candidateFrozen.request.runtimeIdentity.runtimeHomeDirectoryPath,
				).catch(() => null);
				if (
					candidateRuntimeHome !== canonicalRuntimeHome ||
					candidateFrozen.request.runtimeIdentity.runtimeHost !== frozen.request.runtimeIdentity.runtimeHost ||
					candidateFrozen.request.runtimeIdentity.runtimePort !== frozen.request.runtimeIdentity.runtimePort ||
					(expectedExecutionId && candidateFrozen.request.executionId !== expectedExecutionId)
				) {
					return null;
				}
				if (
					!(await verifyTerminatedStatePreservationExecution(
						canonicalCandidate,
						candidateFrozen.request.executionId,
						candidateFrozen.requestSha256,
					))
				) {
					return null;
				}
				const receipt = (await readLocalRedeploymentJson(
					join(canonicalCandidate, "runtime-state-backup-receipt.json"),
				).catch(() => null)) as {
					backupRoot?: unknown;
					currentEntryBackups?: unknown;
					referencedBackupOwnerDirectories?: unknown;
				} | null;
				if (!receipt || typeof receipt.backupRoot !== "string" || !Array.isArray(receipt.currentEntryBackups)) {
					return null;
				}
				const expectedBackupRoot = join(canonicalCandidate, "preserved-runtime-state");
				const resolvedReceiptBackupRoot = await resolveCanonicalPathHandlingMissingTail(receipt.backupRoot).catch(
					() => null,
				);
				const backupRootStat = await lstat(expectedBackupRoot).catch((error: NodeJS.ErrnoException) => {
					if (error.code === "ENOENT") return null;
					throw error;
				});
				if (
					resolvedReceiptBackupRoot !== expectedBackupRoot ||
					(backupRootStat !== null && !backupRootStat.isDirectory())
				) {
					return null;
				}
				const referencedOwners = Array.isArray(receipt.referencedBackupOwnerDirectories)
					? receipt.referencedBackupOwnerDirectories.filter((entry): entry is string => typeof entry === "string")
					: [];
				return {
					canonicalCandidate,
					executionId: candidateFrozen.request.executionId,
					referencedBackupOwnerDirectories: referencedOwners,
				};
			};

			const primaryCandidates = baseline.recentBaselines ?? [
				{
					executionId: baseline.executionId,
					executionDirectory: baseline.executionDirectory,
					referencedBackupOwnerDirectories: baseline.referencedBackupOwnerDirectories,
					recordedAtEpochMs: baseline.recordedAtEpochMs,
				},
			];
			// 若最新基线所属的 state_preservation 尚未终结（例如中途被强杀或并发运行），回退尝试上一个已终结的健康基线。
			for (const primary of primaryCandidates) {
				const verifiedPrimary = await verifyBaselineCandidate(primary.executionDirectory, primary.executionId);
				if (!verifiedPrimary) continue;
				verifiedDirectories.push(verifiedPrimary.canonicalCandidate);
				visitedDirectories.add(verifiedPrimary.canonicalCandidate);
				visitedExecutionIds.add(verifiedPrimary.executionId);
				const ownerQueue = [
					...primary.referencedBackupOwnerDirectories,
					...verifiedPrimary.referencedBackupOwnerDirectories,
				];
				let inspectedOwners = 0;
				const maxBaselineChainInspections = 32;
				while (ownerQueue.length > 0 && inspectedOwners < maxBaselineChainInspections) {
					const ownerDirectory = ownerQueue.shift();
					if (!ownerDirectory || visitedDirectories.has(ownerDirectory)) continue;
					inspectedOwners++;
					const verifiedOwner = await verifyBaselineCandidate(ownerDirectory);
					if (!verifiedOwner) continue;
					verifiedDirectories.push(verifiedOwner.canonicalCandidate);
					visitedDirectories.add(verifiedOwner.canonicalCandidate);
					visitedExecutionIds.add(verifiedOwner.executionId);
					for (const nextOwner of verifiedOwner.referencedBackupOwnerDirectories) {
						if (!visitedDirectories.has(nextOwner)) ownerQueue.push(nextOwner);
					}
				}
				break;
			}
		}
	}
	return verifiedDirectories;
}

type ObserveStorageWriters = (
	binding: LocalRedeploymentStorageCompatibilityBinding,
) => Promise<LocalRedeploymentObservedWriterInventory | null>;

const compatiblePreservationReceiptFilename = "compatible-storage-preservation-receipt.json";
const hostedVersionedPathSchema = z.object({
	workspaceId: z.string(),
	conversationSessionId: z.string(),
	hostedSessionKind: z.enum(["task_agent_session", "shell_session"]),
	runtimeSessionIncarnationId: z.string().nullable().optional(),
	nativeConversationSessionId: z.string().nullable().optional(),
});

async function captureVersionedLivePaths(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	label: "before-publication" | "after-runtime-validation",
	readiness: Record<string, unknown>,
	previousInventory?: z.infer<typeof localRedeploymentLivePathInventorySchema>,
) {
	const hosted = hostedVersionedPathSchema.array().parse(readiness.validatedHostedSessions);
	const liveSessions: LocalRedeploymentLiveSessionBinding[] = [];
	for (const entry of hosted) {
		if (entry.hostedSessionKind === "task_agent_session") {
			if (!entry.runtimeSessionIncarnationId || !entry.nativeConversationSessionId)
				throw new LocalRedeploymentIdentityMismatch("活任务会话缺少连续的原生与 Kanban 代际");
			liveSessions.push({
				kind: "task",
				workspaceId: entry.workspaceId,
				conversationSessionId: entry.conversationSessionId,
				runtimeSessionIncarnationId: entry.runtimeSessionIncarnationId,
				nativeConversationSessionId: entry.nativeConversationSessionId,
			});
		} else {
			const sessions = await loadPersistedWorkspaceSessionsById(entry.workspaceId, { requireCompleteRead: true });
			const summary = sessions[entry.conversationSessionId];
			if (!summary?.workspacePath) throw new LocalRedeploymentIdentityMismatch("活 Shell 缺少持久工作路径归属");
			liveSessions.push({
				kind: "workspace_shell",
				workspaceId: entry.workspaceId,
				conversationSessionId: entry.conversationSessionId,
				verifiedWorkspacePath: summary.workspacePath,
			});
		}
	}
	let affectedTasks: ReturnType<typeof readLocalRedeploymentPriorAffectedTaskBindings>;
	if (previousInventory) affectedTasks = readLocalRedeploymentPriorAffectedTaskBindings(previousInventory);
	else {
		const affected = await resolveLocalRedeploymentAffectedTasks(
			frozen.request,
			frozen.request.versionedRelease?.affectedTasks ?? [],
		);
		await writeLocalRedeploymentJson(join(directory, "before-publication-affected-tasks.json"), {
			...affected,
			requestSha256: frozen.requestSha256,
		});
		affectedTasks = affected.bindings;
	}
	return captureLocalRedeploymentLivePaths({
		request: frozen.request,
		requestSha256: frozen.requestSha256,
		directory,
		label,
		liveSessions,
		affectedTasks,
	});
}

async function assessVersionedPreservation(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	release: Awaited<ReturnType<typeof readBoundVersionedRelease>>,
	observeStorageWriters: ObserveStorageWriters | undefined,
) {
	const config = frozen.request.versionedRelease;
	if (!config || !observeStorageWriters)
		throw new LocalRedeploymentIdentityMismatch("兼容快路径缺少覆盖全部写入口的现场证据采集");
	const baseline = await observeLocalRedeploymentRuntimeBaseline(frozen, release.previous.entrypointSha256);
	if (baseline.state !== "verified_online" || !baseline.runtimeBefore.nativeIdentity)
		throw new LocalRedeploymentIdentityMismatch("无法核验前驱完整版本所运行的原生代际");
	await readVerifiedVersionedRuntime(frozen, release.previous, baseline.runtimeBefore.processId);
	const binding: LocalRedeploymentStorageCompatibilityBinding = {
		target: frozen.request.runtimeIdentity,
		previousRelease: versionedReleaseStorageIdentity(release.previous),
		candidateRelease: versionedReleaseStorageIdentity(release.candidate),
		runtimeGeneration: {
			bootIdentity: baseline.runtimeBefore.nativeIdentity.systemBootIdentity,
			processId: baseline.runtimeBefore.processId,
			processGenerationIdentity: baseline.runtimeBefore.nativeIdentity.nativeProcessGenerationIdentity,
		},
	};
	const admission = await assessLocalRedeploymentStorageCompatibility({
		binding,
		executionId: frozen.request.executionId,
		requestSha256: frozen.requestSha256,
		trustedEvidence: {
			path: config.storageCompatibilityEvidenceFilePath,
			sha256: config.storageCompatibilityEvidenceSha256,
		},
		observedWriterInventory: await observeStorageWriters(binding),
	});
	if (admission.kind !== "compatible")
		throw new LocalRedeploymentIdentityMismatch(
			admission.kind === "unknown" ? admission.reasons.join("；") : "检测到数据迁移，需要对应协议的受保护恢复路径",
		);
	const readiness = await requireLocalRedeploymentSessionContinuity(directory, frozen, baseline);
	if (!readiness) throw new LocalRedeploymentIdentityMismatch("无法核验前驱活会话范围");
	return { admission, readiness, baseline };
}

export async function executeStandardLocalRedeploymentStage(
	directory: string,
	stage: LocalDeploymentStage,
	observeStorageWriters?: ObserveStorageWriters,
): Promise<void> {
	const frozen = await readFrozenLocalRedeploymentRequest(directory);
	await assertLocalRedeploymentOwnerStillEligible(directory, frozen);
	const { request } = frozen;
	const { manifest } = await readLocalDeploymentExecution(directory);
	if (
		manifest.schemaVersion !== 2 ||
		manifest.redeploymentRequestSha256 !== frozen.requestSha256 ||
		manifest.executionId !== request.executionId
	)
		throw new Error("标准动作与冻结 manifest 身份不一致");
	assertLocalRedeploymentNotRevoked(directory);
	if (process.platform === "darwin" && (stage === "build_publication" || stage === "runtime_restart"))
		assertMacOSDeploymentSession(await readMacOSLoginSession(), "部署执行者");
	const emergencyApplied =
		stage === "build_publication" && (await emergencyPublicationAlreadyApplied(directory, frozen, manifest));
	if (
		stage === "candidate_preparation" ||
		stage === "state_preservation" ||
		(stage === "build_publication" && !emergencyApplied)
	) {
		chooseBoundDeploymentValidationProfile(request);
		await verifyEmergencyDeploymentAuthorization(request);
	}
	const candidate = candidateCheckout(directory);
	const node = request.deploymentNodeBinaryPath;
	const versioned =
		request.versionedRelease && stage !== "candidate_preparation"
			? stage === "state_preservation"
				? await prepareBoundVersionedRelease(directory, frozen, manifest)
				: await readBoundVersionedRelease(directory, frozen, manifest)
			: null;
	const cli = join(versioned?.candidate.distributionDirectoryPath ?? request.distributionDirectoryPath, "cli.js");
	const run = (name: string, command: string[], cwd = candidate) =>
		runLocalRedeploymentStandardCommand(directory, frozen, name, command, cwd);
	const verifyPackage = async () => {
		const harness = resolvePackagedBrowserHarnessRepositoryRoot(candidate, request.sourceCheckoutPath);
		const requireBackgroundValidationSupport = usesBackgroundSourceValidation(request);
		if (versioned) {
			await smokeLocalRedeploymentPackagedRelease(directory, versioned.candidate, {
				requireBackgroundValidationSupport,
				browserAcceptance: {
					repoRootPath: harness,
					candidateRuntimeRootPath: candidate,
					producerRunId: request.executionId,
					trustedReceiptFilePaths: request.packagedBrowserAcceptanceEvidenceFilePaths,
				},
			});
		} else {
			await verifyLocalRedeploymentLegacyRuntimeDependencies(directory, frozen);
			await smokeLocalRedeploymentStagedCandidate(directory, frozen, manifest.candidateDistributionSha256, {
				requireBackgroundValidationSupport,
				includeBrowserAcceptance: true,
				harnessRepoRootPath: harness,
			});
		}
	};
	if (stage === "candidate_preparation") {
		if (
			(await fingerprintLocalDeploymentDistribution(manifest.candidateDistributionDirectoryPath))
				.candidateDistributionSha256 !== manifest.candidateDistributionSha256
		)
			throw new Error("候选产物变化");
		await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(manifest.workspaceId)
			.then(async (target) => {
				if (target && target.workspaceId === manifest.workspaceId)
					await writeLocalRedeploymentJson(join(directory, "configuration-preflight.json"), {
						candidate: manifest.candidateSourceCommit,
						...(await inspectRequirements(target.repoPath, false)),
					});
			})
			.catch(() => undefined);
		if (!request.versionedRelease) await verifyPackage();
	}
	if (stage === "state_preservation") {
		if (versioned) {
			const { admission, readiness } = await assessVersionedPreservation(
				directory,
				frozen,
				versioned,
				observeStorageWriters,
			);
			await verifyPackage();
			const livePaths = await captureVersionedLivePaths(directory, frozen, "before-publication", readiness);
			if (livePaths.unresolved.length) throw new LocalRedeploymentIdentityMismatch("活路径归属待证，禁止发布");
			await writeLocalRedeploymentJson(join(directory, "before-runtime-restart.json"), readiness);
			await writeLocalRedeploymentJson(
				join(directory, "runtime-config-before.json"),
				await queryLocalRedeploymentRuntime(request, "runtime.getConfig"),
			);
			assertLocalRedeploymentNotRevoked(directory);
			await writeLocalRedeploymentJson(join(directory, compatiblePreservationReceiptFilename), admission);
			return;
		}
		await requireLocalRedeploymentSessionContinuity(
			directory,
			frozen,
			await observeLocalRedeploymentRuntimeBaseline(frozen),
		);
		await captureLocalRedeploymentState(request, directory, "before-publication", true, [], {
			inspectUnboundWorktrees: !usesBackgroundSourceValidation(request),
		});
		const attemptNumber = Number(process.env.KANBAN_LOCAL_DEPLOYMENT_STAGE_ATTEMPT_NUMBER ?? "1");
		if (!Number.isSafeInteger(attemptNumber) || attemptNumber < 1) throw new Error("复制产物缺少合法尝试身份");
		await registerLocalRedeploymentRebuildableArtifact(directory, {
			kind: "runtime_state_backup_capture_collection",
			stage,
			attemptNumber,
			path: join(directory, "runtime-state-backup-capture-attempts"),
		});
		if (!existsSync(join(directory, "previous-distribution-backup.json")))
			await registerLocalRedeploymentRebuildableArtifact(directory, {
				kind: "previous_distribution_copy",
				stage,
				attemptNumber,
				path: join(directory, "preserved-previous-distribution"),
			});
		try {
			await backupLocalRedeploymentRuntimeState(
				request,
				directory,
				await readVerifiedPredecessorBackupDirectories(directory, frozen),
			);
		} finally {
			if (process.connected) process.send?.("runtime_state_backup_finished", () => undefined);
		}
		const completedBackupReceipt = (await readLocalRedeploymentJson(
			join(directory, "runtime-state-backup-receipt.json"),
		).catch(() => null)) as { referencedBackupOwnerDirectories?: unknown } | null;
		if (completedBackupReceipt) {
			const referencedBackupOwnerDirectories = Array.isArray(completedBackupReceipt.referencedBackupOwnerDirectories)
				? completedBackupReceipt.referencedBackupOwnerDirectories.filter(
						(item): item is string => typeof item === "string",
					)
				: [];
			await writeTargetVerifiedBackupBaseline({
				executionDirectory: directory,
				runtimeHomeDirectoryPath: request.runtimeIdentity.runtimeHomeDirectoryPath,
				runtimeHost: request.runtimeIdentity.runtimeHost,
				runtimePort: request.runtimeIdentity.runtimePort,
				executionId: request.executionId,
				referencedBackupOwnerDirectories,
			});
		}
		if ((await observeLocalRedeploymentRuntimeBaseline(frozen)).state === "verified_online")
			await writeLocalRedeploymentJson(
				join(directory, "runtime-config-before.json"),
				await queryLocalRedeploymentRuntime(request, "runtime.getConfig"),
			);
		const readiness = await requireLocalRedeploymentSessionContinuity(
			directory,
			frozen,
			await observeLocalRedeploymentRuntimeBaseline(frozen),
		);
		if (readiness) await writeLocalRedeploymentJson(join(directory, "before-runtime-restart.json"), readiness);
		await run("immediate-candidate-abi", [
			node,
			join(candidate, "scripts/verify-notification-archive-native-runtime.mjs"),
		]);
	}
	if (stage === "build_publication") {
		const verifyPublicationEvidence = async () => {
			await verifyPackage();
			await verifySourceValidationForPublication(
				directory,
				frozen,
				{
					fast: usesBackgroundSourceValidation(request),
					extended: await useExtendedLocalRedeploymentChecks(directory, frozen),
				},
				(args) => run("source-validation", [node, ...args]),
			);
			const automatic = await assertDeployFollowAuthorization({
				repoPath: request.sourceCheckoutPath,
				taskId: request.taskId,
				workspaceId: request.workspaceId,
				candidateOid: request.candidateSourceCommit,
				deployedOid: manifest.previousDeployedSourceCommit,
				...request.authorization,
			});
			if (automatic && request.emergencyAuthorizationUtteranceId)
				throw new LocalRedeploymentIdentityMismatch("自动跟进不能使用紧急发布授权");
			// 紧急授权仅延后根全量，核心检查和打包验收已在上面逐项复核。
			if (request.emergencyAuthorizationUtteranceId) return;
			const blocker = await (automatic ? trainDeploymentBlocker : trainConflictBlocker)(
				request.sourceCheckoutPath,
				"main",
				request.candidateSourceCommit,
			);
			if (blocker) throw new LocalRedeploymentIdentityMismatch(blocker);
			await assertDeployPeerCompatibility(
				request.sourceCheckoutPath,
				manifest.previousDeployedSourceCommit,
				request.candidateSourceCommit,
			);
		};
		const assertPublicationAllowed = async () => {
			if (process.platform === "darwin") {
				const target = await observeLocalRedeploymentRuntimeBaseline(frozen, undefined, "before_launch");
				if (target.state === "unknown") throw new Error("发布前无法确认监听实例的登录会话");
			}
			if (!(await publicationPredecessorIsCurrent(manifest)))
				throw new LocalRedeploymentIdentityMismatch(publicationPredecessorChanged);
			await assertLocalRedeploymentOwnerStillEligible(directory, frozen);
			assertLocalRedeploymentNotRevoked(directory);
			if (!emergencyApplied)
				await verifyEmergencyDeploymentAuthorization(request, {
					executionDirectory: directory,
					requestSha256: frozen.requestSha256,
					candidateDistributionSha256: manifest.candidateDistributionSha256,
				});
			assertLocalRedeploymentNotRevoked(directory);
		};
		if (usesBackgroundSourceValidation(request)) {
			await writeLocalRedeploymentBackgroundValidationIntent(
				directory,
				frozen,
				manifest.candidateDistributionSha256,
			);
		}
		if (versioned) {
			await assertTaskClosureStorageProtocolCompatibleWithDistribution(
				versioned.candidate.distributionDirectoryPath,
				request.runtimeIdentity.runtimeHomeDirectoryPath,
			);
			const preserved = localRedeploymentStorageAdmissionReceiptSchema.parse(
				await readLocalRedeploymentJson(join(directory, compatiblePreservationReceiptFilename)),
			);
			if (!emergencyApplied) await verifyPublicationEvidence();
			const verifyPublicationAuthority = async (switching = false) => {
				const { admission } = await assessVersionedPreservation(
					directory,
					frozen,
					versioned,
					observeStorageWriters,
				);
				if (JSON.stringify(preserved) !== JSON.stringify(admission))
					throw new LocalRedeploymentIdentityMismatch("兼容性保全后原生代际或写入者发生变化");
				await assertLocalRedeploymentOwnerStillEligible(directory, frozen);
				assertLocalRedeploymentNotRevoked(directory);
				if (switching && emergencyApplied)
					throw new LocalRedeploymentIdentityMismatch("已切版紧急请求不得再次修改指针");
				if (switching) await assertPublicationAllowed();
			};
			await publishBoundVersionedRelease({
				directory,
				release: versioned,
				assertMayWrite: verifyPublicationAuthority,
			});
			return;
		}
		await assertTaskClosureStorageProtocolCompatibleWithDistribution(
			manifest.candidateDistributionDirectoryPath,
			request.runtimeIdentity.runtimeHomeDirectoryPath,
		);
		const sourcePackage = (await readLocalRedeploymentJson(join(request.sourceCheckoutPath, "package.json"))) as {
			name?: string;
			bin?: { kanban?: string };
		} | null;
		if (
			sourcePackage?.name !== "kanban" ||
			typeof sourcePackage.bin?.kanban !== "string" ||
			resolve(request.sourceCheckoutPath, sourcePackage.bin.kanban) !== cli
		)
			throw new LocalRedeploymentIdentityMismatch(
				"当前源码 package 的 CLI 名称或链接目标与授权发布目录不一致，禁止发布或 relink",
			);
		if (!existsSync(join(directory, "runtime-state-backup-receipt.json"))) throw new Error("发布前缺少持久备份");
		await verifyBoundFilesystemLockProtocolBeforePublication(directory, frozen);
		if (!(await localDeploymentPublishedCliEntrypointIsExecutable(manifest.candidateDistributionDirectoryPath)))
			throw new Error("私有候选的 CLI 入口不可执行");
		const candidatePublicationIsComplete = async () =>
			(await verifyLocalDeploymentPublishedFiles(manifest)) &&
			(await localDeploymentPublishedCliEntrypointIsExecutable(request.distributionDirectoryPath));
		const needsCandidatePublication = !(await candidatePublicationIsComplete());
		if (needsCandidatePublication && emergencyApplied)
			throw new LocalRedeploymentIdentityMismatch("紧急发布产物已变化，禁止重放");
		const staging = join(request.distributionDirectoryPath, `.kanban-redeployment-staging-${request.executionId}`);
		if (needsCandidatePublication) {
			await registerLocalRedeploymentRebuildableArtifact(directory, {
				kind: "publication_staging_copy",
				stage,
				attemptNumber: Number(process.env.KANBAN_LOCAL_DEPLOYMENT_STAGE_ATTEMPT_NUMBER ?? "1"),
				path: staging,
			});
			await mkdir(staging, { recursive: true });
			const fingerprint = await fingerprintLocalDeploymentDistribution(manifest.candidateDistributionDirectoryPath);
			for (const file of fingerprint.files) {
				const destination = join(staging, file.relativeFilePath);
				await mkdir(dirname(destination), { recursive: true });
				await cp(join(manifest.candidateDistributionDirectoryPath, file.relativeFilePath), destination);
			}
		}
		const current = await observeLocalRedeploymentRuntimeBaseline(frozen);
		await requireLocalRedeploymentSessionContinuity(directory, frozen, current);
		if (current.state === "verified_online") {
			const diagnosis = (await queryLocalRedeploymentRuntime(
				request,
				"runtime.getAgentSessionPtyHostDiagnostics",
			)) as {
				runtimeProcessId?: number;
				runtimeLoadedEntrypointPath?: string | null;
				runtimeReleaseLauncherPath?: string | null;
			};
			if (
				diagnosis.runtimeProcessId !== current.runtimeBefore.processId ||
				(diagnosis.runtimeReleaseLauncherPath && diagnosis.runtimeLoadedEntrypointPath !== cli)
			)
				throw new LocalRedeploymentIdentityMismatch("当前监听者已选择版本化发布，旧入口不能写同一目标");
		}
		if (!existsSync(join(directory, "publication-runtime-baseline.json")))
			await writeLocalRedeploymentJson(join(directory, "publication-runtime-baseline.json"), current);
		await verifyLocalRedeploymentBoundMissingGitParentWorktreePreservation(directory, frozen);
		if (!emergencyApplied) await verifyPublicationEvidence();
		await assertPublicationAllowed();
		if (needsCandidatePublication) {
			await run("promote-bound-candidate", [
				node,
				join(candidate, "scripts/promote-staged-kanban-build-output-into-distribution-directory.mjs"),
				"--staging-directory",
				staging,
				"--distribution-directory",
				request.distributionDirectoryPath,
			]);
			if (!(await candidatePublicationIsComplete())) throw new Error("发布文件清单不完整或 CLI 入口不可执行");
		}
		await assertLocalRedeploymentOwnerStillEligible(directory, frozen);
		if (!(await localDeploymentGlobalCliLinkMatchesPublishedEntrypoint(node, request.distributionDirectoryPath))) {
			await run(
				"preserve-global-cli-link",
				[node, frozen.npmCliEntrypointPath, "link", "--ignore-scripts", "--offline", "--no-audit", "--no-fund"],
				request.sourceCheckoutPath,
			);
			if (!(await localDeploymentGlobalCliLinkMatchesPublishedEntrypoint(node, request.distributionDirectoryPath)))
				throw new Error("实际 Node 的 CLI 链接与冻结目标不一致或入口不可执行");
		}
	}
	if (stage === "runtime_restart") {
		await assertTaskClosureStorageProtocolCompatibleWithDistribution(
			versioned?.candidate.distributionDirectoryPath ?? request.distributionDirectoryPath,
			request.runtimeIdentity.runtimeHomeDirectoryPath,
		);
		let restartBaseline: typeof manifest.runtimeBefore = null;
		if (!versioned)
			await run(
				"published-runtime-abi",
				[node, join(request.sourceCheckoutPath, "scripts/verify-notification-archive-native-runtime.mjs")],
				request.sourceCheckoutPath,
			);
		const current = await observeLocalRedeploymentRuntimeBaseline(frozen);
		if (current.state === "unknown") throw new Error("重启前监听归属未知");
		if (current.state === "verified_online") {
			if (!versioned) await verifyLocalRedeploymentBoundMissingGitParentWorktreePreservation(directory, frozen);
			const diagnostic = (await queryLocalRedeploymentRuntime(
				request,
				"runtime.getAgentSessionPtyHostDiagnostics",
			)) as {
				runtimeProcessId?: number;
				runtimeProcessStartTimeText?: string;
				runtimeLoadedEntrypointSha256?: string;
				acceptsPlannedHandoverRestartWithAuthorizedUnretainableSessions?: boolean;
				macOSLoginSession?: unknown;
			};
			if (process.platform === "darwin") assertMacOSDeploymentSession(diagnostic.macOSLoginSession, "交接目标");
			if (
				diagnostic.runtimeProcessId !== current.runtimeBefore.processId ||
				normalizeStart(diagnostic.runtimeProcessStartTimeText ?? "") !==
					normalizeStart(current.runtimeBefore.processStartTimeText)
			)
				throw new Error("重启前 runtime 代际已变化，重新核验当前代际后接续");
			if (
				(manifest.runtimeBefore &&
					!proveLocalDeploymentProcessChanged(manifest.runtimeBefore, current.runtimeBefore)) ||
				diagnostic.runtimeLoadedEntrypointSha256 !==
					localRedeploymentSha256(await readFile(join(candidate, "dist/cli.js")))
			) {
				restartBaseline = current.runtimeBefore;
				const readiness = await requireLocalRedeploymentSessionContinuity(directory, frozen, current);
				if (!readiness) throw new Error("原监听实例未通过当前代际核验");
				await writeLocalRedeploymentJson(join(directory, "runtime-restart-target-baseline.json"), current);
				await writeLocalRedeploymentJson(join(directory, "before-runtime-restart.json"), readiness);
				const allowInterruption = readiness.nonPreservableSessionInterruptionAuthorization !== null;
				const blockingSessions = Array.isArray(readiness.blockingSessions) ? readiness.blockingSessions : [];
				const handoverDispatch = plannedRedeploymentHandoverDispatch({
					allowInterruption,
					receiverAcceptsDedicatedProcedure:
						liveRuntimeAcceptsPlannedHandoverRestartWithAuthorizedUnretainableSessions(diagnostic),
					blockingSessionCount: blockingSessions.length,
				});
				if (handoverDispatch === "wait_for_unretainable_sessions") {
					throw new Error("当前 runtime 没有专用交接入口，拒绝用布尔值重启；等这些会话自然结束后重新核验");
				}
				const sendBoundInterruption = handoverDispatch === "send_dedicated_binding";
				const interruptedSessions = sendBoundInterruption
					? canonicalizeInterruptedSessionsForHandover(blockingSessions)
					: { ok: true as const, interruptedSessions: [] };
				if (!interruptedSessions.ok) {
					throw new Error(`${interruptedSessions.reason}，拒绝把中断授权放宽到未核验会话`);
				}
				let persistedOwnerSummary: {
					nativeSessionId: string | null;
					runtimeSessionIncarnationId: string | null;
				} | null = null;
				if (sendBoundInterruption && frozen.owner) {
					try {
						const summary = (
							await loadPersistedWorkspaceSessionsById(request.workspaceId, { requireCompleteRead: true })
						)[frozen.owner.conversationSessionId];
						persistedOwnerSummary = summary
							? {
									nativeSessionId: summary.agentNativeConversationSessionIdentity?.nativeSessionId ?? null,
									runtimeSessionIncarnationId: summary.runtimeSessionIncarnationId ?? null,
								}
							: null;
					} catch {
						persistedOwnerSummary = null;
					}
				}
				const authorizedOwner =
					sendBoundInterruption && frozen.owner
						? resolveAuthorizedOwnerSessionFromBlockingInventory({
								blockingSessions,
								workspaceId: request.workspaceId,
								owner: frozen.owner,
								persistedOwnerSummary,
							})
						: { status: "not_present" as const };
				if (authorizedOwner.status === "unconfirmed") {
					throw new Error("发起会话位于不可保留清单，交接前无法核对原生身份，拒绝重启");
				}
				const handoverCli = versioned ? join(versioned.previous.distributionDirectoryPath, "cli.js") : cli;
				const handoverArguments = [node, handoverCli, "runtime", "handover-restart"];
				if (sendBoundInterruption) {
					handoverArguments.push(
						"--authorized-unretainable-session-handover",
						JSON.stringify(
							authorizedUnretainableSessionHandoverSchema.parse({
								runtimeProcessId: restartBaseline.processId,
								runtimeProcessStartTimeText: restartBaseline.processStartTimeText,
								interruptedSessions: interruptedSessions.interruptedSessions,
							}),
						),
					);
				}
				handoverArguments.push("--wait-for-successor-seconds", "60");
				let handoverStdout = "";
				try {
					handoverStdout = await run("handover-restart", handoverArguments);
				} catch (error) {
					handoverStdout = error instanceof LocalRedeploymentStandardCommandFailure ? error.stdout : "";
					await writeLocalRedeploymentJson(join(directory, "handover-command-failure.json"), {
						error: String(error),
						historicalCommandFailurePreserved: true,
					});
				}
				const nativeHandover = readNativeHandoverOutcome(handoverStdout);
				if (
					authorizedOwner.status === "matched" &&
					nativeHandover?.outcome === "handover_restart_started" &&
					nativeHandover.runtimeProcessId === restartBaseline.processId &&
					nativeHandover.authorizedUnretainableSessionHandoverBound === true &&
					typeof nativeHandover.runtimeProcessStartTimeText === "string" &&
					normalizeStart(nativeHandover.runtimeProcessStartTimeText) ===
						normalizeStart(restartBaseline.processStartTimeText)
				) {
					const ownerInterruption = localRedeploymentAuthorizedOwnerInterruptionSchema.safeParse({
						requestSha256: frozen.requestSha256,
						dispatchedAtEpochMs: Date.now(),
						runtimeBefore: restartBaseline,
						nativeHandover: {
							outcome: "handover_restart_started",
							runtimeProcessId: nativeHandover.runtimeProcessId,
							runtimeProcessStartTimeText: nativeHandover.runtimeProcessStartTimeText,
							authorizedUnretainableSessionHandoverBound: true,
							authorizedUnretainableSessionsAtHandoverAcceptance:
								nativeHandover.authorizedUnretainableSessionsAtHandoverAcceptance,
						},
						authorizedOwnerSession: authorizedOwner.session,
					});
					if (ownerInterruption.success)
						await writeLocalRedeploymentJson(
							join(directory, LOCAL_REDEPLOYMENT_AUTHORIZED_OWNER_INTERRUPTION_FILENAME),
							ownerInterruption.data,
						);
				}
			}
		}
		const successor = await observeLocalRedeploymentRuntimeBaseline(frozen);
		if (successor.state === "verified_offline") {
			if (!versioned && !(await verifyLocalDeploymentPublishedFiles(manifest)))
				throw new LocalRedeploymentIdentityMismatch("现场分发目录与冻结候选不匹配，禁止启动");
			await startBoundLocalRedeploymentService(directory, frozen);
		} else if (successor.state !== "verified_online") throw new Error("重启效果仍未知，禁止重复停止或启动");
		const after = await verifyCandidateRuntimeReadiness(directory, frozen);
		if (
			restartBaseline &&
			!(
				typeof after.runtimeProcessId === "number" &&
				proveLocalDeploymentProcessChanged(restartBaseline, {
					processId: after.runtimeProcessId,
					nativeIdentity: localDeploymentNativeProcessIdentitySchema.safeParse(after.runtimeNativeIdentity).data,
				})
			)
		)
			throw new Error("原 runtime 尚未交接，保留待证");
		await preserveLocalRedeploymentRuntimeRestartAcceptance(directory, manifest, after);
	}
	if (stage === "runtime_validation") {
		const current = await verifyCandidateRuntimeReadiness(directory, frozen);
		const runtimeFingerprint = localRedeploymentSha256(
			JSON.stringify([
				current.runtimeProcessId,
				current.runtimeNativeIdentity ?? current.runtimeProcessStartTimeText,
				manifest.candidateDistributionSha256,
			]),
		);
		for (const [key, procedure, input] of [
			["notification-archive", "notificationIntelligence.listArchive", { limit: 1 }],
			["detected-agent-commands", "runtime.getConfig", undefined],
		] as const) {
			const value = await reuseLocalRedeploymentCheck({
				directory,
				checkKey: key,
				inputFingerprint: runtimeFingerprint,
				read: async () => ({
					value: await queryLocalRedeploymentRuntime(request, procedure, undefined, input),
					evidenceSource: procedure,
				}),
				validate: (value): value is Record<string, unknown> =>
					!!value &&
					typeof value === "object" &&
					(key === "notification-archive"
						? "entries" in value &&
							Array.isArray(value.entries) &&
							"totalCount" in value &&
							typeof value.totalCount === "number" &&
							"nextBeforeSequence" in value
						: "detectedCommands" in value && Array.isArray(value.detectedCommands)),
			});
			if (key === "detected-agent-commands") {
				const previous = (await readLocalRedeploymentJson(join(directory, "runtime-config-before.json"))) as {
					detectedCommands?: string[];
				} | null;
				const current = value as { detectedCommands: string[] };
				const missing = (previous?.detectedCommands ?? []).filter(
					(command) => !current.detectedCommands.includes(command),
				);
				if (missing.length)
					throw new LocalRedeploymentQualityFailure(`服务 PATH 丢失原有工具：${missing.join("、")}`);
			}
		}
		await reuseLocalRedeploymentCheck({
			directory,
			checkKey: "homepage-health",
			inputFingerprint: runtimeFingerprint,
			read: async () => {
				const response = await (await getRuntimeFetch())(
					`http://${request.runtimeIdentity.runtimeHost === "::1" ? "[::1]" : request.runtimeIdentity.runtimeHost}:${request.runtimeIdentity.runtimePort}/`,
					{ signal: AbortSignal.timeout(5_000) },
				);
				const html = await response.text();
				if (!response.ok || !/<html[\s>]/iu.test(html)) throw new Error("部署后首页未返回有效 HTML");
				return { value: { ok: true }, evidenceSource: "runtime_http_homepage" };
			},
			validate: (value): value is { ok: true } =>
				!!value && typeof value === "object" && "ok" in value && value.ok === true,
		});
		await validateHistoricalSessionAdoption(directory, frozen);
		if (versioned) {
			const before = localRedeploymentLivePathInventorySchema.parse(
				await readLocalRedeploymentJson(join(directory, "before-publication-live-paths.json")),
			);
			const after = await captureVersionedLivePaths(directory, frozen, "after-runtime-validation", current, before);
			const authorizedRemovals = await readLocalRedeploymentVerifiedPathRemovals(request, before);
			const comparison = await compareLocalRedeploymentLivePaths(before, after, authorizedRemovals);
			await writeLocalRedeploymentJson(join(directory, "versioned-live-path-comparison.json"), comparison);
			if (!comparison.ok) throw new LocalRedeploymentIdentityMismatch(comparison.unresolved.join("；"));
			await acceptBoundVersionedRelease({
				directory,
				frozen,
				release: versioned,
				expectedProcessId: z.number().int().positive().parse(current.runtimeProcessId),
				assertMayWrite: async () => {
					await assertLocalRedeploymentOwnerStillEligible(directory, frozen);
					assertLocalRedeploymentNotRevoked(directory);
				},
			});
			await verifyBoundVersionedReleaseLauncher(frozen, true);
		} else {
			const beforeInventory = (await readLocalRedeploymentJson(
				join(directory, "before-publication/state-and-worktree-inventory.json"),
			)) as Awaited<ReturnType<typeof captureLocalRedeploymentState>> | null;
			if (!beforeInventory) throw new Error("缺少发布前状态保全清单");
			const afterInventory = await captureLocalRedeploymentState(
				request,
				directory,
				"after-runtime-validation",
				false,
				beforeInventory.worktrees.filter((worktree) => !("missing" in worktree)).map(({ path }) => path),
				{ inspectUnboundWorktrees: beforeInventory.inspectedUnboundWorktrees ?? true },
			);
			const changedWorktrees = beforeInventory.worktrees.flatMap((before) => {
				const after = afterInventory.worktrees.find((after) => after.path === before.path);
				if ("missing" in before) return [];
				if (!after || "missing" in after)
					throw new LocalRedeploymentQualityFailure(`部署后工作树路径缺失，保留原始快照供核对：${before.path}`);
				if ("missingGitParent" in before || "missingGitParent" in after) {
					if (
						!("missingGitParent" in before) ||
						!("missingGitParent" in after) ||
						JSON.stringify(before.missingGitParent) !== JSON.stringify(after.missingGitParent) ||
						JSON.stringify(before.sourceFingerprint) !== JSON.stringify(after.sourceFingerprint)
					)
						throw new LocalRedeploymentQualityFailure(`部署后失联工作树保全指纹变化：${before.path}`);
					return [];
				}
				return before.headCommit === after.headCommit &&
					before.statusSha256 === after.statusSha256 &&
					before.diffSha256 === after.diffSha256 &&
					before.stagedSha256 === after.stagedSha256 &&
					JSON.stringify(before.files) === JSON.stringify(after.files)
					? []
					: [
							{
								path: before.path,
								attribution:
									before.path === request.sourceCheckoutPath
										? "source_checkout_changes_require_comparison_with_preserved_content"
										: "concurrent_changes_outside_deployment_working_file_write_set",
								originalSnapshotPreserved: true,
							},
						];
			});
			await writeLocalRedeploymentJson(join(directory, "state-preservation-comparison.json"), {
				changedWorktrees,
				beforeInventoryFilePath: join(directory, "before-publication/state-and-worktree-inventory.json"),
				afterInventoryFilePath: join(directory, "after-runtime-validation/state-and-worktree-inventory.json"),
				mappingChanges: beforeInventory.mappings.filter(
					(before) =>
						JSON.stringify(before.cards) !==
						JSON.stringify(
							afterInventory.mappings.find((after) => after.workspaceId === before.workspaceId)?.cards,
						),
				),
				parallelChangesAreNotAutomaticallyAttributedToDeployment: true,
			});
		}
		const baseline = await observeLocalRedeploymentRuntimeBaseline(
			frozen,
			z.string().parse(current.runtimeLoadedEntrypointSha256),
		);
		if (
			baseline.state !== "verified_online" ||
			baseline.runtimeBefore.processId !== current.runtimeProcessId ||
			baseline.runtimeBefore.processStartTimeText !== current.runtimeProcessStartTimeText
		)
			throw new Error("运行验收期间监听进程代际已变化，须重新核验当前实例");
		const validationReceiptPath = join(directory, "runtime-validation-receipt.json");
		const priorValidationReceipt = await readLocalRedeploymentJson(validationReceiptPath);
		if (priorValidationReceipt !== null) {
			const digest = localRedeploymentSha256(JSON.stringify(priorValidationReceipt));
			await writeLocalRedeploymentJson(
				join(directory, "runtime-validation-generations", `${digest}.json`),
				priorValidationReceipt,
			);
		}
		await writeLocalRedeploymentJson(validationReceiptPath, {
			requestSha256: frozen.requestSha256,
			candidateDistributionSha256: manifest.candidateDistributionSha256,
			verifiedAtEpochMs: Date.now(),
			runtimeGeneration: {
				...baseline.runtimeBefore,
				entrypointSha256: current.runtimeLoadedEntrypointSha256,
				...(versioned
					? { entrypointPath: current.runtimeLoadedEntrypointPath, nodeBinaryPath: current.runtimeNodeBinaryPath }
					: {}),
			},
			runtimeFingerprint,
			historicalAcceptanceAndCurrentStateSeparated: true,
		});
	}
	if (stage === "deployment_record") {
		if (!(await observeLocalRedeploymentRegistrationRecovery(directory, frozen)).recoveryEvidenceReady)
			throw Object.assign(new Error("等待核对当前候选与本次登记身份"), {
				verificationCheckKey: "deployment-registration",
			});
		const marker = await readDeployMarker({ requireValid: manifest.previousDeploymentId !== undefined });
		if (
			manifest.previousDeploymentId !== undefined &&
			(marker?.deploymentId ?? null) === manifest.previousDeploymentId &&
			(marker?.deployedSourceCommit ?? null) === manifest.previousDeployedSourceCommit
		) {
			try {
				await assertRecordedDeploymentRuntimeGeneration(directory, manifest);
			} catch {
				// 同一候选重启仅补当前代际的运行验收，历史交接接受原件和原登记身份继续保留。
				await executeStandardLocalRedeploymentStage(directory, "runtime_validation", observeStorageWriters);
				await assertRecordedDeploymentRuntimeGeneration(directory, manifest);
			}
		}
		await run(
			"record-deployment",
			[node, cli, "deployment", "record", "--execution-directory", directory],
			request.sourceCheckoutPath,
		).catch((error: unknown) => {
			throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
				verificationCheckKey: "deployment-registration",
			});
		});
	}
	// 清理意图已在复制前登记；实际删除由通用退出后 argv 核验全部子进程退出后接续。
	if (stage === "task_comment") {
		await lockedFileSystem.writeTextFileAtomic(
			join(directory, "deployment-result-task-comment.txt"),
			`本地重部署已完成，源 commit ${request.candidateSourceCommit}；执行原件 ${directory}`,
			{ durable: true, fileMode: 0o600 },
		);
		if (frozen.owner)
			await run(
				"append-idempotent-task-comment",
				[
					node,
					cli,
					"task",
					"append-comment",
					"--task-id",
					request.taskId,
					"--comment-id",
					request.executionId,
					"--comment-file",
					join(directory, "deployment-result-task-comment.txt"),
					"--project-path",
					request.sourceCheckoutPath,
				],
				request.sourceCheckoutPath,
			).catch((error: unknown) => {
				throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
					verificationCheckKey: "task-comment",
				});
			});
	}
}

async function observeBoundFilesystemLockProtocol(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
): Promise<{ inventorySha256: string | null; status: string }> {
	const inventoryPath = join(directory, "filesystem-lock-protocol-retiring-writer-inventory.json");
	let inventoryText: string | null = null;
	try {
		inventoryText = await readFile(inventoryPath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT")
			return { inventorySha256: null, status: "evidence_unavailable" };
	}
	const inventorySha256 = inventoryText === null ? null : localRedeploymentSha256(inventoryText);
	let direction: "activate_kernel_write_locks" | "rollback_to_legacy_locks" | "unchanged" | null = null;
	try {
		const originalCli = await readFile(join(directory, "preserved-previous-distribution/cli.js"), "utf8");
		const candidateCli = await readFile(join(candidateCheckout(directory), "dist/cli.js"), "utf8");
		const originalUsesKernelLocks = originalCli.includes("filesystem-kernel-write-locks");
		const candidateUsesKernelLocks = candidateCli.includes("filesystem-kernel-write-locks");
		direction =
			originalUsesKernelLocks === candidateUsesKernelLocks
				? "unchanged"
				: candidateUsesKernelLocks
					? "activate_kernel_write_locks"
					: "rollback_to_legacy_locks";
	} catch {
		direction = null;
	}
	if (direction === "unchanged") return { inventorySha256: null, status: "protocol_unchanged" };
	if (inventoryText === null) return { inventorySha256: null, status: "missing" };
	if (!direction) return { inventorySha256, status: "evidence_unavailable" };
	try {
		const assessment = await inspectFilesystemLockProtocolTransitionPreflight({
			inventory: JSON.parse(inventoryText),
			expectedCandidateSourceCommit: frozen.request.candidateSourceCommit,
			expectedRuntimeHomeDirectoryPath: frozen.request.runtimeIdentity.runtimeHomeDirectoryPath,
			direction,
		});
		return { inventorySha256, status: assessment.status };
	} catch {
		return { inventorySha256, status: "evidence_unavailable" };
	}
}

export async function observeStandardLocalRedeploymentRecoveryEvidence(
	directory: string,
): Promise<{ evidenceSha256: string; recoveryEvidenceReady?: boolean }> {
	if (existsSync(join(directory, "local-deployment-execution.json")))
		return await observeLocalDeploymentRecoveryEvidence(directory);
	return await observeStandardLocalRedeploymentStageRecoveryEvidence(directory, "candidate_bootstrap");
}

async function observeLocalRedeploymentRegistrationRecovery(directory: string, frozen: FrozenLocalRedeploymentRequest) {
	let recoveryEvidenceReady = false;
	let recoveryEvidence: unknown = "unavailable";
	const { manifest, observations } = await readLocalDeploymentExecution(directory);
	if (
		manifest.schemaVersion === 2 &&
		manifest.executionId === frozen.request.executionId &&
		manifest.redeploymentRequestSha256 === frozen.requestSha256 &&
		observations.some((item) => item.stage === "runtime_validation" && item.kind === "command_succeeded")
	) {
		try {
			const runtimeHome = frozen.request.runtimeIdentity.runtimeHomeDirectoryPath;
			const marker = (await readLocalRedeploymentJson(join(runtimeHome, "last-deployed-source-commit.json"))) as {
				deploymentId?: string;
				deployedSourceCommit?: string;
			} | null;
			const state = (await readLocalRedeploymentJson(join(runtimeHome, "post-deploy-verification-state.json"))) as {
				deploymentGroups: Array<{
					deploymentId: string;
					workspaceId: string;
					deployedSourceCommit: string;
					previousDeployedSourceCommit: string | null;
					previousDeploymentMarkerIdObservedAtGroupCreation?: string | null;
				}>;
			} | null;
			const sameExecutionGroup = state?.deploymentGroups.find(
				(group) => group.deploymentId === manifest.executionId,
			);
			const expectedGroup =
				sameExecutionGroup?.workspaceId === manifest.workspaceId &&
				sameExecutionGroup.deployedSourceCommit === manifest.candidateSourceCommit &&
				sameExecutionGroup.previousDeployedSourceCommit === manifest.previousDeployedSourceCommit &&
				(manifest.previousDeploymentId === undefined ||
					sameExecutionGroup.previousDeploymentMarkerIdObservedAtGroupCreation === manifest.previousDeploymentId);
			const hasPreviousMarker =
				(marker?.deployedSourceCommit ?? null) === manifest.previousDeployedSourceCommit &&
				(manifest.previousDeploymentId === undefined ||
					(marker?.deploymentId ?? null) === manifest.previousDeploymentId);
			const liveCandidate = hasPreviousMarker
				? await observeLocalRedeploymentRuntimeBaseline(
						frozen,
						localRedeploymentSha256(await readFile(join(candidateCheckout(directory), "dist/cli.js"))),
					)
				: null;
			const liveCandidateMatches = liveCandidate?.state === "verified_online";
			recoveryEvidenceReady = sameExecutionGroup
				? expectedGroup && (!hasPreviousMarker || liveCandidateMatches)
				: liveCandidateMatches;
			recoveryEvidence = {
				runtimeValidationAccepted: true,
				liveCandidateMatches,
				verifiedRuntimeGeneration:
					liveCandidate?.state === "verified_online"
						? {
								processId: liveCandidate.runtimeBefore.processId,
								generation:
									liveCandidate.runtimeBefore.nativeIdentity ??
									liveCandidate.runtimeBefore.processStartTimeText,
							}
						: null,
				markerIdentity: marker ? [marker.deploymentId, marker.deployedSourceCommit] : null,
				sameExecutionRegistration: sameExecutionGroup ? (expectedGroup ? "accepted" : "conflicting") : "absent",
				// 原登记可能已经启动，同一 ID 可在效果探测后补做一次。
				registrationAttempted: observations.some(
					(item) => item.stage === "deployment_record" && item.kind === "command_execution_intent_persisted",
				),
			};
		} catch {
			/* 持久登记状态不可读时维持同一未知条件。 */
		}
	}
	return { evidenceSha256: localRedeploymentSha256(JSON.stringify(recoveryEvidence)), recoveryEvidenceReady };
}

async function observeMissingGitParentPredecessorRecovery(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	budget: LocalDeploymentTargetStageRecoveryBudget,
) {
	const previous = frozen.request.previousDeploymentExecution;
	const failed = budget.blockingFailure;
	const attempt = budget.attempts.at(-1);
	if (
		!previous ||
		!failed ||
		!attempt ||
		failed.classification !== "unclassified_failure" ||
		failed.logicalResource !== "state_preservation" ||
		failed.sourcePath !== undefined ||
		attempt.executionId !== previous.executionId ||
		attempt.executionDirectory !== previous.executionDirectory ||
		dirname(failed.originalErrorReference) !==
			join(previous.executionDirectory, "stage-failure-originals", "state_preservation")
	)
		return null;
	try {
		if (!(await readVerifiedPredecessorBackupDirectories(directory, frozen)).includes(previous.executionDirectory))
			return null;
		const prior = await readLocalDeploymentExecution(previous.executionDirectory);
		const resultPath = join(
			previous.executionDirectory,
			"stage-command-originals",
			"state_preservation",
			`attempt-${attempt.attemptNumber}`,
			"command-result.json",
		);
		const command = localDeploymentCommandOriginalSchema.parse(await readLocalRedeploymentJson(resultPath));
		const revocation = localRedeploymentRevocationSchema.parse(
			await readLocalRedeploymentJson(join(previous.executionDirectory, "redeployment-revocation.json")),
		);
		if (
			revocation.executionId !== previous.executionId ||
			revocation.source !== "explicit_redeployment_cancel" ||
			revocation.revokedAtEpochMs < command.finishedAtEpochMs ||
			command.exitCode !== 2 ||
			command.signal ||
			prior.observations.some(
				({ stage, kind }) =>
					LOCAL_DEPLOYMENT_IRREVERSIBLE_STAGES.has(stage) && kind === "command_execution_intent_persisted",
			)
		)
			return null;
		const failureBytes = await readFile(failed.originalErrorReference);
		const original = z
			.object({
				stage: z.literal("state_preservation"),
				code: z.literal(128),
				sourcePath: z.null(),
				error: z.string(),
			})
			.parse(JSON.parse(failureBytes.toString("utf8")));
		const match =
			/^Error: Command failed: git --no-optional-locks -c core\.hooksPath=\/dev\/null -C (.+) (?:diff --binary --full-index HEAD --|status --porcelain=v1 -z|diff --cached --binary --full-index HEAD --|ls-files --others --exclude-standard -z|diff --name-only -z HEAD --|rev-parse HEAD)\nfatal: not a git repository: (.+)\n?$/u.exec(
				original.error,
			);
		if (!match) return null;
		const [, path, gitDir] = match;
		const repoPath = dirname(dirname(dirname(gitDir)));
		const evidence = await observeBoundWorktreeWithMissingGitParent(frozen.request, path, repoPath);
		if (evidence.parent?.gitDir !== gitDir) return null;
		return {
			evidenceSha256: localRedeploymentSha256(
				JSON.stringify({
					kind: "bound_missing_git_parent_predecessor",
					failedExecutionId: previous.executionId,
					failureSha256: localRedeploymentSha256(failureBytes),
					parent: evidence.parent,
				}),
			),
			recoveryEvidenceReady: true,
		};
	} catch {
		return null;
	}
}

async function observeInterruptedInPlaceHandoverRecovery(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	budget: LocalDeploymentTargetStageRecoveryBudget,
) {
	const attempt = budget.attempts.at(-1);
	if (
		frozen.request.versionedRelease ||
		budget.blockingFailure?.classification !== "unclassified_failure" ||
		budget.blockingFailure.logicalResource !== "runtime_restart" ||
		attempt?.executionId !== frozen.request.executionId ||
		attempt.executionDirectory !== directory
	)
		return null;
	const execution = await readLocalDeploymentExecution(directory);
	if (
		execution.manifest.schemaVersion !== 2 ||
		execution.manifest.executionId !== frozen.request.executionId ||
		execution.manifest.redeploymentRequestSha256 !== frozen.requestSha256
	)
		return null;
	const restartIntent = execution.observations.find(
		(event) =>
			event.stage === "runtime_restart" &&
			event.kind === "command_execution_intent_persisted" &&
			event.attemptNumber === attempt.attemptNumber,
	);
	if (!restartIntent) return null;
	const originalRuntime = localRedeploymentRuntimeBaselineSchema.safeParse(
		await readLocalRedeploymentJson(join(directory, "runtime-restart-target-baseline.json")),
	);
	if (!originalRuntime.success || originalRuntime.data.state !== "verified_online") return null;

	const originalsRoot = join(directory, "standard-command-originals");
	const expectedCommandPrefix = [
		frozen.request.deploymentNodeBinaryPath,
		join(frozen.request.distributionDirectoryPath, "cli.js"),
		"runtime",
		"handover-restart",
	];
	for (const entry of await readdir(originalsRoot, { withFileTypes: true })) {
		if (!entry.isDirectory() || !entry.name.startsWith("handover-restart-")) continue;
		const intent = z
			.object({
				requestSha256: z.literal(frozen.requestSha256),
				cwd: z.literal(candidateCheckout(directory)),
				startedAtEpochMs: z.number().gte(restartIntent.observedAtEpochMs),
				command: z.array(z.string()),
			})
			.safeParse(await readLocalRedeploymentJson(join(originalsRoot, entry.name, "intent.json")));
		if (
			!intent.success ||
			JSON.stringify(intent.data.command.slice(0, expectedCommandPrefix.length)) !==
				JSON.stringify(expectedCommandPrefix)
		)
			continue;
		const current = await observeLocalRedeploymentRuntimeBaseline(frozen);
		if (current.state !== "verified_offline") return null;
		try {
			process.kill(originalRuntime.data.runtimeBefore.processId, 0);
			return null;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") return null;
		}
		return {
			evidenceSha256: localRedeploymentSha256(
				JSON.stringify([
					"interrupted_in_place_handover_startup",
					frozen.requestSha256,
					originalRuntime.data.runtimeBefore,
					current.systemBootIdentity,
				]),
			),
			recoveryEvidenceReady: true,
		};
	}
	return null;
}

export async function observeStandardLocalRedeploymentStageRecoveryEvidence(
	directory: string,
	activeStage: LocalDeploymentStage | "candidate_bootstrap",
	bootstrap?: { frozen: FrozenLocalRedeploymentRequest; budget: LocalDeploymentTargetStageRecoveryBudget | null },
): Promise<{ evidenceSha256: string; recoveryEvidenceReady: boolean; revalidateEvidence?: () => Promise<boolean> }> {
	const frozen = bootstrap?.frozen ?? (await readFrozenLocalRedeploymentRequest(directory));
	const revoked =
		existsSync(join(directory, "redeployment-revocation.json")) ||
		existsSync(join(directory, "local-deployment-execution-restriction.json"));
	if (revoked)
		return { evidenceSha256: localRedeploymentSha256("persistently_revoked"), recoveryEvidenceReady: false };
	if (activeStage === "deployment_record") return observeLocalRedeploymentRegistrationRecovery(directory, frozen);
	if (activeStage === "build_publication" && existsSync(join(directory, "local-deployment-execution.json"))) {
		const { manifest } = await readLocalDeploymentExecution(directory);
		// 登记不可读时不消耗监督器重试。恢复可读后返回正常阶段指纹，派发前另行判断是否过期。
		if (
			manifest.schemaVersion === 2 &&
			manifest.previousDeploymentId !== undefined &&
			(await publicationPredecessorIsCurrent(manifest).catch(() => null)) === null
		)
			return {
				evidenceSha256: localRedeploymentSha256("publication_marker_unreadable"),
				recoveryEvidenceReady: false,
			};
	}
	const targetBudget = bootstrap
		? bootstrap.budget
		: await readLocalDeploymentTargetStageRecoveryBudget(frozen.request, activeStage);
	const failure = targetBudget?.blockingFailure;
	if (
		targetBudget &&
		(await isClosedLocalDeploymentPreservationCancellation(targetBudget, frozen.request.executionId))
	) {
		return {
			evidenceSha256: localRedeploymentSha256(
				JSON.stringify({ closedPreservationCancellation: targetBudget.attempts.at(-1) }),
			),
			recoveryEvidenceReady: true,
		};
	}
	if (failure) {
		if (activeStage === "build_publication" && targetBudget) {
			const recovery = await observePublicationPredecessorRecovery(directory, targetBudget);
			if (recovery) return recovery;
		}
		if (activeStage === "candidate_bootstrap" && targetBudget) {
			const train = await observeReverifiedTrain(directory, frozen, targetBudget).catch(() => null);
			if (train) return train;
			const repaired = await observeCancelledQualityFailure(directory, frozen, targetBudget);
			if (repaired) return repaired;
		}
		if (activeStage === "candidate_preparation" && targetBudget) {
			const dependencies = await observeLegacyDependencyRecovery(directory, frozen, targetBudget).catch(() => null);
			if (dependencies) return dependencies;
		}
		if (activeStage === "state_preservation" && targetBudget) {
			const orphan = await observeMissingGitParentPredecessorRecovery(directory, frozen, targetBudget);
			if (orphan) return orphan;
		}
		const repair = await observeLocalRedeploymentRepairValidationEligibility(directory, failure);
		if (repair) return repair;
	}
	if (
		activeStage === "candidate_bootstrap" &&
		failure?.classification === "unclassified_failure" &&
		failure.logicalResource === activeStage &&
		(failure.originalErrorReference === directory ||
			dirname(failure.originalErrorReference) === join(directory, "stage-failure-originals", activeStage))
	) {
		try {
			const candidate = candidateCheckout(directory);
			const inputs = await fingerprintLocalRedeploymentCandidateBuildInputs(candidate, frozen, directory);
			const command = [frozen.request.deploymentNodeBinaryPath, frozen.npmCliEntrypointPath, "run", "build"];
			const original = await readCompletedCandidateBuildCommandOriginal(
				directory,
				frozen,
				"production-build",
				command,
				inputs,
			);
			if (original)
				return { evidenceSha256: localRedeploymentSha256(await readFile(original)), recoveryEvidenceReady: true };
		} catch {
			// 部分构建、工具变化和产物漂移都不能给同一输入补发预算。
		}
	}
	if (failure?.classification === "verification_evidence_pending") {
		const worktreeCheck = readBoundMissingGitParentWorktreeVerificationCheck(failure.logicalResource);
		if (worktreeCheck) {
			const [, path, repoPath] = worktreeCheck;
			const evidence = await observeBoundWorktreeWithMissingGitParent(
				frozen.request,
				path,
				repoPath,
				activeStage === "state_preservation",
			).catch(() => null);
			// 只用短观察给完整保全一次有界重试，重新采集仍会校验正文与写入者。
			return {
				evidenceSha256: localRedeploymentSha256(
					JSON.stringify([
						worktreeCheck,
						evidence?.parent ?? null,
						evidence?.restoredGitIdentity ?? null,
						evidence?.runtimeWriterEvidence ?? null,
					]),
				),
				recoveryEvidenceReady: Boolean(evidence?.restoredGitIdentity || evidence?.parent),
			};
		}
	}
	if (activeStage === "runtime_restart" && targetBudget) {
		const interruptedHandover = await observeInterruptedInPlaceHandoverRecovery(
			directory,
			frozen,
			targetBudget,
		).catch(() => null);
		if (interruptedHandover) return interruptedHandover;
	}
	if (failure && failure.classification !== "verification_evidence_pending")
		return observeLocalRedeploymentBlockingFailureRecovery(directory, failure);
	if (failure?.logicalResource === "filesystem-lock-protocol-transition") {
		const protocol = await observeBoundFilesystemLockProtocol(directory, frozen);
		const ready = protocol.status === "protocol_unchanged" || protocol.status === "ready_for_protocol_switch";
		return {
			evidenceSha256: localRedeploymentSha256(
				JSON.stringify({
					logicalResource: failure.logicalResource,
					inventorySha256: protocol.status === "protocol_unchanged" ? null : protocol.inventorySha256,
					status: protocol.status,
				}),
			),
			recoveryEvidenceReady: ready,
		};
	}
	const baseline = await observeLocalRedeploymentRuntimeBaseline(frozen);
	if (activeStage === "task_comment") {
		const execution = await readLocalDeploymentExecution(directory);
		const previouslyAttempted = execution.observations.some(
			(item) => item.stage === "task_comment" && item.kind === "command_failed",
		);
		return {
			evidenceSha256: localRedeploymentSha256(JSON.stringify({ baseline, previouslyAttempted })),
			recoveryEvidenceReady: baseline.state === "verified_online",
		};
	}
	const originalDirectory = failure?.originalErrorReference.includes(
		`${join("stage-failure-originals", activeStage)}/`,
	)
		? dirname(dirname(dirname(failure.originalErrorReference)))
		: directory;
	const originalRequests =
		originalDirectory === directory ? [] : await readLocalRedeploymentMachineEvidenceRequests(originalDirectory);
	const requests = [...(await readLocalRedeploymentMachineEvidenceRequests(directory)), ...originalRequests].filter(
		(request) =>
			request.kind === "filesystem_path"
				? request.stage === activeStage
				: request.stage
					? request.stage === activeStage
					: activeStage === "state_preservation"
						? request.scope === "before-publication"
						: activeStage === "runtime_validation" && request.scope !== "before-publication",
	);
	const machineEvidence = await Promise.all(
		requests.map(async (request) => {
			if (request.kind === "filesystem_path" && request.path)
				return { path: request.path, observation: await observeLocalRedeploymentFilesystemEvidence(request.path) };
			try {
				if (request.checkKey?.startsWith("workspace-state:")) {
					const workspaceId = request.checkKey.slice("workspace-state:".length);
					await readRegisteredWorkspaceRawSnapshot(
						frozen.request.runtimeIdentity.runtimeHomeDirectoryPath,
						workspaceId,
					);
					return { checkKey: request.checkKey, status: "equivalent_snapshot_readable" };
				}
				const procedure =
					request.checkKey === "notification-archive"
						? "notificationIntelligence.listArchive"
						: request.checkKey === "detected-agent-commands"
							? "runtime.getConfig"
							: null;
				if (procedure) {
					const response = (await queryLocalRedeploymentRuntime(
						frozen.request,
						procedure,
						undefined,
						procedure === "notificationIntelligence.listArchive" ? { limit: 1 } : undefined,
					)) as Record<string, unknown>;
					return {
						checkKey: request.checkKey,
						status: Array.isArray(
							procedure === "runtime.getConfig" ? response.detectedCommands : response.entries,
						)
							? "api_contract_available"
							: "unknown",
					};
				}
				if (request.checkKey === "homepage-health") {
					const response = await (await getRuntimeFetch())(
						`http://${frozen.request.runtimeIdentity.runtimeHost === "::1" ? "[::1]" : frozen.request.runtimeIdentity.runtimeHost}:${frozen.request.runtimeIdentity.runtimePort}/`,
						{ signal: AbortSignal.timeout(3_000) },
					);
					return {
						checkKey: request.checkKey,
						status: response.ok && /<html[\s>]/iu.test(await response.text()) ? "html_available" : "unknown",
					};
				}
			} catch {
				/* 缺口未恢复时仍是同一未知状态。 */
			}
			return { checkKey: request.checkKey, status: "unknown" };
		}),
	);
	const semantic = {
		activeStage,
		sessionContinuityWaitRecorded: failure?.logicalResource === "session-readiness",
		machineEvidence,
		baseline: { state: baseline.state },
		sourceValidation: "unknown",
		sessionReadiness: "not_applicable",
	};
	const candidate = candidateCheckout(directory);
	if (["state_preservation", "build_publication", "runtime_restart"].includes(activeStage))
		semantic.sessionReadiness = (await observeLocalRedeploymentSessionContinuity(directory, frozen, baseline)).status;
	if (baseline.state === "verified_online" && activeStage === "runtime_validation") {
		const command = [
			join(candidate, "scripts/verify-agent-session-pty-host-runtime-readiness.mjs"),
			"--candidate-source-commit",
			frozen.request.candidateSourceCommit,
		];
		let output = "";
		try {
			const darwinNativeProbe = await resolveLocalDeploymentDarwinNativeProbe();
			output = (
				await executeLocalRedeploymentFile(frozen.request.deploymentNodeBinaryPath, command, {
					timeout: 7_000,
					maxBuffer: 1024 * 1024,
					env: {
						...process.env,
						KANBAN_DEPLOYMENT_DARWIN_NATIVE_PROBE: darwinNativeProbe ?? undefined,
						KANBAN_RUNTIME_HOST: frozen.request.runtimeIdentity.runtimeHost,
						KANBAN_RUNTIME_PORT: String(frozen.request.runtimeIdentity.runtimePort),
					},
				})
			).stdout;
		} catch (error) {
			if (error instanceof Error && "stdout" in error && typeof error.stdout === "string") output = error.stdout;
		}
		try {
			const readiness = JSON.parse(output) as Record<string, unknown>;
			semantic.sessionReadiness = readiness.ok === true ? "ready" : "blocked";
		} catch {
			semantic.sessionReadiness = "unavailable";
		}
	}
	if (["candidate_bootstrap", "candidate_preparation"].includes(activeStage) && existsSync(join(candidate, ".git"))) {
		try {
			const response = await executeLocalRedeploymentFile(
				frozen.request.deploymentNodeBinaryPath,
				[
					...(await createBoundLocalRedeploymentSourceValidationArguments(directory, frozen)),
					"--observe-recovery-evidence",
				],
				{ timeout: 7_000, maxBuffer: 1024 * 1024 },
			);
			const result = JSON.parse(response.stdout) as { evidenceSha256: string };
			if (/^[a-f0-9]{64}$/u.test(result.evidenceSha256)) semantic.sourceValidation = result.evidenceSha256;
		} catch {
			/* 观察失败是稳定未知，不用采样时间重置预算。 */
		}
	}
	return {
		evidenceSha256: localRedeploymentSha256(
			JSON.stringify({
				...semantic,
				// 相同的就绪结论可以来自不同进程，只有同一已核验代际才共用会话重试资格。
				...(semantic.sessionContinuityWaitRecorded &&
				semantic.sessionReadiness === "ready" &&
				baseline.runtimeBefore
					? {
							verifiedSessionReadinessRuntimeGeneration: {
								processId: baseline.runtimeBefore.processId,
								generation:
									baseline.runtimeBefore.nativeIdentity ??
									normalizeStart(baseline.runtimeBefore.processStartTimeText),
							},
						}
					: {}),
			}),
		),
		recoveryEvidenceReady:
			baseline.state !== "unknown" &&
			!["unavailable", "blocked"].includes(semantic.sessionReadiness) &&
			machineEvidence.every((entry) => "status" in entry && entry.status !== "unknown"),
	};
}
