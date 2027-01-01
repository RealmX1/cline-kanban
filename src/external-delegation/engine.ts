import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { realpath, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { lock } from "proper-lockfile";
import { z } from "zod";
import { listPairedPeerKanbanInstances } from "../peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { agents, discoverHost, type Host, runHost } from "./hosts";
import { discoverRemote, recoverRemote, resolveTarget, runRemote } from "./remote";
import { freeze, materialText, patch, workspaceIdentity, workspaceTool } from "./workspace";

const requestSchema = z.strictObject({
	version: z.literal(1),
	name: z.string().trim().min(1).max(80).optional(),
	key: z.string().min(1).max(1024),
	agent: z.enum(agents),
	model: z
		.string()
		.regex(/^[\w][\w.:/[\]-]{0,199}$/)
		.optional(),
	executionInstance: z.string().trim().min(1).max(200).optional(),
	cwd: z.string().refine(isAbsolute),
	prompt: z
		.string()
		.min(1)
		.max(1024 * 1024),
	materials: z.array(z.string().min(1)).max(100).optional(),
	access: z.enum(["read", "isolated-write", "discussion", "peer"]).optional(),
	taskId: z.string().min(1).optional(),
});
export type Request = z.infer<typeof requestSchema>;
export type RecordData = Request & {
	id: string;
	createdAt?: number;
	requestedExecutionInstance?: string;
	released?: boolean;
	status: "running" | "completed" | "failed" | "cancelled";
	report?: string;
	nativeId?: string;
	error?: string;
	history: { prompt: string; report?: string; error?: string }[];
	approval?: { callId: string; command: string };
	requestedModel?: string;
	patchFile?: string;
	snapshot?: string;
	failure?: "unavailable" | "interrupted" | "execution";
	/** 观察进程消失不证明宿主已停止。不得据此续接、释放快照或补派。 */
	executionUnconfirmed?: boolean;
	/** 已冻结、未由执行进程接手。仅可用同键同请求重试交接。 */
	awaitingWorker?: boolean;
};
type Entry = RecordData & { identity: string; fingerprint: string; pid?: number; prepared?: boolean };
type Guard = () => Promise<void>;
export const delegationId = (key: string) => createHash("sha256").update(key).digest("hex");
function base() {
	const path = join(getRuntimeHomePath(), "external-delegation");
	mkdirSync(path, { mode: 0o700, recursive: true });
	return realpathSync(path);
}
export function directory(id: string) {
	return join(
		base(),
		z
			.string()
			.regex(/^[0-9a-f]{64}$/)
			.parse(id),
	);
}
export function save(path: string, data: unknown) {
	const temp = `${path}.${randomUUID()}`;
	writeFileSync(temp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
	renameSync(temp, path);
}
function load<T>(path: string): T {
	return JSON.parse(readFileSync(path, "utf8"));
}
const configPath = () => join(base(), "devices.json");
function settings(): { target?: string; trusted?: string[] } {
	return existsSync(configPath()) ? load(configPath()) : {};
}
export function defaultTarget() {
	return settings().target;
}
export async function targets() {
	return (await listPairedPeerKanbanInstances()).map((peer) => ({
		id: peer.persistentKanbanInstanceId,
		name: peer.displayName,
	}));
}
export async function configure(name: string, action: "default" | "trust" | "revoke") {
	const id = name === "local" ? "local" : await resolveTarget(name);
	const unlock = await lock(base(), { retries: 3 });
	try {
		const current = settings();
		if (action === "default") current.target = id === "local" ? undefined : id;
		else {
			if (id === "local") throw new Error("需要远端设备");
			const trusted = new Set(current.trusted);
			if (action === "trust") trusted.add(id);
			else trusted.delete(id);
			current.trusted = [...trusted];
		}
		save(configPath(), current);
		return current;
	} finally {
		await unlock();
	}
}
export async function discover(executionInstance = "local", agent?: Host["agent"]): Promise<Host[]> {
	if (executionInstance !== "local") {
		if (agent && agent !== "claude") throw new Error("跨设备仅支持 Claude");
		return [await discoverRemote(executionInstance)];
	}
	return Promise.all((agent ? [agent] : agents).map(discoverHost));
}

function readEntry(id: string): Entry {
	const entry = load<Entry>(join(directory(id), "record.json"));

	if (entry.status === "running" && entry.pid) {
		try {
			process.kill(entry.pid, 0);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") return entry;
			entry.status = "failed";
			entry.failure = "interrupted";
			entry.executionUnconfirmed = true;
			entry.error = "委派进程已退出，宿主终态未确认，禁止重发";
		}
	}
	if ((entry.status !== "running" || entry.prepared) && existsSync(`${turnPath(entry)}.cancel`)) {
		entry.status = "cancelled";
		entry.report = undefined;
		entry.approval = undefined;
	}
	return entry;
}
export function isPrepared(id: string) {
	const record = readEntry(id);
	return record.status === "running" && record.prepared === true;
}
export function get(id: string): RecordData {
	const { identity: _identity, pid: _pid, prepared: _prepared, fingerprint: _fingerprint, ...record } = readEntry(id);
	if (_prepared && record.status === "running" && record.access === "read" && !record.taskId)
		record.awaitingWorker = true;
	if (_prepared && record.status === "running" && existsSync(`${turnPath(record)}.unconfirmed`)) {
		record.status = "failed";
		record.executionUnconfirmed = true;
		record.error = "托管启动未确认，请用原请求对账重试或停止";
	}
	return record;
}
export function list(taskId: string, cwd?: string): RecordData[] {
	return readdirSync(base())
		.filter((name) => /^[0-9a-f]{64}$/.test(name) && existsSync(join(base(), name, "record.json")))
		.map(get)
		.filter((record) => record.taskId === taskId && (cwd === undefined || record.cwd === cwd))
		.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
}
const active = new Map<string, AbortController>();
function turnPath(entry: RecordData) {
	return join(directory(entry.id), `turn-${entry.history.length}`);
}
export function confirmRevocation(id: string, turn: number) {
	const entry = readEntry(id);
	if (entry.history.length !== turn) throw new Error("托管回合不符");
	save(`${turnPath(entry)}.cancel`, true);
	active.get(id)?.abort();
}
export function interrupt(id: string) {
	active.get(id)?.abort(new Error("进程中断"));
}
export function cancel(id: string, expectedTurn?: number) {
	const entry = readEntry(id);
	if (entry.status === "running" && (expectedTurn === undefined || entry.history.length === expectedTurn)) {
		save(`${turnPath(entry)}.cancel`, true);
		active.get(id)?.abort();
	}
	return get(id);
}
export function approve(id: string, callId: string, allow: boolean) {
	const entry = get(id);
	if (!entry.approval || entry.status !== "running" || callId !== entry.approval.callId) throw new Error("审批已失效");
	writeFileSync(join(directory(id), `decision-${z.uuid().parse(callId)}`), JSON.stringify(allow), {
		flag: "wx",
		mode: 0o600,
	});
}
function persist(entry: Entry) {
	save(join(directory(entry.id), "record.json"), entry);
}
function hostKey(entry: Request) {
	return join(
		base(),
		`unavailable-${delegationId(JSON.stringify([entry.executionInstance, entry.agent, entry.model]))}`,
	);
}
export async function preview(input: Request) {
	const request = requestSchema.parse(input);
	request.access ??= "read";
	request.cwd = await realpath(request.cwd);
	const target = request.executionInstance ?? (request.agent === "claude" ? defaultTarget() : undefined) ?? "local";
	request.executionInstance = target === "local" ? target : await resolveTarget(target);
	if (target !== "local" && (request.agent !== "claude" || request.access === "isolated-write"))
		throw new Error("远端仅支持 Claude 只读委派或原卡侧会话");
	if (target === "local" && ["peer", "discussion"].includes(request.access)) throw new Error("须指定远程会话目标");
	if (request.access === "peer" && !settings().trusted?.includes(request.executionInstance))
		throw new Error("原设备未授予此目标 Peer 写权限");
	return request;
}

async function exclusive<T>(id: string, fn: () => Promise<T>) {
	const dir = directory(id);
	mkdirSync(dir, { mode: 0o700, recursive: true });
	const unlock = await lock(dir, { retries: { retries: 100, minTimeout: 200, maxTimeout: 1000 }, stale: 60000 });
	try {
		return await fn();
	} finally {
		await unlock();
	}
}

export async function prepare(input: Request, guard?: Guard) {
	const parsed = requestSchema.parse(input);
	const id = delegationId(parsed.key);
	const fingerprint = delegationId(JSON.stringify(parsed));
	return exclusive(id, async () => {
		const dir = directory(id);
		if (existsSync(join(dir, "record.json"))) {
			const prior = readEntry(id);
			if (prior.fingerprint !== fingerprint) throw new Error("幂等键已绑定不同请求");
			return get(id);
		}
		const request = await preview(parsed);
		const live = request.access === "discussion" || request.access === "peer";
		if (live && !guard) throw new Error("远程协作须通过原卡创建");
		await guard?.();
		const entry: Entry = {
			...request,
			id,
			createdAt: Date.now(),
			requestedExecutionInstance: parsed.executionInstance,
			identity: await workspaceIdentity(request.cwd),
			requestedModel: request.model,
			fingerprint,
			status: "running",
			pid: process.pid,
			history: [{ prompt: request.prompt }],
		};
		persist(entry);
		try {
			if (request.key.startsWith("session:") && request.materials?.some(isAbsolute))
				throw new Error("原卡材料限工作树相对路径");
			const materials = await materialText(request.cwd, request.materials ?? []);
			if (!live) entry.snapshot = await freeze(request.cwd, dir, request.access === "isolated-write");
			writeFileSync(join(dir, "materials"), materials, { flag: "wx", mode: 0o600 });
			save(join(dir, "request.json"), request);
			entry.pid = undefined;
			entry.prepared = true;
		} catch (error) {
			entry.error = String(error);
			entry.status = "failed";
			entry.failure = "execution";
		}
		persist(entry);
		return get(id);
	});
}

export async function run(input: Request, guard?: Guard) {
	const entry = await prepare(input, guard);
	return executePrepared(entry.id, guard);
}
export async function resume(id: string, prompt: string, guard?: Guard) {
	return executePrepared(
		id,
		guard,
		z
			.string()
			.min(1)
			.max(1024 * 1024)
			.parse(prompt),
	);
}

function appendTurn(record: Entry, prompt: string) {
	if (!record.nativeId || record.status === "running" || record.executionUnconfirmed || record.released)
		throw new Error("当前执行无法安全续接");
	record.history.push({
		prompt: z
			.string()
			.min(1)
			.max(1024 * 1024)
			.parse(prompt),
	});
	record.status = "running";
	record.error = undefined;
	record.report = undefined;
	record.failure = undefined;
	record.approval = undefined;
	record.prepared = true;
	record.pid = undefined;
}

export async function prepareContinuation(previous: RecordData, prompt: string, guard: Guard) {
	return exclusive(previous.id, async () => {
		const entry = readEntry(previous.id);
		if (entry.history.length !== previous.history.length || entry.nativeId !== previous.nativeId)
			throw new Error("会话回合已变化");
		await guard();
		appendTurn(entry, prompt);
		persist(entry);
		return get(entry.id);
	});
}

// 交接失败只收口仍未接手的同一回合；已有并发 worker 接手时不撤销它。
export async function failUnclaimedReadOnlyTurn(id: string, turn: number, error: string) {
	return exclusive(id, async () => {
		const entry = readEntry(id);
		const current = entry.history.at(-1);
		if (
			current &&
			entry.prepared &&
			entry.status === "running" &&
			entry.access === "read" &&
			!entry.taskId &&
			entry.history.length === turn
		) {
			entry.prepared = false;
			entry.status = "failed";
			entry.failure = "execution";
			entry.error = current.error = error;
			persist(entry);
		}
		return get(id);
	});
}

// 保留报告和调用回执，显式释放快照后不可再续接。
export async function release(id: string) {
	return exclusive(id, async () => {
		const entry = readEntry(id);
		if (
			entry.status === "running" ||
			entry.executionUnconfirmed ||
			entry.access === "peer" ||
			entry.access === "discussion"
		)
			throw new Error("只能释放已结束的按次委派快照");
		entry.released = true;
		persist(entry);
		await rm(join(directory(id), "candidate"), { recursive: true, force: true });
		return get(id);
	});
}

export async function recover(id: string, turn: number, revoked: () => boolean) {
	return exclusive(id, async () => {
		const entry = readEntry(id);
		if (turn !== entry.history.length) throw new Error("托管回合不符");
		const current = entry.history.at(-1);
		if (
			entry.failure !== "interrupted" ||
			!entry.executionInstance ||
			entry.executionInstance === "local" ||
			!current ||
			!entry.nativeId
		)
			return get(id);
		const outcome = await recoverRemote(entry.executionInstance, `${id}-${turn}`, AbortSignal.timeout(45000)).catch(
			() => null,
		);
		if (!revoked() && outcome && outcome.nativeId === entry.nativeId && !existsSync(`${turnPath(entry)}.cancel`)) {
			writeFileSync(`${turnPath(entry)}.recovered`, outcome.raw, { mode: 0o600, flag: "wx" });
			entry.report = current.report = outcome.report;
			current.error = undefined;
			entry.error = undefined;
			entry.failure = undefined;
			entry.model = outcome.model ?? entry.model;
			entry.status = "completed";
			entry.executionUnconfirmed = undefined;
		}
		persist(entry);
		return get(id);
	});
}

export async function executePrepared(
	id: string,
	guard?: Guard,
	prompt?: string,
	onStarted?: () => void,
	expectedTurn?: number,
) {
	const entry = await exclusive(id, async () => {
		const record = readEntry(id);
		if (expectedTurn !== undefined && record.history.length !== expectedTurn) throw new Error("托管回合不符");
		if (
			!guard &&
			(record.access === "peer" || record.access === "discussion" || (prompt && record.key.startsWith("session:")))
		)
			throw new Error("远程协作须由原卡续接");
		if (prompt) {
			await guard?.();
			appendTurn(record, prompt);
		} else if (!record.prepared || record.status !== "running") return;
		record.prepared = false;
		record.pid = process.pid;
		persist(record);
		return record;
	});
	onStarted?.();
	if (!entry) return get(id);
	const dir = directory(id);
	const turn = turnPath(entry);
	const current = entry.history[entry.history.length - 1];
	if (!current) throw new Error("缺少请求回合");
	const controller = new AbortController();
	const { signal } = controller;
	active.set(id, controller);
	const check = async () => {
		if (existsSync(`${turn}.cancel`)) controller.abort();
		signal.throwIfAborted();
		await guard?.();
		if (entry.identity !== (await workspaceIdentity(entry.cwd))) throw new Error("工作树实体已变化");
		if (entry.access === "peer" && !settings().trusted?.includes(entry.executionInstance ?? ""))
			throw new Error("写权限已撤销");
		signal.throwIfAborted();
	};
	let checking = false;
	const watchdog = setInterval(() => {
		if (checking) return;
		checking = true;
		void check()
			.catch((reason) => controller.abort(reason))
			.finally(() => {
				checking = false;
			});
	}, 1500);
	let waiting = Promise.resolve();
	const requestApproval = async (callId: string, command: string) => {
		signal.throwIfAborted();
		entry.approval = { callId, command };
		persist(entry);
		try {
			const path = join(dir, `decision-${callId}`);
			const deadline = Date.now() + 600000;
			while (!existsSync(path)) {
				if (Date.now() > deadline) throw new Error("命令审批超时");
				await delay(500, undefined, { signal });
			}
			signal.throwIfAborted();
			if (load(path) !== true) throw new Error("原设备已拒绝");
		} finally {
			entry.approval = undefined;
			if (!signal.aborted) persist(entry);
		}
	};
	const cache = hostKey({ ...entry, model: entry.requestedModel });
	let cooling = false;
	try {
		cooling = existsSync(cache) && load<number>(cache) > Date.now();
		await check();
		const target = entry.executionInstance ?? "local";

		if (cooling) throw new Error("模型暂不可用，请稍后重试");
		const [host] = await discover(target, entry.agent);
		if (!host) throw new Error("未返回目标能力");
		if (
			!host.available ||
			(entry.agent !== "claude" && entry.requestedModel && !host.models.includes(entry.requestedModel))
		) {
			save(cache, Date.now() + 60_000);
			throw new Error(host.reason ?? "指定模型不可用");
		}
		await check();
		const permission = (callId: string, command: string) => {
			const decision = waiting.then(() => requestApproval(callId, command));
			waiting = decision.catch(() => {});
			return decision;
		};
		const live = entry.access === "peer" || entry.access === "discussion";
		const root = live ? entry.cwd : join(dir, "candidate");
		let body = current.prompt;
		// 失败回合的传输文件已清理。恢复首报时重新提供原材料，不让审核者依赖失效路径。
		const repeatMaterial =
			target === "local" &&
			entry.access === "read" &&
			entry.history.length > 1 &&
			(entry.agent === "agy" || entry.agent === "kimi") &&
			!entry.history.some((item) => item.report);
		if (repeatMaterial) body += `\n\n原请求\n${entry.prompt}`;
		if (entry.history.length === 1 || repeatMaterial) {
			body += readFileSync(join(dir, "materials"), "utf8");
			if (!live && target === "local")
				body +=
					"\n\n工作树快照，以下为相对 HEAD 的变更（新增文件在当前目录）\n" +
					readFileSync(join(dir, "diff"), "utf8").slice(0, 48000);
		}
		const options = { prompt: body, model: entry.requestedModel, nativeId: entry.nativeId };
		const result =
			target === "local"
				? await runHost(
						host,
						{
							...options,
							cwd: root,
							owner: entry.cwd,
							write: entry.access === "isolated-write",
							onNativeId(nativeId) {
								if (entry.nativeId === nativeId) return;
								if (entry.nativeId) throw new Error("宿主会话身份变化");
								entry.nativeId = nativeId;
								persist(entry);
							},
						},
						signal,
					)
				: await runRemote(
						target,
						{ ...options, id: `${id}-${entry.history.length}`, writable: entry.access === "peer" },
						workspaceTool({ root, dir, live, writable: entry.access === "peer", check, permission, signal }),
						signal,
						() => controller.abort(),
						(nativeId) => {
							entry.nativeId = nativeId;
							persist(entry);
						},
					);
		await check();
		if (result.nativeId && entry.nativeId && entry.nativeId !== result.nativeId) throw new Error("宿主会话身份变化");
		writeFileSync(`${turn}.raw`, result.raw, { flag: "wx", mode: 0o600 });
		entry.nativeId = result.nativeId ?? entry.nativeId;
		entry.model = result.model ?? entry.requestedModel;
		if (entry.access === "isolated-write") {
			entry.patchFile = `${turn}.patch`;
			writeFileSync(entry.patchFile, await patch(dir), { flag: "wx", mode: 0o600 });
		}
		entry.report = current.report = result.report;
		entry.status = "completed";
	} catch (error) {
		if (error instanceof Error && "raw" in error && typeof error.raw === "string") save(`${turn}.failure`, error.raw);
		entry.status = existsSync(`${turn}.cancel`) ? "cancelled" : "failed";
		entry.error = current.error = String(error).slice(0, 4000);
		entry.failure =
			/不可用|未开启|未声明|登录|quota|rate limit|unauthoriz|unavailable|ENOENT|\b(?:401|403|429)\b|login|offline|ECONNREFUSED/i.test(
				entry.error,
			)
				? "unavailable"
				: signal.aborted
					? "interrupted"
					: "execution";
		if (!cooling && entry.failure === "unavailable") save(cache, Date.now() + 60_000);
	} finally {
		clearInterval(watchdog);
		active.delete(id);
		controller.abort();
		entry.pid = undefined;
		entry.approval = undefined;
		persist(entry);
	}
	return get(id);
}
