export function resolveTestOutputMode(environment: NodeJS.ProcessEnv): "compact" | "full" | undefined {
	const explicitMode = environment.KANBAN_TEST_OUTPUT;
	if (explicitMode === "compact" || explicitMode === "full") return explicitMode;

	// 看板卡片的 PTY / ACP Agent 都提供这组变量，单独打开的 Shell 沿用工具默认值。
	const taskContext = [
		environment.KANBAN_TASK_ID,
		environment.KANBAN_TASK_CONVERSATION_SESSION_ID,
		environment.KANBAN_PROJECT_PATH,
	];
	return taskContext.every((value) => value?.trim()) ? "compact" : undefined;
}
