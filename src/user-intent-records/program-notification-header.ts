// 改口补证同时核对首行通知号和完整正文摘要。这两种通知已自带程序声明。
export function hasProgramNotificationHeader(text: string): boolean {
	return (
		text.startsWith("【Kanban 工作监控】以下是生成摘要时的情况") ||
		/^【改口通知 N-[a-f0-9]{10}】\r?\n这是程序发的通知，不是用户亲手输入。/u.test(text)
	);
}
