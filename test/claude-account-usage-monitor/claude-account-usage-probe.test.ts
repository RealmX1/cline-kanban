import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type ClaudeUsageProbePtyHandle,
	createPersistentPtyClaudeUsageProbe,
} from "../../src/claude-account-usage-monitor/claude-account-usage-probe";
import type { ClaudeConfigUsageCacheReadResult } from "../../src/claude-account-usage-monitor/claude-config-usage-cache-reader";
import type { ClaudeAccountUsageReading } from "../../src/core/claude-account-usage-monitor-contract";

class FakePtyHandle implements ClaudeUsageProbePtyHandle {
	readonly pid: number;
	readonly writtenChunks: string[] = [];
	killed = false;
	private dataListener: ((data: string) => void) | null = null;
	private exitListener: ((event: { exitCode: number; signal?: number }) => void) | null = null;
	private onWriteCallback?: (data: string, handle: FakePtyHandle) => void;

	constructor(pid: number, onWriteCallback?: (data: string, handle: FakePtyHandle) => void) {
		this.pid = pid;
		this.onWriteCallback = onWriteCallback;
	}

	write(data: string): void {
		this.writtenChunks.push(data);
		this.onWriteCallback?.(data, this);
	}

	kill(): void {
		if (!this.killed) {
			this.killed = true;
			this.exitListener?.({ exitCode: 0 });
		}
	}

	emitData(data: string): void {
		this.dataListener?.(data);
	}

	onData(listener: (data: string) => void): void {
		this.dataListener = listener;
	}

	onExit(listener: (event: { exitCode: number; signal?: number }) => void): void {
		this.exitListener = listener;
	}
}

function makeCacheResult(reading: ClaudeAccountUsageReading | null): ClaudeConfigUsageCacheReadResult {
	return {
		configPath: "/tmp/.claude.json",
		exists: true,
		accountInfo: {
			accountUuid: "acct-1",
			emailAddress: "dev@example.com",
			organizationName: "Org",
			planTier: "Max",
		},
		reading,
		readError: null,
	};
}

function makeReading(fiveHour: number, fetchedAtEpochMs: number): ClaudeAccountUsageReading {
	return {
		fetchedAtEpochMs,
		source: "claude_json_cache",
		accountUuid: "acct-1",
		emailAddress: "dev@example.com",
		organizationName: "Org",
		planTier: "Max",
		fiveHour: { utilizationPercent: fiveHour, isPrecise: true, resetsAtIso: "2026-12-13T21:00:00.000Z" },
		sevenDay: { utilizationPercent: 20.0, isPrecise: true, resetsAtIso: "2026-12-20T00:00:00.000Z" },
		scopedWeeklyLimits: [],
		sevenDayBreakdown: [],
		extraUsageSpend: null,
	};
}

