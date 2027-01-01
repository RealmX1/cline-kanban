import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notifyError } from "@/components/app-toaster";
import { PostDeployVerificationEntryNavigationHostProvider } from "@/components/post-deploy-verification/post-deploy-verification-entry-navigation-host-context";
import { TaskCardBody, type TaskCardBodyRenderRole } from "@/components/task-card-body";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RuntimeTaskSessionSummary, RuntimeTaskWorkspaceInfoResponse } from "@/runtime/types";
import type { BoardCard, ReviewTaskWorkspaceSnapshot } from "@/types";
import { queryTaskCardElementIncludingPortalledActionToolbars } from "../../tests/task-card-action-toolbar-dom-test-queries";

// 卡体行为用例：原先经 `BoardCard`（拖放包装，已随单项目看板退役）渲染，测的是 `TaskCardBody` 自己的行为。
// 退役前 `BoardCard` 渲染的是阶段列表里的可拖本体卡；现存角色里与它交互最一致的是 PDV 面板条目副本
// （单击进详情、会跳转的列延迟单击留出双击窗口、双击改标题、全部动作按钮），缺省用它。
const CARD_ROLE: TaskCardBodyRenderRole = "task_card_copy_in_post_deploy_verification_panel_entry";

class DeferredClipboardItem {
	constructor(readonly representations: { "text/plain": Promise<Blob> }) {}
}

let mockWorkspaceSnapshot: ReviewTaskWorkspaceSnapshot | undefined;
let mockPollStatus: "available" | "unavailable" | "loading" = "available";
let mockPolledWorkspaceSnapshot: ReviewTaskWorkspaceSnapshot | null = null;
let mockTaskWorkspaceInfo: RuntimeTaskWorkspaceInfoResponse | null = null;

vi.mock("@/stores/cross-project-task-worktree-git-metadata-store", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/stores/cross-project-task-worktree-git-metadata-store")>()),
	useCrossProjectTaskWorktreeGitMetadataPollObservation: (workspaceId: string, _taskId: string, isEnabled: boolean) =>
		isEnabled && workspaceId === "project-a"
			? { snapshot: mockPolledWorkspaceSnapshot, worktreeExists: null, pollStatus: mockPollStatus }
			: null,
}));

vi.mock("@/components/app-toaster", () => ({ notifyError: vi.fn(), showAppToast: vi.fn() }));

vi.mock("@/stores/workspace-metadata-store", () => ({
	useTaskWorkspaceSnapshotValue: () => mockWorkspaceSnapshot,
	useTaskWorkspaceInfoValue: (taskId: string | null, baseRef?: string) =>
		!taskId || (baseRef && mockTaskWorkspaceInfo?.baseRef !== baseRef) ? null : mockTaskWorkspaceInfo,
}));

vi.mock("@/utils/task-prompt", async () => {
	const actual = await vi.importActual<typeof import("@/utils/task-prompt")>("@/utils/task-prompt");
	return {
		...actual,
		truncateTaskPromptLabel: (prompt: string) => prompt.split("||")[0]?.trim() ?? "",
		normalizePromptForDisplay: (value: string) => value.split("||")[0]?.trim() ?? value.trim(),
	};
});

