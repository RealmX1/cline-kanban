import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createHandling } from "../../src/cockpit/handling";
import { reviewItem } from "../../src/cockpit/projection";
import { confirmAnswer, handlingDirectory, storeEvidence, updateReceipt } from "../../src/cockpit/records";
import { runtimeBoardCardSchema } from "../../src/core/api-contract";
import type { CockpitEvidence } from "../../src/core/cockpit-contract";
import { collectCockpitRecord } from "../../src/user-intent-records/kanban-host-access";
import {
	createRecordsStorage,
	type RecordsStorage,
	readRecordLines,
	recordsPaths,
} from "../../src/user-intent-records/records-storage";
import { loadUtteranceIndex } from "../../src/user-intent-records/utterance-index";
import { withIsolatedWorkspaceHome } from "./isolated-workspace-home-fixture";

function answer(instanceId: string | null): CockpitEvidence {
	const target = {
		requestId: randomUUID(),
		itemId: "sample",
		occurrenceId: "first",
		channel: "cockpit" as const,
	};
	return {
		actor: { kind: "browser", instanceId, sessionId: "sample-session" },
		receipt: {
			...target,
			recordId: randomUUID(),
			revision: "v1",
			handlingVersion: "second",
			recordedAt: 100,
			kind: "answer",
			result: "recorded",
			deliveryOutcome: "pending",
		},
		action: {
			...target,
			expectedRevision: "v1",
			expectedHandlingVersion: "first",
			kind: "answer",
			questionId: "sample-question",
			orderedQuestionAnswers: [{ decisionQuestionId: "format", selectedOptionIds: ["table"], freeformText: null }],
		},
		question: "选择导出格式",
		answers: [
			{
				question: "用哪种格式？",
				options: [
					{ optionId: "table", label: "表格" },
					{ optionId: "text", label: "纯文本" },
				],
				labels: ["表格"],
				text: null,
			},
		],
	};
}

async function withEvidenceStore(run: (storage: RecordsStorage) => Promise<void>) {
	const originalHome = homedir();
	await withIsolatedWorkspaceHome(async () => {
		const home = homedir();
		expect(home).not.toBe(originalHome);
		expect(handlingDirectory()).toBe(join(home, ".cline", "kanban", "cockpit"));
		vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(home, "relations"));
		try {
			await run(createRecordsStorage(join(home, "intent")));
		} finally {
			vi.unstubAllEnvs();
		}
	});
}
it("从驾驶舱私有库按号读取，确认后只收一次，缺所属实例、未受理取消均不收", async () => {
	await withEvidenceStore(async (storage) => {
		const evidence = answer("local");
		const { recordId, requestId } = evidence.receipt;
		const collect = (id: string) => collectCockpitRecord(storage, id);
		expect(await collect(recordId)).toBe("unavailable");
		storeEvidence(evidence, "sample-workspace");
		expect(await collect(recordId)).toBe("unavailable");
		confirmAnswer(requestId);
		expect(await collect(recordId)).toBe("collected");
		updateReceipt({ ...evidence.receipt, deliveryOutcome: "delivered" });
		expect(await collect(recordId)).toBe("duplicate");
		updateReceipt({ ...evidence.receipt, result: "superseded", deliveryOutcome: "unknown" });
		expect(await collect(recordId)).toBe("duplicate");

		const missing = answer(null);
		storeEvidence(missing, "sample-workspace");
		confirmAnswer(missing.receipt.requestId);
		expect(await collect(missing.receipt.recordId)).toBe("missing_instance");
		const cancelled = answer("local");
		const { itemId, occurrenceId, channel } = cancelled.receipt;
		storeEvidence({
			...cancelled,
			question: null,
			answers: [],
			action: {
				kind: "cancelUnreceived",
				itemId,
				occurrenceId,
				channel,
				requestId: cancelled.receipt.requestId,
				expectedRevision: "v1",
				expectedHandlingVersion: "first",
			},
			receipt: {
				...cancelled.receipt,
				kind: "cancelUnreceived",
				result: "cancelled",
				deliveryOutcome: "not_applicable",
			},
		});
		expect(await collect(cancelled.receipt.recordId)).toBe("unavailable");
		const { records } = await readRecordLines(recordsPaths.browserSubmissions(storage.rootDirectory));
		expect(records).toMatchObject([
			{
				recordId,
				instanceId: "local",
				answerPrompt: "选择导出格式",
				entries: [{ question: { revision: "v1", options: ["表格", "纯文本"], selectedOptionIds: ["table"] } }],
			},
		]);
		expect((await loadUtteranceIndex(storage)).utterances.map((u) => u.text)).toEqual(["表格"]);
	});
});

it("本人入口写入的留中只记处理，评论按原版本收录；坏证据向上抛错", async () => {
	await withEvidenceStore(async (storage) => {
		const card = runtimeBoardCardSchema.parse({
			id: "sample",
			title: "核对样例",
			prompt: "样例",
			baseRef: "main",
			startInPlanMode: true,
			createdAt: 1,
			updatedAt: 1,
		});
		const item = reviewItem("sample-workspace", card, "sample-session", null, 123);
		item.capabilities = ["comment", "hold"];
		const handling = createHandling(async () => ({ items: [item] }));
		const target = {
			itemId: item.itemId,
			occurrenceId: item.occurrenceId,
			expectedRevision: item.revision,
			expectedHandlingVersion: item.handlingVersion,
			channel: "cockpit" as const,
		};
		const held = await handling.handleItem(
			{ ...target, kind: "hold", requestId: randomUUID(), revisitAt: Date.now() + 3600000, timeZone: "UTC" },
			"browser",
		);
		expect(await collectCockpitRecord(storage, held.recordId)).toBe("ignored");
		const comment = await handling.handleItem(
			{ ...target, kind: "comment", requestId: randomUUID(), text: "复核示例" },
			"browser",
		);
		expect(await collectCockpitRecord(storage, comment.recordId)).toBe("collected");
		const { records } = await readRecordLines(recordsPaths.browserSubmissions(storage.rootDirectory));
		expect(records).toMatchObject([
			{ recordId: comment.recordId, commentTarget: { revision: item.revision }, entries: [{ text: "复核示例" }] },
		]);
		updateReceipt({ ...comment, handlingVersion: "" });
		await expect(collectCockpitRecord(storage, comment.recordId)).rejects.toThrow();
		expect((await loadUtteranceIndex(storage)).utterances).toHaveLength(1);
	});
});
