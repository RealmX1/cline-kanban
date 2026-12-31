import { expect, it, vi } from "vitest";
import { mutateWorkspaceTaskEditDrafts } from "@/runtime/task-edit-drafts-query";

const mutate = vi.hoisted(() => vi.fn(async () => ({ ok: true, drafts: null })));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({ runtime: { mutateWorkspaceTaskEditDrafts: { mutate } } }),
}));
it("本机与远端保存及迁移均兼容旧运行时，关闭值不写回原草稿", async () => {
	const draft = {
		taskId: "old01",
		prompt: "旧草稿",
		images: [],
		startInPlanMode: true,
		branchRef: "main",
		savedAt: 10,
	};
	const peer = "bbbbbbbbbbbb~project";
	const wire = { ...draft, autoReviewEnabled: false, autoReviewMode: "commit" };
	await mutateWorkspaceTaskEditDrafts(peer, { kind: "save_task_edit_draft", draft });
	expect(mutate).toHaveBeenLastCalledWith({ mutation: { kind: "save_task_edit_draft", draft: wire } });
	const legacy = { ...draft, autoReviewEnabled: true, autoReviewMode: "pr" };
	await mutateWorkspaceTaskEditDrafts(peer, {
		kind: "merge_task_edit_drafts_migrated_from_browser_local_storage",
		drafts: [legacy],
	});
	expect(mutate).toHaveBeenLastCalledWith({
		mutation: { kind: "merge_task_edit_drafts_migrated_from_browser_local_storage", drafts: [wire] },
	});
	await mutateWorkspaceTaskEditDrafts("local", { kind: "save_task_edit_draft", draft });
	expect(mutate).toHaveBeenLastCalledWith({ mutation: { kind: "save_task_edit_draft", draft: wire } });
	expect(draft).not.toHaveProperty("autoReviewEnabled");
});
