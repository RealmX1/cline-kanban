import { createHash } from "node:crypto";
import { TRPCClientError } from "@trpc/client";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
	type CockpitService,
	cockpitAnnotationsSchema,
	cockpitItemSchema,
	cockpitListSchema,
	cockpitOperationSchema,
	cockpitOriginalSchema,
	cockpitReceiptSchema,
	cockpitSummarySchema,
} from "../core/api-contract";
import {
	type PeerKanbanInstanceAccessorPrincipal,
	persistentKanbanInstanceIdSchema,
} from "../core/peer-kanban-instance-access-contract";
import { findIssuedPeerKanbanInstanceAccessGrantById } from "../peer-kanban-instance-access/issued-peer-kanban-instance-access-grant-store";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	findPairedPeerKanbanInstanceRecordWithAccessToken,
	listPairedPeerKanbanInstances,
} from "../peer-kanban-instance-access/paired-peer-kanban-instance-store";
import {
	performPeerKanbanInstanceIngressHandshakeAsAccessor,
	resolvePeerKanbanInstanceCompatibility,
} from "../peer-kanban-instance-access/peer-kanban-instance-access-local-administration";
import { getPeerKanbanInstanceConfigurationGeneration } from "../peer-kanban-instance-access/peer-kanban-instance-active-endpoint-registry";
import {
	classifyPeerKanbanInstanceIngressRequestFailure,
	createPeerKanbanInstanceIngressTrpcClient,
} from "../peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";
import { readPersistentKanbanInstanceIdentityIfAlreadyCreated } from "../peer-kanban-instance-access/persistent-kanban-instance-identity-store";

export const cockpitForward = z.strictObject({
	owner: persistentKanbanInstanceIdSchema,
	request: cockpitOperationSchema,
});
type Request = z.output<typeof cockpitOperationSchema>;
const responses = {
	listItems: cockpitListSchema,
	getInboxBadgeSummary: cockpitSummarySchema,
	waitForChange: z.string().min(1).max(100),
	getItem: cockpitItemSchema.nullable(),
	getConflict: cockpitItemSchema.nullable(),
	getEvidence: cockpitOriginalSchema,
	listAnnotations: cockpitAnnotationsSchema,
	listRecentHandlingRequests: z.array(cockpitReceiptSchema).max(50),
	handleItem: cockpitReceiptSchema,
	saveDraft: z.boolean(),
	getHandlingResult: cockpitReceiptSchema.nullable(),
} satisfies Record<Request["name"], z.ZodType>;

export function isCockpitRead(raw: unknown) {
	const request = cockpitOperationSchema.safeParse(raw);
	return request.success && request.data.name !== "handleItem" && request.data.name !== "saveDraft";
}
export async function cockpitDevices() {
	const peers = await listPairedPeerKanbanInstances();
	const local = peers.length ? await readPersistentKanbanInstanceIdentityIfAlreadyCreated() : null;
	const names = [local?.displayName, ...peers.map((p) => p.displayName)];
	return {
		local: local?.displayName ?? "本机",
		peers: peers.map((p) => ({
			id: p.persistentKanbanInstanceId,
			label:
				names.filter((n) => n === p.displayName).length > 1
					? `${p.persistentKanbanInstanceId.slice(0, 6)} · ${p.displayName}`
					: p.displayName,
		})),
	};
}

async function execute(
	service: CockpitService,
	request: Request,
	session: string,
	origin: string,
	signal?: AbortSignal,
) {
	switch (request.name) {
		case "getInboxBadgeSummary":
			return service.getInboxBadgeSummary();
		case "listItems":
			return service.listItems(request.input);
		case "waitForChange":
			return service.waitForChange(request.input.generation, signal);
		case "getItem":
			return service.getItem(request.input);
		case "getConflict":
			return service.getConflict(request.input);
		case "getEvidence":
			return service.getEvidence(request.input);
		case "listAnnotations":
			if (!service.listAnnotations) throw new TRPCError({ code: "NOT_IMPLEMENTED" });
			return service.listAnnotations(request.input);
		case "listRecentHandlingRequests":
			return service.listRecentHandlingRequests();
		case "handleItem":
			return service.handleItem(request.input, session, origin);
		case "saveDraft":
			return service.saveDraft(request.input);
		case "getHandlingResult":
			return service.getHandlingResult(request.input);
	}
}

