import { referenceRelationModelingDraftSchema } from "@runtime-work-unit-relation-modeling-api-contract";
import { describe, expect, it } from "vitest";
import { buildRelatedTaskCreationDraftSeed } from "@/components/task-creation-draft-seed";

describe("buildRelatedTaskCreationDraftSeed", () => {
	it("基于来源任务构造空标题/空正文并预挂一条合法泛相关草稿的种子", () => {
		const seed = buildRelatedTaskCreationDraftSeed({
			workUnitType: "kanban_board_card",
			workspaceId: "project-alpha",
			taskId: "ab12c",
			taskIncarnationCreatedAtEpochMs: 1_700_000_000_000,
		});

		expect(seed.initializationId.length).toBeGreaterThan(0);
		expect(seed.workspaceId).toBe("project-alpha");
		expect(seed.title).toBe("");
		expect(seed.prompt).toBe("");
		expect(seed.referenceRelationDrafts).toHaveLength(1);

		const parsedDraft = referenceRelationModelingDraftSchema.parse(seed.referenceRelationDrafts[0]);
		expect(parsedDraft).toMatchObject({
			replacesRelationId: null,
			expectedAssertedRelationStateVersion: null,
			counterpartWorkUnit: {
				workUnitType: "kanban_board_card",
				workspaceId: "project-alpha",
				taskId: "ab12c",
				taskIncarnationCreatedAtEpochMs: 1_700_000_000_000,
			},
			relationKind: "reference_is_generally_related_with",
			currentTaskIsStatementSubject: true,
			relationAssertionRationaleOneSentence: "",
			relationAssertionEvidencePointers: [],
			assertedRelationKindSpecificAttributes: {},
		});
	});
});
