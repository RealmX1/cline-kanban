import { describe, it } from "vitest";
import { runAgentCommandUsageAnalysisVerificationClass } from "./agent-command-usage-analysis-test-helper";

describe("命令与内联脚本的离线分析（三维交互汇总与发现边界）", { timeout: 180_000 }, () => {
	it.each([
		["AgentInteractionSummaryAndBatchTests", "三维负担、精炼回执、批量独立结果及重放完整性"],
		["DiscoveryAndBoundaryTests", "仓内入口、目录冻结、写入归属与未知覆盖"],
	])("%s：%s", async (verificationClass) => {
		await runAgentCommandUsageAnalysisVerificationClass(verificationClass);
	});
});
