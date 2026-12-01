import * as Popover from "@radix-ui/react-popover";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { TaskCardBody } from "../src/components/task-card-body";
import { TaskCardBodyVisualDensityProvider } from "../src/components/task-card-body-visual-density-context";
import { TaskCommentsDialogProvider } from "../src/components/task-comments-dialog-provider";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { createTaskStickerBrowserFixtureCard } from "./task-card-stickers-browser-fixture";
import "../src/styles/globals.css";

function Harness() {
	const [navigationCount, setNavigationCount] = useState(0);
	const bottom = new URLSearchParams(location.search).has("bottom");
	const startsWithoutStickers = new URLSearchParams(location.search).has("empty");
	const [columnId, setColumnId] = useState<"review" | "validation">("review");
	return (
		<TooltipProvider>
			<TaskCommentsDialogProvider currentWorkspaceId="sticker-workspace">
				<main className="min-h-screen bg-surface-0 p-6 text-text-primary">
					<label className="block">
						当前输入
						<input aria-label="当前输入" className="ml-2 border border-border bg-surface-1" />
					</label>
					<output aria-label="卡片跳转次数">{navigationCount}</output>
					<button
						type="button"
						className="ml-4"
						onClick={() => setColumnId((value) => (value === "review" ? "validation" : "review"))}
					>
						切换任务 Stage
					</button>
					<div className={bottom ? "fixed bottom-3 left-6 w-80" : "mt-8 flex flex-wrap items-start gap-8"}>
						{/* 完全可交互的标准卡（单击进详情、双击改标题、全部动作按钮）。 */}
						<section data-sticker-host="board" className="w-80 overflow-hidden">
							<div>
								<TaskCardBody
									card={{
										...createTaskStickerBrowserFixtureCard("main-task"),
										...(startsWithoutStickers ? { taskStickerEntries: undefined } : {}),
									}}
									columnId={columnId}
									renderRole="task_card_copy_in_post_deploy_verification_panel_entry"
									onClick={() => setNavigationCount((value) => value + 1)}
								/>
							</div>
							<p data-sticker-adjacent-element="" className="mt-8">
								相邻卡片位置参照
							</p>
						</section>
						{!bottom ? (
							<>
								{/* Focus View 左栏：统一任务视图里展开的行，与左栏当前任务的只读副本。 */}
								<section data-sticker-host="focus" className="w-72">
									<TaskCardBodyVisualDensityProvider value="compact_row_in_focus_view_left_column">
										<TaskCardBody
											card={createTaskStickerBrowserFixtureCard("focus-task")}
											columnId="review"
											renderRole="expanded_card_copy_in_cross_project_task_switcher_row"
											onClick={() => setNavigationCount((value) => value + 1)}
										/>
									</TaskCardBodyVisualDensityProvider>
								</section>
								<section data-sticker-host="focused-copy" className="w-72">
									<TaskCardBodyVisualDensityProvider value="compact_row_in_focus_view_left_column">
										<TaskCardBody
											card={createTaskStickerBrowserFixtureCard("focused-copy-task")}
											columnId="review"
											renderRole="focused_task_card_copy_in_cross_project_task_switcher"
										/>
									</TaskCardBodyVisualDensityProvider>
								</section>
								<Popover.Root>
									<Popover.Trigger className="border border-border p-2">打开嵌套预览</Popover.Trigger>
									<Popover.Portal>
										<Popover.Content
											data-sticker-preview-host=""
											side="bottom"
											className="z-50 w-80 overflow-hidden bg-surface-1 p-3"
										>
											<TaskCardBody
												card={createTaskStickerBrowserFixtureCard("preview-task")}
												columnId="review"
												renderRole="task_card_copy_in_related_task_preview"
											/>
										</Popover.Content>
									</Popover.Portal>
								</Popover.Root>
							</>
						) : null}
					</div>
				</main>
			</TaskCommentsDialogProvider>
		</TooltipProvider>
	);
}
const mountElement = document.body.appendChild(document.createElement("div"));
createRoot(mountElement).render(<Harness />);
