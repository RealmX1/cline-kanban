import ts from "typescript";
import { packagedTargets } from "../src/mainline-test-train/packaged-targets";

const manifest = "src/mainline-test-train/packaged-targets.ts";

// 未接入的既有专项按条件登记，防止新的条件文件默默落在两组之外。
const separateChecks = new Set([
	// 平台条件
	"agent-session-pty-host-hook-spool",
	"agent-session-pty-host-legacy-first-deployment-gate",
	"agent-session-pty-host-offline-termination-atomicity-and-process-group-cleanup",
	"agent-session-pty-host-process",
	"agent-session-pty-host-response-arrived-during-runtime-stall",
	"agent-session-pty-host-runtime-facade-fallback-to-in-process-pty-when-current-generation-host-cannot-start",
	"codex-conversation-storage-migration",
	"codex-native-idle-user-turn-classification-verification-script",
	"codex-native-session-control-host-lifecycle",
	"filesystem-kernel-write-lock-process-lifecycle",
	"isolated-test-owned-pty-host-lifetime",
	"isolated-tmux-cleanup-preserves-parent-server",
	"peer-task-codex-conversation-cross-instance-transfer",
	"runtime-bound-cli-and-current-task-query",
	"runtime-hot-restart-preserving-hosted-agent-sessions",
	"task-attributed-process-tree-resource-sampler",
	"task-conversation-session-cli-agent-selection",
	// 单包与浏览器
	"agent-session-pty-host-persistent-preference-packaged-runtime",
	"backlog-task-start-readiness-real-browser",
	"codex-draft-stash-real-browser",
	"codex-user-question-packaged-browser-restart",
	"global-markdown-drafts-packaged-browser",
	"independent-task-creation-real-browser",
	"managed-task-prompt-delivery-real-runtime",
	"pending-user-decision-answer-confirmation-browser-runtime-restart",
	"pending-user-decision-answer-draft-browser-runtime-restart",
	"project-visual-identity-packaged-browser",
	"prompt-draft-usage-and-commands-real-browser",
	"task-collaboration-sessions-real-browser",
	"task-editor-creation-submission-real-browser",
	"task-editor-file-attachments-real-browser",
	"task-external-workflow-run-binding-real-browser",
	"task-main-session-handover-real-browser",
	"task-message-draft-packaged-browser",
	"task-reference-relation-options-and-direction-real-browser",
	"task-sticker-packaged-browser-runtime-restart",
	"terminal-mode-checkpoint-packaged-runtime-restart-and-browser-wheel",
	// 单包与外部服务脚本
	"agent-session-pty-host-persistent-supervisor-tmux-startup",
	// 单包、真实 Codex 与浏览器
	"chief-trial-real-browser",
	"codex-task-reasoning-effort-preview-real-browser",
	// 原生 Codex，无需本项目包
	"codex-automatic-failure-continuation-real-native",
	"codex-conversation-storage-native-cli",
	"codex-conversation-storage-paginated-history-lineage",
	"codex-hook-trust-configuration-refresh-native-cli",
	"codex-manual-compaction-recovery",
	"codex-native-automatic-compaction-hook-capability",
	"codex-native-background-terminal-wait",
	"codex-native-compressed-transcript-resume",
	"codex-native-conversation-plan-mode-exit",
	"codex-native-prompt-delivery-preserves-composer",
	"codex-native-rewind-needs-input-reconciliation",
	"codex-owned-app-server-permission-configuration-native",
	"codex-prompt-submission-acceptance-reconciliation",
	"codex-remote-conversation-real-cli",
	"codex-task-reasoning-effort-native",
	// 可选包与浏览器
	"codex-mobile-background-startup-real-browser",
	"cross-project-task-open-latency-benchmark",
	"cross-project-task-switcher-server-card-actions-real-browser",
	"peer-kanban-instance-access-between-two-isolated-instances",
	// 单包与真实 Codex
	"codex-native-session-identity-persistence",
	"task-main-session-handover-native-codex",
	// 双包性能对照与浏览器
	"high-load-runtime-workload-profile",
	// 源码浏览器或独立页面
	"permanently-deleted-task-history-real-browser",
	"task-conversation-transcript-document-reader-real-browser",
	"task-file-downloads-real-browser",
	"task-visualization-html-task-attribution-layout-real-browser",
	// 其他专项
	"local-workspace-first-frame-load",
	"provenance-unchanged-write-count-benchmark",
	"runtime-state-broadcast-cost-measurement",
	"software-factory-kanban-agent-execution",
	// 仅前端产物与浏览器
	"runtime-state-stream",
]);

