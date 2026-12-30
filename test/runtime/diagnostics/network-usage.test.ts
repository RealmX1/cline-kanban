import { once } from "node:events";
import { createServer, get } from "node:http";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { readDiagnosticEventJournalRecords } from "../../../src/diagnostics/diagnostic-event-journal-record-reader";
import { createNetworkParser, nettopProcessFilters } from "../../../src/diagnostics/network-process-sampler";
import {
	createNetworkMeter,
	httpFeature,
	markNetworkUpgrade,
	observeNetworkServer,
	recordNetworkMessage,
	startNetworkMeter,
	stateMessageFeature,
} from "../../../src/diagnostics/network-usage";
import { networkReport, renderNetworkReport } from "../../../src/diagnostics/network-usage-report";
import { waitForPendingDiagnosticEventJournalWrites } from "../../../src/diagnostics/rotating-jsonl-diagnostic-event-journal";
import { withCompressedHttpResponses } from "../../../src/server/http-response-compression";
import { createTempDir } from "../../utilities/temp-dir";

describe("网络采样", () => {
	it("遵守 macOS nettop 的 20 个进程过滤器上限", () => {
		const filters = nettopProcessFilters();
		expect(filters.length).toBeLessThanOrEqual(20);
		expect(filters).toEqual(
			expect.arrayContaining([String(process.pid), "git-remote-https", "ssh", "codex", "claude"]),
		);
	});
	let temp: ReturnType<typeof createTempDir>;
	beforeEach(() => {
		temp = createTempDir("network-metrics-");
		vi.stubEnv("KANBAN_DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR", temp.path);
	});
	afterEach(async () => {
		await waitForPendingDiagnosticEventJournalWrites();
		vi.unstubAllEnvs();
		temp.cleanup();
	});
	it("识别新版全量和增量、系统消息、上传下载及配额归并", () => {
		for (const type of [
			"state_snapshot_v2",
			"state_version_v2",
			"state_delta_v2",
			"system_load_and_runtime_status_updated",
		])
			expect(stateMessageFeature(JSON.stringify({ type }))).toBe("state." + type);
		for (const path of ["task-file-download", "file-exchange/upload", "peer-file-exchange/entry-file"])
			expect(httpFeature("/api/" + path, {})).toBe("file");
		expect(httpFeature("/api/trpc/claudeAccountUsageMonitor.read", { "claudeAccountUsageMonitor.read": true })).toBe(
			"http",
		);
	});
	it("短尾窗不放大峰值，休眠空档不计时，空闲重叠按并集计算", () => {
		const m = createNetworkMeter(0);
		m.add({ layer: "transport", feature: "git", route: "external", sent: 60 });
		const a = {
			...m.take(3600000, 12, 0, true),
			schemaVersion: 1,
			journalWriterProcessId: 1,
			journalWriterProcessStartedAtIso: "a",
			uiConnected: false,
		};
		const r = networkReport(
			[a, { ...a, journalWriterProcessId: 2 }, { ...a, start: a.end, end: a.end + 1, samples: 1 }],
			3600001,
			3600001,
			"source",
			false,
		);
		expect(r.current.peak).toBe(1);
		expect(r.current.transportMs).toBe(60001);
		expect(r.current.received + r.current.sent).toBe(180);
		expect(r.current.idleBytesPerSecond).toBeCloseTo(3);
		expect(r.current.bytesPerSecond).toBeCloseTo(3);
		const earlier = { ...a, journalWriterProcessId: 4, start: 60000, end: 120000 };
		expect(networkReport([a, earlier], 3600000, 3600000, "feature", false).current.transportMs).toBe(120000);
	});
	it("升级的终端连接按层结算，关闭时不会重复记字节", async () => {
		const start = Date.now(),
			meter = startNetworkMeter(() => ({ samples: 0, samplingMs: 0 }));
		const server = createServer();
		observeNetworkServer(server, false, false, {});
		const ws = new WebSocketServer({ server, perMessageDeflate: false });
		ws.on("connection", (socket, req) => {
			markNetworkUpgrade(req.socket, "terminal", "ui");
			socket.send(Buffer.alloc(4096));
			socket.close();
		});
		try {
			server.listen(0, "127.0.0.1");
			await once(server, "listening");
			const address = server.address();
			if (!address || typeof address === "string") throw Error("listen failed");
			const client = new WebSocket("ws://127.0.0.1:" + address.port + "/api/terminal/io");
			await once(client, "close");
		} finally {
			ws.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			meter.stop();
		}
		await waitForPendingDiagnosticEventJournalWrites();
		const rows = networkReport(
			readDiagnosticEventJournalRecords("network-usage-window", start),
			Date.now() + 1,
			60000,
			"feature",
			false,
		).current.groups;
		const terminal = rows.find((r) => r.key === "terminal");
		expect(terminal?.count).toBe(1);
		expect(terminal?.sent).toBeGreaterThan(4096);
		expect(terminal?.sent).toBeLessThan(5000);
	});
	it("跳过启动存量、其他进程和回环的重复端，识别反代、VPN、隧道、任务、Git 和 PID 重用", () => {
		const owners = new Map([[6, { source: "agent", task: "w/a", identity: "first" }]]);
		const meter = createNetworkMeter(0);
		let ticks = 0;
		const parse = createNetworkParser(
			42,
			() => owners,
			() => ({ ui: 3484, ingress: 3612, peers: new Map([["127.0.0.1:13613", "peer-a"]]), proxies: new Set([7897]) }),
			meter.add,
			() => ticks++,
		);
		const proc = (time: string, name: string) => parse(time + "," + name + ",,,500,600,");
		const flow = (port: number, remote: number, iface = "lo0") =>
			parse("00:00:01,tcp4 127.0.0.1:" + port + "<->127.0.0.1:" + remote + "," + iface + ",Established,12,34,");
		proc("23:59:58", "prior.333");
		flow(2345, 13613);
		proc("00:00:03", "node.42");
		flow(2345, 13613);
		flow(3612, 55555);
		flow(3484, 4567);
		flow(2345, 3484);
		parse("00:00:03,tcp4 100.1.1.1:1234<->100.2.2.2:3611,utun1,Established,200,1,");
		proc("00:00:03", "other.444");
		flow(4521, 7897);
		proc("00:00:03", "codex.6");
		flow(4444, 3484);
		flow(4444, 7897);
		proc("00:00:08", "git-remote-https.6");
		flow(4444, 7897);
		owners.set(6, { source: "agent", task: "w/b", identity: "new" });
		proc("00:00:13", "codex.6");
		flow(4444, 7897);
		const report = meter.take(15000, ticks, 1, true);
		expect(report.sampler).toBe("active");
		expect(report.rows.map((r) => [r.source, r.route, r.feature, r.sent])).toEqual([
			["runtime", "tunnel", "peer-out", 34],
			["runtime", "tunnel", "peer-in", 34],
			["runtime", "loopback", "ui", 34],
			["runtime", "vpn", "other", 1],
			["agent", "proxy", "proxy", 34],
			["git", "proxy", "proxy", 34],
		]);
		expect(report.rows[0].peer).toBe("peer-a");
		expect(JSON.stringify(report)).not.toContain("127.0.");
	});
	it("只汇总外联、按覆盖时间计算增幅，重叠、坏记录与缺样不冒充流量", () => {
		const meter = createNetworkMeter(0);
		const record = (end: number, bytes: number, samples = 12) => {
			meter.add({ layer: "transport", route: "vpn", feature: "peer-out", received: bytes });
			meter.add({ layer: "transport", route: "loopback", feature: "ui", sent: 1000 });
			meter.add({ layer: "application", feature: "state.snapshot", sent: 5000 });
			return {
				schemaVersion: 1,
				journalWriterProcessId: 7,
				journalWriterProcessStartedAtIso: "first",
				...meter.take(end, samples, 2, true),
			};
		};
		const first = record(60000, 60),
			second = record(120000, 180),
			last = record(180000, 0, 0);
		const report = networkReport(
			[first, second, second, {}, { ...second, journalWriterProcessId: 8 }],
			120000,
			60000,
			"feature",
			true,
		);
		expect(report.skipped).toBe(2);
		expect(report.current.bytesPerSecond).toBe(6);
		expect(report.current.loopback).toBe(2000);
		expect(report.previous?.bytesPerSecond).toBe(1);
		expect(report.growth).toContainEqual({ layer: "transport", key: "peer-out", changeBytesPerSecond: 5 });
		expect(networkReport([second], 120000, 30000, "feature", false).current.received).toBe(90);
		const missing = networkReport([last], 180000, 60000, "feature", false);
		expect(missing.current.bytesPerSecond).toBeNull();
		expect(renderNetworkReport(missing)).toContain("无数据");
	});
	it("不回显用户传入的路径、查询串、未知方法或配额分类，限制窗口基数", () => {
		const procs = { "subscriptionQuota.get": 1, "workspace.get": 1 };
		expect(httpFeature("/api/trpc/workspace.get?input=secret", procs)).toBe("trpc.workspace.get");
		for (const path of ["secret", "subscriptionQuota.get", "workspace.get,subscriptionQuota.get"])
			expect(httpFeature("/api/trpc/" + path, procs)).toBe("http");
		const meter = createNetworkMeter(0);
		for (let i = 0; i < 300; i++) meter.add({ feature: String(i), layer: "transport" });
		const result = meter.take(60000, 0, 0, false);
		expect(result).toMatchObject({ dropped: 44, sampler: "unsupported" });
		expect(result.rows.reduce((n, row) => n + row.count, 0)).toBe(300);
		expect(meter.take(120000, 1, 0, true)).toMatchObject({ dropped: 0, sampler: "partial", rows: [] });
	});
	it("真实 HTTP gzip 传输前后正文配对，独立统计 socket 与消息，关闭时落盘", async () => {
		const start = Date.now(),
			meter = startNetworkMeter(() => ({ samples: 0, samplingMs: 0 }));
		const body = "测试".repeat(2048);
		const server = createServer(
			withCompressedHttpResponses((_req, res) => {
				res.setHeader("Content-Type", "text/plain");
				res.end(body);
			}),
		);
		observeNetworkServer(server, false, false, { "test.read": true });
		try {
			server.listen(0, "127.0.0.1");
			await once(server, "listening");
			const address = server.address();
			if (!address || typeof address === "string") throw Error("listen failed");
			const encoded = await new Promise<Buffer>((resolve, reject) => {
				get(
					{
						hostname: "127.0.0.1",
						port: address.port,
						path: "/api/trpc/test.read?input=hidden",
						headers: { "Accept-Encoding": "gzip" },
						agent: false,
					},
					(res) => {
						const chunks: Buffer[] = [];
						res.on("data", (buffer) => chunks.push(buffer));
						res.on("end", () => resolve(Buffer.concat(chunks)));
						res.on("error", reject);
					},
				).on("error", reject);
			});
			expect(gunzipSync(encoded).toString()).toBe(body);
			recordNetworkMessage("terminal.io", Buffer.from("汉字"));
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
			meter.stop();
		}
		await waitForPendingDiagnosticEventJournalWrites();
		const records = readDiagnosticEventJournalRecords("network-usage-window", start);
		const { current } = networkReport(records, Date.now() + 1, 60000, "feature", false);
		const http = current.groups.find((g) => g.key === "trpc.test.read");
		expect(http?.originalBytes).toBe(Buffer.byteLength(body));
		expect(http?.compressedBytes).toBe(http?.sent);
		expect(http?.compressionSavings).toBeGreaterThan(0.5);
		expect(current.groups.find((g) => g.layer === "socket")?.sent).toBeGreaterThan(http?.sent ?? 0);
		expect(current.groups.find((g) => g.key === "terminal.io")?.sent).toBe(6);
		expect(JSON.stringify(records)).not.toContain("hidden");
	});
});
