/** 按用例核对，避免混合文件的普通用例通过时掩盖打包用例缺失。 */
export interface PackagedTarget {
	file: string;
	cli?: string;
	automatic?: boolean;
	soak?: boolean;
	names: readonly string[];
	filtered?: string;
}

export const packagedTargets: readonly PackagedTarget[] = [
	{
		file: "test/integration/all-projects-task-group-query-and-monitor.integration.test.ts",
		cli: "KANBAN_TASK_GROUP_QUERY_TEST_PACKAGED_CLI_PATH",
		names: [
			"全项目分组查询与监控的真实读路径 损坏看板、会话和最近打开记录均返回不完整，修复后自动恢复；查询不创建运行时会话",
			"全项目分组查询与监控的真实读路径 严格会话读取识别同尺寸保留 mtime 的原子替换，并在恢复后重新读取",
			"全项目分组查询与监控的真实读路径 严格会话读取识别同尺寸保留 mtime 的原位损坏，并在恢复后重新读取",
			"全项目分组查询与监控的真实读路径 严格查询拒绝 board.json 正文 null，即使宽松读取已缓存空数据；修复后自动恢复",
			"全项目分组查询与监控的真实读路径 严格查询拒绝 sessions.json 正文 null，即使宽松读取已缓存空数据；修复后自动恢复",
			"全项目分组查询与监控的真实读路径 严格查询拒绝 index.json 正文 null，即使宽松读取已缓存空数据；修复后自动恢复",
			"全项目分组查询与监控的真实读路径 严格查询将尚未建立 index、board 和 sessions 文件的项目视为有效空数据，且不创建文件或会话",
			"全项目分组查询与监控的真实读路径 真实暂停读取的 pipe 在快照、停止事件及最终排空时均可中断，第二次信号保留首次退出码",
			"全项目分组查询与监控的真实读路径 真实 CLI 大输出保持完整，监控越过命令硬超时并跨 runtime 重启恢复，SIGTERM 正常退出",
		],
	},
	{
		file: "test/integration/automatic-agent-failure-continuation-packaged-runtime.integration.test.ts",
		automatic: true,
		names: ["隔离打包实例提供独立容量设置、episode 动作和 CLI 等待分组"],
	},
	{
		file: "test/integration/cline-agent-retirement-packaged-runtime.integration.test.ts",
		cli: "KANBAN_CLINE_AGENT_RETIREMENT_PACKAGED_RUNTIME_CLI_PATH",
		names: ["打包运行时跨重启保留旧 Cline 数据，通过 TLS 拒绝手动、fork 和自动执行"],
	},
	{
		file: "test/integration/codex-native-control-host-packaged-runtime-adoption.integration.test.ts",
		cli: "KANBAN_CODEX_CONTROL_HOST_PACKAGED_RUNTIME_CLI_PATH",
		names: [
			"打包 runtime 的 Codex 独享控制宿主接管 'responsive-children' / 'SIGKILL'：多进程与原生身份连续，刷新只清理所属代",
			"打包 runtime 的 Codex 独享控制宿主接管 'responsive-children' / 'SIGTERM'：多进程与原生身份连续，刷新只清理所属代",
			"打包 runtime 的 Codex 独享控制宿主接管 'responsive-children' / 'planned_handover'：多进程与原生身份连续，刷新只清理所属代",
			"打包 runtime 的 Codex 独享控制宿主接管 'children-ignore-stop-signals' / 'SIGKILL'：多进程与原生身份连续，刷新只清理所属代",
			"打包 runtime 的 Codex 独享控制宿主接管 'children-ignore-stop-signals' / 'SIGTERM'：多进程与原生身份连续，刷新只清理所属代",
			"打包 runtime 的 Codex 独享控制宿主接管 'children-ignore-stop-signals' / 'planned_handover'：多进程与原生身份连续，刷新只清理所属代",
		],
	},
	{
		file: "test/integration/duplicate-project-consolidation-packaged-runtime.integration.test.ts",
		cli: "KANBAN_DUPLICATE_PROJECT_CONSOLIDATION_PACKAGED_CLI_PATH",
		names: ["真实打包runtime：HTTP受理、捕获后崩溃、后台恢复并保留身份、问题和Stop"],
	},
	{
		file: "test/integration/kanban-background-resource-fixed-workload-soak.integration.test.ts",
		soak: true,
		names: ["打包运行时固定工作量资源观察 固定一百张卡、每三十秒一次变更和一／四客户端切换，记录内存与清理结果"],
	},
	{
		file: "test/integration/malformed-websocket-upgrade-runtime-survival.integration.test.ts",
		cli: "KANBAN_MALFORMED_WEBSOCKET_UPGRADE_PACKAGED_RUNTIME_CLI_PATH",
		names: ["非法 WebSocket 升级路径的运行时隔离 非法百分号编码只拒绝连接，真实运行时随后仍响应 API"],
	},
	{
		file: "test/integration/owned-command-execution-packaged-runtime.integration.test.ts",
		cli: "KANBAN_OWNED_COMMAND_PACKAGED_CLI_PATH",
		names: ["打包 CLI 经真实 runtime 托管、幂等、取消，并跨重启保留撤销"],
	},
	{
		file: "test/integration/post-deploy-verification-without-browser-packaged-runtime.integration.test.ts",
		cli: "KANBAN_PDV_PACKAGED_CLI_PATH",
		names: ["无网页时，打包版按已提交的短暂入组拦截 HTTP 和 CLI，冷启动恢复中断的结案"],
	},
	{
		file: "test/integration/recoverable-hook-review-lifecycle-runtime-restart.integration.test.ts",
		cli: "KANBAN_HIGH_LOAD_RELIABILITY_PACKAGED_CLI_PATH",
		names: ["完成事件在真实运行时强杀后的自动对账 三次持久化 EIO、重启、历史补证和 40 条后续事件仍只有一次完成"],
	},
	{
		file: "test/integration/retired-rvf-history-packaged-runtime-restart.integration.test.ts",
		cli: "KANBAN_RETIRED_RVF_HISTORY_PACKAGED_RUNTIME_CLI_PATH",
		names: ["打包运行时两次冷启动只读旧 RVF 历史，不恢复旧执行、不投递旧消息"],
	},
	{
		file: "test/integration/task-visualization-artifacts-real-browser.integration.test.ts",
		cli: "KANBAN_TASK_VISUALIZATION_PACKAGED_CLI_PATH",
		names: ["可视化发布拒绝的真实运行时接线 缺失任务、Done 与包归属错误通过真实 API 明确拒绝，CLI 返回失败"],
		filtered: "持久 HTML 可视化的真实打包 CLI 与浏览器 远端页面自动预览、资源与控制面隔离、离线发布恢复及手机查看",
	},
];
