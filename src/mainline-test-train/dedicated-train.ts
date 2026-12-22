import { fetchPublicMain, publicMainRef } from "../cross-device-sync/public-first";
import { tryRunGit } from "../validation-cache/validation-cache-io";
import { type IdleDispatchPolicyInput, resolveIdleDispatchPolicy } from "./base-branch-sync-validation-planner";

/** 专机只改变调度。仓库里的测试策略对象仍用于跨机核验严格绿证。 */
export function isDedicatedTrain(repositoryPath: string, baseRef: string): boolean {
	return (
		(baseRef === "main" || baseRef === "refs/heads/main") &&
		tryRunGit(repositoryPath, ["config", "--local", "--bool", "--get-all", "kanban.mainlineTestTrain.dedicated"]) ===
			"true"
	);
}

export function trainDispatchPolicy(dedicated: boolean, policy?: IdleDispatchPolicyInput) {
	const resolved = resolveIdleDispatchPolicy(policy);
	return dedicated ? { ...resolved, minimumEffectiveCommits: 1 } : resolved;
}

/** 只前移已核验的公开引用，不触碰主工作树。刷新故障不改写已完成的测试结论。 */
export async function refreshAfterTrain(
	repositoryPath: string,
	baseRef: string,
): Promise<{ message: string; blocked: boolean } | null> {
	try {
		const ref = await publicMainRef(repositoryPath, baseRef);
		if (!ref) return { message: "未启用 Public-first，仅读取本地主线", blocked: false };
		return (await fetchPublicMain(repositoryPath, ref)) ? null : { message: "公开主线刷新失败或超时", blocked: true };
	} catch (error) {
		return { message: error instanceof Error ? error.message : "无法核验公开主线", blocked: true };
	}
}
