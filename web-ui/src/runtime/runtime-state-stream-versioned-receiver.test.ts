import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeStateStreamVersionedReceiver } from "@/runtime/runtime-state-stream-versioned-receiver";
import type { RuntimeStateStreamMessage } from "@/runtime/types";

const generation = "00000000-0000-4000-8000-000000000001";
const snapshot: RuntimeStateStreamMessage = {
	type: "state_snapshot_v2",
	runtimeGenerationId: generation,
	workspaceId: null,
	sequenceNumber: 1,
	snapshot: {
		type: "snapshot",
		currentProjectId: null,
		projects: [],
		workspaceState: null,
		workspaceMetadata: null,
		notificationLog: [],
	},
};
const delta: RuntimeStateStreamMessage = {
	type: "state_delta_v2",
	runtimeGenerationId: generation,
	workspaceId: null,
	previousSequenceNumber: 1,
	sequenceNumber: 2,
	update: {
		type: "projects_patch",
		currentProjectId: null,
		projects: { upserts: [], removedKeys: [] },
		projectDetails: [],
	},
};
afterEach(() => vi.useRealTimers());

describe("状态流 v2 有界恢复", () => {
	it("缺看板的首帧须明确标记项目不可用", () => {
		const send = vi.fn();
		const receiver = new RuntimeStateStreamVersionedReceiver(send, vi.fn());
		const project = {
			id: "project-a",
			path: "/tmp/project-a",
			name: "project-a",
			taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
			availability: { status: "available" as const },
			inProgressTaskDetails: [],
			crossProjectTaskSwitcherEntries: [],
		};
		const incompleteSnapshot = {
			...snapshot,
			workspaceId: project.id,
			snapshot: { ...snapshot.snapshot, currentProjectId: project.id, projects: [project] },
		};
		expect(receiver.receive(incompleteSnapshot)).toBeNull();
		expect(
			receiver.receive({ ...incompleteSnapshot, snapshot: { ...incompleteSnapshot.snapshot, projects: [] } }),
		).toBeNull();
		expect(send).toHaveBeenCalledWith({ type: "request_state_snapshot_v2" });
		const unavailableSnapshot: RuntimeStateStreamMessage = {
			...incompleteSnapshot,
			snapshot: {
				...incompleteSnapshot.snapshot,
				projects: [{ ...project, availability: { status: "unavailable", reason: "project_path_missing" } }],
			},
		};
		expect(receiver.receive(unavailableSnapshot)?.type).toBe("snapshot");
		receiver.dispose();
	});

	it("首帧失败的同一连接最多补证三次，成功快照清理补证状态", async () => {
		vi.useFakeTimers();
		const send = vi.fn();
		const reportError = vi.fn();
		const reportExhausted = vi.fn();
		const receiver = new RuntimeStateStreamVersionedReceiver(send, reportError, reportExhausted);
		const sourceVersion = {
			type: "state_version_v2",
			runtimeGenerationId: generation,
			workspaceId: null,
			sequenceNumber: 1,
		} as const;
		receiver.recoverMissingInitialSnapshot();
		receiver.recoverMissingInitialSnapshot();
		receiver.receive(sourceVersion);
		await vi.advanceTimersByTimeAsync(20_000);
		expect(send).toHaveBeenCalledTimes(3);
		expect(reportExhausted).toHaveBeenCalledOnce();
		receiver.resumeRecoveryAfterScopeChange();
		receiver.receive(sourceVersion);
		expect(send).toHaveBeenCalledTimes(3);
		receiver.receive({ ...sourceVersion, sequenceNumber: 2 });
		expect(send).toHaveBeenCalledTimes(4);
		expect(receiver.receive({ ...snapshot, sequenceNumber: 3 })?.type).toBe("snapshot");
		await vi.advanceTimersByTimeAsync(20_000);
		receiver.recoverMissingInitialSnapshot();
		expect(send).toHaveBeenCalledTimes(4);
		receiver.dispose();
	});

	it("已加载后第三次补证尚在等待时记录新来源，超时后自动接续", async () => {
		vi.useFakeTimers();
		const send = vi.fn();
		const receiver = new RuntimeStateStreamVersionedReceiver(send, vi.fn());
		receiver.receive(snapshot);
		receiver.receive({ ...delta, previousSequenceNumber: 3, sequenceNumber: 4 });
		await vi.advanceTimersByTimeAsync(10_000);
		expect(send).toHaveBeenCalledTimes(3);
		receiver.receive({
			type: "state_version_v2",
			runtimeGenerationId: generation,
			workspaceId: null,
			sequenceNumber: 5,
		});
		await vi.advanceTimersByTimeAsync(5_000);
		expect(send).toHaveBeenCalledTimes(4);
		await vi.advanceTimersByTimeAsync(20_000);
		expect(send).toHaveBeenCalledTimes(6);
		receiver.dispose();
	});

	it("旧协议首帧抵达后取消缺基线补证，后续普通错误不会触发 v2 请求", async () => {
		vi.useFakeTimers();
		const send = vi.fn();
		const receiver = new RuntimeStateStreamVersionedReceiver(send, vi.fn());
		receiver.recoverMissingInitialSnapshot();
		expect(receiver.receive(snapshot.snapshot)).toBe(snapshot.snapshot);
		receiver.recoverMissingInitialSnapshot();
		receiver.resumeRecoveryAfterScopeChange();
		await vi.advanceTimersByTimeAsync(20_000);
		expect(send).toHaveBeenCalledTimes(1);
		receiver.dispose();
	});

	it("有序应用，缺口暂停应用并补快照；三次后等待新来源证据", async () => {
		vi.useFakeTimers();
		const send = vi.fn();
		const receiver = new RuntimeStateStreamVersionedReceiver(send, vi.fn());
		expect(receiver.receive(snapshot)?.type).toBe("snapshot");
		expect(receiver.receive(delta)?.type).toBe("projects_updated");
		const gap = { ...delta, previousSequenceNumber: 3, sequenceNumber: 4 };
		expect(receiver.receive(gap)).toBeNull();
		await vi.advanceTimersByTimeAsync(20_000);
		expect(send).toHaveBeenCalledTimes(3);
		receiver.receive(gap);
		expect(send).toHaveBeenCalledTimes(3);
		receiver.receive({ ...gap, previousSequenceNumber: 4, sequenceNumber: 5 });
		expect(send).toHaveBeenCalledTimes(4);
		expect(receiver.receive({ ...snapshot, sequenceNumber: 6 })?.type).toBe("snapshot");
		receiver.confirmVersion();
		expect(send).toHaveBeenLastCalledWith({
			type: "confirm_state_version_v2",
			runtimeGenerationId: generation,
			sequenceNumber: 6,
		});
		receiver.dispose();
	});
	it("运行时代际变化先补基线，旧协议保持兼容", () => {
		const send = vi.fn();
		const receiver = new RuntimeStateStreamVersionedReceiver(send, vi.fn());
		receiver.receive(snapshot);
		expect(receiver.receive({ ...delta, runtimeGenerationId: "00000000-0000-4000-8000-000000000002" })).toBeNull();
		expect(send).toHaveBeenCalledWith({ type: "request_state_snapshot_v2" });
		const legacy = { type: "projects_updated" as const, currentProjectId: null, projects: [] };
		expect(receiver.receive(legacy)).toBe(legacy);
		receiver.dispose();
	});

	it("缺字段的项目增量保留缓存内容但显式标记非权威", () => {
		const receiver = new RuntimeStateStreamVersionedReceiver(vi.fn(), vi.fn());
		receiver.receive({
			...snapshot,
			snapshot: { ...snapshot.snapshot, initiatives: [] },
		});
		const output = receiver.receive({
			...delta,
			update: {
				type: "projects_patch" as const,
				currentProjectId: null,
				projects: { upserts: [], removedKeys: [] },
				projectDetails: [],
				initiativeSnapshotIsAuthoritative: false,
			},
		});
		expect(output).toMatchObject({
			type: "projects_updated",
			initiatives: [],
			initiativeSnapshotIsAuthoritative: false,
		});
		receiver.dispose();
	});
});
