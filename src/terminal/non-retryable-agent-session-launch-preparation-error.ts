// 启动准备阶段在尚未产生外部副作用前已确定的不可重试错误（如低版本 harness 缺少必需能力、来源已变化）。
// 调用方据此将创建记录直接置为 failed，而不是留在 reserved 阻塞表单并持续后台重试。
export class NonRetryableAgentSessionLaunchPreparationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "NonRetryableAgentSessionLaunchPreparationError";
	}
}
