import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

import { expandLegacyRuntimeIntegrationProjectArguments } from "../git-repository-mutation-safety/run-test-projects-with-invoking-repository-mutation-canary";
import {
	acquireHostTestResourceSlot,
	classifyVitestResourcePool,
	HOST_TEST_RESOURCE_GATE_ENV_VAR,
	isVitestWatchMode,
} from "./host-test-resource-concurrency-gate";
import { createTempDir } from "./temp-dir";

describe("host-test-resource-concurrency-gate", () => {
	const tempDirs: Array<ReturnType<typeof createTempDir>> = [];

	afterEach(() => {
		while (tempDirs.length > 0) {
			tempDirs.pop()?.cleanup();
		}
	});

	function createIsolatedGateRoot(): string {
		const dir = createTempDir("kanban-test-resource-gate-");
		tempDirs.push(dir);
		return dir.path;
	}

	it("classifyVitestResourcePool 准确区分重型套件、串行集成测试与定向轻量测试", () => {
		expect(classifyVitestResourcePool(["run"])).toBe("heavy-test");
		expect(classifyVitestResourcePool(["run", "--project", "precommit-safe"])).toBe("heavy-test");
		expect(classifyVitestResourcePool(["run", "--project", "runtime-integration-parallel"])).toBe("heavy-test");
		expect(
			classifyVitestResourcePool([
				"run",
				"--project",
				"precommit-safe",
				"test/utilities/host-test-resource-concurrency-gate.test.ts",
			]),
		).toBe("light-test");
		expect(classifyVitestResourcePool(["run", "--reporter", "verbose", "src/a.test.tsx", "src/b.test.ts"])).toBe(
			"light-test",
		);
		// 串行清单里的单个集成测试（含仅传文件名）不得进入并发 light-test 池
		expect(
			classifyVitestResourcePool([
				"run",
				"--project",
				"runtime-integration-serial",
				"test/runtime/deployment/verification-script-runner.integration.test.ts",
			]),
		).toBe("heavy-test");
		expect(classifyVitestResourcePool(["run", "verification-script-runner.integration.test.ts"])).toBe("heavy-test");
		const thirteenFiles = Array.from({ length: 13 }, (_, index) => `test/file-${index}.test.ts`);
		expect(classifyVitestResourcePool(["run", ...thirteenFiles])).toBe("heavy-test");
		expect(classifyVitestResourcePool(["related", "--run", "src/core/api-contract.ts"])).toBe("heavy-test");
	});

	it("isVitestWatchMode 与 Vitest 4 语义一致（含 run --watch 与无 TTY 裸 vitest）", () => {
		expect(isVitestWatchMode([], { isTty: true, env: {} })).toBe(true);
		expect(isVitestWatchMode([], { isTty: false, env: {} })).toBe(false);
		expect(isVitestWatchMode([], { isTty: true, env: { CI: "true" } })).toBe(false);
		expect(isVitestWatchMode(["watch"], { isTty: false, env: {} })).toBe(true);
		expect(isVitestWatchMode(["run", "--watch"], { isTty: false, env: {} })).toBe(true);
		expect(isVitestWatchMode(["--watch"], { isTty: false, env: {} })).toBe(true);
		expect(isVitestWatchMode(["related", "src/core/api-contract.ts"], { isTty: true, env: {} })).toBe(true);
		expect(isVitestWatchMode(["related", "src/core/api-contract.ts"], { isTty: false, env: {} })).toBe(false);
		expect(isVitestWatchMode(["run"], { isTty: true, env: {} })).toBe(false);
		expect(isVitestWatchMode(["--run"], { isTty: true, env: {} })).toBe(false);
		expect(isVitestWatchMode(["related", "--run", "src/core/api-contract.ts"], { isTty: true, env: {} })).toBe(false);
		expect(isVitestWatchMode(["list", "--project", "precommit-safe"], { isTty: true, env: {} })).toBe(false);
	});

	it("expandLegacyRuntimeIntegrationProjectArguments 向下兼容展开旧 project 名称", () => {
		expect(
			expandLegacyRuntimeIntegrationProjectArguments([
				"run",
				"--project",
				"runtime-integration",
				"test/runtime/deployment/verification-script-runner.integration.test.ts",
			]),
		).toEqual([
			"run",
			"--project",
			"runtime-integration-parallel",
			"--project",
			"runtime-integration-serial",
			"test/runtime/deployment/verification-script-runner.integration.test.ts",
		]);
		expect(expandLegacyRuntimeIntegrationProjectArguments(["run", "--project=runtime-integration"])).toEqual([
			"run",
			"--project=runtime-integration-parallel",
			"--project=runtime-integration-serial",
		]);
		expect(expandLegacyRuntimeIntegrationProjectArguments(["run", "-p", "runtime-integration"])).toEqual([
			"run",
			"-p",
			"runtime-integration-parallel",
			"-p",
			"runtime-integration-serial",
		]);
		expect(expandLegacyRuntimeIntegrationProjectArguments(["run", "--project", "precommit-safe"])).toEqual([
			"run",
			"--project",
			"precommit-safe",
		]);
	});

	it("heavy-test(1) 严格互斥并按双等待者 FIFO 顺序依次获得槽位，等待超时打印持有者提示", async () => {
		const gateRoot = createIsolatedGateRoot();
		const stderrLines: string[] = [];
		const acquiredOrder: string[] = [];

		const first = await acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "first-heavy",
			gateRootDirectoryPath: gateRoot,
			worktreePath: "/tmp/wt-alpha",
			forceEnable: true,
			pollIntervalMs: 30,
		});
		expect(first.bypassed).toBe(false);
		expect(first.slotIndex).toBe(0);
		acquiredOrder.push("first");

		const secondPromise = acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "second-heavy",
			gateRootDirectoryPath: gateRoot,
			worktreePath: "/tmp/wt-beta",
			forceEnable: true,
			pollIntervalMs: 30,
			waitNoticeDelayMs: 60,
			stderrWrite: (line) => stderrLines.push(line),
		}).then((slot) => {
			acquiredOrder.push("second");
			return slot;
		});

		await vi.waitFor(
			() => {
				expect(stderrLines.some((line) => line.includes("排队等待 heavy-test") && line.includes("wt-alpha"))).toBe(
					true,
				);
			},
			{ timeout: 5_000 },
		);

		// 确保第三个等待者在第二个之后入队，验证真实双等待者 FIFO 顺序
		await delay(20);
		const thirdPromise = acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "third-heavy",
			gateRootDirectoryPath: gateRoot,
			worktreePath: "/tmp/wt-gamma",
			forceEnable: true,
			pollIntervalMs: 30,
		}).then((slot) => {
			acquiredOrder.push("third");
			return slot;
		});

		const queueDir = join(gateRoot, "heavy-test", "queue");
		await vi.waitFor(
			() => {
				expect(readdirSync(queueDir).filter((name) => name.endsWith(".json")).length).toBe(2);
			},
			{ timeout: 5_000 },
		);

		first.release();
		const second = await secondPromise;
		expect(acquiredOrder).toEqual(["first", "second"]);
		expect(stderrLines.some((line) => line.includes("已获得 heavy-test 槽位"))).toBe(true);

		second.release();
		const third = await thirdPromise;
		expect(acquiredOrder).toEqual(["first", "second", "third"]);
		third.release();
	});

	it("light-test(3) 与 typecheck(2) 允许并发到容量上限并排队超出者", async () => {
		const gateRoot = createIsolatedGateRoot();

		const light1 = await acquireHostTestResourceSlot({
			pool: "light-test",
			commandLabel: "l1",
			gateRootDirectoryPath: gateRoot,
			forceEnable: true,
			pollIntervalMs: 25,
		});
		const light2 = await acquireHostTestResourceSlot({
			pool: "light-test",
			commandLabel: "l2",
			gateRootDirectoryPath: gateRoot,
			forceEnable: true,
			pollIntervalMs: 25,
		});
		const light3 = await acquireHostTestResourceSlot({
			pool: "light-test",
			commandLabel: "l3",
			gateRootDirectoryPath: gateRoot,
			forceEnable: true,
			pollIntervalMs: 25,
		});
		expect(new Set([light1.slotIndex, light2.slotIndex, light3.slotIndex]).size).toBe(3);

		let light4Acquired = false;
		const light4Promise = acquireHostTestResourceSlot({
			pool: "light-test",
			commandLabel: "l4",
			gateRootDirectoryPath: gateRoot,
			forceEnable: true,
			pollIntervalMs: 25,
		}).then((slot) => {
			light4Acquired = true;
			return slot;
		});

		await delay(80);
		expect(light4Acquired).toBe(false);

		light2.release();
		const light4 = await light4Promise;
		expect(light4.slotIndex).toBe(light2.slotIndex);
		light1.release();
		light3.release();
		light4.release();

		const tc1 = await acquireHostTestResourceSlot({
			pool: "typecheck",
			commandLabel: "tc1",
			gateRootDirectoryPath: gateRoot,
			forceEnable: true,
			pollIntervalMs: 25,
		});
		const tc2 = await acquireHostTestResourceSlot({
			pool: "typecheck",
			commandLabel: "tc2",
			gateRootDirectoryPath: gateRoot,
			forceEnable: true,
			pollIntervalMs: 25,
		});
		expect(new Set([tc1.slotIndex, tc2.slotIndex]).size).toBe(2);
		tc1.release();
		tc2.release();
	});

	it("自动回收死 PID 孤儿 lease 与残缺目录；但包装 PID 死亡而子进程存活时保持占位，且 release 不误删他人活槽位", async () => {
		const gateRoot = createIsolatedGateRoot();
		const staleSlotDir = join(gateRoot, "heavy-test", "slots", "slot-0");
		mkdirSync(staleSlotDir, { recursive: true });
		writeFileSync(
			join(staleSlotDir, "lease.json"),
			JSON.stringify({
				leaseToken: "dead-token-1",
				pid: 99_999_999,
				processStartedAt: "Mon Jan  1 00:00:00 2020",
				childPid: null,
				childProcessStartedAt: null,
				worktreePath: "/tmp/dead-wt",
				pool: "heavy-test",
				commandLabel: "dead-run",
				acquiredAtIso: "2020-01-01T00:00:00.000Z",
			}),
			"utf8",
		);

		const acquiredAfterDeadLease = await acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "reclaimer",
			gateRootDirectoryPath: gateRoot,
			forceEnable: true,
			pollIntervalMs: 25,
		});
		expect(acquiredAfterDeadLease.slotIndex).toBe(0);
		// 模拟外部已改写 leaseToken（归属他人），验证旧句柄 release 不得误删槽位
		writeFileSync(
			join(staleSlotDir, "lease.json"),
			JSON.stringify({
				leaseToken: "other-live-owner",
				pid: process.pid,
				processStartedAt: null,
				childPid: null,
				childProcessStartedAt: null,
				worktreePath: "/tmp/other-owner",
				pool: "heavy-test",
				commandLabel: "other",
				acquiredAtIso: new Date().toISOString(),
			}),
			"utf8",
		);
		acquiredAfterDeadLease.release();
		expect(existsSync(staleSlotDir)).toBe(true);

		// 模拟包装 PID 已死亡、但被包装子进程（此处用当前活进程 PID 模拟）仍存活：不得提前回收
		writeFileSync(
			join(staleSlotDir, "lease.json"),
			JSON.stringify({
				leaseToken: "dead-wrapper-live-child",
				pid: 99_999_998,
				processStartedAt: "Mon Jan  1 00:00:00 2020",
				childPid: process.pid,
				childProcessStartedAt: null,
				worktreePath: "/tmp/live-child-wt",
				pool: "heavy-test",
				commandLabel: "vitest-live-child",
				acquiredAtIso: new Date().toISOString(),
			}),
			"utf8",
		);
		const abortController = new AbortController();
		const blockedWaiter = acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "blocked-by-live-child",
			gateRootDirectoryPath: gateRoot,
			forceEnable: true,
			pollIntervalMs: 25,
			signal: abortController.signal,
		});
		await delay(90);
		abortController.abort();
		await expect(blockedWaiter).rejects.toThrow("Aborted");

		// 清理 lease.json 模拟残缺目录并把 mtime 拨回过去，验证能正确回收
		writeFileSync(join(staleSlotDir, "lease.json"), "not-json", "utf8");
		const pastDate = new Date(Date.now() - 10_000);
		utimesSync(staleSlotDir, pastDate, pastDate);

		const acquiredAfterIncompleteSlot = await acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "reclaimer-incomplete",
			gateRootDirectoryPath: gateRoot,
			forceEnable: true,
			incompleteSlotReclaimGraceMs: 1_000,
			pollIntervalMs: 25,
		});
		expect(acquiredAfterIncompleteSlot.slotIndex).toBe(0);
		acquiredAfterIncompleteSlot.release();
	});

	it("KANBAN_TEST_RESOURCE_GATE=off 豁免闸门，且排队中收到 AbortSignal 会立即清理票据", async () => {
		const gateRoot = createIsolatedGateRoot();
		const holder = await acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "holder",
			gateRootDirectoryPath: gateRoot,
			forceEnable: true,
		});

		const bypassed = await acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "nested-child",
			gateRootDirectoryPath: gateRoot,
			env: { [HOST_TEST_RESOURCE_GATE_ENV_VAR]: "off" },
		});
		expect(bypassed.bypassed).toBe(true);
		expect(bypassed.slotIndex).toBeNull();
		bypassed.release();

		const abortController = new AbortController();
		const abortedWait = acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "aborted-waiter",
			gateRootDirectoryPath: gateRoot,
			forceEnable: true,
			pollIntervalMs: 30,
			signal: abortController.signal,
		});
		await delay(60);
		abortController.abort();
		await expect(abortedWait).rejects.toThrow("Aborted");

		const queueDir = join(gateRoot, "heavy-test", "queue");
		expect(existsSync(queueDir)).toBe(true);
		expect(readdirSync(queueDir).filter((name) => name.endsWith(".json"))).toEqual([]);
		holder.release();
	});
});
