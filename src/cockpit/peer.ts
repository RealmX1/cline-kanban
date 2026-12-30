import { createHash } from "node:crypto";
import { TRPCClientError } from "@trpc/client";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
	type CockpitService,
	cockpitAnnotationsSchema,
	type cockpitDeviceChangeSchema,
	cockpitItemSchema,
	cockpitListSchema,
	cockpitOperationSchema,
	cockpitOriginalSchema,
	cockpitReceiptSchema,
	type cockpitSourcesWaitSchema,
	cockpitSummarySchema,
} from "../core/api-contract";
import {
	type PeerKanbanInstanceAccessorPrincipal,
	type PeerKanbanInstanceIngressHandshakeResponse,
	persistentKanbanInstanceIdSchema,
} from "../core/peer-kanban-instance-access-contract";
import { findIssuedPeerKanbanInstanceAccessGrantById } from "../peer-kanban-instance-access/issued-peer-kanban-instance-access-grant-store";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	findPairedPeerKanbanInstanceRecordWithAccessToken,
	listPairedPeerKanbanInstances,
} from "../peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { createPeerKanbanInstanceAccessJsonDocumentStore } from "../peer-kanban-instance-access/peer-kanban-instance-access-json-document-store";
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

import { type ConversationHost, conversationOperation, conversationResponses, serveConversation } from "./conversation";
import { supportsConversation } from "./conversation-capability";

export const cockpitRequest = z.discriminatedUnion("name", [cockpitOperationSchema, conversationOperation]);
export const cockpitForward = z.strictObject({
	owner: persistentKanbanInstanceIdSchema,
	request: cockpitRequest,
});
type Request = z.output<typeof cockpitRequest>;
function isConversation(request: Request): request is z.output<typeof conversationOperation> {
	return Object.hasOwn(conversationResponses, request.name);
}
const responses = {
	...conversationResponses,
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
	const request = cockpitRequest.safeParse(raw);
	return request.success && !isWrite(request.data);
}
function isWrite(request: Request) {
	return ["handleItem", "saveDraft", "conversationStart", "conversationSend", "conversationStop"].includes(
		request.name,
	);
}
// 只影响本机驾驶舱，不改变配对、授权或统一看板。按设备增量更新，不能用某个浏览器的旧清单覆盖其他设备的选择。
const visibility = createPeerKanbanInstanceAccessJsonDocumentStore({
	fileName: "cockpit-visibility.json",
	schema: z.strictObject({
		revision: z.number().int().nonnegative(),
		disabled: z.array(
			z.strictObject({ owner: persistentKanbanInstanceIdSchema, pairedAt: z.number(), grantId: z.string() }),
		),
	}),
	createDefault: () => ({ revision: 0, disabled: [] }),
});

type Pairing = { persistentKanbanInstanceId: string; addedAtEpochMs: number; grantId: string };
function hidden(settings: Awaited<ReturnType<typeof visibility.read>>, peer: Pairing) {
	return settings.disabled.some(
		(entry) =>
			entry.owner === peer.persistentKanbanInstanceId &&
			entry.pairedAt === peer.addedAtEpochMs &&
			entry.grantId === peer.grantId,
	);
}
export async function setCockpitDevice(
	service: CockpitService,
	{ owner, disabled }: z.output<typeof cockpitDeviceChangeSchema>,
) {
	const changed = await visibility.mutate(async (current) => {
		const peer = await findPairedPeerKanbanInstanceRecordWithAccessToken(owner);
		if (!peer) throw new TRPCError({ code: "NOT_FOUND", message: "设备已取消配对。" });
		if (hidden(current, peer) === disabled) return { document: null, result: false };
		const next = current.disabled.filter((p) => p.owner !== owner);
		if (disabled) next.push({ owner, pairedAt: peer.addedAtEpochMs, grantId: peer.grantId });
		return { document: { revision: current.revision + 1, disabled: next }, result: true };
	});
	if (!changed) return;
	for (const wait of conversationWaits.get(owner) ?? []) wait.abort();
	const group = subscriptions(service);
	for (const notify of group.settings) notify();
	for (const [key, entry] of group.peers) {
		if (entry.owner !== owner) continue;
		group.peers.delete(key);
		clearTimeout(entry.expiry);
		entry.controller.abort();
	}
}

export async function cockpitDevices() {
	const settings = await visibility.read();
	const peers = await listPairedPeerKanbanInstances();
	const local = peers.length ? await readPersistentKanbanInstanceIdentityIfAlreadyCreated() : null;
	const names = [local?.displayName, ...peers.map((p) => p.displayName)];
	return {
		revision: settings.revision,
		local: local?.displayName ?? "本机",
		peers: peers.map((p) => ({
			id: p.persistentKanbanInstanceId,
			disabled: hidden(settings, p),
			label:
				names.filter((n) => n === p.displayName).length > 1
					? `${p.persistentKanbanInstanceId.slice(0, 6)} · ${p.displayName}`
					: p.displayName,
		})),
	};
}