function createCard(overrides?: Partial<BoardCard>): BoardCard {
	return {
		id: "task-1",
		title: "Review API changes",
		prompt: "Review API changes",
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

function createSummary(
	state: RuntimeTaskSessionSummary["state"],
	overrides?: Partial<RuntimeTaskSessionSummary>,
): RuntimeTaskSessionSummary {
	return {
		taskId: "task-1",
		state,
		agentId: "cline",
		workspacePath: "/tmp/worktree",
		pid: null,
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: 1,
		reviewReason: null,
		exitCode: null,
		lastHookAt: 1,
		latestHookActivity: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		...overrides,
	};
}

// React 受控 textarea：直接赋值不会触发 onChange，需走原生 setter + input 事件。
function setControlledTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
	const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
	setter?.call(textarea, value);
	textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

// agent 角标改为纯图标 + accessible name（aria-label）+ hover tooltip：完整「agent · 模型」
// 信息不再作为可见正文渲染，故从角标的可访问名读取断言。
function getAgentBadgeLabel(container: HTMLElement): string {
	return (
		queryTaskCardElementIncludingPortalledActionToolbars(container, "[data-agent-badge]")?.getAttribute(
			"aria-label",
		) ?? ""
	);
}

describe("TaskCardBody 卡体行为", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		vi.mocked(notifyError).mockClear();
		mockWorkspaceSnapshot = undefined;
		mockPolledWorkspaceSnapshot = null;
		mockPollStatus = "available";
		mockTaskWorkspaceInfo = null;
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		// 与真实应用一致：卡体挂在 TooltipProvider 下（见 main.tsx），动作按钮的 Tooltip 无需逐次包裹。
		const baseRoot = createRoot(container);
		root = {
			render: (children: ReactNode) => baseRoot.render(<TooltipProvider>{children}</TooltipProvider>),
			unmount: () => baseRoot.unmount(),
		};
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
			x: 0,
			y: 0,
			left: 0,
			top: 0,
			width: 240,
			height: 32,
			right: 240,
			bottom: 32,
			toJSON: () => ({}),
		}));
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("旧卡不展示取消自动操作按钮", async () => {
		await act(async () => {
			root.render(
				<TaskCardBody
					renderRole={CARD_ROLE}
					card={{ ...createCard(), ...{ autoReviewEnabled: true, autoReviewMode: "pr" } }}
					columnId="backlog"
				/>,
			);
		});

		const cancelButton = Array.from(container.querySelectorAll("button")).find(
			(button) => button.textContent?.trim() === "Cancel Auto-PR",
		);
		expect(cancelButton).toBeUndefined();
	});

	it("offers an in-place retry only when an In Progress task has no session", async () => {
		const onStart = vi.fn();
		await act(async () => {
			root.render(
				<TaskCardBody renderRole={CARD_ROLE} card={createCard()} columnId="in_progress" onStart={onStart} />,
			);
		});

		const retryButton = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
			container,
			'button[aria-label="Retry task start"]',
		);
		expect(retryButton).not.toBeNull();
		await act(async () => {
			retryButton?.click();
		});
		expect(onStart).toHaveBeenCalledWith("task-1");

		await act(async () => {
			root.render(
				<TaskCardBody
					renderRole={CARD_ROLE}
					card={createCard()}
					columnId="in_progress"
					sessionSummary={createSummary("running")}
					onStart={onStart}
				/>,
			);
		});
		expect(
			queryTaskCardElementIncludingPortalledActionToolbars(container, 'button[aria-label="Retry task start"]'),
		).toBeNull();
	});

	function createNeverStartedPlaceholderSummary(): RuntimeTaskSessionSummary {
		return createSummary("idle", {
			agentId: null,
			workspacePath: null,
			startedAt: null,
			lastOutputAt: null,
			lastHookAt: null,
		});
	}

	function createTaskWorkspaceInfo(exists: boolean): RuntimeTaskWorkspaceInfoResponse {
		return {
			taskId: "task-1",
			path: "/tmp/worktrees/task-1",
			exists,
			baseRef: "main",
			branch: null,
			isDetached: true,
			headCommit: null,
		};
	}

	it("offers the in-place retry for a placeholder session when the task worktree was never created", async () => {
		// 终端面板一挂上运行时就回一份占位 summary；启动前段失败（建 worktree 锁等待超时等）后卡片上留下的正是它。
		// worktree 根本不存在是「从没启动过」的正面证据，这时以原 prompt 重新启动才是对的。
		mockTaskWorkspaceInfo = createTaskWorkspaceInfo(false);
		const onStart = vi.fn();
		await act(async () => {
			root.render(
				<TaskCardBody
					renderRole={CARD_ROLE}
					card={createCard()}
					columnId="in_progress"
					sessionSummary={createNeverStartedPlaceholderSummary()}
					onStart={onStart}
				/>,
			);
		});

		const retryButton = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
			container,
			'button[aria-label="Retry task start"]',
		);
		expect(retryButton).not.toBeNull();
		await act(async () => {
			retryButton?.click();
		});
		expect(onStart).toHaveBeenCalledWith("task-1");
	});

	it.each([
		["the task worktree exists (launch history unknown)", { worktreeExists: true, launchedAgentId: undefined }],
		["the card records a previous launch", { worktreeExists: false, launchedAgentId: "claude" as const }],
	])("does not offer the prompt-resending retry for a placeholder session when %s", async (_label, evidence) => {
		// 占位形状也可能是硬中断后退化的老会话：没有正面证据时，看板上不给「以原 prompt 重新启动」。
		mockTaskWorkspaceInfo = createTaskWorkspaceInfo(evidence.worktreeExists);
		await act(async () => {
			root.render(
				<TaskCardBody
					renderRole={CARD_ROLE}
					card={createCard({ mostRecentlyLaunchedAgentSessionAgentId: evidence.launchedAgentId })}
					columnId="in_progress"
					sessionSummary={createNeverStartedPlaceholderSummary()}
					onStart={vi.fn()}
				/>,
			);
		});

		expect(
			queryTaskCardElementIncludingPortalledActionToolbars(container, 'button[aria-label="Retry task start"]'),
		).toBeNull();
	});

	it("shows a loading state on the review done button while moving to done", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody renderRole={CARD_ROLE} card={createCard()} columnId="review" isMoveToTrashLoading />
				</TooltipProvider>,
			);
		});

		const trashButton = queryTaskCardElementIncludingPortalledActionToolbars(
			container,
			'button[aria-label="结案任务"]',
		);
		expect(trashButton).toBeInstanceOf(HTMLButtonElement);
		expect((trashButton as HTMLButtonElement | null)?.disabled).toBe(true);
		expect(trashButton?.querySelector("svg.animate-spin")).toBeTruthy();
	});

	it("uses a check-check icon for moving review cards to done rather than archive or trash", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody renderRole={CARD_ROLE} card={createCard()} columnId="review" />
				</TooltipProvider>,
			);
		});

		const doneButton = queryTaskCardElementIncludingPortalledActionToolbars(
			container,
			'button[aria-label="结案任务"]',
		);
		expect(doneButton?.querySelector("svg.lucide-check-check")).toBeTruthy();
		expect(doneButton?.querySelector("svg.lucide-archive")).toBeFalsy();
		expect(doneButton?.querySelector("svg.lucide-trash-2")).toBeFalsy();
	});

	it("uses folder-open instead of house for inplace workspace mode to avoid colliding with local instance icon", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard({ worktreeMode: "inplace" })}
						columnId="trash"
						workspacePath="/tmp/repo"
					/>
				</TooltipProvider>,
			);
		});

		const modeBadge = container.querySelector('[data-task-workspace-mode-icon="inplace"]');
		expect(modeBadge?.querySelector("svg.lucide-folder-open")).toBeTruthy();
		expect(modeBadge?.querySelector("svg.lucide-house")).toBeFalsy();
	});

	it("uses distinct waiting icons for parked background work (Hourglass) and input-box contention (CirclePause)", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="in_progress"
						sessionSummary={createSummary("running", {
							awaitingDispatchedBackgroundWork: {
								label: "CI build",
								sinceMs: Date.now(),
							},
							terminalDeliveryContention: {
								pendingProgrammaticDeliveryCount: 1,
								inputBoxHasUncommittedText: true,
								waitingForHumanBecauseAutomaticPreemptionIsUnavailable: true,
							},
						})}
					/>
				</TooltipProvider>,
			);
		});

		expect(container.querySelectorAll("svg.lucide-hourglass")).toHaveLength(1);
		expect(container.querySelectorAll("svg.lucide-circle-pause")).toHaveLength(1);
		expect(container.querySelectorAll("svg.lucide-timer")).toHaveLength(0);
	});

	// 双轴重构 Stage 3「computing 脉动」（distinction ①）：agent 回合且最近 5s 内仍在产出 → 状态点按共享细时钟
	// 1Hz 呼吸（离散切换 opacity，不用 animate-pulse：无限 CSS 动画会让看板页可见期间逐帧合成）；静默 / 非 agent
	// 回合 → 静止点。下面三例钉住这条接线（派生逻辑本身见 session-activity.test.ts 的 deriveDisplayLiveness 单测）。
	it("已确认的近期有效活动使状态点脉动，PTY输出不参与判定", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="in_progress"
						sessionSummary={createSummary("running", {
							lastOutputAt: null,
							lastEffectiveAgentConversationActivityObservation: {
								observedAtMs: Date.now(),
								evidenceKind: "persisted_agent_transcript",
								activityKind: "agent_output",
							},
						})}
					/>
				</TooltipProvider>,
			);
		});

		const dot = container.querySelector<HTMLSpanElement>("span.inline-block.shrink-0.rounded-full");
		expect(dot).toBeInstanceOf(HTMLSpanElement);
		expect(dot?.dataset.sessionActivityDotBreathingOnSharedFineClock).toBe("true");
		expect(["1", "0.45"]).toContain(dot?.style.opacity);
		// 卡片上不再有任何无限 CSS 动画（状态点不 pulse、In Progress 标记不旋转）。
		expect(container.querySelector(".animate-pulse, .animate-spin")).toBeNull();
		expect(container.querySelector('[data-task-card-corner-status-indicator="running"]')).toBeTruthy();
	});

	it("does not pulse the dot once a running agent has gone quiet (no recent output)", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="in_progress"
						sessionSummary={createSummary("running", { lastOutputAt: Date.now() - 60_000 })}
					/>
				</TooltipProvider>,
			);
		});

		const dot = container.querySelector<HTMLSpanElement>("span.inline-block.shrink-0.rounded-full");
		expect(dot).toBeInstanceOf(HTMLSpanElement);
		expect(dot?.dataset.sessionActivityDotBreathingOnSharedFineClock).toBeUndefined();
		expect(dot?.style.opacity).toBe("");
	});

	it("never pulses on a user-turn card even when its agent process is still live (awaiting review)", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="review"
						sessionSummary={createSummary("awaiting_review", { lastOutputAt: Date.now(), pid: 123 })}
					/>
				</TooltipProvider>,
			);
		});

		const dot = container.querySelector<HTMLSpanElement>("span.inline-block.shrink-0.rounded-full");
		expect(dot).toBeInstanceOf(HTMLSpanElement);
		expect(dot?.dataset.sessionActivityDotBreathingOnSharedFineClock).toBeUndefined();
		expect(dot?.style.opacity).toBe("");
	});

	// channel B（distinction ②）：exited（进程已退）的 awaiting 卡片状态点渲染为「空心环」
	// （transparent 底 + 同色描边），与实心 live 点区分；点色仍随 channel C。下面四例钉住这条接线，
	// 含「显式 facet」与「经 ②-prep 派生」两路径，及 Cline 恒 live 不误标的反证。
	it("无 worktree 的 Backlog、验证与 Done 卡及各副本同时保留 PDV 定位与关联预览入口", () => {
		for (const columnId of ["backlog", "validation", "trash"] as const) {
			for (const renderRole of [
				"focused_task_card_copy_in_mobile_detail_header",
				"focused_task_card_copy_in_cross_project_task_switcher",
				"expanded_card_copy_in_cross_project_task_switcher_row",
				"task_card_copy_in_post_deploy_verification_panel_entry",
			] as const) {
				act(() =>
					root.render(
						<PostDeployVerificationEntryNavigationHostProvider
							value={{
								workspaceIdOwningHydratedBoard: "project",
								beginNavigationIntent: () => new AbortController().signal,
								navigateToEntry: vi.fn(),
							}}
						>
							<TaskCardBody
								card={createCard()}
								columnId={columnId}
								renderRole={renderRole}
								workspacePath={null}
								taskCardOwnedByOtherProjectWorkspaceId="project"
							/>
						</PostDeployVerificationEntryNavigationHostProvider>,
					),
				);
				expect(container.querySelector("[data-task-directory]")).toBeNull();
				expect(document.querySelectorAll('[aria-label="定位部署后验证"]')).toHaveLength(1);
				expect(document.querySelectorAll("[data-related-tasks-preview-trigger]")).toHaveLength(1);
			}
		}
	});
	it("renders the session-activity dot as a hollow ring for an exited (process-gone) awaiting card", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="review"
						sessionSummary={createSummary("awaiting_review", {
							pid: null,
							turnOwner: "user",
							liveness: "exited",
							userTurnKind: "review",
						})}
					/>
				</TooltipProvider>,
			);
		});
		const dot = container.querySelector<HTMLSpanElement>("span.inline-block.shrink-0.rounded-full");
		expect(dot).toBeInstanceOf(HTMLSpanElement);
		expect(dot?.style.backgroundColor).toBe("transparent");
		expect(dot?.getAttribute("style") ?? "").toContain("1.5px solid");
		expect(dot?.getAttribute("title")).toContain("process exited");
	});

	it("renders the session-activity dot as a filled dot (no ring) for a live awaiting card", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="review"
						sessionSummary={createSummary("awaiting_review", {
							pid: 123,
							turnOwner: "user",
							liveness: "live",
							userTurnKind: "review",
						})}
					/>
				</TooltipProvider>,
			);
		});
		const dot = container.querySelector<HTMLSpanElement>("span.inline-block.shrink-0.rounded-full");
		expect(dot).toBeInstanceOf(HTMLSpanElement);
		expect(dot?.style.backgroundColor).not.toBe("transparent");
		expect(dot?.getAttribute("style") ?? "").not.toContain("solid");
		expect(dot?.getAttribute("title")).toBeNull();
	});

	it("②-prep×②-visible：终端 agent awaiting（pid null、无显式 facet）派生 exited → 空心环", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="review"
						sessionSummary={createSummary("awaiting_review", { agentId: "claude", pid: null })}
					/>
				</TooltipProvider>,
			);
		});
		const dot = container.querySelector<HTMLSpanElement>("span.inline-block.shrink-0.rounded-full");
		expect(dot?.style.backgroundColor).toBe("transparent");
		expect(dot?.getAttribute("style") ?? "").toContain("1.5px solid");
	});

	it("②-prep×②-visible 反证：Cline awaiting（pid null、无显式 facet）派生 live → 实心点（不误标空心）", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="review"
						sessionSummary={createSummary("awaiting_review", { agentId: "cline", pid: null })}
					/>
				</TooltipProvider>,
			);
		});
		const dot = container.querySelector<HTMLSpanElement>("span.inline-block.shrink-0.rounded-full");
		expect(dot?.style.backgroundColor).not.toBe("transparent");
		expect(dot?.getAttribute("style") ?? "").not.toContain("solid");
	});

	// Stage 3 余区：in_progress 状态标记的 `state==="failed"` 读 → facet 真相源
	// （严格等价 turnOwner==="user" && liveness==="failed"；复用卡片已解析的 sessionFacets）。
	// 经渲染查询失败标记 AlertCircle 的 `text-status-red` svg 钉住，含 exited≠failed 反证 + 显式 facet 采信。
	it("renders the failed status marker (AlertCircle/red) on an in-progress card with a failed session", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="in_progress"
						sessionSummary={createSummary("failed")}
					/>
				</TooltipProvider>,
			);
		});
		expect(container.querySelector("svg.text-status-red")).toBeTruthy();
	});

	it("反证：exited（进程已退）的 awaiting_review 不渲染失败标记（exited ≠ failed，退化为 Spinner）", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="in_progress"
						sessionSummary={createSummary("awaiting_review", {
							pid: null,
							exitCode: 0,
							turnOwner: "user",
							liveness: "exited",
							userTurnKind: "review",
						})}
					/>
				</TooltipProvider>,
			);
		});
		expect(container.querySelector("svg.text-status-red")).toBeFalsy();
	});

	it("采信显式 facet：turnOwner=user/liveness=failed（即便 legacy state=idle）仍渲染失败标记", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="in_progress"
						sessionSummary={createSummary("idle", {
							turnOwner: "user",
							liveness: "failed",
							userTurnKind: "error",
						})}
					/>
				</TooltipProvider>,
			);
		});
		expect(container.querySelector("svg.text-status-red")).toBeTruthy();
	});

	it("hides the move-to-validation and move-to-done actions on in-progress cards", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="in_progress"
						onMoveToTrash={vi.fn()}
						onMoveToValidation={vi.fn()}
					/>
				</TooltipProvider>,
			);
		});

		expect(
			queryTaskCardElementIncludingPortalledActionToolbars(container, 'button[aria-label="结案任务"]'),
		).toBeNull();
		expect(
			queryTaskCardElementIncludingPortalledActionToolbars(
				container,
				'button[aria-label="Move task to validation"]',
			),
		).toBeNull();
	});

	it("shows the move-to-review action on an in-progress terminal-agent card and fires onMoveToReview", async () => {
		const onMoveToReview = vi.fn();

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="in_progress"
						sessionSummary={createSummary("running", { agentId: "claude" })}
						onMoveToReview={onMoveToReview}
					/>
				</TooltipProvider>,
			);
		});

		const reviewButton = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
			container,
			'button[aria-label="Move task to review"]',
		);
		expect(reviewButton).toBeInstanceOf(HTMLButtonElement);

		await act(async () => {
			reviewButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			reviewButton?.click();
		});

		expect(onMoveToReview).toHaveBeenCalledWith("task-1");
	});

	it("hides the move-to-review action on an in-progress Cline (in-process SDK) card", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="in_progress"
						sessionSummary={createSummary("running", { agentId: "cline" })}
						onMoveToReview={vi.fn()}
					/>
				</TooltipProvider>,
			);
		});

		expect(
			queryTaskCardElementIncludingPortalledActionToolbars(container, 'button[aria-label="Move task to review"]'),
		).toBeNull();
	});

	it("hides the move-to-review action on a terminal-agent card outside In Progress (review column)", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="review"
						sessionSummary={createSummary("awaiting_review", { agentId: "claude" })}
						onMoveToReview={vi.fn()}
					/>
				</TooltipProvider>,
			);
		});

		expect(
			queryTaskCardElementIncludingPortalledActionToolbars(container, 'button[aria-label="Move task to review"]'),
		).toBeNull();
	});

	it("moves review cards to validation from the compact card action", async () => {
		const onMoveToValidation = vi.fn();

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="review"
						onMoveToValidation={onMoveToValidation}
					/>
				</TooltipProvider>,
			);
		});

		const validationButton = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
			container,
			'button[aria-label="Move task to validation"]',
		);
		expect(validationButton).toBeInstanceOf(HTMLButtonElement);

		await act(async () => {
			validationButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			validationButton?.click();
		});

		expect(onMoveToValidation).toHaveBeenCalledWith("task-1");
	});

	it("shows only the move-to-done action on validation cards", async () => {
		const onMoveToTrash = vi.fn();

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="validation"
						onMoveToTrash={onMoveToTrash}
					/>
				</TooltipProvider>,
			);
		});

		const doneButton = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
			container,
			'button[aria-label="结案任务"]',
		);
		expect(doneButton).toBeInstanceOf(HTMLButtonElement);
		expect(
			queryTaskCardElementIncludingPortalledActionToolbars(
				container,
				'button[aria-label="Move task to validation"]',
			),
		).toBeNull();

		await act(async () => {
			doneButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			doneButton?.click();
		});

		expect(onMoveToTrash).toHaveBeenCalledWith("task-1");
	});

	it("validation 卡提供撤回 Review 的动作，未接 handler 时不渲染", async () => {
		const onMoveToReview = vi.fn();
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody renderRole={CARD_ROLE} card={createCard()} columnId="validation" />
				</TooltipProvider>,
			);
		});
		expect(
			queryTaskCardElementIncludingPortalledActionToolbars(
				container,
				'button[aria-label="Move task back to review"]',
			),
		).toBeNull();
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="validation"
						onMoveToReview={onMoveToReview}
					/>
				</TooltipProvider>,
			);
		});
		const backButton = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
			container,
			'button[aria-label="Move task back to review"]',
		);
		expect(backButton).toBeInstanceOf(HTMLButtonElement);
		await act(async () => {
			backButton?.click();
		});
		expect(onMoveToReview).toHaveBeenCalledWith("task-1");
	});

	it("shows the permanent delete action on backlog cards", async () => {
		const onDeleteTask = vi.fn();

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="backlog"
						onDeleteTask={onDeleteTask}
					/>
				</TooltipProvider>,
			);
		});

		const deleteButton = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
			container,
			'button[aria-label="Delete task permanently"]',
		);
		expect(deleteButton).toBeInstanceOf(HTMLButtonElement);
		expect(deleteButton?.className).toContain("text-status-red");
		expect(deleteButton?.className).toContain("bg-status-red/10");

		await act(async () => {
			deleteButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			deleteButton?.click();
		});

		expect(onDeleteTask).toHaveBeenCalledWith("task-1");
	});

	it("opens the original prompt dialog from a card with a failed session", async () => {
		const rawPrompt = "Task title||full raw prompt body that the dialog must show verbatim";

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard({ prompt: rawPrompt })}
						columnId="in_progress"
						sessionSummary={createSummary("failed")}
					/>
				</TooltipProvider>,
			);
		});

		const viewPromptButton = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
			container,
			'button[aria-label="View original prompt"]',
		);
		expect(viewPromptButton).toBeInstanceOf(HTMLButtonElement);

		await act(async () => {
			viewPromptButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			viewPromptButton?.click();
		});

		const promptBlock = document.body.querySelector("[role='dialog'] pre");
		expect(promptBlock?.textContent).toBe(rawPrompt);
	});

	it("does not select the card when clicking non-interactive content inside the prompt dialog", async () => {
		const onCardSelect = vi.fn();

		await act(async () => {
			root.render(
				<TaskCardBody renderRole={CARD_ROLE} card={createCard()} columnId="backlog" onClick={onCardSelect} />,
			);
		});

		const viewPromptButton = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
			container,
			'button[aria-label="View original prompt"]',
		);
		await act(async () => {
			viewPromptButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			viewPromptButton?.click();
		});

		// 弹窗内容由 Radix Portal 挂到 document.body，但 React 合成事件仍会沿
		// React 组件树冒泡回卡片 shell；点击弹窗内非按钮区域不得触发选卡。
		const promptBlock = document.body.querySelector<HTMLElement>("[role='dialog'] pre");
		expect(promptBlock).not.toBeNull();

		await act(async () => {
			promptBlock?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			promptBlock?.click();
		});

		expect(onCardSelect).not.toHaveBeenCalled();
		expect(document.body.querySelector("[role='dialog'] pre")).not.toBeNull();
	});

	it.each(["backlog", "in_progress", "review", "validation", "trash"] as const)(
		"%s 卡片没有 Git 元数据时仍提供目录复制按钮",
		async (columnId) => {
			await act(async () => {
				root.render(
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId={columnId}
						resolveTaskWorkspaceAbsoluteDirectoryPath={async () => "/Users/alice/.cline/worktrees/task-1/kanban"}
					/>,
				);
			});
			expect(
				queryTaskCardElementIncludingPortalledActionToolbars(container, 'button[aria-label="Copy directory path"]'),
			).not.toBeNull();
			if (columnId === "backlog") {
				expect(container.querySelector("[data-task-directory]")).toBeNull();
			}
		},
	);

	it.each(["clipboard", "http"] as const)("已知路径的 %s 复制不等待延迟 resolver", async (clipboardTransport) => {
		mockWorkspaceSnapshot = {
			taskId: "task-1",
			path: "/Users/alice/.cline/worktrees/task-1/kanban",
			branch: null,
			isDetached: false,
			headCommit: null,
			baseCommit: null,
			commitsAheadOfBaseRef: null,
			commitsBehindBaseRef: null,
			changedFiles: null,
			additions: null,
			deletions: null,
		};
		let isHandlingClick = false;
		const copyDuringUserGesture = vi.fn(() => {
			if (!isHandlingClick) throw new Error("User gesture expired");
			return clipboardTransport === "http" ? true : Promise.resolve();
		});
		const previousClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
		const previousExecCommand = Object.getOwnPropertyDescriptor(document, "execCommand");
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: clipboardTransport === "clipboard" ? { writeText: copyDuringUserGesture } : undefined,
		});
		Object.defineProperty(document, "execCommand", { configurable: true, value: copyDuringUserGesture });
		try {
			const resolver = vi.fn(() => new Promise<string | null>(() => {}));
			await act(async () =>
				root.render(
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="review"
						resolveTaskWorkspaceAbsoluteDirectoryPath={resolver}
					/>,
				),
			);
			const button = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
				container,
				'button[aria-label="Copy directory path"]',
			);
			await act(async () => {
				isHandlingClick = true;
				button?.click();
				isHandlingClick = false;
				expect(copyDuringUserGesture).toHaveBeenCalledOnce();
			});
			expect(resolver).not.toHaveBeenCalled();
			expect(button?.querySelector("svg.lucide-check")).not.toBeNull();
		} finally {
			for (const [target, property, descriptor] of [
				[navigator, "clipboard", previousClipboard],
				[document, "execCommand", previousExecCommand],
			] as const) {
				if (descriptor) Object.defineProperty(target, property, descriptor);
				else Reflect.deleteProperty(target, property);
			}
		}
	});

	it("Backlog 延迟 resolver 的 ClipboardItem 写入在点击内同步发起", async () => {
		let resolveDirectoryPath!: (path: string) => void;
		const delayedDirectoryPath = new Promise<string>((resolve) => {
			resolveDirectoryPath = resolve;
		});
		let isHandlingClick = false;
		vi.stubGlobal("ClipboardItem", DeferredClipboardItem);
		const writeClipboardItems = vi.fn((items: [DeferredClipboardItem]) => {
			if (!isHandlingClick) return Promise.reject(new Error("User gesture expired"));
			return items[0].representations["text/plain"].then(() => undefined);
		});
		const writeText = vi.fn(() => Promise.reject(new Error("User gesture expired")));
		const previousClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: { write: writeClipboardItems, writeText },
		});
		try {
			await act(async () =>
				root.render(
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="backlog"
						resolveTaskWorkspaceAbsoluteDirectoryPath={() => delayedDirectoryPath}
					/>,
				),
			);
			const button = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
				container,
				'button[aria-label="Copy directory path"]',
			);
			act(() => {
				isHandlingClick = true;
				button?.click();
				isHandlingClick = false;
			});
			expect(writeClipboardItems).toHaveBeenCalledOnce();
			expect(writeText).not.toHaveBeenCalled();
			expect(button?.querySelector("svg.lucide-check")).toBeNull();
			await act(async () => resolveDirectoryPath("/Users/alice/.cline/worktrees/task-1/kanban"));
			expect(button?.querySelector("svg.lucide-check")).not.toBeNull();
			expect(notifyError).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
			if (previousClipboard) Object.defineProperty(navigator, "clipboard", previousClipboard);
			else Reflect.deleteProperty(navigator, "clipboard");
		}
	});

	it("HTTP 延迟预取完成后只在新的点击手势内原生复制", async () => {
		let resolveDirectoryPath!: (path: string) => void;
		const delayedDirectoryPath = new Promise<string>((resolve) => {
			resolveDirectoryPath = resolve;
		});
		let isHandlingClick = false;
		const previousClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
		const previousExecCommand = Object.getOwnPropertyDescriptor(document, "execCommand");
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
		const executeNativeClipboardCopy = vi.fn(() => isHandlingClick);
		Object.defineProperty(document, "execCommand", { configurable: true, value: executeNativeClipboardCopy });
		try {
			await act(async () =>
				root.render(
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="backlog"
						resolveTaskWorkspaceAbsoluteDirectoryPath={() => delayedDirectoryPath}
					/>,
				),
			);
			const button = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
				container,
				'button[aria-label="Copy directory path"]',
			);
			act(() => button?.focus());
			await act(async () => {
				isHandlingClick = true;
				button?.click();
				isHandlingClick = false;
			});
			expect(executeNativeClipboardCopy).not.toHaveBeenCalled();
			expect(notifyError).toHaveBeenCalledWith("Directory path is still loading. Please try copying again.");
			await act(async () => resolveDirectoryPath("/Users/alice/.cline/worktrees/task-1/kanban"));
			expect(executeNativeClipboardCopy).not.toHaveBeenCalled();
			await act(async () => {
				isHandlingClick = true;
				button?.click();
				isHandlingClick = false;
				expect(executeNativeClipboardCopy).toHaveBeenCalledWith("copy");
			});
			expect(button?.querySelector("svg.lucide-check")).not.toBeNull();
		} finally {
			for (const [target, property, descriptor] of [
				[navigator, "clipboard", previousClipboard],
				[document, "execCommand", previousExecCommand],
			] as const) {
				if (descriptor) Object.defineProperty(target, property, descriptor);
				else Reflect.deleteProperty(target, property);
			}
		}
	});

	it.each(["baseRef", "worktreeMode", "workspacePath", "resolver_identity"] as const)(
		"预取按路径参数失效并忽略旧请求，变化字段 %s",
		async (changedParameter) => {
			let resolveOldDirectoryPath!: (path: string) => void;
			const oldDirectoryPath = new Promise<string>((resolve) => {
				resolveOldDirectoryPath = resolve;
			});
			const oldResolver = vi.fn(() => oldDirectoryPath);
			const newResolver = vi.fn().mockResolvedValue("/Users/alice/new-workspace");
			const copyDirectoryPath = vi.fn().mockResolvedValue(undefined);
			const previousClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
			Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: copyDirectoryPath } });
			try {
				await act(async () =>
					root.render(
						<TaskCardBody
							renderRole={CARD_ROLE}
							card={createCard()}
							columnId="backlog"
							workspacePath="/Users/alice/project"
							resolveTaskWorkspaceAbsoluteDirectoryPath={oldResolver}
						/>,
					),
				);
				const button = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
					container,
					'button[aria-label="Copy directory path"]',
				);
				act(() => button?.focus());
				expect(oldResolver).toHaveBeenCalledOnce();
				await act(async () =>
					root.render(
						<TaskCardBody
							renderRole={CARD_ROLE}
							card={createCard(
								changedParameter === "baseRef"
									? { baseRef: "next-base" }
									: changedParameter === "worktreeMode"
										? { worktreeMode: "branch" }
										: {},
							)}
							columnId="backlog"
							workspacePath={
								changedParameter === "workspacePath" ? "/Users/alice/other-project" : "/Users/alice/project"
							}
							resolveTaskWorkspaceAbsoluteDirectoryPath={newResolver}
						/>,
					),
				);
				await act(async () => resolveOldDirectoryPath("/Users/alice/old-workspace"));
				if (changedParameter !== "resolver_identity") {
					await act(async () => button?.click());
					expect(copyDirectoryPath).not.toHaveBeenCalled();
					expect(newResolver).toHaveBeenCalledOnce();
				}
				await act(async () => button?.click());
				expect(copyDirectoryPath).toHaveBeenCalledWith(
					changedParameter === "resolver_identity" ? "/Users/alice/old-workspace" : "/Users/alice/new-workspace",
				);
				if (changedParameter === "resolver_identity") expect(newResolver).not.toHaveBeenCalled();
			} finally {
				if (previousClipboard) Object.defineProperty(navigator, "clipboard", previousClipboard);
				else Reflect.deleteProperty(navigator, "clipboard");
			}
		},
	);

	it("Backlog 复制运行时解析的绝对路径，不触发卡片编辑或启动", async () => {
		const copyDirectoryPath = vi.fn().mockResolvedValue(undefined);
		const previousClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: { writeText: copyDirectoryPath },
		});
		try {
			const resolveTaskWorkspaceAbsoluteDirectoryPath = vi
				.fn()
				.mockResolvedValue("/Users/alice/.cline/worktrees/task-1/kanban");
			const onEditTask = vi.fn();
			const onStartTask = vi.fn();
			await act(async () => {
				root.render(
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="backlog"
						resolveTaskWorkspaceAbsoluteDirectoryPath={resolveTaskWorkspaceAbsoluteDirectoryPath}
						onClick={onEditTask}
						onStart={onStartTask}
					/>,
				);
			});
			const copyButton = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
				container,
				'button[aria-label="Copy directory path"]',
			);
			expect(copyButton).not.toBeNull();
			await act(async () => copyButton?.focus());
			await act(async () => {
				copyButton?.click();
			});
			expect(resolveTaskWorkspaceAbsoluteDirectoryPath).toHaveBeenCalledWith(
				expect.objectContaining({ id: "task-1" }),
			);
			expect(copyDirectoryPath).toHaveBeenCalledWith("/Users/alice/.cline/worktrees/task-1/kanban");
			expect(onEditTask).not.toHaveBeenCalled();
			expect(onStartTask).not.toHaveBeenCalled();
			expect(copyButton?.querySelector("svg.lucide-check")).not.toBeNull();
		} finally {
			if (previousClipboard) {
				Object.defineProperty(navigator, "clipboard", previousClipboard);
			} else {
				Reflect.deleteProperty(navigator, "clipboard");
			}
		}
	});

	it.each(["path_query", "clipboard_write"] as const)("%s 失败时不显示复制成功", async (failureStage) => {
		const copyDirectoryPath = vi.fn().mockRejectedValue(new Error("clipboard unavailable"));
		const previousClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
		vi.stubGlobal("ClipboardItem", DeferredClipboardItem);
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: {
				writeText: copyDirectoryPath,
				write: (items: [DeferredClipboardItem]) =>
					items[0].representations["text/plain"].then(() => copyDirectoryPath()),
			},
		});
		try {
			const resolveTaskWorkspaceAbsoluteDirectoryPath =
				failureStage === "path_query"
					? vi.fn().mockRejectedValue(new Error("workspace unavailable"))
					: vi.fn().mockResolvedValue("/Users/alice/.cline/worktrees/task-1/kanban");
			await act(async () => {
				root.render(
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="backlog"
						resolveTaskWorkspaceAbsoluteDirectoryPath={resolveTaskWorkspaceAbsoluteDirectoryPath}
					/>,
				);
			});
			const copyButton = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
				container,
				'button[aria-label="Copy directory path"]',
			);
			await act(async () => copyButton?.click());
			expect(copyButton?.querySelector("svg.lucide-check")).toBeNull();
			expect(notifyError).toHaveBeenCalledWith(
				failureStage === "path_query" ? "workspace unavailable" : "clipboard unavailable",
			);
			if (failureStage === "path_query") {
				expect(copyDirectoryPath).not.toHaveBeenCalled();
			}
		} finally {
			if (previousClipboard) {
				Object.defineProperty(navigator, "clipboard", previousClipboard);
			} else {
				Reflect.deleteProperty(navigator, "clipboard");
			}
		}
	});

	it.each([true, false])("HTTP 原生复制返回 %s 时反馈与实际结果一致", async (copySucceeded) => {
		const previousClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
		const previousExecCommand = Object.getOwnPropertyDescriptor(document, "execCommand");
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
		const executeNativeClipboardCopy = vi.fn().mockReturnValue(copySucceeded);
		Object.defineProperty(document, "execCommand", { configurable: true, value: executeNativeClipboardCopy });
		try {
			await act(async () => {
				root.render(
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="backlog"
						resolveTaskWorkspaceAbsoluteDirectoryPath={async () => "/Users/alice/.cline/worktrees/task-1/kanban"}
					/>,
				);
			});
			const copyButton = queryTaskCardElementIncludingPortalledActionToolbars<HTMLButtonElement>(
				container,
				'button[aria-label="Copy directory path"]',
			);
			await act(async () => copyButton?.focus());
			await act(async () => copyButton?.click());
			expect(executeNativeClipboardCopy).toHaveBeenCalledWith("copy");
			expect(copyButton?.querySelector("svg.lucide-check") !== null).toBe(copySucceeded);
			expect(document.body.querySelector("textarea")).toBeNull();
			expect(vi.mocked(notifyError).mock.calls.length).toBe(copySucceeded ? 0 : 1);
		} finally {
			for (const [target, property, descriptor] of [
				[navigator, "clipboard", previousClipboard],
				[document, "execCommand", previousExecCommand],
			] as const) {
				if (descriptor) Object.defineProperty(target, property, descriptor);
				else Reflect.deleteProperty(target, property);
			}
		}
	});

	it("目录行不再提供显示完整路径的原生 title", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard({ id: "trash-task-1" })}
						columnId="trash"
						workspacePath="/Users/alice/projects/kanban"
					/>
				</TooltipProvider>,
			);
		});

		const directoryRow = container.querySelector("[data-task-directory]");
		expect(directoryRow).not.toBeNull();
		expect(directoryRow?.hasAttribute("title")).toBe(false);
	});

	it("All projects 当前项目非焦点完整卡用轮询补齐目录行，并优先采用之后收到的推流", async () => {
		mockPolledWorkspaceSnapshot = {
			taskId: "task-1",
			path: "/isolated/worktrees/current-project-non-focused-task",
			branch: null,
			isDetached: true,
			headCommit: "1234567890abcdef",
			baseCommit: "fedcba0987654321",
			commitsAheadOfBaseRef: 3,
			commitsBehindBaseRef: 12,
			changedFiles: 2,
			additions: 5,
			deletions: 1,
		};
		const renderExpandedCard = () =>
			root.render(
				<TaskCardBody
					taskCardWorkspaceIdForCrossProjectGitMetadataPolling="project-a"
					card={createCard()}
					columnId="review"
					renderRole="expanded_card_copy_in_cross_project_task_switcher_row"
				/>,
			);
		await act(async () => renderExpandedCard());
		const directoryRow = container.querySelector("[data-task-directory]");
		expect(directoryRow).not.toBeNull();
		expect(directoryRow?.hasAttribute("title")).toBe(false);
		expect(directoryRow?.textContent).toContain("2 files");
		expect(directoryRow?.querySelector("svg.lucide-arrow-up")).not.toBeNull();
		expect(directoryRow?.querySelector("svg.lucide-arrow-down")).not.toBeNull();

		mockWorkspaceSnapshot = { ...mockPolledWorkspaceSnapshot, changedFiles: 4 };
		await act(async () => renderExpandedCard());
		expect(container.querySelector("[data-task-directory]")?.textContent).toContain("4 files");

		await act(async () => {
			root.render(
				<TaskCardBody
					card={createCard()}
					columnId="review"
					taskCardOwnedByOtherProjectWorkspaceId="project-b"
					renderRole="expanded_card_copy_in_cross_project_task_switcher_row"
				/>,
			);
		});
		expect(container.querySelector("[data-task-directory]")).toBeNull();
	});

	it.each([
		"focused_task_card_copy_in_cross_project_task_switcher",
		"focused_task_card_copy_in_mobile_detail_header",
	] as const)("聚焦时旧推流不覆盖较新的轮询分支关系，后续真实减少仍显示：%s", async (role) => {
		const snapshot = (behind: number, observedAt: number): ReviewTaskWorkspaceSnapshot => ({
			taskId: "task-1",
			path: "/isolated/worktrees/task-1",
			branch: null,
			isDetached: true,
			headCommit: "1234567890abcdef",
			baseCommit: "fedcba0987654321",
			declaredBaseRef: "main",
			effectiveBaseRef: "main",
			commitsAheadOfBaseRef: 0,
			commitsBehindBaseRef: behind,
			workspaceGitStatusObservationSource: "live_worktree",
			workspaceGitStatusObservedAt: observedAt,
			changedFiles: 2,
			additions: 5,
			deletions: 1,
		});
		const renderCard = async (renderRole: TaskCardBodyRenderRole, baseRef = "main") => {
			await act(async () =>
				root.render(
					<TooltipProvider>
						<TaskCardBody
							taskCardWorkspaceIdForCrossProjectGitMetadataPolling="project-a"
							card={createCard({ baseRef })}
							columnId="review"
							renderRole={renderRole}
						/>
					</TooltipProvider>,
				),
			);
			return container.querySelector("[data-task-card-base-branch-relation-group] [title]")?.getAttribute("title");
		};

		mockPolledWorkspaceSnapshot = snapshot(7, 2000);
		expect(await renderCard("expanded_card_copy_in_cross_project_task_switcher_row")).toContain(
			"7 commits behind main",
		);
		mockPollStatus = "unavailable";
		mockWorkspaceSnapshot = { ...snapshot(2, 1000), changedFiles: 4 };
		expect(await renderCard(role)).toContain("7 commits behind main");
		expect(container.querySelector("[data-task-directory]")?.textContent).toContain("4 files");
		expect(container.textContent).not.toContain("Git 刷新失败");
		const failedProbe: ReviewTaskWorkspaceSnapshot = {
			...snapshot(2, 1000),
			workspaceGitStatusObservationSource: "unavailable",
			workspaceGitStatusObservedAt: null,
			commitsAheadOfBaseRef: null,
			commitsBehindBaseRef: null,
			changedFiles: null,
			additions: null,
			deletions: null,
		};
		mockWorkspaceSnapshot = failedProbe;
		mockPolledWorkspaceSnapshot = null;
		mockPollStatus = "loading";
		await renderCard(role);
		expect(container.textContent).toContain("Git 加载中…");
		mockPollStatus = "unavailable";
		await renderCard(role);
		expect(container.textContent).toContain("Git 暂不可用");
		expect(container.textContent).not.toContain("显示上次数据");
		mockPollStatus = "available";
		mockPolledWorkspaceSnapshot = snapshot(7, 2000);
		expect(await renderCard(role)).toContain("7 commits behind main");
		expect(container.querySelector("[data-task-directory]")?.textContent).toContain("2 files");
		mockWorkspaceSnapshot = snapshot(7, 2000);
		expect(await renderCard(role)).toContain("7 commits behind main");
		mockWorkspaceSnapshot = snapshot(1, 3000);
		expect(await renderCard(role)).toContain("1 commit behind main");
		mockTaskWorkspaceInfo = {
			taskId: "task-1",
			path: mockWorkspaceSnapshot.path,
			baseRef: "main",
			exists: false,
			branch: null,
			isDetached: false,
			headCommit: null,
		};
		mockPolledWorkspaceSnapshot = snapshot(8, 4000);
		expect(await renderCard(role)).toContain("1 commit behind main");
		mockWorkspaceSnapshot = failedProbe;
		expect(await renderCard(role, "release")).toBeUndefined();
		mockWorkspaceSnapshot = undefined;
		expect(await renderCard(role, "release")).toBeUndefined();
	});

	it("目录行展示与 base 分支的双向分歧，且不再展示 HEAD 短 SHA", async () => {
		mockWorkspaceSnapshot = {
			taskId: "task-1",
			path: "/tmp/worktrees/task-1",
			branch: null,
			isDetached: true,
			headCommit: "1234567890abcdef",
			baseCommit: "fedcba0987654321",
			commitsAheadOfBaseRef: 3,
			commitsBehindBaseRef: 12,
			changedFiles: 2,
			additions: 5,
			deletions: 1,
		};

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody renderRole={CARD_ROLE} card={createCard()} columnId="review" />
				</TooltipProvider>,
			);
		});

		const directoryRow = container.querySelector("[data-task-directory]");
		expect(directoryRow?.querySelector('[data-task-workspace-mode-icon="worktree"]')).not.toBeNull();
		expect(directoryRow?.textContent).not.toContain("worktree");
		expect(directoryRow?.textContent).toContain("3");
		expect(directoryRow?.textContent).toContain("12");
		expect(directoryRow?.querySelector("svg.lucide-arrow-up")).not.toBeNull();
		expect(directoryRow?.querySelector("svg.lucide-arrow-down")).not.toBeNull();
		// 短 SHA 槽位已移除：既不展示 HEAD，也不展示 fork-point。
		expect(directoryRow?.textContent).not.toContain("12345678");
		expect(directoryRow?.textContent).not.toContain("fedcba09");
	});

	it("两侧分歧均为 0 时目录行不渲染分歧指示器", async () => {
		mockWorkspaceSnapshot = {
			taskId: "task-1",
			path: "/tmp/worktrees/task-1",
			branch: null,
			isDetached: true,
			headCommit: "1234567890abcdef",
			baseCommit: "1234567890abcdef",
			commitsAheadOfBaseRef: 0,
			commitsBehindBaseRef: 0,
			changedFiles: 2,
			additions: 5,
			deletions: 1,
		};

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody renderRole={CARD_ROLE} card={createCard()} columnId="review" />
				</TooltipProvider>,
			);
		});

		const directoryRow = container.querySelector("[data-task-directory]");
		// 刚开工、尚未提交也未落后的任务不该多出一对 "0"，脏文件统计仍照常展示。
		expect(directoryRow?.querySelector('[data-task-workspace-mode-icon="worktree"]')).not.toBeNull();
		expect(directoryRow?.textContent).not.toContain("worktree");
		expect(directoryRow?.textContent).toContain("2 files");
		expect(directoryRow?.querySelector("svg.lucide-arrow-up")).toBeNull();
		expect(directoryRow?.querySelector("svg.lucide-arrow-down")).toBeNull();
	});

	it("工作区文件数与增删行数全为 0 时不渲染脏统计", async () => {
		mockWorkspaceSnapshot = {
			taskId: "task-1",
			path: "/tmp/worktrees/task-1",
			branch: null,
			isDetached: true,
			headCommit: "1234567890abcdef",
			baseCommit: "1234567890abcdef",
			commitsAheadOfBaseRef: 0,
			commitsBehindBaseRef: 0,
			changedFiles: 0,
			additions: 0,
			deletions: 0,
		};

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody renderRole={CARD_ROLE} card={createCard()} columnId="review" />
				</TooltipProvider>,
			);
		});

		const directoryRow = container.querySelector("[data-task-directory]");
		expect(directoryRow?.querySelector('[data-task-workspace-mode-icon="worktree"]')).not.toBeNull();
		expect(directoryRow?.textContent).not.toContain("worktree");
		expect(directoryRow?.textContent).not.toContain("0 files");
		expect(directoryRow?.textContent).not.toContain("+0");
		expect(directoryRow?.textContent).not.toContain("-0");
	});

	it("存在文件变化但增删行数均为 0 时仍渲染脏统计", async () => {
		mockWorkspaceSnapshot = {
			taskId: "task-1",
			path: "/tmp/worktrees/task-1",
			branch: null,
			isDetached: true,
			headCommit: "1234567890abcdef",
			baseCommit: "1234567890abcdef",
			commitsAheadOfBaseRef: 0,
			commitsBehindBaseRef: 0,
			changedFiles: 1,
			additions: 0,
			deletions: 0,
		};

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody renderRole={CARD_ROLE} card={createCard()} columnId="review" />
				</TooltipProvider>,
			);
		});

		const directoryRow = container.querySelector("[data-task-directory]");
		expect(directoryRow?.textContent).toContain("1 file");
		expect(directoryRow?.textContent).toContain("+0");
		expect(directoryRow?.textContent).toContain("-0");
	});

	it("目录行展示已有证据的 task commits 回流数量", async () => {
		mockWorkspaceSnapshot = {
			taskId: "task-1",
			path: "/tmp/worktrees/task-1",
			branch: null,
			isDetached: true,
			headCommit: "1234567890abcdef",
			baseCommit: "fedcba0987654321",
			commitsAheadOfBaseRef: 1,
			commitsBehindBaseRef: 0,
			taskCommitsIntegratedIntoBaseRef: 2,
			taskCommitIntegrationTrackingStatus: "complete",
			workspaceGitStatusObservationSource: "persisted_final_snapshot",
			workspaceGitStatusObservedAt: 100,
			changedFiles: 0,
			additions: 0,
			deletions: 0,
		};

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody renderRole={CARD_ROLE} card={createCard()} columnId="trash" />
				</TooltipProvider>,
			);
		});

		const integratedIndicator = container.querySelector("[data-task-commits-integrated-into-base-ref]");
		expect(integratedIndicator?.textContent).toBe("2");
		expect(integratedIndicator?.className).toContain("text-status-green");
	});

	it.each(["legacy_history_unavailable", "task_commit_ownership_history_incomplete"] as const)(
		"回流数量证据不足（%s）时显示为问号",
		async (taskCommitIntegrationTrackingStatus) => {
			mockWorkspaceSnapshot = {
				taskId: "task-1",
				path: "/tmp/worktrees/task-1",
				branch: null,
				isDetached: true,
				headCommit: null,
				baseCommit: null,
				commitsAheadOfBaseRef: null,
				commitsBehindBaseRef: null,
				taskCommitsIntegratedIntoBaseRef: null,
				taskCommitIntegrationTrackingStatus,
				workspaceGitStatusObservationSource: "unavailable",
				workspaceGitStatusObservedAt: null,
				changedFiles: null,
				additions: null,
				deletions: null,
			};

			await act(async () => {
				root.render(
					<TooltipProvider>
						<TaskCardBody renderRole={CARD_ROLE} card={createCard()} columnId="trash" />
					</TooltipProvider>,
				);
			});

			expect(container.querySelector("[data-task-commits-integrated-into-base-ref]")?.textContent).toBe("?");
		},
	);

	it("shows formatted agent override details with model name and reasoning effort", async () => {
		mockWorkspaceSnapshot = {
			taskId: "task-1",
			path: "/tmp/worktrees/task-1",
			branch: "feature/override",
			isDetached: false,
			headCommit: "1234567890abcdef",
			baseCommit: null,
			commitsAheadOfBaseRef: null,
			commitsBehindBaseRef: null,
			changedFiles: 2,
			additions: 5,
			deletions: 1,
		};

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard({
							agentId: "cline",
							clineSettings: {
								modelId: "openai/gpt-5.5",
								reasoningEffort: "low",
							},
						})}
						columnId="review"
					/>
				</TooltipProvider>,
			);
		});

		expect(getAgentBadgeLabel(container)).toContain("Cline");
		expect(getAgentBadgeLabel(container)).toContain("low");
		expect(container.textContent).not.toContain("openai/gpt-5.5");
	});

	it("shows the task-level indicator for reasoning-only overrides", async () => {
		await act(async () => {
			root.render(
				<TaskCardBody
					renderRole={CARD_ROLE}
					card={createCard({
						agentId: "cline",
						clineSettings: {
							reasoningEffort: "low",
						},
					})}
					columnId="backlog"
				/>,
			);
		});

		expect(getAgentBadgeLabel(container)).toContain("low");
	});

	it("shows a fallback indicator for reasoning-only overrides without a resolved default model", async () => {
		await act(async () => {
			root.render(
				<TaskCardBody
					renderRole={CARD_ROLE}
					card={createCard({
						agentId: "cline",
						clineSettings: {
							reasoningEffort: "low",
						},
					})}
					columnId="backlog"
				/>,
			);
		});

		expect(getAgentBadgeLabel(container)).toContain("low");
	});

	it("shows explicit default reasoning metadata for reasoning-only task overrides", async () => {
		await act(async () => {
			root.render(
				<TaskCardBody
					renderRole={CARD_ROLE}
					card={createCard({
						agentId: "cline",
						clineSettings: {},
					})}
					columnId="backlog"
				/>,
			);
		});

		expect(getAgentBadgeLabel(container)).toContain("Cline（已退役）");
		expect(container.textContent).not.toContain("GPT-5.5 (High)");
	});

	it("does not mislabel provider-only overrides as the global default model", async () => {
		await act(async () => {
			root.render(
				<TaskCardBody
					renderRole={CARD_ROLE}
					card={createCard({
						agentId: "cline",
						clineSettings: {
							providerId: "groq",
						},
					})}
					columnId="backlog"
				/>,
			);
		});

		expect(getAgentBadgeLabel(container)).toContain("groq");
		expect(container.textContent).not.toContain("GPT-5.5");
	});

	it("does not show inherited global reasoning for explicit model overrides using default effort", async () => {
		await act(async () => {
			root.render(
				<TaskCardBody
					renderRole={CARD_ROLE}
					card={createCard({
						agentId: "cline",
						clineSettings: {
							modelId: "openai/gpt-5.5",
						},
					})}
					columnId="backlog"
				/>,
			);
		});

		expect(getAgentBadgeLabel(container)).toContain("openai/gpt-5.5");
		expect(container.textContent).not.toContain("GPT-5.5 (High)");
	});

	it("Backlog 仅保留图标，忽略失败会话的 Agent，未授权时不显示启动", async () => {
		for (const agentId of [undefined, "codex"] as const) {
			await act(async () =>
				root.render(
					<TaskCardBody
						renderRole={CARD_ROLE}
						columnId="backlog"
						card={createCard({ agentId })}
						defaultAgentId="codex"
						sessionSummary={createSummary("failed", { agentId: "claude", startedAt: null })}
					/>,
				),
			);
			expect(container.textContent).not.toContain("· Codex");
			expect(getAgentBadgeLabel(container)).toContain(agentId ? "固定 · OpenAI Codex" : "跟随默认 · OpenAI Codex");
			expect(Boolean(container.querySelector("[data-agent-badge] svg.lucide-lock"))).toBe(Boolean(agentId));
			expect(
				queryTaskCardElementIncludingPortalledActionToolbars(container, 'button[aria-label="Start task"]'),
			).toBeNull();
		}
	});

	it("always shows the global default agent when the task has no agent override", async () => {
		await act(async () => {
			root.render(
				<TaskCardBody renderRole={CARD_ROLE} card={createCard()} columnId="backlog" defaultAgentId="claude" />,
			);
		});

		expect(getAgentBadgeLabel(container)).toContain("Claude Code");
	});

	it.each(["review", "backlog"] as const)("shows the agent locked from the previous run in %s", async (columnId) => {
		await act(async () => {
			root.render(
				<TaskCardBody
					renderRole={CARD_ROLE}
					card={createCard()}
					columnId={columnId}
					sessionSummary={createSummary("awaiting_review", { agentId: "cline" })}
					defaultAgentId="claude"
				/>,
			);
		});

		expect(getAgentBadgeLabel(container)).toContain("Cline");
		expect(container.textContent).not.toContain("Claude Code");
	});

	it("shows the task-level agent override over the global default", async () => {
		await act(async () => {
			root.render(
				<TaskCardBody
					renderRole={CARD_ROLE}
					card={createCard({ agentId: "codex" })}
					columnId="backlog"
					defaultAgentId="claude"
				/>,
			);
		});

		expect(getAgentBadgeLabel(container)).toContain("OpenAI Codex");
		expect(container.textContent).not.toContain("Claude Code");
	});

	it("shows no agent badge when there is no override, session, or default agent", async () => {
		await act(async () => {
			root.render(<TaskCardBody renderRole={CARD_ROLE} card={createCard()} columnId="backlog" />);
		});

		expect(container.querySelector("svg.lucide-bot")).toBeNull();
	});

	it("shows tool input details in the session preview text", async () => {
		await act(async () => {
			root.render(
				<TaskCardBody
					renderRole={CARD_ROLE}
					card={createCard()}
					columnId="in_progress"
					sessionSummary={{
						taskId: "task-1",
						state: "running",
						agentId: "cline",
						workspacePath: "/tmp/worktree",
						pid: null,
						startedAt: Date.now(),
						updatedAt: Date.now(),
						lastOutputAt: Date.now(),
						reviewReason: null,
						exitCode: null,
						lastHookAt: Date.now(),
						latestHookActivity: {
							activityText: "Using Read",
							toolName: "Read",
							toolInputSummary: "src/index.ts",
							finalMessage: null,
							hookEventName: "tool_call",
							notificationType: null,
							source: "cline-sdk",
						},
						latestTurnCheckpoint: null,
						previousTurnCheckpoint: null,
					}}
				/>,
			);
		});

		expect(container.textContent).toContain("Read(src/index.ts)");
		expect(container.textContent).not.toContain("Using Read");
	});

	it("shows non-cline tool activity in the compact tool label format", async () => {
		await act(async () => {
			root.render(
				<TaskCardBody
					renderRole={CARD_ROLE}
					card={createCard()}
					columnId="in_progress"
					sessionSummary={createSummary("running", {
						agentId: "claude",
						latestHookActivity: {
							activityText: "Completed Read: src/index.ts",
							toolName: "Read",
							toolInputSummary: null,
							finalMessage: null,
							hookEventName: "tool_result",
							notificationType: null,
							source: "claude",
						},
					})}
				/>,
			);
		});

		expect(container.textContent).toContain("Read(src/index.ts)");
		expect(container.textContent).not.toContain("Completed Read");
	});

	it("keeps canonical tool names in the session preview label", async () => {
		await act(async () => {
			root.render(
				<TaskCardBody
					renderRole={CARD_ROLE}
					card={createCard()}
					columnId="in_progress"
					sessionSummary={createSummary("running", {
						agentId: "kiro",
						latestHookActivity: {
							activityText: "Using fs_write: src/index.ts",
							toolName: "fs_write",
							toolInputSummary: null,
							finalMessage: null,
							hookEventName: "preToolUse",
							notificationType: null,
							source: "kiro",
						},
					})}
				/>,
			);
		});

		expect(container.textContent).toContain("fs_write(src/index.ts)");
	});

	it("parses codex tool activity into the compact tool label format", async () => {
		await act(async () => {
			root.render(
				<TaskCardBody
					renderRole={CARD_ROLE}
					card={createCard()}
					columnId="in_progress"
					sessionSummary={createSummary("running", {
						agentId: "codex",
						latestHookActivity: {
							activityText: "Calling Read: src/index.ts",
							toolName: null,
							toolInputSummary: null,
							finalMessage: null,
							hookEventName: "raw_response_item",
							notificationType: null,
							source: "codex",
						},
					})}
				/>,
			);
		});

		expect(container.textContent).toContain("Read(src/index.ts)");
		expect(container.textContent).not.toContain("Calling Read");
	});

	it("does not show a stale bare tool name for non-tool review updates", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="review"
						sessionSummary={createSummary("awaiting_review", {
							agentId: "kiro",
							latestHookActivity: {
								activityText: "Waiting for review",
								toolName: "fs_write",
								toolInputSummary: null,
								finalMessage: null,
								hookEventName: "stop",
								notificationType: null,
								source: "kiro",
							},
						})}
					/>
				</TooltipProvider>,
			);
		});

		expect(container.textContent).toContain("Waiting for review");
		expect(container.textContent).not.toContain("fs_write");
	});

	it("keeps showing the last cline tool label during assistant streaming", async () => {
		await act(async () => {
			root.render(
				<TaskCardBody
					renderRole={CARD_ROLE}
					card={createCard()}
					columnId="in_progress"
					sessionSummary={{
						taskId: "task-1",
						state: "running",
						agentId: "cline",
						workspacePath: "/tmp/worktree",
						pid: null,
						startedAt: Date.now(),
						updatedAt: Date.now(),
						lastOutputAt: Date.now(),
						reviewReason: null,
						exitCode: null,
						lastHookAt: Date.now(),
						latestHookActivity: {
							activityText: "Agent active",
							toolName: "Read",
							toolInputSummary: "src/index.ts",
							finalMessage: "Looking at the file now",
							hookEventName: "assistant_delta",
							notificationType: null,
							source: "cline-sdk",
						},
						latestTurnCheckpoint: null,
						previousTurnCheckpoint: null,
					}}
				/>,
			);
		});

		expect(container.textContent).toContain("Read(src/index.ts)");
		expect(container.textContent).not.toContain("Thinking...");
	});

	it("renders session activity as single-line truncated text on trash cards", async () => {
		const preview =
			"Reviewing the archived implementation details and collecting the final notes for the handoff before cleanup hidden tail";

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="trash"
						sessionSummary={createSummary("awaiting_review", {
							latestHookActivity: {
								activityText: null,
								toolName: null,
								toolInputSummary: null,
								finalMessage: preview,
								hookEventName: "assistant_delta",
								notificationType: null,
								source: "cline-sdk",
							},
						})}
					/>
				</TooltipProvider>,
			);
		});

		const findButton = (label: string) =>
			Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === label);

		// Session activity uses CSS truncation with no See more / Less buttons
		expect(findButton("See more")).toBeUndefined();
		expect(findButton("Less")).toBeUndefined();

		// The full text is in the DOM (CSS handles visual truncation)
		expect(container.textContent).toContain(preview);
	});

	it("renders session activity as single-line truncated text for running tasks", async () => {
		const preview =
			"Reviewing the archived implementation details and collecting the final notes for the handoff before cleanup hidden tail";

		await act(async () => {
			root.render(
				<TaskCardBody
					renderRole={CARD_ROLE}
					card={createCard()}
					columnId="in_progress"
					sessionSummary={createSummary("running", {
						latestHookActivity: {
							activityText: null,
							toolName: null,
							toolInputSummary: null,
							finalMessage: preview,
							hookEventName: "assistant_delta",
							notificationType: null,
							source: "cline-sdk",
						},
					})}
				/>,
			);
		});

		const findButton = (label: string) =>
			Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === label);

		// Session activity uses CSS truncation with no See more / Less buttons
		expect(findButton("See more")).toBeUndefined();
		expect(findButton("Less")).toBeUndefined();

		// The full text is in the DOM (CSS handles visual truncation)
		expect(container.textContent).toContain(preview);
	});

	it("shows the latest assistant preview on active task cards", async () => {
		await act(async () => {
			root.render(
				<TaskCardBody
					renderRole={CARD_ROLE}
					card={createCard()}
					columnId="in_progress"
					sessionSummary={createSummary("running", {
						latestHookActivity: {
							activityText: "Reviewing the final diff",
							toolName: null,
							toolInputSummary: null,
							finalMessage: "Reviewing the final diff",
							hookEventName: "assistant_delta",
							notificationType: null,
							source: "cline-sdk",
						},
					})}
				/>,
			);
		});

		expect(container.textContent).toContain("Reviewing the final diff");
		expect(container.textContent).not.toContain("Thinking...");
	});

	it("shows normal agent messages without the agent prefix", async () => {
		await act(async () => {
			root.render(
				<TaskCardBody
					renderRole={CARD_ROLE}
					card={createCard()}
					columnId="in_progress"
					sessionSummary={createSummary("running", {
						agentId: "codex",
						latestHookActivity: {
							activityText: "Agent: checking the next file",
							toolName: null,
							toolInputSummary: null,
							finalMessage: null,
							hookEventName: "agent_message",
							notificationType: null,
							source: "codex",
						},
					})}
				/>,
			);
		});

		expect(container.textContent).toContain("checking the next file");
		expect(container.textContent).not.toContain("Agent:");
	});

	const getTitleParagraph = (container: HTMLElement) =>
		Array.from(container.querySelectorAll("p")).find(
			(paragraph) => paragraph.textContent?.trim() === "Review API changes",
		);

	it("opens the shared task editor instead of inline title editing when requested", async () => {
		const onOpenTaskEditor = vi.fn();

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId="backlog"
						onOpenTaskEditor={onOpenTaskEditor}
						onSaveTitle={() => {}}
					/>
				</TooltipProvider>,
			);
		});

		await act(async () => {
			container
				.querySelector<HTMLButtonElement>('[aria-label="Edit task title"]')
				?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});

		expect(onOpenTaskEditor).toHaveBeenCalledTimes(1);
		expect(container.querySelector("textarea")).toBeNull();
	});

	it("enters title edit mode on double-click for in-progress cards", async () => {
		await act(async () => {
			root.render(
				<TaskCardBody renderRole={CARD_ROLE} card={createCard()} columnId="in_progress" onSaveTitle={() => {}} />,
			);
		});

		expect(container.querySelector("textarea")).toBeNull();

		await act(async () => {
			getTitleParagraph(container)?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		});

		const titleEditField = container.querySelector<HTMLTextAreaElement>("textarea");
		expect(titleEditField).toBeInstanceOf(HTMLTextAreaElement);
		expect(titleEditField?.value).toBe("Review API changes");
	});

	it("enters title edit mode on double-click for done (trash) cards", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TaskCardBody renderRole={CARD_ROLE} card={createCard()} columnId="trash" onSaveTitle={() => {}} />
				</TooltipProvider>,
			);
		});

		await act(async () => {
			getTitleParagraph(container)?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		});

		expect(container.querySelector("textarea")).toBeInstanceOf(HTMLTextAreaElement);
	});

	it("副标题不重复简介，切换输入框不提交，Enter 仅保存更改的副标题", async () => {
		const onSaveTitle = vi.fn();
		const card = createCard({ taskSubtitle: "原方案", taskDescription: "原方案" });
		await act(async () => {
			root.render(<TaskCardBody renderRole={CARD_ROLE} card={card} columnId="review" onSaveTitle={onSaveTitle} />);
		});
		expect(container.querySelector("[data-task-card-subtitle]")?.textContent).toBe("原方案");
		expect(container.textContent?.match(/原方案/g)).toHaveLength(1);
		await act(async () => {
			getTitleParagraph(container)?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		});
		const title = container.querySelector<HTMLTextAreaElement>("textarea");
		const subtitle = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="任务副标题"]');
		if (!title || !subtitle) throw new Error("缺少主副标题输入框");
		await act(async () => {
			title.focus();
			subtitle.focus();
			setControlledTextareaValue(subtitle, "新发现");
		});
		// 进入编辑后立即切换到副标题，下一帧也不能被默认焦点抢走。
		await act(async () => {
			await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
		});
		expect(document.activeElement).toBe(subtitle);
		expect(onSaveTitle).not.toHaveBeenCalled();
		await act(async () => {
			subtitle.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});
		expect(onSaveTitle).toHaveBeenCalledExactlyOnceWith("task-1", undefined, "新发现");
	});
	it("编辑主标题时到达的副标题更新不打断输入也不被回写", async () => {
		const save = vi.fn();
		const renderCard = (taskSubtitle: string) =>
			root.render(
				<TaskCardBody
					renderRole={CARD_ROLE}
					card={createCard({ taskSubtitle })}
					columnId="review"
					onSaveTitle={save}
				/>,
			);
		await act(async () => renderCard("旧发现"));
		await act(async () => {
			getTitleParagraph(container)?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		});
		const title = container.querySelector("textarea");
		if (!title) throw new Error("缺少标题输入框");
		await act(async () => {
			title.focus();
			setControlledTextareaValue(title, "原始问题");
		});
		await act(async () => renderCard("新发现"));
		expect(title.isConnected).toBe(true);
		expect(title.value).toBe("原始问题");
		await act(async () => title.blur());
		expect(save).toHaveBeenCalledExactlyOnceWith("task-1", "原始问题");
	});
	it("saves the renamed title on Enter after double-click edit", async () => {
		const onSaveTitle = vi.fn();

		await act(async () => {
			root.render(
				<TaskCardBody renderRole={CARD_ROLE} card={createCard()} columnId="review" onSaveTitle={onSaveTitle} />,
			);
		});

		await act(async () => {
			getTitleParagraph(container)?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		});

		const titleEditField = container.querySelector<HTMLTextAreaElement>("textarea");
		expect(titleEditField).toBeInstanceOf(HTMLTextAreaElement);

		await act(async () => {
			titleEditField?.focus();
			if (titleEditField) {
				setControlledTextareaValue(titleEditField, "Renamed via enter");
			}
			titleEditField?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});

		expect(onSaveTitle).toHaveBeenCalledWith("task-1", "Renamed via enter");
	});

	it.each(["in_progress", "trash"] as const)("%s 卡单击打开详情，双击只改标题", async (columnId) => {
		vi.useFakeTimers();
		try {
			const onClick = vi.fn();

			await act(async () => {
				root.render(
					<TaskCardBody
						renderRole={CARD_ROLE}
						card={createCard()}
						columnId={columnId}
						onClick={onClick}
						onSaveTitle={() => {}}
					/>,
				);
			});

			const shell = container.querySelector<HTMLElement>(".kb-board-card-shell");
			expect(shell).toBeInstanceOf(HTMLElement);

			// 单击不应立即导航——延迟窗口内挂起。
			await act(async () => {
				shell?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
			});
			expect(onClick).not.toHaveBeenCalled();

			// 推进延迟窗口后才真正导航。
			await act(async () => {
				vi.advanceTimersByTime(220);
			});
			expect(onClick).toHaveBeenCalledTimes(1);

			onClick.mockClear();

			// 双击：第一击排程后 dblclick 取消之，导航不触发、进入标题编辑。
			await act(async () => {
				shell?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
				shell?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
			});
			await act(async () => {
				vi.advanceTimersByTime(500);
			});
			expect(onClick).not.toHaveBeenCalled();
			expect(container.querySelector("textarea")).toBeInstanceOf(HTMLTextAreaElement);
		} finally {
			vi.useRealTimers();
		}
	});
});
