import { describe, expect, it } from "vitest";
import type { RuntimeCrossProjectTaskSwitcherEntry } from "../../../src/core/api-contract";
import { groupViewingSystemEntries } from "../../../src/core/viewing-system-task-section-grouping";
import { applyViewingSystemDisplayOrderLock } from "./use-viewing-system-model";

const initiativeId = "11111111-1111-4111-8111-111111111111";

function entry(taskId: string, withInitiative = false): RuntimeCrossProjectTaskSwitcherEntry {
	return {
		taskId,
		title: taskId,
		agentId: "claude",
		createdAt: 1,
		lastOutputAt: null,
		lastSubstantiveOutputAt: null,
		turnOwner: null,
		liveness: "none",
		columnId: "review",
		userTurnKind: null,
		isParkedAwaitingDispatchedBackgroundWork: false,
		taskDescriptionLastUpdatedAt: 1,
		lastOpenedByUserAt: null,
		pinnedToTaskPinboardAt: 1,
		taskPinboardPinReason: null,
		...(withInitiative
			? { taskInitiative: { initiativeId, availability: "available", title: "Alpha", isArchived: false } }
			: {}),
	};
}

function group(entries: RuntimeCrossProjectTaskSwitcherEntry[]) {
	return groupViewingSystemEntries({
		groupingMode: "action_grouping",
		entriesInProjects: entries.map((entry) => ({ workspaceId: "ws", projectName: "ws", entry })),
		nowMs: 1,
		activityHorizonMs: null,
		timeOrderedSectionOrderingMode: "most_recent_conversation_progress_only",
	});
}

describe("Pinned display order lock", () => {
	it("新条目进入末尾锁定组，扁平导航与实际分组渲染保持同序", () => {
		const after = group([entry("a", true), entry("b"), entry("c", true)]);
		const locked = applyViewingSystemDisplayOrderLock(
			after,
			{
				configurationKey: "cfg",
				entryKeysInDisplayOrderBySectionId: { pinned: ["ws:a", "ws:b"] },
				entryGroupIdsInDisplayOrderBySectionId: { pinned: [`initiative:${initiativeId}`, "no_initiative"] },
				entryGroupIdByEntryKey: { "ws:a": `initiative:${initiativeId}`, "ws:b": "no_initiative" },
			},
			"cfg",
		);
		const pinned = locked.find((section) => section.id === "pinned");
		expect(pinned?.entries.map(({ entry }) => entry.taskId)).toEqual(["a", "b", "c"]);
		expect(pinned?.entryGroups?.map((group) => group.id)).toEqual([
			`initiative:${initiativeId}`,
			"no_initiative",
			"new_during_display_order_lock",
		]);
		expect(pinned?.entryGroups?.flatMap((group) => group.entries).map(({ entry }) => entry.taskId)).toEqual([
			"a",
			"b",
			"c",
		]);
	});

	it("组失去最后一个实时成员时仍保留锁定行与组头", () => {
		const after = group([entry("a"), entry("b")]);
		const locked = applyViewingSystemDisplayOrderLock(
			after,
			{
				configurationKey: "cfg",
				entryKeysInDisplayOrderBySectionId: { pinned: ["ws:a", "ws:b"] },
				entryGroupIdsInDisplayOrderBySectionId: { pinned: [`initiative:${initiativeId}`, "no_initiative"] },
				entryGroupIdByEntryKey: { "ws:a": `initiative:${initiativeId}`, "ws:b": "no_initiative" },
				entryGroupPresentationById: {
					[`initiative:${initiativeId}`]: {
						id: `initiative:${initiativeId}`,
						title: "Alpha",
						initiative: { initiativeId, availability: "available", title: "Alpha", isArchived: false },
						entries: [],
						dueEntryCount: 0,
					},
				},
			},
			"cfg",
		);
		const pinned = locked.find((section) => section.id === "pinned");
		expect(pinned?.entryGroups?.map((group) => group.id)).toEqual([`initiative:${initiativeId}`, "no_initiative"]);
		expect(pinned?.entries.map(({ entry }) => entry.taskId)).toEqual(["a", "b"]);
	});
});