async function execute(
	service: CockpitService,
	request: z.output<typeof cockpitOperationSchema>,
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
	host: ConversationHost = {},
): Promise<unknown> {
	const origin = principal.accessorPersistentKanbanInstanceId;
	if (!origin || principal.permissionLevel !== "act_as_user" || !/^[a-f0-9]{64}$/.test(session))
		throw new TRPCError({ code: "FORBIDDEN" });
	const scoped = createHash("sha256")
		.update(JSON.stringify([principal.grantId, session]))
		.digest("hex");
	const checkGrant = async () => {
		const grant = await findIssuedPeerKanbanInstanceAccessGrantById(principal.grantId);
		if (
			!grant ||
			grant.revokedAtEpochMs !== null ||
			grant.permissionLevel !== "act_as_user" ||
			grant.boundAccessorPersistentKanbanInstanceId !== origin
		)
			throw new TRPCError({ code: "FORBIDDEN" });
	};
	if (isConversation(request)) await checkGrant();
	const result = isConversation(request)
		? await serveConversation(host, service, request, scoped, origin, signal)
		: await execute(service, request, scoped, origin, signal);
	// 长等待或取原件期间可能已撤权。
	await checkGrant();
	return responses[request.name].parse(result);
}

type Failure =
	| "disabled"
	| "busy"
	| "stale_reference"
	| "offline"
	| "denied"
	| "old"
	| "incompatible"
	| "invalid"
	| "conflict"
	| "bad_input"
	| "unknown";
type Result =
	| { status: "ok"; data: unknown; cockpitHost?: PeerKanbanInstanceIngressHandshakeResponse["cockpitHost"] }
	| { status: Failure; reason?: string };

// 各页面分别验证 nonce，不跨会话共用结果。给短请求留出连接，超额时由页面退避。
const conversationWaits = new Map<string, Set<AbortController>>();

export async function forwardCockpit(
	input: z.output<typeof cockpitForward>,
	session: string,
	signal?: AbortSignal,
): Promise<Result> {
	if (input.request.name !== "conversationWait") return forward(input, session, signal);
	const { owner } = input;
	const waits = conversationWaits.get(owner) ?? new Set<AbortController>();
	if (waits.size >= 4) return { status: "busy" };
	const controller = new AbortController();
	waits.add(controller);
	conversationWaits.set(owner, waits);
	try {
		return await forward(input, session, signal ? AbortSignal.any([signal, controller.signal]) : controller.signal);
	} finally {
		waits.delete(controller);
		if (!waits.size) conversationWaits.delete(owner);
	}
}

