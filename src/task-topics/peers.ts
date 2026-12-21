import { TRPCError } from "@trpc/server";
import {
	doesPeerKanbanInstanceAccessPermissionLevelSatisfy,
	type PeerKanbanInstanceAccessorPrincipal,
} from "../core/peer-kanban-instance-access-contract";
import type { TopicCommand, TopicView } from "../core/task-topics-contract";
import { listIssuedPeerKanbanInstanceAccessGrants } from "../peer-kanban-instance-access/issued-peer-kanban-instance-access-grant-store";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	findPairedPeerKanbanInstanceRecordWithAccessToken,
	listPairedPeerKanbanInstances,
} from "../peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { checkPairedPeerKanbanInstanceRecord } from "../peer-kanban-instance-access/peer-kanban-instance-access-local-administration";
import { getPeerKanbanInstanceConfigurationGeneration } from "../peer-kanban-instance-access/peer-kanban-instance-active-endpoint-registry";
import {
	classifyPeerKanbanInstanceIngressRequestFailure,
	createPeerKanbanInstanceIngressTrpcClient,
} from "../peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";
import { getPeerKanbanInstanceLastReadWorkspaceBoardStore } from "../peer-kanban-instance-access/peer-kanban-instance-last-read-workspace-board-store";
import { discardPeers, type Library, store } from "./library";

export const denied = () => new TRPCError({ code: "FORBIDDEN", message: "请检查两台设备的话题设置和双向授权" });
export async function pairs() {
	const [doc, outbound, inbound] = await Promise.all([
		store.read(),
		listPairedPeerKanbanInstances(),
		listIssuedPeerKanbanInstanceAccessGrants(),
	]);
	return outbound.flatMap((peer) => {
		const instanceId = peer.persistentKanbanInstanceId;
		const grants = inbound.filter(
			(g) => g.boundAccessorPersistentKanbanInstanceId === instanceId && g.revokedAtEpochMs === null,
		);
		const prior = doc.grants.find((g) => g.instanceId === instanceId);
		const selected = grants.find((g) => g.grantId === prior?.issued) ?? (grants.length === 1 ? grants[0] : undefined);
		return selected
			? [
					{
						id: instanceId,
						label: peer.displayName,
						grant: { instanceId, issued: selected.grantId, paired: peer.grantId },
					},
				]
			: [];
	});
}
export async function configure(settings: Extract<TopicCommand, { kind: "configure" }>["settings"]) {
	const available = await pairs();
	const ids = settings.host ? [settings.host] : [...new Set(settings.participants)];
	const grants = ids.map((id) => {
		const pair = available.find((p) => p.id === id);
		if (!pair) throw denied();
		return pair.grant;
	});
	await store.mutate((doc) => {
		const removed = new Set(
			doc.grants
				.filter(
					(g) =>
						!grants.some((x) => x.instanceId === g.instanceId && x.issued === g.issued && x.paired === g.paired),
				)
				.map((g) => g.instanceId),
		);
		discardPeers(doc, removed);
		doc.settings = { host: settings.host, participants: settings.host ? [] : ids };
		doc.grants = grants;
		doc.generation++;
		doc.cache = null;
		if (doc.snapshot.enabled) doc.snapshot.paused = true;
		doc.snapshot.revision++;
		return { document: doc, result: undefined };
	});
}
export async function purgePeer(instanceId: string, expectedGeneration?: number) {
	await store.mutate((doc) => {
		if (
			(expectedGeneration !== undefined && doc.generation !== expectedGeneration) ||
			!doc.grants.some((g) => g.instanceId === instanceId)
		)
			return { document: null, result: undefined };
		doc.generation++;
		doc.cache = null;
		doc.settings.participants = doc.settings.participants.filter((id) => id !== instanceId);
		doc.grants = doc.grants.filter((g) => g.instanceId !== instanceId);
		discardPeers(doc, new Set([instanceId]));
		doc.snapshot.revision++;
		return { document: doc, result: undefined };
	});
}
export function requirePeer(
	doc: Library,
	principal: PeerKanbanInstanceAccessorPrincipal | null | undefined,
	role: "host" | "participant",
) {
	const id = principal?.accessorPersistentKanbanInstanceId;
	if (
		!id ||
		!doc.grants.some((g) => g.issued === principal.grantId && g.instanceId === id) ||
		!(role === "host" ? doc.settings.host === id : !doc.settings.host && doc.settings.participants.includes(id))
	)
		throw denied();
	return id;
}
export async function grantIsCurrent(doc: Library, id: string, available: Awaited<ReturnType<typeof pairs>>) {
	const pair = available.find((p) => p.id === id);
	const ok =
		pair &&
		doc.grants.some((g) => g.instanceId === id && g.issued === pair.grant.issued && g.paired === pair.grant.paired);
	if (!ok && doc.grants.some((g) => g.instanceId === id)) await purgePeer(id, doc.generation);
	return Boolean(ok);
}
type PeerClient = ReturnType<typeof createPeerKanbanInstanceIngressTrpcClient>["taskTopicsPeer"];
export async function visit<T>(
	doc: Library,
	id: string,
	read: (client: PeerClient, writable: boolean) => Promise<T>,
): Promise<T | null> {
	const record = await findPairedPeerKanbanInstanceRecordWithAccessToken(id);
	if (!record || !doc.grants.some((g) => g.instanceId === id && g.paired === record.grantId)) throw denied();
	const boards = getPeerKanbanInstanceLastReadWorkspaceBoardStore();
	const generation = boards.currentPurgeGenerationOfPeer(id),
		config = getPeerKanbanInstanceConfigurationGeneration(id);
	const valid = () =>
		generation === boards.currentPurgeGenerationOfPeer(id) &&
		config === getPeerKanbanInstanceConfigurationGeneration(id);
	try {
		const check = await checkPairedPeerKanbanInstanceRecord(record, {
			requestTimeoutMs: 2500,
			shouldObserveAccessTokenRejection: valid,
		});
		if (!valid()) throw denied();
		if (!check.reachable) {
			if (check.failureKind === "unreachable" && valid() && (await store.read()).generation === doc.generation)
				return null;
			throw denied();
		}
		if (
			check.compatibility !== "compatible" ||
			!check.handshake.supportsTaskTopics ||
			check.handshake.grantId !== record.grantId ||
			check.handshake.owningPersistentKanbanInstanceId !== id
		)
			throw denied();
		const client = createPeerKanbanInstanceIngressTrpcClient(
			{ ...buildOutboundEndpointFromPairedPeerRecord(record), shouldObserveAccessTokenRejection: valid },
			{ requestTimeoutMs: 12000 },
		);
		const data = await read(
			client.taskTopicsPeer,
			doesPeerKanbanInstanceAccessPermissionLevelSatisfy(check.handshake.grantedPermissionLevel, "operate"),
		);
		if (!valid() || (await store.read()).generation !== doc.generation) throw denied();
		return data;
	} catch (error) {
		if (error instanceof TRPCError) throw error;
		const failure = classifyPeerKanbanInstanceIngressRequestFailure(error);
		const code = (error as { data?: { code?: string } })?.data?.code;
		if (
			valid() &&
			(failure.kind === "unreachable" || code === "INTERNAL_SERVER_ERROR" || code === "TIMEOUT") &&
			code !== "FORBIDDEN" &&
			code !== "UNAUTHORIZED" &&
			(await store.read()).generation === doc.generation
		)
			return null;
		throw denied();
	}
}
export function availableLabels(list: Awaited<ReturnType<typeof pairs>>): TopicView["available"] {
	return list.map(({ id, label }) => ({ id, label }));
}
