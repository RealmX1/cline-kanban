// 仅识别通知自带的程序声明和编号。改口补证另由原生转录回读核对完整正文摘要。
export function hasProgramNotificationHeader(text: string, idempotencyKey?: string): boolean {
	if (text.startsWith("【Kanban 工作监控】以下是生成摘要时的情况")) return true;
	const id = /^【改口通知 (N-[a-f0-9]{10})】\r?\n这是程序发的通知，不是用户亲手输入。/u.exec(text)?.[1];
	// 带键投递核对通知号。人工重排和历史回读可能只保留正文。
	return id !== undefined && (idempotencyKey === undefined || idempotencyKey.startsWith(`user-intent-${id}-`));
}
