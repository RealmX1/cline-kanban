import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";

import { lockedFileSystem } from "../fs/locked-file-system";
import {
	localDeploymentNativeProcessIdentitySchema,
	proveLocalDeploymentProcessChanged,
} from "./local-deployment-process-identity";
import {
	acceptLocalDeploymentActiveRelease,
	type LocalDeploymentActiveRelease,
	type LocalDeploymentRelease,
	localDeploymentActiveReleaseSchema,
	readLocalDeploymentAcceptedRelease,
	rollbackLocalDeploymentActiveRelease,
	verifyLocalDeploymentRelease,
	verifyLocalDeploymentReleaseRollbackPointer,
} from "./local-deployment-release";
import {
	LocalRedeploymentIdentityMismatch,
	localRedeploymentSha256,
	readLocalRedeploymentJson,
	writeLocalRedeploymentJson,
} from "./local-redeployment-preparation";
import type { LocalDeploymentRollbackHandoverControlResult } from "./local-redeployment-versioned-rollback-handover";

const absolutePathSchema = z.string().refine(isAbsolute);
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const rollbackTargetSchema = z.strictObject({
	runtimeHomeDirectoryPath: absolutePathSchema,
	runtimePort: z.number().int().min(1).max(65_535),
	launcherPath: absolutePathSchema,
});
const rollbackRuntimeSchema = rollbackTargetSchema.extend({
	processId: z.number().int().positive(),
	nativeIdentity: localDeploymentNativeProcessIdentitySchema,
	entrypointPath: absolutePathSchema,
	entrypointSha256: sha256Schema,
	nodeBinaryPath: absolutePathSchema,
});
export type RollbackRuntime = z.infer<typeof rollbackRuntimeSchema>;

const legacyRollbackRequestSchema = z.strictObject({
	schemaVersion: z.literal(1),
	rollbackId: z.uuid(),
	sourceDeploymentId: z.uuid(),
	releaseRootDirectoryPath: absolutePathSchema,
	active: localDeploymentActiveReleaseSchema,
	originalRuntime: rollbackRuntimeSchema,
	authorization: z.strictObject({
		sourceReference: z.string().trim().min(1),
		userRequestQuote: z.string().trim().min(1),
	}),
});
const currentRollbackRequestSchema = legacyRollbackRequestSchema.extend({
	schemaVersion: z.literal(2),
	target: rollbackTargetSchema,
	priorAccepted: localDeploymentActiveReleaseSchema,
	originalRuntime: rollbackRuntimeSchema.nullable(),
});
export const localDeploymentVersionedRollbackRequestSchema = z.discriminatedUnion("schemaVersion", [
	legacyRollbackRequestSchema,
	currentRollbackRequestSchema,
]);
const rollbackRequestSchema = localDeploymentVersionedRollbackRequestSchema;
export type RollbackRequest = z.infer<typeof rollbackRequestSchema>;

const handoverIntentSchema = z.strictObject({
	requestSha256: sha256Schema,
	activeRevision: z.uuid(),
	restartingProcess: rollbackRuntimeSchema,
	dispatchBoundary: z.enum(["prepared", "may_have_dispatched"]).optional(),
	createdAtEpochMs: z.number().int().nonnegative(),
});

const offlineStartIntentSchema = z.strictObject({
	requestSha256: sha256Schema,
	activeRevision: z.uuid(),
	systemBootIdentities: z.array(z.string().min(1)).min(1),
});

const rollbackReceiptSchema = z.strictObject({
	status: z.literal("rolled_back"),
	rollbackId: z.uuid(),
	sourceDeploymentId: z.uuid(),
	requestSha256: sha256Schema,
	active: localDeploymentActiveReleaseSchema,
	previousProcess: rollbackRuntimeSchema.nullable(),
	transition: z.enum(["already_running_previous", "online_handover", "offline_recovery"]).optional(),
	runtime: rollbackRuntimeSchema,
	acceptedAtEpochMs: z.number().int().nonnegative(),
});

