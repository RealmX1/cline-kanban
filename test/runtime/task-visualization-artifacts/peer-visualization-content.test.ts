import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import {
	PeerVisualizationContent,
	VISUALIZATION_PROXY_PREFIX,
} from "../../../src/task-visualization-artifacts/peer-visualization-content";
import type { TaskVisualizationArtifactService } from "../../../src/task-visualization-artifacts/task-visualization-artifact-service";
import { handleTaskVisualizationContentHttpRequest } from "../../../src/task-visualization-artifacts/task-visualization-content-http-handler";

const transport = vi.hoisted(() => ({ lookup: vi.fn(), fetch: vi.fn() }));
vi.mock("../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store", () => ({
	findPairedPeerKanbanInstanceRecordWithAccessToken: transport.lookup,
	buildOutboundEndpointFromPairedPeerRecord: (record: unknown) => record,
}));
vi.mock("../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-tls-transport", () => ({
	createPeerKanbanInstanceIngressFetch: () => transport.fetch,
}));
vi.mock("../../../src/server/middleware", () => ({
	evaluateHost: ({ hostHeader }: { hostHeader: string }) => ({
		kind: hostHeader === "board.example.test" ? "allow" : "reject",
	}),
	getAllowedHostHeaders: () => new Set(),
}));
vi.mock("../../../src/core/runtime-endpoint", () => ({
	getKanbanAdditionalTrustedBrowserOrigins: () => [
		{ browserOrigin: "https://board.example.test", hostHeaderValue: "board.example.test" },
	],
	isKanbanRuntimeHttps: () => false,
}));
afterEach(() => {
	vi.resetAllMocks();
	vi.useRealTimers();
});
const peer = {
	persistentKanbanInstanceId: "aaaaaaaaaaaa",
	grantId: "one",
	addedAtEpochMs: 1,
	accessToken: randomUUID(),
	displayName: "remote",
	ingressBaseUrl: "https://peer.example.test",
};
const workspaceId = `${peer.persistentKanbanInstanceId}~demo`;
const artifact = {
	workspaceId,
	taskId: "task",
	visualizationArtifactId: "a".repeat(64),
	revisionId: "b".repeat(64),
	entryHtmlRelativePath: "sub/index.html",
	versionNumber: 1,
	title: "旧版本",
	publishedAtMs: 10,
	sourceConversationSessionId: null,
};
function prepare() {
	const proxy = new PeerVisualizationContent();
	transport.lookup.mockResolvedValue(peer);
	const prepared = proxy.prepare(peer, workspaceId, artifact, {
		artifact,
		taskAttribution: { workspaceId, taskId: "task", taskTitle: "测试" },
		peerContentAccess: "payload.signature",
		contentRelativeUrl: "",
		contentLoadConfirmationId: randomUUID(),
		contentAccessExpiresAtMs: Date.now() + 60000,
		viewerRelativeUrl: "https://untrusted.invalid",
	});
	const id = prepared.contentRelativeUrl.slice(VISUALIZATION_PROXY_PREFIX.length).split("/")[0];
	return { proxy, prepared, id };
}
it("移除配对中止所有在途内容请求，拒绝旧句柄", async () => {
	const { proxy, id } = prepare();
	let notifyStarted = () => {};
	const started = new Promise<void>((resolve) => {
		notifyStarted = resolve;
	});
	transport.fetch.mockImplementation(
		(_url: string, init: RequestInit) =>
			new Promise((_resolve, reject) => {
				init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				notifyStarted();
			}),
	);
	const read = proxy.read(id, "sub/index.html", false, new AbortController().signal);
	await started;
	proxy.forget(peer.persistentKanbanInstanceId, peer);
	expect(proxy.lookup(id)).toBeDefined();
	proxy.forget(peer.persistentKanbanInstanceId, { ...peer, grantId: "new" });
	await expect(read).rejects.toThrow("aborted");
	await expect(proxy.read(id, "sub/index.html", false, new AbortController().signal)).rejects.toMatchObject({
		status: 410,
	});
});
it("重配对、过期与越界路径均在出站前拒绝", async () => {
	vi.useFakeTimers();
	const { proxy, id } = prepare();
	const signal = new AbortController().signal;
	await expect(proxy.read(id, "../secret", false, signal)).rejects.toThrow();
	transport.lookup.mockResolvedValueOnce({ ...peer, addedAtEpochMs: 2, grantId: "two" });
	await expect(proxy.read(id, "sub/index.html", false, signal)).rejects.toMatchObject({ status: 403 });
	const next = prepare();
	vi.advanceTimersByTime(60001);
	await expect(next.proxy.read(next.id, "sub/index.html", false, signal)).rejects.toMatchObject({ status: 410 });
	expect(transport.fetch).not.toHaveBeenCalled();
});
it("反向代理只允许受信 HTTPS 入口的当前目录，浏览器不接收对端凭据或地址", async () => {
	const { proxy, prepared, id } = prepare();
	transport.fetch.mockResolvedValue(
		new Response("<!doctype html><h1>hello</h1>", { headers: { "X-Kanban-Visualization-Resource": "entry" } }),
	);
	const server = createServer((req, res) => {
		req.headers.host = "board.example.test";
		void handleTaskVisualizationContentHttpRequest(req, res, {} as TaskVisualizationArtifactService, proxy);
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	try {
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("缺少隔离端口");
		const response = await fetch(`http://127.0.0.1:${address.port}${prepared.contentRelativeUrl}`);
		const policy = response.headers.get("content-security-policy");
		expect(policy).toContain(`https://board.example.test${VISUALIZATION_PROXY_PREFIX}${id}/`);
		expect(policy).not.toContain("http: https:");
		const html = await response.text();
		expect(html).toContain(prepared.contentLoadConfirmationId);
		const browserContent = JSON.stringify({ prepared, html, policy });
		expect(browserContent).not.toContain(peer.accessToken);
		expect(browserContent).not.toMatch(/payload\.signature|untrusted\.invalid|peer\.example/u);
	} finally {
		server.closeAllConnections();
		await new Promise<void>((done) => server.close(() => done()));
	}
});