export async function serveCockpit(
	service: CockpitService,
	request: Request,
	principal: PeerKanbanInstanceAccessorPrincipal,
	session: string,
	signal?: AbortSignal,
): Promise<unknown> {
	const origin = principal.accessorPersistentKanbanInstanceId;
	if (!origin || principal.permissionLevel !== "act_as_user" || !/^[a-f0-9]{64}$/.test(session))
		throw new TRPCError({ code: "FORBIDDEN" });
	const scoped = createHash("sha256")
		.update(JSON.stringify([principal.grantId, session]))
		.digest("hex");
	const result = await execute(service, request, scoped, origin, signal);
	// 长等待或取原件期间可能已撤权。
	const grant = await findIssuedPeerKanbanInstanceAccessGrantById(principal.grantId);
	if (
		!grant ||
		grant.revokedAtEpochMs !== null ||
		grant.permissionLevel !== "act_as_user" ||
		grant.boundAccessorPersistentKanbanInstanceId !== origin
	)
		throw new TRPCError({ code: "FORBIDDEN" });
	return responses[request.name].parse(result);
}

type Failure = "offline" | "denied" | "old" | "incompatible" | "invalid" | "conflict" | "bad_input" | "unknown";
type Result = { status: "ok"; data: unknown } | { status: Failure };

export async function forwardCockpit(
	{ owner, request }: z.output<typeof cockpitForward>,
	session: string,
	signal?: AbortSignal,
): Promise<Result> {
	const generation = getPeerKanbanInstanceConfigurationGeneration(owner);
	const current = () => generation === getPeerKanbanInstanceConfigurationGeneration(owner);
	let submitted = false;
	try {
		const peer = await findPairedPeerKanbanInstanceRecordWithAccessToken(owner);
		if (!peer) return { status: "denied" };
		const endpoint = {
			...buildOutboundEndpointFromPairedPeerRecord(peer),
			shouldObserveAccessTokenRejection: current,
		};
		const handshake = await performPeerKanbanInstanceIngressHandshakeAsAccessor(endpoint, {
			requestTimeoutMs: 4500,
			signal,
		});
		if (
			!current() ||
			handshake.owningPersistentKanbanInstanceId !== owner ||
			handshake.grantId !== peer.grantId ||
			handshake.grantedPermissionLevel !== "act_as_user"
		)
			return { status: "denied" };
		if (resolvePeerKanbanInstanceCompatibility(handshake) !== "compatible") return { status: "incompatible" };
		if (!handshake.supportsCockpit) return { status: "old" };
		const client = createPeerKanbanInstanceIngressTrpcClient(endpoint, {
			requestTimeoutMs: request.name === "waitForChange" || request.name === "handleItem" ? 35000 : 15000,
			cockpitBrowserSession: session,
		});
		submitted = request.name === "handleItem";
		const value = await client.cockpit.serve.mutate(request, { signal });
		if (!current()) return { status: submitted ? "unknown" : "denied" };
		const data = responses[request.name].parse(value);
		if (request.name === "handleItem" || request.name === "getHandlingResult") {
			const receipt = cockpitReceiptSchema.nullable().parse(data);
			if (receipt && (receipt.itemId !== request.input.itemId || receipt.requestId !== request.input.requestId))
				return { status: submitted ? "unknown" : "invalid" };
		}
		return { status: "ok", data };
	} catch (error) {
		const code = error instanceof TRPCClientError ? error.data?.code : undefined;
		if (submitted && !current()) return { status: "unknown" };
		if (code === "CONFLICT") return { status: "conflict" };
		if (code === "BAD_REQUEST") return { status: "bad_input" };
		if (submitted) return { status: "unknown" };
		const failure = classifyPeerKanbanInstanceIngressRequestFailure(error);
		if (code === "FORBIDDEN" || code === "UNAUTHORIZED" || failure.kind === "access_denied")
			return { status: "denied" };
		if (failure.reasonCode === "protocol_version_mismatch") return { status: "incompatible" };
		if (code === "NOT_FOUND") return { status: "old" };
		return { status: error instanceof z.ZodError ? "invalid" : "offline" };
	}
}