type RollbackReceipt = z.infer<typeof rollbackReceiptSchema>;
type RollbackResult =
	| RollbackReceipt
	| {
			status: "pending";
			phase: "preflight" | "pointer_published" | "handover_requested" | "live_acceptance";
			reason: string;
	  };
type VerifiedOfflineRuntime = {
	status: "offline";
	systemBootIdentity: string;
	listenerObservation: "connection_refused_and_no_listener";
};
export type RuntimeObservation =
	| { status: "online"; runtime: RollbackRuntime }
	| { status: "offline" | "unknown" }
	| VerifiedOfflineRuntime;

export interface RollbackControls {
	/** 复用生产部署的同一组运行时、发布根、全局 CLI 和实际写入资源锁。 */
	withTargetResourcesLocked: <T>(work: () => Promise<T>) => Promise<T>;
	/** 核验这次真实回退授权、当前 owner、Stop 和执行撤销。 */
	assertMayWrite: () => Promise<void> | void;
	assertStorageRollbackCompatible: (
		current: LocalDeploymentRelease,
		previous: LocalDeploymentRelease,
	) => Promise<void>;
	/** online 须持有唯一真实监听进程的原生代际和当前读取的运行入口。 */
	readVerifiedRuntime: () => Promise<RuntimeObservation>;
	checkAllSessionsPreservable: (runtime: RollbackRuntime) => Promise<boolean>;
	/** 必须调用受保护热交接，不允许中断不可保留的会话。未确定结果应由调用者抛出并保留原件。 */
	requestProtectedHandover: (runtime: RollbackRuntime) => Promise<void>;
	/** 受理端核对指定进程代际和空中断清单，同一代已经开始的请求不可再次执行。 */
	requestGenerationBoundProtectedHandover?: (
		runtime: RollbackRuntime,
		action: { rollbackId: string; activeRevision: string },
	) => Promise<LocalDeploymentRollbackHandoverControlResult | undefined>;
	/** 正证旧 RPC 未派发，或接收方按同一原生代际和稳定意图幂等接收。 */
	readHandoverRetryEvidence?: (
		intent: z.infer<typeof handoverIntentSchema>,
	) => Promise<"not_dispatched" | "same_generation_idempotent" | "unknown">;
	/** 从源执行原件核验发布意图的 active、priorAccepted 与 sourceDeploymentId。 */
	assertSourcePublicationBinding?: (request: z.infer<typeof currentRollbackRequestSchema>) => Promise<void>;
	/** 在同一 boot 查实际监听与已有 canonical 启动者，按本回退身份幂等启动。 */
	startVerifiedOfflineRuntime?: (input: {
		rollbackId: string;
		activeRevision: string;
		observation: VerifiedOfflineRuntime;
	}) => Promise<void>;
	verifyRestoredRuntimeHealthAndSessionAcceptance: (runtime: RollbackRuntime) => Promise<void>;
	verifyInstalledCli: (runtime: RollbackRuntime) => Promise<void>;
}

function targetOf(request: RollbackRequest) {
	return request.schemaVersion === 2 ? request.target : request.originalRuntime;
}

function requireSameTarget(actual: RollbackRuntime, original: z.infer<typeof rollbackTargetSchema>) {
	if (
		actual.runtimeHomeDirectoryPath !== original.runtimeHomeDirectoryPath ||
		actual.runtimePort !== original.runtimePort ||
		actual.launcherPath !== original.launcherPath
	)
		throw new LocalRedeploymentIdentityMismatch("回退观察指向另一运行实例或 launcher");
}

function runtimeMatchesRelease(runtime: RollbackRuntime, release: LocalDeploymentRelease): boolean {
	return (
		runtime.nodeBinaryPath === release.nodeBinaryPath &&
		runtime.entrypointPath === join(release.distributionDirectoryPath, "cli.js") &&
		runtime.entrypointSha256 === release.entrypointSha256
	);
}