function stringArray(expression: ts.Expression): string[] {
	while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression)) expression = expression.expression;
	if (!ts.isArrayLiteralExpression(expression)) return [];
	const values: string[] = [];
	for (const item of expression.elements) {
		if (!ts.isStringLiteralLike(item)) return [];
		values.push(item.text);
	}
	return values;
}

/** 只展开清单实际使用的字符串 each 和两层 map 的 for，不执行用例、回调或任意表达式。 */
function expandTitle(title: string, data: ts.Expression): string[] {
	if (title.includes("%s")) return stringArray(data).map((value) => title.replace("%s", () => value));
	let titles = [title];
	let current: ts.Node = data;
	while (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) {
		const method = current.expression;
		const fn = current.arguments[0];
		if (!["flatMap", "map"].includes(method.name.text) || !fn || !ts.isArrowFunction(fn)) return [];
		const parameter = fn.parameters[0]?.name;
		if (!parameter || !ts.isIdentifier(parameter)) return [];
		const values = stringArray(method.expression);
		titles = titles.flatMap((name) =>
			values.map((value) => name.replaceAll(`$${parameter.text}`, () => `'${value}'`)),
		);
		current = fn.body;
	}
	return titles;
}

function declaredNames(source: ts.SourceFile): Set<string> {
	const names = new Set<string>();
	function visit(node: ts.Node, group: string) {
		if (ts.isCallExpression(node) && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
			let expression: ts.Expression = node.expression;
			let data: ts.Expression | undefined;
			while (ts.isCallExpression(expression) && ts.isPropertyAccessExpression(expression.expression)) {
				const method = expression.expression;
				if (method.name.text === "each" || method.name.text === "for") data = expression.arguments[0];
				expression = method.expression;
			}
			if (ts.isIdentifier(expression)) {
				const title = node.arguments[0].text;
				if (expression.text === "describe") group += `${title} `;
				if (expression.text === "it" || expression.text === "test") {
					for (const name of data ? expandTitle(title, data) : [title]) names.add(group + name);
					return;
				}
			}
		}
		ts.forEachChild(node, (child) => visit(child, group));
	}
	visit(source, "");
	return names;
}

export function checkPackagedIntegrationSources(sources: ReadonlyMap<string, string>): string[] {
	const errors: string[] = [];
	for (const target of packagedTargets) {
		const source = sources.get(target.file);
		if (source === undefined) {
			errors.push(`${target.file} 缺少打包测试文件，请核对 ${manifest}。`);
			continue;
		}
		const names = declaredNames(ts.createSourceFile(target.file, source, ts.ScriptTarget.Latest));
		for (const expected of [...target.names, ...(target.filtered ? [target.filtered] : [])]) {
			if (!names.has(expected))
				errors.push(`${target.file} 找不到用例「${expected}」，请同步更新 ${manifest} 中的完整标题。`);
		}
	}
	for (const [file, source] of sources) {
		const key = file.slice("test/integration/".length, -".integration.test.ts".length);
		if (separateChecks.has(key) || packagedTargets.some((t) => t.file === file)) continue;
		if (/\.(?:skipIf|runIf|skip)\b|KANBAN_\w*PACKAGED\w*CLI_PATH/u.test(source)) {
			const first = declaredNames(ts.createSourceFile(file, source, ts.ScriptTarget.Latest))
				.values()
				.next().value;
			errors.push(
				`${file} 新增条件文件尚未登记${first ? `（用例「${first}」）` : ""}。打包用例请登记到 ${manifest}，其他专项在 test/packaged-integration-policy.ts 的 separateChecks 中分类。`,
			);
		}
	}
	return errors;
}