async function forward(
	{ owner, request }: z.output<typeof cockpitForward>,
	session: string,
	signal?: AbortSignal,
): Promise<Result> {
	const generation = getPeerKanbanInstanceConfigurationGeneration(owner);
	const current = () => generation === getPeerKanbanInstanceConfigurationGeneration(owner);
	let submitted = false;
	const conversation = isConversation(request);
	try {
		// 只允许用原请求号查结果。停用后连能力探测都不发。
		const peer = await findPairedPeerKanbanInstanceRecordWithAccessToken(owner);
		if (!peer) return { status: "denied" };
		const disabled = async () => request.name !== "getHandlingResult" && hidden(await visibility.read(), peer);
		if (await disabled()) return { status: "disabled" };
		const endpoint = {
			...buildOutboundEndpointFromPairedPeerRecord(peer),
			shouldObserveAccessTokenRejection: current,
		};
		const handshake = await performPeerKanbanInstanceIngressHandshakeAsAccessor(endpoint, {
			requestTimeoutMs: 4500,
			cockpitBrowserSession: conversation || request.name === "listItems" ? session : undefined,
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
		if (!handshake.supportsCockpit || (conversation && !supportsConversation(handshake))) return { status: "old" };
		if (await disabled()) return { status: "disabled" };
		if (!current()) return { status: "denied" };
		const client = createPeerKanbanInstanceIngressTrpcClient(endpoint, {
			requestTimeoutMs:
				request.name === "conversationStart"
					? 90000
					: ["waitForChange", "handleItem", "conversationWait", "conversationStop"].includes(request.name)
						? 35000
						: 15000,
			cockpitBrowserSession: session,
		});
		submitted = request.name === "handleItem" || (conversation && isWrite(request));
		const value = await client.cockpit.serve.mutate(request, { signal });
		if (!current()) return { status: submitted ? "unknown" : "denied" };
		if ((!submitted || conversation) && (await disabled())) return { status: submitted ? "unknown" : "disabled" };
		const data = responses[request.name].parse(value);
		if (request.name === "handleItem" || request.name === "getHandlingResult") {
			const receipt = cockpitReceiptSchema.nullable().parse(data);
			if (receipt && (receipt.itemId !== request.input.itemId || receipt.requestId !== request.input.requestId))
				return { status: submitted ? "unknown" : "invalid" };
		}
		return {
			status: "ok",
			data,
			...(request.name === "listItems" && handshake.cockpitHost ? { cockpitHost: handshake.cockpitHost } : {}),
		};
	} catch (error) {
		const code = error instanceof TRPCClientError ? error.data?.code : undefined;
		if (submitted && !current()) return { status: "unknown" };
		if (
			code === "CONFLICT" &&
			request.name === "conversationSend" &&
			error instanceof TRPCClientError &&
			error.message.startsWith("引用已失效")
		)
			return { status: "stale_reference" };
		if (
			request.name === "conversationSend" &&
			error instanceof TRPCClientError &&
			(code === "BAD_REQUEST" || code === "CONFLICT") &&
			[
				"服务暂停写入，请核对存储",
				"这条消息不适合发往体验会话",
				"同一输入编号的内容不同",
				"指定讨论已关闭，请回主聊核对",
				"上一轮仍在进行，请稍后再发",
				"识别原文未通过内容检查，请清空语音草稿后手动输入。",
			].includes(error.message)
		)
			return { status: code === "CONFLICT" ? "conflict" : "bad_input", reason: error.message };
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

type PendingWait = {
	owner: string;
	controller: AbortController;
	result: Promise<Result>;
	subscribers: number;
	expiry?: NodeJS.Timeout;
};
type Waiters = { peers: Map<string, PendingWait>; settings: Set<() => void> };
const waiting = new WeakMap<CockpitService, Waiters>();
function subscriptions(service: CockpitService): Waiters {
	let group = waiting.get(service);
	if (!group) {
		group = { peers: new Map(), settings: new Set() };
		waiting.set(service, group);
	}
	return group;
}

// 一个来源更新后浏览器会带其余来源的原世代续等。短暂保留仍在途的等待，
// 只允许同一会话、同一次配对配置、同一世代复用。完成即删，不缓存结果和权限。
function subscribePeer(group: Waiters, session: string, owner: string, generation: string) {
	const key = JSON.stringify([session, owner, getPeerKanbanInstanceConfigurationGeneration(owner), generation]);
	let entry = group.peers.get(key);
	if (!entry) {
		const controller = new AbortController();
		const result = forwardCockpit(
			{ owner, request: { name: "waitForChange", input: { generation } } },
			session,
			controller.signal,
		).finally(() => {
			if (group.peers.get(key)?.controller === controller) group.peers.delete(key);
		});
		entry = { owner, controller, result, subscribers: 0 };
		group.peers.set(key, entry);
	}
	const current = entry;
	clearTimeout(current.expiry);
	current.subscribers++;
	return {
		result: current.result,
		release: () => {
			if (--current.subscribers === 0 && group.peers.get(key) === current) {
				current.expiry = setTimeout(() => {
					if (group.peers.get(key) === current) group.peers.delete(key);
					current.controller.abort();
				}, 1500).unref();
			}
		},
	};
}

type SourceEvent =
	| { kind: "source"; owner: string; generation: string }
	| { kind: "error"; owner: string; reason: Failure };
async function directoryEvent() {
	return { kind: "devices" as const, directory: await cockpitDevices() };
}

// 每个浏览器页面只占一个等待连接。设备选择只唤醒本机订阅者，和其他实例看到的来源事实分开。
export async function waitForCockpitSources(
	service: CockpitService,
	{ sources, revision }: z.output<typeof cockpitSourcesWaitSchema>,
	session: string,
	signal?: AbortSignal,
): Promise<SourceEvent | Awaited<ReturnType<typeof directoryEvent>>> {
	const group = subscriptions(service);
	const local = new AbortController();
	const cleanup: Array<() => void> = [];
	let wake!: () => void;
	const settings = new Promise<null>((resolve) => {
		wake = () => resolve(null);
	});
	group.settings.add(wake);
	signal?.addEventListener("abort", wake, { once: true });
	try {
		if (revision !== (await visibility.read()).revision) return directoryEvent();
		if (signal?.aborted) throw new TRPCError({ code: "CLIENT_CLOSED_REQUEST" });
		const requests = sources.map(async ({ owner, generation }): Promise<SourceEvent> => {
			try {
				if (!owner)
					return { kind: "source", owner, generation: await service.waitForChange(generation, local.signal) };
				const pending = subscribePeer(group, session, owner, generation);
				cleanup.push(pending.release);
				const result = await pending.result;
				if (result.status !== "ok") return { kind: "error", owner, reason: result.status };
				return { kind: "source", owner, generation: responses.waitForChange.parse(result.data) };
			} catch {
				return { kind: "error", owner, reason: "offline" };
			}
		});
		const event = await Promise.race([...requests, settings]);
		if (signal?.aborted) throw new TRPCError({ code: "CLIENT_CLOSED_REQUEST" });
		return event && revision === (await visibility.read()).revision ? event : directoryEvent();
	} finally {
		group.settings.delete(wake);
		signal?.removeEventListener("abort", wake);
		local.abort();
		for (const release of cleanup) release();
	}
}
