import { TRPCClientError } from "@trpc/client";
import { useEffect, useReducer, useState } from "react";

import { useTaskCreationTargetLiveAvailability } from "@/components/task-creation-target-live-availability";
import type { RuntimeGitRepositoryInfo } from "@/runtime/types";
import { fetchTaskEditorBranchSource } from "@/runtime/workspace-state-query";

export interface TaskBranchLoad {
	status: "loading" | "loaded" | "failed" | "denied";
	defaultUnknown?: boolean;
	failureReason?: string;
	retry: () => void;
}

/** 读取其他项目或浮窗缺失的来源分支。读取失败时保留卡上或记住的 base ref。 */
export function useGitRepositoryInfoOfOtherProjectForTaskEditorDialog(otherProjectWorkspaceId: string | null): {
	gitRepositoryInfoOfOtherProject: RuntimeGitRepositoryInfo | null;
	branchLoad: TaskBranchLoad | null;
} {
	const availability = useTaskCreationTargetLiveAvailability();
	const supportsInfo =
		!!otherProjectWorkspaceId && availability?.get(otherProjectWorkspaceId)?.supportsGitRepositoryInfo === true;
	const [attempt, retry] = useReducer((value: number) => value + 1, 0);
	const [loaded, setLoaded] = useState<{
		workspaceId: string;
		attempt: number;
		supportsInfo: boolean;
		git: RuntimeGitRepositoryInfo | null;
		failureReason?: string;
		denied?: boolean;
		defaultUnknown?: boolean;
	} | null>(null);

	useEffect(() => {
		setLoaded(null);
		if (!otherProjectWorkspaceId) return;
		const controller = new AbortController();
		fetchTaskEditorBranchSource(otherProjectWorkspaceId, controller.signal, supportsInfo).then(
			(source) => {
				if (!controller.signal.aborted)
					setLoaded({
						workspaceId: otherProjectWorkspaceId,
						attempt,
						supportsInfo,
						git: source.git,
						defaultUnknown: source.defaultUnknown,
					});
			},
			(error: unknown) => {
				if (controller.signal.aborted) return;
				// 不显示来自对端的原始错误（可能含有路径和端口）。
				const code = error instanceof TRPCClientError ? error.data?.code : null;
				const denied = code === "FORBIDDEN" || code === "UNAUTHORIZED";
				const failureReason = denied
					? "没有读取权限。"
					: code === "GATEWAY_TIMEOUT" || code === "TIMEOUT"
						? "请求超时。"
						: "未能取得项目的 Git 信息。";
				setLoaded({
					workspaceId: otherProjectWorkspaceId,
					attempt,
					supportsInfo,
					git: null,
					denied,
					failureReason,
				});
			},
		);
		return () => controller.abort();
	}, [otherProjectWorkspaceId, attempt, supportsInfo]);

	const result =
		loaded?.workspaceId === otherProjectWorkspaceId &&
		loaded.attempt === attempt &&
		loaded.supportsInfo === supportsInfo
			? loaded
			: null;
	return {
		gitRepositoryInfoOfOtherProject: result?.git ?? null,
		branchLoad: otherProjectWorkspaceId
			? {
					status: !result ? "loading" : result.git ? "loaded" : result.denied ? "denied" : "failed",
					defaultUnknown: result?.defaultUnknown,
					failureReason: result?.failureReason,
					retry,
				}
			: null,
	};
}
