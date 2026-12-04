import { createRoot } from "react-dom/client";

import { TaskCardBody, type TaskCardBodyRenderRole } from "../src/components/task-card-body";
import { TaskCardBodyVisualDensityProvider } from "../src/components/task-card-body-visual-density-context";
import { TooltipProvider } from "../src/components/ui/tooltip";
import "../src/styles/globals.css";

// 只挂真实卡体，不连接运行时、不写用户看板；覆盖无 Git 元数据、动作组浮动（悬停 / 聚焦才显示）的共享渲染角色：
// 完全可交互的卡（第 0 张）、左栏当前任务的只读副本（第 1 张，单击不激活）、统一任务视图里展开的行。
// 手机详情顶部与关联预览副本的动作组常驻文档流，由各自的浏览器测试覆盖。
const renderRoles: TaskCardBodyRenderRole[] = [
	"task_card_copy_in_post_deploy_verification_panel_entry",
	"focused_task_card_copy_in_cross_project_task_switcher",
	"expanded_card_copy_in_cross_project_task_switcher_row",
];
const useKnownInplaceWorkspacePath = new URLSearchParams(location.search).has("known-inplace-path");
const harnessContainer = document.createElement("main");
document.body.append(harnessContainer);
createRoot(harnessContainer).render(
	<TooltipProvider>
		{renderRoles.map((renderRole, index) => (
			<div key={renderRole} data-browser-test-card-role={renderRole} className="m-8 w-80">
				<TaskCardBodyVisualDensityProvider
					value={index === 0 ? "standard_bordered_task_card" : "compact_row_in_focus_view_left_column"}
				>
					<TaskCardBody
						card={{
							id: `complete-task-id-${index}`,
							title: "测试任务",
							prompt: "测试任务",
							baseRef: "main",
							...(useKnownInplaceWorkspacePath ? { worktreeMode: "inplace" as const } : {}),
							startInPlanMode: false,
							autoReviewEnabled: false,
							autoReviewMode: "commit",
							createdAt: 1,
							updatedAt: 1,
						}}
						columnId="backlog"
						renderRole={renderRole}
						workspacePath="/Users/test/example-project"
						resolveTaskWorkspaceAbsoluteDirectoryPath={async (card) => {
							const response = await fetch(`/task-workspace-directory?taskId=${card.id}`);
							const directoryPath = await response.text();
							document.body.dataset.resolvedTaskDirectoryPath = directoryPath;
							return directoryPath;
						}}
						onOpenTaskEditor={(card) => {
							document.body.dataset.editedTaskId = card.id;
						}}
						onStart={() => {
							document.body.dataset.unexpectedTaskStart = "true";
						}}
						onClick={() => {
							document.body.dataset.unexpectedCardActivation = "true";
						}}
					/>
				</TaskCardBodyVisualDensityProvider>
			</div>
		))}
	</TooltipProvider>,
);
