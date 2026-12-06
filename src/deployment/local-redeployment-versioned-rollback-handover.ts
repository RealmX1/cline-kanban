import { z } from "zod";
import {
	authorizedUnretainableSessionHandoverSchema,
	runtimePlannedHandoverRestartResponseSchema,
} from "../core/api-contract";
import { getRuntimeFetch } from "../core/runtime-endpoint";
import {
	proveLocalDeploymentProcessChanged,
	readLocalDeploymentNativeProcessIdentity,
} from "./local-deployment-process-identity";
import { LocalRedeploymentIdentityMismatch } from "./local-redeployment-preparation";
import type { RollbackRuntime } from "./local-redeployment-versioned-rollback";

type RuntimeHost = "127.0.0.1" | "::1" | "localhost";

const currentRuntimeDiagnosticSchema = z.object({
	runtimeProcessId: z.number().int().positive(),
	runtimeProcessStartTimeText: z.string().min(1),
	runtimeLoadedEntrypointPath: z.string(),
	runtimeLoadedEntrypointSha256: z.string(),
	runtimeNodeBinaryPath: z.string(),
	runtimeReleaseLauncherPath: z.string(),
	runtimeIdentity: z.object({ runtimeHomeDirectoryPath: z.string(), runtimePort: z.number() }),
	acceptsPlannedHandoverRestartWithAuthorizedUnretainableSessions: z.literal(true),
});

const diagnosticEnvelopeSchema = z.object({
	result: z.object({ data: currentRuntimeDiagnosticSchema }),
});

const handoverEnvelopeSchema = z.object({ result: z.object({ data: runtimePlannedHandoverRestartResponseSchema }) });

function runtimeOrigin(host: RuntimeHost, port: number): URL {
	return new URL(`http://${host === "::1" ? "[::1]" : host}:${String(port)}`);
}

async function requireOriginalNativeIdentity(runtime: RollbackRuntime): Promise<void> {
	const nativeIdentity = await readLocalDeploymentNativeProcessIdentity(runtime.processId);
	if (!nativeIdentity || proveLocalDeploymentProcessChanged(runtime, { processId: runtime.processId, nativeIdentity }))
		throw new LocalRedeploymentIdentityMismatch("回退热交接目标原生代际已变化或缺证");
}

async function readGenerationBoundReceiver(runtime: RollbackRuntime, origin: URL) {
	await requireOriginalNativeIdentity(runtime);
	const read = await (await getRuntimeFetch())(
		new URL("/api/trpc/runtime.getAgentSessionPtyHostDiagnostics", origin),
		{
			signal: AbortSignal.timeout(5_000),
		},
	);
	if (!read.ok) throw new Error("目标 runtime 暂未提供受保护回退交接证明");
	const envelope = diagnosticEnvelopeSchema.safeParse(await read.json());
	const report = envelope.success ? envelope.data.result.data : null;
	if (
		!report ||
		report.runtimeProcessId !== runtime.processId ||
		report.runtimeIdentity.runtimeHomeDirectoryPath !== runtime.runtimeHomeDirectoryPath ||
		report.runtimeIdentity.runtimePort !== runtime.runtimePort ||
		report.runtimeLoadedEntrypointPath !== runtime.entrypointPath ||
		report.runtimeLoadedEntrypointSha256 !== runtime.entrypointSha256 ||
		report.runtimeNodeBinaryPath !== runtime.nodeBinaryPath ||
		report.runtimeReleaseLauncherPath !== runtime.launcherPath
	)
		throw new LocalRedeploymentIdentityMismatch("当前监听实例未证明同一版本及代际绑定的回退交接能力");
	await requireOriginalNativeIdentity(runtime);
	return report;
}

/** 仅检查接收端是否允许同一代际安全重递，绝不发起重启。 */
export async function readGenerationBoundLocalDeploymentRollbackHandoverEvidence(input: {
	runtime: RollbackRuntime;
	runtimeHost: RuntimeHost;
}): Promise<"same_generation_idempotent" | "unknown"> {
	try {
		await readGenerationBoundReceiver(input.runtime, runtimeOrigin(input.runtimeHost, input.runtime.runtimePort));
		return "same_generation_idempotent";
	} catch {
		return "unknown";
	}
}

export type LocalDeploymentRollbackHandoverControlResult =
	| { status: "accepted" | "in_progress" | "refused"; processId: number }
	| { status: "unknown"; processId: number; reason: string };

/** 只走已声明代际绑定能力的专用 RPC，空清单只允许零会话中断。 */
export async function requestGenerationBoundLocalDeploymentRollbackHandover(input: {
	runtime: RollbackRuntime;
	runtimeHost: RuntimeHost;
	assertMayWrite: () => Promise<void> | void;
}): Promise<LocalDeploymentRollbackHandoverControlResult> {
	const { runtime } = input;
	const origin = runtimeOrigin(input.runtimeHost, runtime.runtimePort);
	const report = await readGenerationBoundReceiver(runtime, origin);
	const payload = authorizedUnretainableSessionHandoverSchema.parse({
		runtimeProcessId: runtime.processId,
		runtimeProcessStartTimeText: report.runtimeProcessStartTimeText,
		interruptedSessions: [],
	});
	const request = await getRuntimeFetch();
	await input.assertMayWrite();
	try {
		const response = await request(
			new URL("/api/trpc/runtime.requestPlannedHandoverRestartWithAuthorizedUnretainableSessions", origin),
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(payload),
				signal: AbortSignal.timeout(10_000),
			},
		);
		if (!response.ok)
			return { status: "unknown", processId: runtime.processId, reason: "未从目标代取得专用交接回执" };
		const result = handoverEnvelopeSchema.parse(await response.json()).result.data;
		if (result.runtimeProcessId !== runtime.processId)
			return { status: "unknown", processId: runtime.processId, reason: "回执未绑定原运行代际" };
		if (result.outcome === "runtime_shutdown_already_in_progress")
			return { status: "in_progress", processId: runtime.processId };
		if (
			result.outcome ===
			"refused_because_agent_sessions_not_preserved_by_agent_session_pty_host_would_be_interrupted"
		)
			return { status: "refused", processId: runtime.processId };
		if (
			result.authorizedUnretainableSessionHandoverBound !== true ||
			result.runtimeProcessStartTimeText !== report.runtimeProcessStartTimeText ||
			result.authorizedUnretainableSessionsAtHandoverAcceptance?.length !== 0
		)
			return { status: "unknown", processId: runtime.processId, reason: "接收端未证明零中断交接的代际绑定" };
		return { status: "accepted", processId: runtime.processId };
	} catch {
		return { status: "unknown", processId: runtime.processId, reason: "发送后的运行交接效果尚未得到原生证据" };
	}
}
