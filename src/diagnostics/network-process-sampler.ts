import { ChildProcess, execFile, spawn } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { basename } from "node:path";
import { createInterface } from "node:readline";
import { RUNTIME_AGENT_CATALOG } from "../core/agent-catalog";
import { startNetworkMeter, type Traffic } from "./network-usage";
import type { PosixProcessResourceTableRow } from "./posix-process-table-with-resource-columns-reader";
import type { TaskAttributedProcessObservation } from "./task-attributed-process-tree-sample-attribution";

// macOS nettop 最多接受 20 个 -p，超限会直接退出（EX_USAGE）。优先保留运行时、Git 和托管 Agent。
export function nettopProcessFilters() {
	return Array.from(
		new Set([
			String(process.pid),
			"node",
			"git",
			"git-remote-https",
			"git-remote-http",
			"ssh",
			"gh",
			...RUNTIME_AGENT_CATALOG.map((a) => a.binary),
			"curl",
			"bun",
			"python3",
		]),
	).slice(0, 20);
}
type Scope = {
	ui: number;
	ingress: number | undefined;
	peers: Map<string, string>;
	proxies: Set<number>;
};
type Owner = { task: string; source: string; identity: string };
export function networkOwners(
	rows: PosixProcessResourceTableRow[],
	observations: TaskAttributedProcessObservation[],
	gitPids: ReadonlySet<number>,
) {
	const owners = new Map<number, Owner>();
	const byId = new Map(rows.map((row) => [row.processId, row]));
	for (const row of rows) {
		let parent = row.parentProcessId;
		for (let depth = 0; depth < 32 && parent > 1; depth++) {
			if (parent === process.pid) {
				owners.set(row.processId, { task: "", source: "child", identity: row.processStartTimeText });
				break;
			}
			parent = byId.get(parent)?.parentProcessId ?? 0;
		}
	}
	for (const { processTableRow: row, attribution: a } of observations) {
		owners.set(row.processId, {
			identity: row.processStartTimeText,
			source: a.processClassification.startsWith("user_shell_")
				? "shell"
				: a.processClassification === "kanban_runtime_spawned_task_process"
					? "child"
					: "agent",
			task: a.attributedTaskCardId ? [a.workspaceId, a.attributedTaskCardId].join("/") : "",
		});
	}
	for (const [id, owner] of owners) {
		let pid = id;
		for (let i = 0; i < 32 && pid > 1; i++) {
			if (gitPids.has(pid)) {
				owner.source = "git";
				break;
			}
			pid = byId.get(pid)?.parentProcessId ?? 0;
		}
	}
	return owners;
}
function endpoint(s: string) {
	const match = /^(.+)[:.](\d+)$/.exec(s);
	if (!match) return null;
	const host = match[1].replace(/^\[|\]$/g, "").replace(/%.*$/, "");
	return { port: Number(match[2]), host };
}
// nettop -d 第一轮为存量，之后才是区间增量。只在内存匹配端点，不落 IP 或原始行。
export function createNetworkParser(
	runtimePid: number,
	owners: () => Map<number, Owner>,
	scope: () => Scope,
	add: (event: Traffic) => void,
	tick: () => void,
) {
	let ready = false,
		owner: Owner | undefined;
	const previous = new Map<number, string>();
	let lastTime = Number.NaN;
	return (line: string) => {
		const [time, name, iface, , inText, outText] = line.split(",");
		if (!name) return;
		if (!name.includes("<->")) {
			owner = undefined;
			const match = /^(.*)\.(\d+)$/.exec(name);
			if (!match) return;
			const pid = Number(match[2]);
			const seconds = time.split(":").reduce((v, x) => v * 60 + Number(x), 0);
			if (!Number.isFinite(seconds)) return;
			if (!Number.isFinite(lastTime)) lastTime = seconds;
			if (Math.abs(seconds - lastTime) > 2) {
				ready = true;
				lastTime = seconds;
				tick();
			}
			if (pid === runtimePid) {
				owner = { source: "runtime", task: "", identity: "" };
				return;
			}
			const candidate = owners().get(pid);
			if (!candidate) return;
			const old = previous.get(pid);
			if (previous.size > 8192) previous.clear();
			previous.set(pid, candidate.identity);
			if (old !== undefined && candidate.identity !== old) return;
			owner = /^git(?:$|-)/.test(match[1]) ? { ...candidate, source: "git" } : candidate;
			return;
		}
		if (!owner || !ready) return;
		const received = Number(inText),
			sent = Number(outText);
		if (!(received + sent > 0)) return;
		const [left, right] = name.replace(/^\S+\s+/, "").split("<->");
		const local = endpoint(left),
			remote = endpoint(right);
		const { ui, ingress, peers, proxies } = scope();
		const loop = iface === "lo0" || remote?.host === "::1" || remote?.host.startsWith("127.");
		const runtime = owner.source === "runtime";
		const incoming = runtime && local && local.port === ingress;
		const browser = runtime && local && local.port === ui;
		// 同机任务或运行时自身调用本服务，只算监听端。
		if (loop && !browser && !incoming && (remote?.port === ui || (remote?.port === ingress && ingress !== undefined)))
			return;
		const peer = runtime && remote && !incoming && !browser ? peers.get(remote.host + ":" + remote.port) : undefined;
		const proxy = loop && remote && proxies.has(remote.port) && !incoming && !browser;
		const route = loop
			? peer || incoming
				? "tunnel"
				: proxy
					? "proxy"
					: "loopback"
			: iface?.startsWith("utun")
				? "vpn"
				: iface
					? "external"
					: "unknown";
		const feature = incoming
			? "peer-in"
			: browser
				? "ui"
				: peer
					? "peer-out"
					: proxy
						? "proxy"
						: runtime
							? "other"
							: owner.source;
		add({
			layer: "transport",
			source: owner.source,
			task: owner.task,
			peer: peer ?? (incoming ? "incoming" : ""),
			route,
			feature,
			received,
			sent,
			count: 0,
		});
	};
}

