import * as childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import type * as FileSystem from "node:fs";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import {
	ARCHIVED_COMPLETED_PTY_LIFETIME_DIRECTORY_NAME,
	createIsolatedTestOwnedPtyHostLifetime,
	readTestOwnedProcessGeneration,
	reclaimTestOwnedPtyHostLifetime,
	recoverAbandonedTestPtyHostLifetimes,
	TEST_PTY_LIFETIME_LEASE_PATH_ENVIRONMENT_VARIABLE,
	TEST_PTY_LIFETIME_RECORDS_DIRECTORY_ENVIRONMENT_VARIABLE,
} from "./isolated-test-owned-pty-host-lifetime";

vi.mock("node:child_process", { spy: true });
vi.mock("node:fs", async (original) => {
	const fs = await original<typeof FileSystem>();
	return { ...fs, lstatSync: vi.fn(fs.lstatSync), unlinkSync: vi.fn(fs.unlinkSync) };
});

afterEach(() => vi.restoreAllMocks());

describe.skipIf(process.platform === "win32")("测试 PTY 持久所有权门禁", () => {
	function createSyntheticEndedLifetime(fixture = createIsolatedGitTestWorkspaceFixture()) {
		const environment = fixture.createIsolatedChildProcessEnvironment();
		const leasePath = environment[TEST_PTY_LIFETIME_LEASE_PATH_ENVIRONMENT_VARIABLE];
		if (!leasePath) throw new Error("测试 fixture 无 lease");
		const lease = JSON.parse(readFileSync(leasePath, "utf8")) as { nonce: string; closed: boolean };
		lease.closed = true;
		writeFileSync(leasePath, JSON.stringify(lease));
		const recordPath = join(dirname(leasePath), "host-synthetic-generation.json");
		const mismatchedGeneration = { pid: process.pid, startedAt: "unrelated-process-generation" };
		const record = {
			leaseNonce: lease.nonce,
			process: mismatchedGeneration,
			socketPath: join(fixture.fixtureRootDirectoryPath, "absent-host.sock"),
			hostBuildIdentity: "test-build",
			hostProcessInstanceId: null,
			socketIdentity: null,
			observedProcesses: [mismatchedGeneration],
			outcome: "pending",
		};
		writeFileSync(recordPath, JSON.stringify(record));
		return { leasePath, recordPath, record };
	}

	it("PID 被新世代复用时不发送信号，旧世代完成回收可重复核验", async () => {
		const { leasePath, recordPath } = createSyntheticEndedLifetime();
		const signalSpy = vi.spyOn(process, "kill");
		expect(await reclaimTestOwnedPtyHostLifetime(leasePath)).toBe(true);
		expect(await reclaimTestOwnedPtyHostLifetime(leasePath)).toBe(true);
		expect(JSON.parse(readFileSync(recordPath, "utf8")).outcome).toBe("completed");
		expect(signalSpy).not.toHaveBeenCalled();
		expect(readTestOwnedProcessGeneration(process.pid)?.pid).toBe(process.pid);
	});

	it.each(["ENOENT", "EACCES"])("核验后删除遇到 %s，仅权限失败时 host 重试、owner 抛错", async (code) => {
		const fs = await vi.importActual<typeof FileSystem>("node:fs");
		const recordsDirectory = useIsolatedLifetimeRecords();
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const lookup = vi.mocked(lstatSync);
		const unlink = vi.mocked(unlinkSync);
		try {
			const { leasePath, recordPath, record } = createSyntheticEndedLifetime(fixture);
			const lease = JSON.parse(readFileSync(leasePath, "utf8")) as { ownerSocketPath: string };
			const stat = lstatSync(lease.ownerSocketPath);
			const host = `${lease.ownerSocketPath}.host`;
			const owner = `${lease.ownerSocketPath}.owner`;
			writeFileSync(
				recordPath,
				JSON.stringify({ ...record, socketPath: host, socketIdentity: { device: stat.dev, inode: stat.ino } }),
			);
			writeFileSync(leasePath, JSON.stringify({ ...lease, ownerSocketPath: owner }));
			// 真实监听仍在原路径。权限失败后 host 身份不变，第二次删除才成功。
			const attempts: string[] = [];
			let outcomeBeforeRetry: string | undefined;
			lookup.mockImplementation((path, options) => {
				if (path === host || path === owner) return stat;
				return fs.lstatSync(path, options);
			});
			unlink.mockImplementation((path) => {
				if (path !== host && path !== owner) return fs.unlinkSync(path);
				attempts.push(path);
				if (path === host && attempts.length === 2) {
					outcomeBeforeRetry = JSON.parse(readFileSync(recordPath, "utf8")).outcome;
					return;
				}
				throw Object.assign(new Error(code), { code });
			});
			const result = reclaimTestOwnedPtyHostLifetime(leasePath);
			if (code === "ENOENT") expect(await result).toBe(true);
			else await expect(result).rejects.toMatchObject({ code });
			expect(attempts).toEqual(code === "ENOENT" ? [host, owner] : [host, host, owner]);
			expect(outcomeBeforeRetry).toBe(code === "ENOENT" ? undefined : "pending");
			const audit = readFileSync(join(dirname(leasePath), "reclamation-attempts.jsonl"), "utf8");
			expect(audit.includes("resource_observation_unknown")).toBe(code !== "ENOENT");
			expect(audit.includes("EACCES")).toBe(code === "EACCES");
		} finally {
			lookup.mockReset();
			unlink.mockReset();
			try {
				fixture.cleanup();
			} finally {
				releaseIsolatedLifetimeRecords(recordsDirectory);
			}
		}
	});

	it("nonce 不匹配拒绝回收，恢复原始归属后可自动补证", async () => {
		const { leasePath, recordPath, record } = createSyntheticEndedLifetime();
		writeFileSync(recordPath, JSON.stringify({ ...record, leaseNonce: randomUUID() }));
		await expect(reclaimTestOwnedPtyHostLifetime(leasePath)).rejects.toThrow(/归属 nonce 不符/);
		expect(JSON.parse(readFileSync(recordPath, "utf8")).outcome).toBe("pending");
		writeFileSync(recordPath, JSON.stringify(record));
		expect(await reclaimTestOwnedPtyHostLifetime(leasePath)).toBe(true);
	});

	it("原生观测失败保留缺证，下一次可用观测恢复，不冒充已退出", async () => {
		const { leasePath, recordPath } = createSyntheticEndedLifetime();
		const failedObservation = vi.mocked(childProcess.spawnSync).mockImplementationOnce(() => {
			throw new Error("模拟 ps 观测故障");
		});
		await expect(reclaimTestOwnedPtyHostLifetime(leasePath)).rejects.toThrow(/观测故障/);
		expect(JSON.parse(readFileSync(recordPath, "utf8")).outcome).toBe("pending");
		failedObservation.mockRestore();
		expect(await reclaimTestOwnedPtyHostLifetime(leasePath)).toBe(true);
		const audit = readFileSync(join(dirname(leasePath), "reclamation-attempts.jsonl"), "utf8");
		expect(audit).toContain("controller_generation_unknown");
		expect(audit).toContain('"outcome":"completed"');
	});

	function useIsolatedLifetimeRecords(): string {
		const recordsDirectory = mkdtempSync(join(tmpdir(), "pty-lifetime-index-"));
		vi.stubEnv(TEST_PTY_LIFETIME_RECORDS_DIRECTORY_ENVIRONMENT_VARIABLE, recordsDirectory);
		return recordsDirectory;
	}

	function writeLeaseThatFailsIfParsed(recordsDirectory: string, mentionedPath: string): void {
		mkdirSync(recordsDirectory, { recursive: true });
		const lifetimeDirectory = mkdtempSync(join(recordsDirectory, "fixture-lifetime-"));
		writeFileSync(join(lifetimeDirectory, "fixture-owner-lease.json"), `${mentionedPath}\n{`);
	}

	function indexedLifetimeMarkers(recordsDirectory: string): string[] {
		const indexRoot = join(recordsDirectory, "fixture-root-index");
		if (!existsSync(indexRoot)) return [];
		return readdirSync(indexRoot).flatMap((hashName) => readdirSync(join(indexRoot, hashName)));
	}

	function releaseIsolatedLifetimeRecords(recordsDirectory: string): void {
		vi.unstubAllEnvs();
		rmSync(recordsDirectory, { recursive: true, force: true });
	}

	it("普通 fixture 清理不解析无关历史 lease", () => {
		const recordsDirectory = useIsolatedLifetimeRecords();
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const otherLifetime = createIsolatedTestOwnedPtyHostLifetime(join(recordsDirectory, "other-fixture-root"));
		try {
			writeLeaseThatFailsIfParsed(recordsDirectory, fixture.fixtureRootDirectoryPath);
			writeLeaseThatFailsIfParsed(recordsDirectory, fixture.fixtureRootDirectoryPath);
			const otherLeasePath = otherLifetime.environmentVariables[TEST_PTY_LIFETIME_LEASE_PATH_ENVIRONMENT_VARIABLE];
			if (!otherLeasePath) throw new Error("其他 fixture 无 lease");
			writeFileSync(otherLeasePath, `${fixture.fixtureRootDirectoryPath}\n{`);
			expect(indexedLifetimeMarkers(recordsDirectory)).not.toEqual([]);
			fixture.cleanup();
			expect(existsSync(fixture.fixtureRootDirectoryPath)).toBe(false);
		} finally {
			otherLifetime.closeAndVerifyOwnedHostExit();
			fixture.cleanup();
			releaseIsolatedLifetimeRecords(recordsDirectory);
		}
	});

	it("本进程登记的 lifetime 不阻止清理，关闭后移除索引", () => {
		const recordsDirectory = useIsolatedLifetimeRecords();
		const fixture = createIsolatedGitTestWorkspaceFixture();
		try {
			fixture.createIsolatedChildProcessEnvironment();
			writeLeaseThatFailsIfParsed(recordsDirectory, fixture.fixtureRootDirectoryPath);
			expect(indexedLifetimeMarkers(recordsDirectory)).toHaveLength(1);
			fixture.cleanup();
			expect(existsSync(fixture.fixtureRootDirectoryPath)).toBe(false);
			expect(indexedLifetimeMarkers(recordsDirectory)).toEqual([]);
		} finally {
			fixture.cleanup();
			releaseIsolatedLifetimeRecords(recordsDirectory);
		}
	});

	it("本 fixture 索引里的存活 owner 拒绝删除", () => {
		const recordsDirectory = useIsolatedLifetimeRecords();
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const lifetime = createIsolatedTestOwnedPtyHostLifetime(fixture.fixtureRootDirectoryPath);
		const otherLifetime = createIsolatedTestOwnedPtyHostLifetime(join(recordsDirectory, "other-fixture-root"));
		try {
			const leasePath = lifetime.environmentVariables[TEST_PTY_LIFETIME_LEASE_PATH_ENVIRONMENT_VARIABLE];
			const otherLeasePath = otherLifetime.environmentVariables[TEST_PTY_LIFETIME_LEASE_PATH_ENVIRONMENT_VARIABLE];
			if (!leasePath || !otherLeasePath) throw new Error("存活 owner 夹具不完整");
			const generation = readTestOwnedProcessGeneration(process.ppid);
			if (!generation || generation.pid === process.pid) throw new Error("找不到另一个仍存活的 owner 世代");
			const lease = JSON.parse(readFileSync(leasePath, "utf8")) as { owner: { pid: number; startedAt: string } };
			lease.owner = generation;
			writeFileSync(leasePath, JSON.stringify(lease));
			writeFileSync(otherLeasePath, `${fixture.fixtureRootDirectoryPath}\n{`);
			writeLeaseThatFailsIfParsed(recordsDirectory, fixture.fixtureRootDirectoryPath);
			expect(() => fixture.cleanup()).toThrow(
				`测试 fixture 仍有存活的 PTY owner ${generation.pid}，拒绝删除 ${fixture.fixtureRootDirectoryPath}`,
			);
			expect(existsSync(fixture.fixtureRootDirectoryPath)).toBe(true);
		} finally {
			lifetime.closeAndVerifyOwnedHostExit();
			otherLifetime.closeAndVerifyOwnedHostExit();
			fixture.cleanup();
			releaseIsolatedLifetimeRecords(recordsDirectory);
		}
	});

	it("没有索引的旧寿命仍由启动恢复扫描删除", async () => {
		const recordsDirectory = useIsolatedLifetimeRecords();
		const lifetimeDirectory = mkdtempSync(join(recordsDirectory, "fixture-lifetime-"));
		writeFileSync(
			join(lifetimeDirectory, "fixture-owner-lease.json"),
			JSON.stringify({
				nonce: randomUUID(),
				fixtureRootDirectoryPath: join(recordsDirectory, "already-removed-fixture"),
				owner: { pid: 2_147_483_646, startedAt: "dead-generation" },
				ownerSocketPath: join(recordsDirectory, "absent-owner.sock"),
				ownerSocketIdentity: null,
				closed: false,
				synchronousCleanupInProgress: false,
			}),
		);
		try {
			await recoverAbandonedTestPtyHostLifetimes(recordsDirectory);
			expect(existsSync(lifetimeDirectory)).toBe(false);
		} finally {
			releaseIsolatedLifetimeRecords(recordsDirectory);
		}
	});

	it("已完成的历史寿命目录无损归档至 archived-completed/、保留审计日志，未完成保留热目录并清理空索引", async () => {
		const recordsDirectory = useIsolatedLifetimeRecords();
		try {
			const makeSyntheticHostRecord = (nonce: string, outcome: "completed" | "unknown") => ({
				leaseNonce: nonce,
				process: { pid: 2_147_483_645, startedAt: "dead-host-gen" },
				socketPath: join(recordsDirectory, `absent-${nonce.slice(0, 8)}.sock`),
				hostBuildIdentity: "test-build",
				hostProcessInstanceId: null,
				socketIdentity: null,
				observedProcesses: [{ pid: 2_147_483_645, startedAt: "dead-host-gen" }],
				outcome,
			});

			// 1. 旧版 closed=true 且 synchronousCleanupInProgress=true 的已完成目录 → 无损归档
			const legacyClosedDir = mkdtempSync(join(recordsDirectory, "fixture-lifetime-"));
			const legacyClosedNonce = randomUUID();
			writeFileSync(
				join(legacyClosedDir, "fixture-owner-lease.json"),
				JSON.stringify({
					nonce: legacyClosedNonce,
					fixtureRootDirectoryPath: join(recordsDirectory, "legacy-closed-fixture"),
					owner: { pid: 2_147_483_644, startedAt: "dead-owner" },
					ownerSocketPath: join(recordsDirectory, "legacy-closed.sock"),
					ownerSocketIdentity: null,
					closed: true,
					synchronousCleanupInProgress: true,
				}),
			);
			writeFileSync(
				join(legacyClosedDir, "host-1.json"),
				JSON.stringify(makeSyntheticHostRecord(legacyClosedNonce, "completed")),
			);
			writeFileSync(join(legacyClosedDir, "reclamation-attempts.jsonl"), '{"event":"kept"}\n');

			// 2. 历史崩溃补证完成（closed=false、死 owner、host completed）→ 批量 ps 核验后无损归档
			const deadOpenDir = mkdtempSync(join(recordsDirectory, "fixture-lifetime-"));
			const deadOpenNonce = randomUUID();
			writeFileSync(
				join(deadOpenDir, "fixture-owner-lease.json"),
				JSON.stringify({
					nonce: deadOpenNonce,
					fixtureRootDirectoryPath: join(recordsDirectory, "dead-open-fixture"),
					owner: { pid: 2_147_483_643, startedAt: "dead-owner-2" },
					ownerSocketPath: join(recordsDirectory, "dead-open.sock"),
					ownerSocketIdentity: null,
					closed: false,
					synchronousCleanupInProgress: false,
				}),
			);
			writeFileSync(
				join(deadOpenDir, "host-2.json"),
				JSON.stringify(makeSyntheticHostRecord(deadOpenNonce, "completed")),
			);

			// 3. 仍有活 owner（当前进程）且 closed=false 的 completed 目录 → 保留在热目录不归档
			const liveOpenDir = mkdtempSync(join(recordsDirectory, "fixture-lifetime-"));
			const liveOpenNonce = randomUUID();
			const selfGen = readTestOwnedProcessGeneration(process.pid);
			if (!selfGen) throw new Error("当前进程世代不可得");
			writeFileSync(
				join(liveOpenDir, "fixture-owner-lease.json"),
				JSON.stringify({
					nonce: liveOpenNonce,
					fixtureRootDirectoryPath: join(recordsDirectory, "live-open-fixture"),
					owner: selfGen,
					ownerSocketPath: join(recordsDirectory, "live-open.sock"),
					ownerSocketIdentity: null,
					closed: false,
					synchronousCleanupInProgress: false,
				}),
			);
			writeFileSync(
				join(liveOpenDir, "host-3.json"),
				JSON.stringify(makeSyntheticHostRecord(liveOpenNonce, "completed")),
			);

			// 3b. closed=true 且 synchronousCleanupInProgress=true 但 owner 仍存活（正在执行 finally）→ 保留热目录不抢先移走
			const liveClosingDir = mkdtempSync(join(recordsDirectory, "fixture-lifetime-"));
			const liveClosingNonce = randomUUID();
			writeFileSync(
				join(liveClosingDir, "fixture-owner-lease.json"),
				JSON.stringify({
					nonce: liveClosingNonce,
					fixtureRootDirectoryPath: join(recordsDirectory, "live-closing-fixture"),
					owner: selfGen,
					ownerSocketPath: join(recordsDirectory, "live-closing.sock"),
					ownerSocketIdentity: null,
					closed: true,
					synchronousCleanupInProgress: true,
				}),
			);
			writeFileSync(
				join(liveClosingDir, "host-4.json"),
				JSON.stringify(makeSyntheticHostRecord(liveClosingNonce, "completed")),
			);

			// 4. 空 fixture-root-index/<sha256>/ 目录 → minArchiveAgeMs=0 时自动清理；默认宽限期内刚创建的空目录保留
			const emptyIndexDir = join(recordsDirectory, "fixture-root-index", "a".repeat(64));
			mkdirSync(emptyIndexDir, { recursive: true });

			await recoverAbandonedTestPtyHostLifetimes(recordsDirectory, { minArchiveAgeMs: 60_000 });
			expect(existsSync(emptyIndexDir)).toBe(true);

			await recoverAbandonedTestPtyHostLifetimes(recordsDirectory, { minArchiveAgeMs: 0 });

			const archiveRoot = join(recordsDirectory, ARCHIVED_COMPLETED_PTY_LIFETIME_DIRECTORY_NAME);
			const archivedClosedDir = join(archiveRoot, legacyClosedDir.split("/").pop() ?? "");
			const archivedDeadOpenDir = join(archiveRoot, deadOpenDir.split("/").pop() ?? "");
			expect(existsSync(legacyClosedDir)).toBe(false);
			expect(existsSync(archivedClosedDir)).toBe(true);
			expect(readFileSync(join(archivedClosedDir, "reclamation-attempts.jsonl"), "utf8")).toContain(
				'"event":"kept"',
			);
			expect(existsSync(join(archivedClosedDir, "host-1.json"))).toBe(true);
			// 对已归档 leasePath 的重复幂等回收仍返回 true
			expect(await reclaimTestOwnedPtyHostLifetime(join(legacyClosedDir, "fixture-owner-lease.json"))).toBe(true);

			expect(existsSync(deadOpenDir)).toBe(false);
			expect(existsSync(archivedDeadOpenDir)).toBe(true);
			expect(existsSync(liveOpenDir)).toBe(true);
			expect(existsSync(liveClosingDir)).toBe(true);
			expect(existsSync(emptyIndexDir)).toBe(false);
		} finally {
			releaseIsolatedLifetimeRecords(recordsDirectory);
		}
	});
});