function requireReleaseRuntime(runtime: RollbackRuntime, release: LocalDeploymentRelease): void {
	if (!runtimeMatchesRelease(runtime, release))
		throw new LocalRedeploymentIdentityMismatch("实际运行实例未载入绑定的完整回退发布单元");
}

function samePointer(left: LocalDeploymentActiveRelease | null, right: LocalDeploymentActiveRelease): boolean {
	return (
		left?.releaseId === right.releaseId &&
		left.revision === right.revision &&
		left.previousReleaseId === right.previousReleaseId
	);
}

function sameRuntime(left: RollbackRuntime, right: RollbackRuntime): boolean {
	return (
		!proveLocalDeploymentProcessChanged(left, right) &&
		left.entrypointPath === right.entrypointPath &&
		left.entrypointSha256 === right.entrypointSha256 &&
		left.nodeBinaryPath === right.nodeBinaryPath
	);
}

export async function readLocalDeploymentVersionedRollbackReceipt(
	executionDirectory: string,
	input: RollbackRequest,
): Promise<RollbackReceipt | null> {
	const existing = await readLocalRedeploymentJson(join(executionDirectory, "versioned-rollback-receipt.json"));
	if (existing === null) return null;
	const request = rollbackRequestSchema.parse(input);
	const receipt = rollbackReceiptSchema.parse(existing);
	const original = request.originalRuntime;
	const alreadyRunning = receipt.transition === "already_running_previous";
	const validOriginal =
		original && receipt.previousProcess
			? sameRuntime(receipt.previousProcess, original) &&
				(alreadyRunning
					? request.schemaVersion === 2 && sameRuntime(original, receipt.runtime)
					: proveLocalDeploymentProcessChanged(original, receipt.runtime))
			: request.schemaVersion === 2 &&
				original === null &&
				receipt.previousProcess === null &&
				receipt.transition === "offline_recovery";
	if (
		receipt.rollbackId !== request.rollbackId ||
		receipt.sourceDeploymentId !== request.sourceDeploymentId ||
		receipt.requestSha256 !== localRedeploymentSha256(JSON.stringify(request)) ||
		receipt.active.releaseId !== request.active.previousReleaseId ||
		receipt.active.previousReleaseId !== request.active.releaseId ||
		!validOriginal
	)
		throw new LocalRedeploymentIdentityMismatch("回退终态的绑定材料不一致");
	if (receipt.previousProcess) requireSameTarget(receipt.previousProcess, targetOf(request));
	requireSameTarget(receipt.runtime, targetOf(request));
	return receipt;
}

export async function readVersionedRollbackReceiptForDeployment(
	executionDirectory: string,
	deployment: { executionId: string; runtimeIdentity: { runtimeHomeDirectoryPath: string; runtimePort: number } },
) {
	const request = rollbackRequestSchema.parse(
		await readLocalRedeploymentJson(join(executionDirectory, "versioned-rollback-request.json")),
	);
	const receipt = await readLocalDeploymentVersionedRollbackReceipt(executionDirectory, request);
	if (
		!receipt ||
		receipt.sourceDeploymentId !== deployment.executionId ||
		receipt.runtime.runtimeHomeDirectoryPath !== deployment.runtimeIdentity.runtimeHomeDirectoryPath ||
		receipt.runtime.runtimePort !== deployment.runtimeIdentity.runtimePort
	)
		throw new LocalRedeploymentIdentityMismatch("回退原件未证明该部署及目标的真实回退效果");
	return receipt;
}