export function createNetworkProcessSampler(options: {
	ui: () => number;
	ingress: () => number | undefined;
	peers: () => Promise<
		{ persistentKanbanInstanceId: string; ingressBaseUrl: string; ingressEndpoints?: { baseUrl: string }[] }[]
	>;
}) {
	let owners = new Map<number, Owner>(),
		freshUntil = 0;
	let peers = new Map<string, string>(),
		proxies = new Set<number>();
	let samples = 0,
		samplingMs = 0,
		lastTick = 0;
	let child: ChildProcess | undefined;
	let timer: NodeJS.Timeout | undefined;
	let meter: ReturnType<typeof startNetworkMeter> | undefined;
	const gitRoots = new Set<number>();
	const children = channel("child_process");
	const onChild = (event: unknown) => {
		const child = (event as { process?: unknown })?.process;
		if (child instanceof ChildProcess)
			child.once("spawn", () => {
				const pid = child.pid;
				if (!pid || typeof child.spawnfile !== "string" || basename(child.spawnfile) !== "git") return;
				gitRoots.add(pid);
				child.once("exit", () => gitRoots.delete(pid));
			});
	};
	const refresh = () => {
		if (process.platform !== "darwin" || process.env.VITEST) return;
		void options
			.peers()
			.then((list) => {
				const next = new Map<string, string>();
				for (const p of list)
					for (const entry of p.ingressEndpoints ?? [{ baseUrl: p.ingressBaseUrl }]) {
						const url = new URL(entry.baseUrl);
						for (const host of url.hostname === "localhost"
							? ["127.0.0.1", "::1"]
							: [url.hostname.replace(/^\[|\]$/g, "")]) {
							const key = host + ":" + (url.port || (url.protocol === "https:" ? "443" : "80"));
							const old = next.get(key);
							next.set(
								key,
								old !== undefined && old !== p.persistentKanbanInstanceId
									? "shared"
									: p.persistentKanbanInstanceId,
							);
						}
					}
				peers = next;
			})
			.catch(() => {
				/* 瞬时失败沿用上次成功的映射。 */
			});
		execFile("/usr/sbin/scutil", ["--proxy"], { timeout: 3000, maxBuffer: 65536 }, (error, text) => {
			if (error) return;
			proxies = new Set<number>();
			for (const key of ["HTTP", "HTTPS", "SOCKS"]) {
				const value = (s: string) => new RegExp("^\\s*" + key + s + "\\s*:\\s*(\\S+)", "m").exec(text)?.[1];
				if (value("Enable") === "1" && /^(localhost|127\.0\.0\.1|::1)$/.test(value("Proxy") ?? ""))
					proxies.add(Number(value("Port")));
			}
		});
		if (child) {
			if (Date.now() - lastTick > 90000) child.kill("SIGKILL");
			return;
		}
		const proc = spawn(
			"/usr/bin/nettop",
			[
				"-n",
				"-x",
				"-d",
				"-L",
				"0",
				"-s",
				"5",
				"-J",
				"time,interface,state,bytes_in,bytes_out",
				...nettopProcessFilters().flatMap((name) => ["-p", name]),
			],
			{ stdio: ["ignore", "pipe", "ignore"] },
		);
		child = proc;
		lastTick = Date.now();
		const parse = createNetworkParser(
			process.pid,
			() => owners,
			() => ({ ui: options.ui(), ingress: options.ingress(), peers, proxies }),
			(e) => meter?.add(e),
			() => {
				samples++;
				lastTick = Date.now();
				if (lastTick > freshUntil) owners.clear();
			},
		);
		proc.on("error", () => {
			/* 系统工具缺失时仅保留 socket 和应用层。 */
		});
		proc.stdout.on("error", () => proc.kill());
		const reader = createInterface({ input: proc.stdout });
		reader.on("error", () => proc.kill());
		reader.on("line", (line) => {
			if (child !== proc) return;
			const started = performance.now();
			try {
				parse(line);
			} catch {
				/* 不保留原始网络数据。 */
			}
			samplingMs += performance.now() - started;
		});
		proc.once("close", () => {
			reader.close();
			if (child === proc) child = undefined;
		});
	};
	return {
		observe(
			rows: PosixProcessResourceTableRow[],
			observations: TaskAttributedProcessObservation[],
			gitPids: ReadonlySet<number>,
		) {
			if (process.platform !== "darwin") return;
			owners = networkOwners(rows, observations, new Set([...gitPids, ...gitRoots]));
			freshUntil = Date.now() + 45000;
		},
		start() {
			if (process.platform === "darwin") children.subscribe(onChild);
			meter = startNetworkMeter(() => {
				const health = { samples, samplingMs };
				samples = 0;
				samplingMs = 0;
				return health;
			});
			const safeRefresh = () => {
				try {
					refresh();
				} catch {
					/* 文件描述符耗尽等情况留待下窗重试。 */
				}
			};
			safeRefresh();
			timer = setInterval(safeRefresh, 60000);
			timer.unref();
		},
		stop() {
			children.unsubscribe(onChild);
			clearInterval(timer);
			child?.kill();
			child = undefined;
			meter?.stop();
			meter = undefined;
		},
	};
}
