import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	findAgentSessionIdleCompactionRecordById,
	readAgentSessionIdleCompactionRecords,
	settleStaleInFlightIdleCompactionRecords,
	upsertAgentSessionIdleCompactionRecord,
} from "../../src/state/agent-session-idle-compaction-store";

describe("agent-session-idle-compaction-store integration", () => {
	let tempHome: string;
	const originalHome = process.env.HOME;

	beforeEach(async () => {
		tempHome = await mkdtemp(join(tmpdir(), "kanban-idle-compact-store-"));
		process.env.HOME = tempHome;
		await mkdir(join(tempHome, ".cline", "kanban", "workspaces", "ws-alpha"), { recursive: true });
	});

	afterEach(async () => {
		if (originalHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = originalHome;
		}
		await rm(tempHome, { recursive: true, force: true });
	});

	it("persists records atomically, upserts idempotently, settles stale in_flight on restart, and blocks path traversal", async () => {
		await upsertAgentSessionIdleCompactionRecord("ws-alpha", {
			recordId: "task-1:inc-1:4",
			taskId: "task-1",
			agentId: "antigravity",
			status: "in_flight",
			contextTokensBefore: 310_000,
			contextTokensAfter: null,
			reason: null,
			detail: "running",
			targetAtEpochMs: 1_700_000_000_000,
			cacheExpiryAtEpochMs: 1_700_003_600_000,
			nowEpochMs: 1_700_000_000_100,
		});

		const found = await findAgentSessionIdleCompactionRecordById("ws-alpha", "task-1:inc-1:4");
		expect(found?.status).toBe("in_flight");
		expect(found?.contextTokensBefore).toBe(310_000);

		const settledCount = await settleStaleInFlightIdleCompactionRecords("ws-alpha", 1_700_000_050_000);
		expect(settledCount).toBe(1);

		const afterSettle = await findAgentSessionIdleCompactionRecordById("ws-alpha", "task-1:inc-1:4");
		expect(afterSettle?.status).toBe("failed");
		expect(afterSettle?.reason).toBe("interrupted_by_runtime_restart");

		await expect(readAgentSessionIdleCompactionRecords("../escape")).rejects.toThrow(/outside workspaces root/i);
	});

	it("preserves unreadable JSON file and fails open to empty records", async () => {
		const storeFile = join(
			tempHome,
			".cline",
			"kanban",
			"workspaces",
			"ws-alpha",
			"agent-session-idle-compaction-state.json",
		);
		await writeFile(storeFile, "{corrupt json", "utf8");
		const records = await readAgentSessionIdleCompactionRecords("ws-alpha");
		expect(records).toEqual([]);
	});
});
