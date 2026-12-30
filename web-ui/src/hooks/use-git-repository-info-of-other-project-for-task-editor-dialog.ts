import { useEffect, useReducer, useState } from "react";

import type { RuntimeGitRepositoryInfo } from "@/runtime/types";
import { fetchWorkspaceState } from "@/runtime/workspace-state-query";

export interface TaskBranchLoad {
	status: "loading" | "loaded" | "failed";
	retry: () => void;
}

/** 读取其他项目或浮窗缺失的来源分支。读取失败时保留卡上或记住的 base ref。 */
export function useGitRepositoryInfoOfOtherProjectForTaskEditorDialog(otherProjectWorkspaceId: string | null): {
	gitRepositoryInfoOfOtherProject: RuntimeGitRepositoryInfo | null;
	branchLoad: TaskBranchLoad | null;
} {
	const [attempt, retry] = useReducer((value: number) => value + 1, 0);
	const [loaded, setLoaded] = useState<{
		workspaceId: string;
		attempt: number;
		git: RuntimeGitRepositoryInfo | null;
	} | null>(null);

	useEffect(() => {
		setLoaded(null);
		if (!otherProjectWorkspaceId) return;
		const controller = new AbortController();
		const finish = (git: RuntimeGitRepositoryInfo | null) => {
			if (!controller.signal.aborted) setLoaded({ workspaceId: otherProjectWorkspaceId, attempt, git });
		};
		fetchWorkspaceState(otherProjectWorkspaceId, controller.signal).then(
			(state) => finish(state.git),
			() => finish(null),
		);
		return () => controller.abort();
	}, [otherProjectWorkspaceId, attempt]);

	const result = loaded?.workspaceId === otherProjectWorkspaceId && loaded.attempt === attempt ? loaded : null;
	return {
		gitRepositoryInfoOfOtherProject: result?.git ?? null,
		branchLoad: otherProjectWorkspaceId
			? { status: !result ? "loading" : result.git ? "loaded" : "failed", retry }
			: null,
	};
}
