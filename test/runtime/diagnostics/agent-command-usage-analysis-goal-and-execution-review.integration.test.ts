import { describe, it } from "vitest";
import { runAgentCommandUsageAnalysisVerificationClass } from "./agent-command-usage-analysis-test-helper";

describe("命令与内联脚本的离线分析（受控目标语义与执行结果关联）", { timeout: 180_000 }, () => {
	it.each([
		["ControlledGoalRecipeTests", "JSON字段、会话绑定快照与Unicode证据的受控语义对照"],
		["ExecutionResultReviewTests", "真实调用与结果回执关联、版本分离、冲突及冻结恢复"],
	])("%s：%s", async (verificationClass) => {
		await runAgentCommandUsageAnalysisVerificationClass(verificationClass);
	});
});
