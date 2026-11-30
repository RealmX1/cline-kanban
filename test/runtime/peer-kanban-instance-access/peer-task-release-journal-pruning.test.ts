import { describe, expect, it } from "vitest";

import {
	type PeerTaskReleaseJournal,
	type PeerTaskReleaseRecord,
	withReplacedPeerTaskReleaseRecord,
} from "../../../src/peer-kanban-instance-access/peer-task-release/peer-task-release-journal";

// 日志里终态记录的保留上限（与实现一致）。
const RETAINED_SETTLED_RELEASE_RECORDS = 2_000;

function settledRecord(index: number, overrides: Partial<PeerTaskReleaseRecord> = {}): PeerTaskReleaseRecord {
	return {
		releaseKey: `release-${index}`,
		phase: "released",
		acknowledgedAtEpochMs: 1,
		claimedTaskOnPeerInstance: { workspaceId: "target", taskId: `tgt${index}`, taskIncarnationCreatedAtEpochMs: 5 },
		continuationLedgerEventRecordedAtEpochMs: 2,
		updatedAtEpochMs: index,
		...overrides,
	} as unknown as PeerTaskReleaseRecord;
}

describe("迁出日志裁剪", () => {
	it("已确认但「由另一实例接续」还没记进账本的记录不裁剪；记上之后按最旧的先裁", () => {
		const waitingForContinuationEvent = settledRecord(0, { continuationLedgerEventRecordedAtEpochMs: null });
		const journal: PeerTaskReleaseJournal = {
			schemaVersion: 1,
			releases: [
				waitingForContinuationEvent,
				// 可裁剪的比上限多一条。
				...Array.from({ length: RETAINED_SETTLED_RELEASE_RECORDS + 1 }, (_, index) => settledRecord(index + 1)),
			],
		};
		const next = withReplacedPeerTaskReleaseRecord(journal, settledRecord(RETAINED_SETTLED_RELEASE_RECORDS + 2));
		const keys = new Set(next.releases.map((record) => record.releaseKey));
		// 最旧的那条还在等接续事件：留着；超出上限的一条从可裁剪的里面按最旧裁掉。
		expect(keys.has("release-0")).toBe(true);
		expect(keys.has("release-1")).toBe(false);
		expect(keys.has(`release-${RETAINED_SETTLED_RELEASE_RECORDS + 2}`)).toBe(true);
		expect(next.releases).toHaveLength(RETAINED_SETTLED_RELEASE_RECORDS + 2);
	});

	it("没有接续卡的已迁出记录（旧版本写的）不等接续事件，照常按最旧裁", () => {
		const journal: PeerTaskReleaseJournal = {
			schemaVersion: 1,
			releases: [
				settledRecord(0, { claimedTaskOnPeerInstance: null, continuationLedgerEventRecordedAtEpochMs: null }),
				...Array.from({ length: RETAINED_SETTLED_RELEASE_RECORDS }, (_, index) => settledRecord(index + 1)),
			],
		};
		const next = withReplacedPeerTaskReleaseRecord(journal, settledRecord(RETAINED_SETTLED_RELEASE_RECORDS + 1));
		expect(next.releases.some((record) => record.releaseKey === "release-0")).toBe(false);
	});
});
