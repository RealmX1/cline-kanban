import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { supportsConversation } from "../../../src/cockpit/conversation-capability";
import { cockpitForward, forwardCockpit, isCockpitRead } from "../../../src/cockpit/peer";
import {
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
	peerKanbanInstanceIngressHandshakeResponseSchema,
} from "../../../src/core/peer-kanban-instance-access-contract";
import { upsertPairedPeerKanbanInstance } from "../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store";
import * as administration from "../../../src/peer-kanban-instance-access/peer-kanban-instance-access-local-administration";
import * as outbound from "../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";
import { createTempDir } from "../../utilities/temp-dir";

const owner = "aaaaaaaaaaaa";
const session = "f".repeat(64);
const snapshot = { owner, request: { name: "conversationSnapshot", input: {} } } as const;
function handshake(supports: unknown, configured = true) {
	return peerKanbanInstanceIngressHandshakeResponseSchema.parse({
		owningPersistentKanbanInstanceId: owner,
		owningDisplayName: "画室",
		owningPeerProtocolVersion: PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
		owningKanbanRuntimeCodeVersion: "test",
		grantId: owner,
		grantedPermissionLevel: "act_as_user",
		acceptsNewTasksFromPeerInstances: false,
		supportsCockpit: true,
		cockpitHost: { configured, supportsConversation: supports, browserOrigin: "https://example.org" },
	});
}
beforeEach(async () => {
	const home = createTempDir("conversation-capability-").path;
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	await upsertPairedPeerKanbanInstance({
		persistentKanbanInstanceId: owner,
		displayName: "画室",
		grantId: owner,
		ingressBaseUrl: "http://127.0.0.1:1",
		accessToken: randomUUID(),
		addedAtEpochMs: 1,
	});
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

it("只认当次本人握手的显式能力，旧端保留链接，绝不试发", async () => {
	const probe = vi.spyOn(administration, "performPeerKanbanInstanceIngressHandshakeAsAccessor");
	const client = vi.spyOn(outbound, "createPeerKanbanInstanceIngressTrpcClient").mockImplementation(() => {
		throw Error("不应连接");
	});
	expect(supportsConversation(handshake(true))).toBe(true);
	for (const response of [handshake(undefined), handshake(false), handshake("true"), handshake(true, false)]) {
		expect(response.cockpitHost?.browserOrigin).toBe("https://example.org");
		probe.mockResolvedValue(response);
		expect(await forwardCockpit(snapshot, session)).toEqual({ status: "old" });
		expect(
			await forwardCockpit(
				{
					owner,
					request: {
						name: "conversationSend",
						input: { inputId: randomUUID(), text: "测试", inputEvidence: "typed" },
					},
				},
				session,
			),
		).toEqual({ status: "old" });
	}
	probe.mockResolvedValue({ ...handshake(true), grantedPermissionLevel: "operate" });
	expect(await forwardCockpit(snapshot, session)).toEqual({ status: "denied" });
	expect(probe).toHaveBeenCalledTimes(9);
	expect(probe).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ cockpitBrowserSession: session }));
	expect(client).not.toHaveBeenCalled();
});
it("等待超额立即退避，取消后释放名额", async () => {
	const probe = vi.spyOn(administration, "performPeerKanbanInstanceIngressHandshakeAsAccessor").mockImplementation(
		(_endpoint, options) =>
			new Promise((_, reject) => {
				const signal = options?.signal;
				if (!signal || signal.aborted) reject(Error("缺少在途信号"));
				else signal.addEventListener("abort", () => reject(Error("中止")), { once: true });
			}),
	);
	const wait = { owner, request: { name: "conversationWait", input: { after: "a" } } } as const;
	const cancel = new AbortController();
	const open = Array.from({ length: 4 }, () => forwardCockpit(wait, session, cancel.signal));
	await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(4));
	expect(await forwardCockpit(wait, session)).toEqual({ status: "busy" });
	cancel.abort();
	expect((await Promise.all(open)).map((r) => r.status)).toEqual(Array(4).fill("offline"));
	probe.mockResolvedValue(handshake(false));
	expect(await forwardCockpit(wait, session)).toEqual({ status: "old" });
});
it("只有状态与等待可免写审计，不允许自报来源、控制试用或转交程序消息", () => {
	expect(isCockpitRead(snapshot.request)).toBe(true);
	for (const [name, input] of [
		["conversationSend", { inputId: randomUUID(), text: "内容" }],
		["conversationStop", { inputId: randomUUID() }],
		["conversationStart", { revision: randomUUID() }],
	] as const) {
		expect(cockpitForward.safeParse({ owner, request: { name, input } }).success).toBe(true);
		expect(isCockpitRead({ name, input })).toBe(false);
		for (const patch of [
			{ program: true },
			{ openedFromInstanceId: owner },
			{ actor: "verified_browser" },
			{ action: "sign" },
		])
			expect(cockpitForward.safeParse({ owner, request: { name, input: { ...input, ...patch } } }).success).toBe(
				false,
			);
	}
});
