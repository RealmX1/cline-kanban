// 消费端按 code 分类。已有拒因保留原 message，新增拒因须由消费端显式接入。detail 不含原生正文或工具参数。
const messages = {
	history_record_too_large: "父转录单条记录超过 8 MiB",
	host_version_mismatch: "控制握手与绑定的可执行文件版本不一致或缺证",
	source_changed: "原生绑定已变化",
	parent_usage_unavailable: "缺少可交叉核验的父轮、配置或单次用量",
	parent_cache_unverified: "父输入规模或最近自然热读不满足实测条件",
	window_too_small: "真实上下文不足以容纳分身请求",
	cache_expired: "父缓存已过期或缺少时间证据",
	tool_profile_changed: "实际分身工具目录与父会话不一致",
} as const;

export class HotForkRejection extends Error {
	readonly detail: string;
	constructor(
		readonly code: keyof typeof messages,
		detail?: string,
	) {
		super(messages[code]);
		this.name = "HotForkRejection";
		this.detail = detail ?? messages[code];
	}
}

export class ParentNotReadyError extends Error {
	constructor(message = "原生父回合尚未进入空闲边界，未提交分身请求") {
		super(message);
	}
}
