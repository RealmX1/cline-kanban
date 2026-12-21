import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { identity, monitoringItem } from "../../src/cockpit/projection";
import { collectItems, createCockpitService } from "../../src/cockpit/service";
import { readMonitoringProjection } from "../../src/dispatched-work-monitoring/monitoring-store";
import { pendingItemSchema } from "../../src/dispatched-work-monitoring/pending-item";
import { recordAgentRaisedPendingUserDecision } from "../../src/state/agent-raised-pending-user-decision-store";
import { getWorkspaceDirectoryPath } from "../../src/state/workspace-state";
import { withIsolatedWorkspaceHome } from "./isolated-workspace-home-fixture";

function notice() {
	return pendingItemSchema.parse({
		formatVersion: 1,
		id: "record",
		headline: "校对插图",
		category: "inform",
		subject: {
			instanceId: "home",
			workspaceId: null,
			taskId: null,
			taskCreatedAt: null,
			conversationSessionId: null,
		},
		source: { kind: "rule", ruleId: "message_not_delivered", originIncidentCode: "example" },
		confidence: "certain",
		evidence: [],
		firstDetectedAt: 101,
		detectedAt: 102,
		earliestSignAt: 100,
		lastObservedAt: 103,
		temporaryAction: { state: "none" },
		suggestedNextStep: "核对",
		suggestsNewTask: false,
		status: "open",
		mergeKey: "proof",
		occurrenceCount: 1,
		lastOccurrenceKey: "one",
		waitingOn: { party: "user" },
		facts: { variant: "delivery_unconfirmed" },
	});
}

describe.sequential("驾驶舱严格读取", () => {
	it("观察不换版，复发换发生，关闭后再开换外显身份，告知不进待决", () => {
		const p = notice();
		const a = monitoringItem(p, "home", 111);
		expect(a.section).toBe("notice");
		expect(a.deliveryOutcome).toBe("unknown");
		expect(monitoringItem({ ...p, lastObservedAt: 999 }, "home", 1000).revision).toBe(a.revision);
		const b = monitoringItem(
			{ ...p, occurrenceCount: 2, lastOccurrenceKey: "two", facts: { variant: "proven_not_written" } },
			"home",
			222,
		);
		expect(b.itemId).toBe(a.itemId);
		expect(b.occurrenceId).not.toBe(a.occurrenceId);
		expect(b.deliveryOutcome).toBe("not_delivered");
		expect(monitoringItem({ ...p, reopenedGeneration: "another" }, "home", 300).itemId).not.toBe(a.itemId);
	});
	it("超过 500 条仍完整计数，旧修订与错误发生不可跳转", async () => {
		const items = Array.from({ length: 503 }, (_, i) => monitoringItem({ ...notice(), id: String(i) }, "home", 210));
		const service = createCockpitService(async () => ({ items, sources: [] }));
		const list = await service.listItems({ section: "notice" });
		expect(list.counts.notice).toBe(503);
		expect((await service.listItems({ section: "notice", offset: 500, version: list.version })).rows).toHaveLength(3);
		expect((await service.listItems({ section: "notice", offset: 49, version: list.version })).offset).toBe(0);
		expect((await service.listItems({ around: items[501]?.itemId })).offset).toBe(500);
		const itemId = items[0]?.itemId ?? "";
		expect(await service.getItem({ itemId, revision: identity("changed") })).toBeNull();
		expect(await service.getItem({ itemId, occurrenceId: identity("different") })).toBeNull();
	});
	it("两项目同名提问不合并，损坏不会保全写盘或清空其他项目", async () =>
		withIsolatedWorkspaceHome(async (register) => {
			const first = await register("studio");
			const second = await register("library");
			for (const { workspaceId } of [first, second])
				await recordAgentRaisedPendingUserDecision(workspaceId, {
					workspaceId,
					taskId: "book",
					decisionId: "cover",
					decisionKind: "ordinary_user_question",
					agentId: "claude",
					sessionTransport: "pty_terminal",
					questionMarkdown: "选哪张封面？",
					options: [],
					allowsFreeformAnswer: true,
					askedAt: 100,
					graceDeadlineAt: null,
					originRuntimeSessionIncarnationId: null,
					originTurnSequence: 1,
					sourceHarnessSignal: "example",
				});
			const load = () => collectItems(() => []);
			const list = await load();
			const ids = list.items.filter((i) => i.source === "native").map((i) => i.itemId);
			expect(new Set(ids).size).toBe(2);
			const dir = getWorkspaceDirectoryPath(first.workspaceId);
			const file = join(dir, "agent-raised-pending-user-decisions.json");
			await writeFile(file, "{");
			const before = await readdir(dir);
			const result = await load();
			expect(result.sources).toContainEqual(
				expect.objectContaining({ workspaceId: first.workspaceId, status: "unavailable" }),
			);
			expect(result.items.some((i) => i.workspaceId === second.workspaceId)).toBe(true);
			expect(await readFile(file, "utf8")).toBe("{");
			expect(await readdir(dir)).toEqual(before);
			await writeFile(join(dir, "pending-items.json"), "null");
			await expect(readMonitoringProjection(dir)).rejects.toThrow();
			expect(await readFile(join(dir, "pending-items.json"), "utf8")).toBe("null");
		}));
});