export async function executeLocalDeploymentVersionedRollback(
	executionDirectory: string,
	input: RollbackRequest,
	controls: RollbackControls,
): Promise<RollbackResult> {
	const request = rollbackRequestSchema.parse(input);
	const root = await realpath(executionDirectory);
	if (root !== resolve(executionDirectory))
		throw new LocalRedeploymentIdentityMismatch("回退原件必须写入规范的持久目录");
	const receipt = await readLocalDeploymentVersionedRollbackReceipt(root, request);
	if (receipt) return receipt;
	return await controls.withTargetResourcesLocked(() =>
		lockedFileSystem.withLock({ path: join(root, "versioned-rollback") }, async () =>
			driveVersionedRollback(root, request, controls),
		),
	);
}

async function driveVersionedRollback(
	directory: string,
	request: RollbackRequest,
	controls: RollbackControls,
): Promise<RollbackResult> {
	const existingReceipt = await readLocalDeploymentVersionedRollbackReceipt(directory, request);
	if (existingReceipt) return existingReceipt;
	await controls.assertMayWrite();
	const targetId = request.active.previousReleaseId;
	if (!targetId) throw new LocalRedeploymentIdentityMismatch("原活动版本没有已密封的回退前驱");
	const root = request.releaseRootDirectoryPath;
	const requestSha256 = localRedeploymentSha256(JSON.stringify(request));
	const requestPath = join(directory, "versioned-rollback-request.json");
	const storedRequest = await readLocalRedeploymentJson(requestPath);
	if (storedRequest && JSON.stringify(rollbackRequestSchema.parse(storedRequest)) !== JSON.stringify(request))
		throw new LocalRedeploymentIdentityMismatch("已冻结回退请求与续跑材料不一致");
	if (!storedRequest) await writeLocalRedeploymentJson(requestPath, request);

	const [current, previous] = await Promise.all([
		verifyLocalDeploymentRelease(root, request.active.releaseId),
		verifyLocalDeploymentRelease(root, targetId),
	]);
	const original = request.originalRuntime;
	const target = targetOf(request);
	if (original) requireSameTarget(original, target);
	const originalWasPrevious =
		request.schemaVersion === 2 && original !== null && runtimeMatchesRelease(original, previous);
	if (original && !originalWasPrevious) requireReleaseRuntime(original, current);
	if (request.schemaVersion === 2) {
		if (request.priorAccepted.releaseId !== previous.releaseId || !controls.assertSourcePublicationBinding)
			throw new LocalRedeploymentIdentityMismatch("缺少源部署及精确前驱指针证明");
		await controls.assertSourcePublicationBinding(request);
	}
	await controls.assertStorageRollbackCompatible(current, previous);
	const pointerInput = { executionDirectory: directory, releaseRootDirectoryPath: root, releaseId: targetId };
	let pointer = await verifyLocalDeploymentReleaseRollbackPointer(pointerInput);
	const live = await controls.readVerifiedRuntime();
	const runtime = live.status === "online" ? rollbackRuntimeSchema.parse(live.runtime) : null;
	const oldRuntimeRetained =
		originalWasPrevious && original !== null && runtime !== null && sameRuntime(original, runtime);
	if (runtime) requireSameTarget(runtime, target);
	const offline =
		live.status === "offline" &&
		"listenerObservation" in live &&
		live.listenerObservation === "connection_refused_and_no_listener" &&
		live.systemBootIdentity
			? live
			: null;

	if (!pointer) {
		if (runtime) {
			if (
				!original ||
				!sameRuntime(runtime, original) ||
				(!oldRuntimeRetained && !(await controls.checkAllSessionsPreservable(runtime)))
			)
				return { status: "pending", phase: "preflight", reason: "等待原运行代际及全部活动会话可以受保护交接" };
			if (request.schemaVersion === 2 && !oldRuntimeRetained && !controls.requestGenerationBoundProtectedHandover)
				return { status: "pending", phase: "preflight", reason: "当前实例缺少代际绑定的零中断交接入口" };
		} else if (request.schemaVersion !== 2 || !offline || !controls.startVerifiedOfflineRuntime) {
			return { status: "pending", phase: "preflight", reason: "缺少目标确证离线或稳定 launcher 的启动接续" };
		}
		const accepted = await readLocalDeploymentAcceptedRelease(root);
		if (
			!samePointer(accepted, request.active) &&
			(request.schemaVersion !== 2 || !samePointer(accepted, request.priorAccepted))
		)
			throw new LocalRedeploymentIdentityMismatch("源部署的已接受指针既非绑定的候选，也非精确前驱");
		pointer = await rollbackLocalDeploymentActiveRelease({
			...pointerInput,
			expected: request.active,
			assertMayWrite: controls.assertMayWrite,
		});
	}

	const offlineIntentPath = join(directory, "versioned-rollback-offline-start-intent.json");
	const offlineRaw = await readLocalRedeploymentJson(offlineIntentPath);
	const offlineIntent = offlineRaw === null ? null : offlineStartIntentSchema.parse(offlineRaw);
	if (
		offlineIntent &&
		(offlineIntent.requestSha256 !== requestSha256 || offlineIntent.activeRevision !== pointer.revision)
	)
		throw new LocalRedeploymentIdentityMismatch("冷启动意图与本次回退不匹配");
	if (!runtime) {
		if (request.schemaVersion !== 2 || !offline || !controls.startVerifiedOfflineRuntime)
			return { status: "pending", phase: "handover_requested", reason: "等待目标实例监听代际的原生证据" };
		await controls.assertMayWrite();
		const knownBoots = offlineIntent?.systemBootIdentities ?? [];
		if (!knownBoots.includes(offline.systemBootIdentity))
			await writeLocalRedeploymentJson(offlineIntentPath, {
				requestSha256,
				activeRevision: pointer.revision,
				systemBootIdentities: [...knownBoots, offline.systemBootIdentity],
			});
		await controls.assertMayWrite();
		await controls.startVerifiedOfflineRuntime({
			rollbackId: request.rollbackId,
			activeRevision: pointer.revision,
			observation: offline,
		});
		return {
			status: "pending",
			phase: "handover_requested",
			reason: "旧版活动指针已恢复，等待已绑定 launcher 产生真实监听",
		};
	}

	const intentPath = join(directory, "versioned-rollback-handover-intent.json");
	const storedIntent = await readLocalRedeploymentJson(intentPath);
	const intent = storedIntent === null ? null : handoverIntentSchema.parse(storedIntent);
	if (intent) {
		requireSameTarget(intent.restartingProcess, target);
		if (
			!original ||
			intent.requestSha256 !== requestSha256 ||
			intent.activeRevision !== pointer.revision ||
			!sameRuntime(intent.restartingProcess, original)
		)
			throw new LocalRedeploymentIdentityMismatch("既有热交接意图与本次回退不匹配");
	}
	if (!oldRuntimeRetained && original && sameRuntime(runtime, original)) {
		const requestHandover = controls.requestGenerationBoundProtectedHandover
			? () =>
					controls.requestGenerationBoundProtectedHandover?.(runtime, {
						rollbackId: request.rollbackId,
						activeRevision: pointer.revision,
					})
			: () => controls.requestProtectedHandover(runtime);
		if (request.schemaVersion === 2 && !controls.requestGenerationBoundProtectedHandover)
			return { status: "pending", phase: "pointer_published", reason: "当前实例缺少代际绑定的零中断交接入口" };
		if (intent && intent.dispatchBoundary !== "prepared") {
			const retry = await controls.readHandoverRetryEvidence?.(intent);
			if (
				retry !== "not_dispatched" &&
				(retry !== "same_generation_idempotent" || !controls.requestGenerationBoundProtectedHandover)
			)
				return {
					status: "pending",
					phase: "handover_requested",
					reason: "热交接派发结果未知，无可重发的原生或接收端证据",
				};
		}
		if (!(await controls.checkAllSessionsPreservable(runtime)))
			return { status: "pending", phase: "pointer_published", reason: "等待全部会话可保留后交接" };
		await controls.assertMayWrite();
		const material = intent ?? {
			requestSha256,
			activeRevision: pointer.revision,
			restartingProcess: runtime,
			createdAtEpochMs: Date.now(),
		};
		if (!intent || intent.dispatchBoundary === "prepared")
			await writeLocalRedeploymentJson(intentPath, { ...material, dispatchBoundary: "prepared" });
		await controls.assertMayWrite();
		const refreshed = await controls.readVerifiedRuntime();
		if (refreshed.status !== "online" || !sameRuntime(runtime, refreshed.runtime))
			return { status: "pending", phase: "pointer_published", reason: "提交热交接前原运行代际已变化" };
		requireSameTarget(refreshed.runtime, target);
		await writeLocalRedeploymentJson(intentPath, { ...material, dispatchBoundary: "may_have_dispatched" });
		await controls.assertMayWrite();
		const control = await requestHandover();
		if (control) {
			await writeLocalRedeploymentJson(join(directory, `versioned-rollback-handover-control-${randomUUID()}.json`), {
				requestSha256,
				activeRevision: pointer.revision,
				observedAtEpochMs: Date.now(),
				control,
			});
			if (control.processId !== runtime.processId || control.status === "unknown")
				return { status: "pending", phase: "handover_requested", reason: "专用热交接的接收效果尚未核实" };
			if (control.status === "refused")
				return {
					status: "pending",
					phase: "pointer_published",
					reason: "受保护交接被接收端拒绝，原运行实例仍受保护",
				};
		}
		return { status: "pending", phase: "handover_requested", reason: "等待实际加载旧版本" };
	}
	if (
		!oldRuntimeRetained &&
		((!intent && !offlineIntent) || (original && !proveLocalDeploymentProcessChanged(original, runtime)))
	) {
		throw new LocalRedeploymentIdentityMismatch("未捕获本次恢复启动或交接效果的原生证据");
	}
	requireReleaseRuntime(runtime, previous);
	await controls.verifyRestoredRuntimeHealthAndSessionAcceptance(runtime);
	const latest = await controls.readVerifiedRuntime();
	if (latest.status !== "online" || !sameRuntime(latest.runtime, runtime))
		return { status: "pending", phase: "live_acceptance", reason: "健康核验后监听代际尚未稳定" };
	requireSameTarget(latest.runtime, target);
	await acceptLocalDeploymentActiveRelease({
		releaseRootDirectoryPath: root,
		expected: pointer,
		observedEntrypointPath: runtime.entrypointPath,
		observedEntrypointSha256: runtime.entrypointSha256,
		observedNodeBinaryPath: runtime.nodeBinaryPath,
		assertMayWrite: controls.assertMayWrite,
	});
	await controls.verifyInstalledCli(runtime);
	await controls.assertMayWrite();
	const finalRuntime = await controls.readVerifiedRuntime();
	if (finalRuntime.status !== "online" || !sameRuntime(finalRuntime.runtime, runtime))
		return { status: "pending", phase: "live_acceptance", reason: "全局 CLI 核验后监听代际尚未稳定" };
	requireSameTarget(finalRuntime.runtime, target);
	const landed = rollbackReceiptSchema.parse({
		status: "rolled_back",
		rollbackId: request.rollbackId,
		sourceDeploymentId: request.sourceDeploymentId,
		requestSha256,
		active: pointer,
		previousProcess: original,
		...(request.schemaVersion === 2
			? {
					transition: oldRuntimeRetained
						? "already_running_previous"
						: offlineIntent
							? "offline_recovery"
							: "online_handover",
				}
			: {}),
		runtime,
		acceptedAtEpochMs: Date.now(),
	});
	await writeLocalRedeploymentJson(join(directory, "versioned-rollback-receipt.json"), landed);
	return landed;
}
