import { describe, it } from "vitest";
import { runAgentCommandUsageAnalysisVerificationClass } from "./agent-command-usage-analysis-test-helper";

describe("命令与内联脚本的离线分析（清单、重放与静态解析）", { timeout: 180_000 }, () => {
	it.each([
		["ManifestAndReplayTests", "固定输入、去重冲突、子集覆盖及重放恢复"],
		["ParserAndGoalEvidenceTests", "静态解析、目标证据、完整成本与公开导出隐私"],
	])("%s：%s", async (verificationClass) => {
		await runAgentCommandUsageAnalysisVerificationClass(verificationClass);
	});
});
