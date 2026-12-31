import { type ChildProcess, fork, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { availableParallelism, homedir, loadavg, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { PassThrough, type Readable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { inspectHostTestResourceGateActivity } from "../../../test/utilities/host-test-resource-concurrency-gate";
import { resolveGitCommonDirectory } from "../../validation-cache/shared-validation-receipt-store";
import { acquireSqliteKernelLock } from "../../validation-cache/sqlite-kernel-lock";
import { writeJsonAtomically } from "../../validation-cache/validation-cache-io";
import { terminateOwnDescendantProcessesSync } from "../terminate-own-descendant-processes";
import { freeze } from "./candidate";
import { environment } from "./execute";
import {
	type Assignment,
	assignment,
	type Candidate,
	compare,
	deviceId,
	heartbeatMs,
	identity,
	Lease,
	type Outcome,
	planSha256,
	sha256,
	type Ticket,
	unavailable,
} from "./protocol";

const directory = join(homedir(), ".config", "cline-kanban");
const storage = join(homedir(), ".cline", "kanban-test-ephemeral", "train-comparisons");
const absolute = z.string().refine(isAbsolute);
const worker = identity.extend({ seed: absolute, browsers: absolute });
const registration = worker
	.extend({
		host: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/),
		user: deviceId,
		knownHosts: absolute,
		identityFile: absolute,
	})
	.refine((v) => v.dispatcher !== v.device);
type Registration = z.infer<typeof registration>;
const platform = `${process.platform}-${process.arch}-node${process.versions.node.split(".")[0]}`;
const script = join(import.meta.dirname, "../../../scripts/compare-mainline-test-train.ts");
function read(path: string): unknown {
	return JSON.parse(readFileSync(path, "utf8"));
}
function localConfig() {
	return registration.parse(read(join(directory, "train-compare.json")));
}
function targetKey(repository: string, candidate: Candidate) {
	const { base, commitSha, policyOid, platform, stages } = candidate;
	return sha256(JSON.stringify({ repository, base, commitSha, policyOid, platform, stages, planSha256 }));
}

export async function withClaim<T>(
	root: string,
	key: string,
	signal: AbortSignal,
	run: (generation: number) => Promise<T>,
) {
	const lock = await acquireSqliteKernelLock(join(root, `${key}.sqlite`));
	if (!lock.acquired) return { status: "already_running" as const };
	try {
		const path = join(root, `${key}.json`);
		const last = existsSync(path)
			? z.object({ generation: z.number().int().positive() }).parse(read(path)).generation
			: 0;
		const generation = last + 1;
		// 获取内核锁表明旧调度者已退出。绝不恢复旧连接上的结果资格。
		await writeJsonAtomically(path, { generation, status: "running" });
		try {
			signal.throwIfAborted();
			const report = await run(generation);
			signal.throwIfAborted();
			await writeJsonAtomically(path, { generation, status: "concluded", report });
			signal.throwIfAborted();
			return { status: "concluded" as const, path, report };
		} catch (error) {
			await writeJsonAtomically(path, { generation, status: signal.aborted ? "stopped" : "aborted" });
			throw error;
		}
	} finally {
		await lock.release();
	}
}

export async function dispatch(repo: string, sha: string, device: string, signal: AbortSignal) {
	const config = localConfig();
	if (config.device !== device || resolveGitCommonDirectory(config.seed) !== resolveGitCommonDirectory(repo))
		throw new Error("设备或仓库未登记");
	const frozen = await freeze(repo, sha, platform);
	const key = targetKey(config.repository, frozen.candidate);
	const dispatchLock = await acquireSqliteKernelLock(join(storage, "dispatch.sqlite"));
	if (!dispatchLock.acquired) return { status: "already_running" as const };
	try {
		return await withClaim(storage, key, signal, async (generation) => {
			const execute = (remote: boolean) => {
				const ticket: Ticket = {
					version: 1,
					repository: config.repository,
					dispatcher: config.dispatcher,
					device: remote ? device : config.dispatcher,
					candidate: frozen.candidate,
					generation,
					attempt: randomUUID(),
				};
				return request(config, { ticket, bundle: frozen.bundle }, remote, signal);
			};
			// 本机始终独立开跑。异机掉线时直接沿用同目标本机执行，绝不补开第三趟。
			const [local, remote] = await Promise.all([execute(false), execute(true)]);
			return {
				kind: "comparison-only",
				uncovered: ["packages/desktop", `platforms other than ${frozen.candidate.platform}`],
				candidate: frozen.candidate,
				device,
				local,
				remote,
				comparison: compare(local, remote),
			};
		});
	} finally {
		await dispatchLock.release();
	}
}

// 每条连接只接受一次派单，之后只有续租或 EOF（撤销）。拒绝无界行与日志混入。
export async function* messages(input: Readable, max: number) {
	input.setEncoding("utf8");
	let pending = "";
	for await (const chunk of input) {
		pending += chunk;
		let pos = pending.indexOf("\n");
		while (pos >= 0) {
			if (pos > max) throw new Error("报文过大");
			const value: unknown = JSON.parse(pending.slice(0, pos));
			pending = pending.slice(pos + 1);
			yield value;
			pos = pending.indexOf("\n");
		}
		if (pending.length > max) throw new Error("报文过大");
	}
	if (pending) throw new Error("报文中断");
}

const hello = identity.extend({ ready: z.literal(true), platform: z.string(), planSha256: z.literal(planSha256) });
function connect(config: Registration, remote: boolean) {
	return remote
		? spawn(
				"/usr/bin/ssh",
				[
					"-F",
					"/dev/null",
					"-T",
					"-a",
					"-x",
					"-oBatchMode=yes",
					"-oIdentitiesOnly=yes",
					"-oIdentityAgent=none",
					"-oConnectTimeout=10",
					"-oStrictHostKeyChecking=yes",
					"-oClearAllForwardings=yes",
					"-oGlobalKnownHostsFile=/dev/null",
					`-oUserKnownHostsFile=${config.knownHosts}`,
					"-i",
					config.identityFile,
					"-l",
					config.user,
					config.host,
					"kanban-train-compare-worker",
				],
				{ stdio: ["pipe", "pipe", "ignore"] },
			)
		: spawn(process.execPath, ["--import", "tsx", script, "--local-worker"], {
				cwd: join(import.meta.dirname, "../../.."),
				stdio: ["pipe", "pipe", "ignore"],
			});
}

async function request(
	config: Registration,
	input: Assignment,
	remote: boolean,
	signal: AbortSignal,
): Promise<Outcome> {
	if (signal.aborted) return "stopped";
	const child = connect(config, remote);
	const exited = once(child, "close").catch(() => undefined);
	try {
		return await exchange(child, input, signal);
	} finally {
		await exited;
	}
}

export async function exchange(
	child: Pick<ReturnType<typeof connect>, "stdin" | "stdout" | "kill"> & {
		on(event: "error", listener: () => void): void;
	},
	input: Assignment,
	signal: AbortSignal,
): Promise<Outcome> {
	const { ticket } = input;
	const lease = new Lease(ticket, Date.now());
	let assigned = false;
	let reason: Outcome = "offline";
	let closed = false;
	const stop = () => {
		if (closed) return;
		closed = true;
		lease.revoke();
		child.stdin.destroy();
		child.stdout.destroy();
		child.kill("SIGTERM");
	};
	const cancel = () => {
		reason = "stopped";
		stop();
	};
	child.on("error", stop);
	child.stdin.on("error", stop);
	signal.addEventListener("abort", cancel, { once: true });
	const handshake = setTimeout(stop, 30000);
	const timer = setInterval(() => {
		if (!lease.active(Date.now())) {
			reason = "expired";
			stop();
		} else if (assigned) child.stdin.write(`${JSON.stringify(ticket.attempt)}\n`);
	}, heartbeatMs);
	try {
		for await (const message of messages(child.stdout, 2 * 1024 * 1024)) {
			if (!lease.active(Date.now())) return reason === "offline" ? "expired" : reason;
			const rejected = unavailable.safeParse(message);
			if (rejected.success) return rejected.data;
			if (!assigned) {
				const ready = hello.parse(message);
				if (
					ready.device !== ticket.device ||
					ready.repository !== ticket.repository ||
					ready.dispatcher !== ticket.dispatcher ||
					ready.platform !== ticket.candidate.platform
				)
					return "invalid";
				clearTimeout(handshake);
				assigned = true;
				child.stdin.write(`${JSON.stringify(input)}\n`);
			} else if (typeof message === "string") {
				if (!lease.renew(message, Date.now())) return "invalid";
			} else return lease.accept(message, Date.now());
		}
		return reason;
	} catch {
		return closed ? reason : "invalid";
	} finally {
		clearTimeout(handshake);
		clearInterval(timer);
		signal.removeEventListener("abort", cancel);
		stop();
	}
}

export function available(load: number, cores: number, busy: boolean) {
	return Number.isFinite(load) && load >= 0 && load < cores * 0.85 && !busy;
}

export async function serve(remote: boolean) {
	const config = remote ? worker.parse(read(join(directory, "train-compare-worker.json"))) : localConfig();
	if (config.dispatcher === config.device) throw new Error("执行设备与调度者不能相同");
	const { dispatcher, repository } = config;
	const device = remote ? config.device : dispatcher;
	const send = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
	if (remote && !available(loadavg()[0], availableParallelism(), inspectHostTestResourceGateActivity().busy)) {
		send("busy");
		return;
	}
	const lock = await acquireSqliteKernelLock(join(storage, "worker.sqlite"));
	if (!lock.acquired) {
		send("busy");
		return;
	}
	let child: ChildProcess | undefined;
	let root: string | undefined;
	let temp: string | undefined;
	let lease: Lease | undefined;
	let outcome: unknown = "aborted";
	let completed = false;
	let deadline: NodeJS.Timeout | undefined;
	// 只结束内部读取，直至返回结果前保持与调度者的管道连通，允许清理时仍有心跳在途。
	const inbox = process.stdin.pipe(new PassThrough());
	let stopping = false;
	const stop = () => {
		if (stopping) return;
		stopping = true;
		lease?.revoke();
		if (child && child.exitCode === null && child.signalCode === null) terminateOwnDescendantProcessesSync();
		process.stdin.unpipe(inbox);
		process.stdin.pause();
		inbox.end();
	};
	const timeout = setTimeout(stop, 60000);
	const interval = setInterval(() => {
		if (lease) {
			if (!lease.active(Date.now())) stop();
			else send(lease.ticket.attempt);
		}
	}, heartbeatMs);
	process.once("SIGTERM", stop);
	process.once("SIGINT", stop);
	process.once("SIGHUP", stop);
	process.stdout.on("error", stop);
	process.stdin.on("error", stop);
	process.stdin.on("close", stop);
	try {
		send({ ready: true, platform, dispatcher, repository, device, planSha256 });
		for await (const message of messages(inbox, 46 * 1024 * 1024)) {
			if (stopping) break;
			if (lease) {
				if (typeof message !== "string" || !lease.renew(message, Date.now())) break;
				continue;
			}
			const job = assignment.parse(message);
			const ticket = job.ticket;
			if (
				!isDeepStrictEqual(
					{ dispatcher, repository, device },
					identity.parse({ dispatcher: ticket.dispatcher, repository: ticket.repository, device: ticket.device }),
				) ||
				ticket.candidate.platform !== platform
			)
				break;
			clearTimeout(timeout);
			lease = new Lease(ticket, Date.now());
			const history = join(storage, `accepted-${targetKey(repository, ticket.candidate)}.json`);
			if (existsSync(history) && z.number().int().parse(read(history)) >= ticket.generation) break;
			await writeJsonAtomically(history, ticket.generation);
			if (!lease.active(Date.now())) break;
			root = realpathSync(mkdtempSync(join(storage, "run-")));
			// 工作树必须在持久目录，子进程 socket 则需要短路径。
			temp = realpathSync(mkdtempSync(join(tmpdir(), "kc-")));
			// 子进程卡死时监督进程仍会发心跳，另设整趟执行上限。
			deadline = setTimeout(stop, 6 * 60 * 60_000);
			child = fork(script, ["--execute"], {
				cwd: join(import.meta.dirname, "../../.."),
				execArgv: ["--import", "tsx"],
				env: { ...environment(root, config.browsers), TMPDIR: temp },
				stdio: ["ignore", "ignore", "ignore", "ipc"],
			});
			child.once("message", (value) => {
				outcome = value;
			});
			child.once("error", stop);
			child.once("close", (code) => {
				if (!lease?.active(Date.now())) return;
				completed = code === 0;
				stop();
			});
			child.send({ job, seed: config.seed });
		}
	} finally {
		clearTimeout(deadline);
		clearTimeout(timeout);
		clearInterval(interval);
		try {
			stop();
			if (root) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
			if (temp) rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
		} finally {
			await lock.release();
		}
		if (!process.stdout.destroyed) send(completed ? outcome : "aborted");
	}
}