describe("createPersistentPtyClaudeUsageProbe", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		for (const dir of tempDirs.splice(0)) {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("handles No, exit default trust prompt, opens /usage, and refreshes via Left+Right tab switch", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "claude-probe-unit-"));
		tempDirs.push(tempDir);

		let nowMs = 1_797_180_000_000;
		let cacheReading: ClaudeAccountUsageReading | null = makeReading(5.0, nowMs - 600_000);
		const spawnedHandles: FakePtyHandle[] = [];
		let sawDownArrow = false;
		const killSpy = vi.fn(async () => undefined);

		const probe = createPersistentPtyClaudeUsageProbe({
			probeWorkingDirectoryPath: join(tempDir, "probe-cwd"),
			isBinaryAvailable: () => true,
			readUsageCache: async () => makeCacheResult(cacheReading),
			killProcessTree: killSpy,
			pollStepMs: 10,
			startupTimeoutMs: 2_000,
			refreshTimeoutMs: 1_000,
			now: () => nowMs,
			spawnPty: () => {
				const handle = new FakePtyHandle(7777, (data, h) => {
					if (data === "\x1b[B") {
						sawDownArrow = true;
					} else if (data === "\r" && sawDownArrow && !h.writtenChunks.includes("/usage")) {
						h.emitData("\x1b[2J\x1b[H❯ ");
					} else if (data === "\r" && h.writtenChunks.includes("/usage")) {
						cacheReading = makeReading(6.5, nowMs + 1_000);
						h.emitData("\x1b[2J\x1b[HCurrent session\r\n7% used\r\nCurrent week (all models)\r\n20% used\r\n");
					} else if (data === "\x1b[C") {
						cacheReading = makeReading(8.2, nowMs + 5_000);
					}
				});
				spawnedHandles.push(handle);
				queueMicrotask(() => {
					handle.emitData(
						"Quick safety check: Is this a project you created or one you trust?\r\n ❯ No, exit\r\n   Yes, I trust this folder\r\n",
					);
				});
				return handle;
			},
		});

		const first = await probe.refresh({ minFreshFetchedAtEpochMs: nowMs, bypassFreshCache: true });
		expect(first.ok).toBe(true);
		if (first.ok) {
			expect(first.reading.fiveHour?.utilizationPercent).toBe(6.5);
		}
		expect(sawDownArrow).toBe(true);
		expect(probe.getProbePid()).toBe(7777);

		nowMs += 300_000;
		const second = await probe.refresh({ minFreshFetchedAtEpochMs: nowMs, bypassFreshCache: true });
		expect(second.ok).toBe(true);
		if (second.ok) {
			expect(second.reading.fiveHour?.utilizationPercent).toBe(8.2);
		}
		expect(spawnedHandles[0]?.writtenChunks).toContain("\x1b[D");
		expect(spawnedHandles[0]?.writtenChunks).toContain("\x1b[C");

		await probe.dispose();
		expect(killSpy).toHaveBeenCalledWith(7777);
		expect(probe.getProbePid()).toBeNull();
	});

	it("disposes PTY on 429 rate_limited so retry after backoff starts with a clean screen", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "claude-probe-429-"));
		tempDirs.push(tempDir);

		const nowMs = 1_797_180_000_000;
		let cacheReading: ClaudeAccountUsageReading | null = null;
		let spawnCount = 0;

		const probe = createPersistentPtyClaudeUsageProbe({
			probeWorkingDirectoryPath: join(tempDir, "probe-cwd"),
			isBinaryAvailable: () => true,
			readUsageCache: async () => makeCacheResult(cacheReading),
			killProcessTree: async () => undefined,
			pollStepMs: 10,
			startupTimeoutMs: 2_000,
			refreshTimeoutMs: 1_000,
			now: () => nowMs,
			spawnPty: () => {
				spawnCount += 1;
				const currentSpawn = spawnCount;
				const handle = new FakePtyHandle(8000 + currentSpawn, (data, h) => {
					if (data === "\r") {
						if (currentSpawn === 1) {
							h.emitData("\x1b[2J\x1b[HCurrent session\r\nHTTP 429 Too Many Requests. Try again later.\r\n");
						} else {
							cacheReading = makeReading(11.0, nowMs + 10_000);
							h.emitData("\x1b[2J\x1b[HCurrent session\r\n11% used\r\n");
						}
					}
				});
				queueMicrotask(() => handle.emitData("❯ "));
				return handle;
			},
		});

		const rateLimited = await probe.refresh({ minFreshFetchedAtEpochMs: nowMs, bypassFreshCache: true });
		expect(rateLimited.ok).toBe(false);
		if (!rateLimited.ok) {
			expect(rateLimited.errorKind).toBe("rate_limited");
		}
		// PTY must have been disposed on 429 to prevent stale screen text loop!
		expect(probe.getProbePid()).toBeNull();

		const recovered = await probe.refresh({ minFreshFetchedAtEpochMs: nowMs + 1_000, bypassFreshCache: true });
		expect(recovered.ok).toBe(true);
		expect(spawnCount).toBe(2);
		await probe.dispose();
	});

	it("falls back to rendered PTY screen reading even when stale ~/.claude.json cache exists", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "claude-probe-fallback-"));
		tempDirs.push(tempDir);

		const nowMs = Date.now();
		// Stale cache from 10 minutes ago that never updates (simulating upstream schema drift).
		const staleCache = makeReading(10.0, nowMs - 600_000);

		const probe = createPersistentPtyClaudeUsageProbe({
			probeWorkingDirectoryPath: join(tempDir, "probe-cwd"),
			isBinaryAvailable: () => true,
			readUsageCache: async () => makeCacheResult(staleCache),
			killProcessTree: async () => undefined,
			pollStepMs: 10,
			startupTimeoutMs: 1_000,
			refreshTimeoutMs: 120,
			spawnPty: () => {
				const handle = new FakePtyHandle(9001, (data, h) => {
					if (data === "\r") {
						h.emitData("\x1b[2J\x1b[HCurrent session\r\n25% used\r\nCurrent week (all models)\r\n40% used\r\n");
					}
				});
				queueMicrotask(() => handle.emitData("❯ "));
				return handle;
			},
		});

		const result = await probe.refresh({ minFreshFetchedAtEpochMs: nowMs, bypassFreshCache: true });
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.reading.source).toBe("pty_screen_fallback");
			expect(result.reading.fiveHour?.utilizationPercent).toBe(25);
			expect(result.reading.sevenDay?.utilizationPercent).toBe(40);
		}
		await probe.dispose();
	});
});
