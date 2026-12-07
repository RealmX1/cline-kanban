interface CompactReporterHooks<Log, Module, RunError, Reason> {
	readonly ctx: {
		config: { silent?: unknown };
		state: { idMap: { get(id: string): { file: { filepath: string } } | undefined } };
	};
	onUserConsoleLog(log: Log, taskState?: string): void;
	onTestRunEnd(testModules: readonly Module[], unhandledErrors: readonly RunError[], reason: Reason): void;
}

export function createCompactVitestReporter<
	Log extends { taskId?: string },
	Module extends { moduleId: string; state(): string },
	RunError extends Record<string, unknown>,
	Reason,
>(
	Reporter: new () => CompactReporterHooks<Log, Module, RunError, Reason>,
): CompactReporterHooks<Log, Module, RunError, Reason> {
	// 由各 npm 项目传入自己的 Vitest reporter，Web 测试可独立安装、运行。
	return new (class extends Reporter {
		private readonly pendingLogs = new Set<Log>();

		override onUserConsoleLog(log: Log, taskState?: string): void {
			if (this.ctx.config.silent === true) return;
			if (taskState === "failed") {
				this.pendingLogs.delete(log);
				super.onUserConsoleLog(log, taskState);
			} else {
				this.pendingLogs.add(log);
			}
		}

		override onTestRunEnd(
			testModules: readonly Module[],
			unhandledErrors: readonly RunError[],
			reason: Reason,
		): void {
			if (unhandledErrors.length > 0 && this.pendingLogs.size > 0) {
				const affectedPaths = new Set<string>();
				let hasUnattributedError = false;
				for (const error of unhandledErrors) {
					if (typeof error.VITEST_TEST_PATH === "string") affectedPaths.add(error.VITEST_TEST_PATH);
					else hasUnattributedError = true;
				}
				// Worker 意外退出可能没有文件路径或用例结果，只补发未完成模块与无归属的日志。
				if (hasUnattributedError) {
					for (const module of testModules) {
						if (module.state() === "pending") affectedPaths.add(module.moduleId);
					}
				}
				for (const log of this.pendingLogs) {
					const file = log.taskId ? this.ctx.state.idMap.get(log.taskId)?.file : undefined;
					if (file ? affectedPaths.has(file.filepath) : hasUnattributedError) {
						super.onUserConsoleLog(log, "failed");
					}
				}
			}
			this.pendingLogs.clear();
			super.onTestRunEnd(testModules, unhandledErrors, reason);
		}
	})();
}
