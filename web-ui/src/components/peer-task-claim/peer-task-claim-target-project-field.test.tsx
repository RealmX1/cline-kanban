import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaimProjectToThisInstanceDialog } from "@/components/peer-task-claim/claim-project-to-this-instance-dialog";
import { ClaimTaskToThisInstanceDialog } from "@/components/peer-task-claim/claim-task-to-this-instance-dialog";
import {
	PeerTaskClaimDialogHostProvider,
	usePeerTaskClaimDialogHost,
} from "@/components/peer-task-claim/peer-task-claim-dialog-host";
import { TooltipProvider } from "@/components/ui/tooltip";

const claimQuery = vi.hoisted(() => ({
	previewPeerTaskClaim: vi.fn(),
	startPeerTaskClaimFromExplicitUserGesture: vi.fn(),
	readPeerTaskClaimRecord: vi.fn<() => Promise<unknown>>(async () => null),
	readPeerTaskClaimRecords: vi.fn<() => Promise<unknown[]>>(async () => []),
	listClaimableSourceTasksOfPeerProject: vi.fn(),
	discardPeerTaskClaimFromExplicitUserGesture: vi.fn(),
	copyPeerTaskClaimAsIndependentTaskFromExplicitUserGesture: vi.fn(),
	readLocalPersistentKanbanInstanceId: vi.fn(async () => "cccccccccccc"),
}));
vi.mock("@/runtime/peer-task-claim-query", () => claimQuery);

const SOURCE_INSTANCE_ID = "aaaaaaaaaaaa";
const FOUND_PATH = "/Users/me/Documents/GitHub/acme/kanban";

// 认领对话框的目标项目：本机常用目录里找到的未登记仓库随认领登记，什么都没找到时从 origin 克隆再登记。
function previewResponse(overrides: Record<string, unknown> = {}) {
	return {
		source: {
			releasesTasksToPeerInstances: true,
			repository: {
				repositoryDirectoryName: "kanban",
				originUrlWithoutCredentials: "https://example.invalid/acme/kanban.git",
				objectFormat: "sha1",
				recognizedPrerequisiteHaveCommits: [],
			},
			tasks: [
				{
					taskId: "t1",
					found: true,
					taskIncarnationCreatedAtEpochMs: 3,
					title: "要认领的卡",
					boardColumnId: "in_progress",
					blockers: [],
					notices: [],
					estimatedTransferBytes: 4096,
					largestSources: [],
					sessions: [],
					headBranchName: null,
					taskAgentPermissionMode: null,
				},
			],
		},
		targetProjectCandidates: [],
		selectedTargetWorkspaceId: null,
		unregisteredLocalRepositoryCandidates: [],
		selectedUnregisteredLocalRepositoryPath: null,
		cloneSuggestion: null,
		localRepositoryDiscovery: { searchedRootDirectoryPaths: ["/Users/me/Documents/GitHub"], truncated: false },
		targetDefaultTaskAgentPermissionMode: "ask_for_every_tool_use",
		existingOpenClaims: [],
		codexCliVersions: { source: null, target: null, differ: false },
		...overrides,
	};
}

describe("认领对话框的目标项目", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		claimQuery.previewPeerTaskClaim.mockReset();
		claimQuery.startPeerTaskClaimFromExplicitUserGesture.mockReset();
		claimQuery.startPeerTaskClaimFromExplicitUserGesture.mockResolvedValue({
			target: null,
			claims: [],
			notStarted: [],
		});
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		document.body.innerHTML = "";
	});

	const renderTaskDialog = async () =>
		await act(async () =>
			root.render(
				<TooltipProvider>
					<ClaimTaskToThisInstanceDialog
						open
						onOpenChange={() => undefined}
						remoteProjectId={`${SOURCE_INSTANCE_ID}~ws-a`}
						taskId="t1"
					/>
				</TooltipProvider>,
			),
		);
	const buttonWithText = (text: string) =>
		Array.from(document.querySelectorAll("button")).find((button) => button.textContent?.includes(text));

	it("本机找到唯一同源的未登记仓库：自动预选、按它预检，按钮说明会登记，发起时带登记请求", async () => {
		const candidate = { repositoryPath: FOUND_PATH, matchedBy: "origin_url", previewFingerprint: "f".repeat(64) };
		claimQuery.previewPeerTaskClaim.mockResolvedValue(
			previewResponse({
				unregisteredLocalRepositoryCandidates: [candidate],
				selectedUnregisteredLocalRepositoryPath: FOUND_PATH,
			}),
		);
		await renderTaskDialog();
		expect(claimQuery.previewPeerTaskClaim).toHaveBeenLastCalledWith(
			expect.objectContaining({ targetWorkspaceId: null, targetUnregisteredRepositoryPath: FOUND_PATH }),
		);
		expect(Array.from(document.querySelectorAll("optgroup")).map((group) => group.label)).toContain(
			"在本机找到、尚未登记（认领时登记为项目）",
		);
		expect(document.body.textContent).toContain(`认领时会把 ${FOUND_PATH} 登记为本机项目`);
		const button = buttonWithText("登记项目并认领到本机");
		expect(button?.disabled).toBe(false);
		await act(async () => button?.click());
		expect(claimQuery.startPeerTaskClaimFromExplicitUserGesture).toHaveBeenCalledWith(
			expect.objectContaining({
				targetProjectRegistration: {
					kind: "register_local_repository",
					repositoryPath: FOUND_PATH,
					previewFingerprint: candidate.previewFingerprint,
				},
			}),
		);
		expect(claimQuery.startPeerTaskClaimFromExplicitUserGesture.mock.calls[0]?.[0]).not.toHaveProperty(
			"targetWorkspaceId",
		);
	});

	it("只按目录名对上的未登记仓库不预选，认领按钮不可用", async () => {
		claimQuery.previewPeerTaskClaim.mockResolvedValue(
			previewResponse({
				unregisteredLocalRepositoryCandidates: [
					{ repositoryPath: FOUND_PATH, matchedBy: "directory_name", previewFingerprint: "f".repeat(64) },
				],
			}),
		);
		await renderTaskDialog();
		expect(document.body.textContent).toContain("目录名相同，origin 不同或缺失");
		expect(buttonWithText("认领到本机")?.disabled).toBe(true);
	});

	it("本机哪里都没有：预选从 origin 克隆到默认位置（路径可改），按钮说明会克隆", async () => {
		claimQuery.previewPeerTaskClaim.mockResolvedValue(
			previewResponse({
				cloneSuggestion: {
					gitUrl: "https://example.invalid/acme/kanban.git",
					defaultTargetPath: "/Users/me/Documents/GitHub/kanban",
				},
			}),
		);
		await renderTaskDialog();
		const input = document.querySelector<HTMLInputElement>('input[type="text"]');
		expect(input?.value).toBe("/Users/me/Documents/GitHub/kanban");
		// 改克隆路径不重新预检。
		const previewCalls = claimQuery.previewPeerTaskClaim.mock.calls.length;
		await act(async () => {
			if (!input) return;
			const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
			setValue?.call(input, "/Users/me/Documents/GitHub/acme-kanban");
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(claimQuery.previewPeerTaskClaim.mock.calls.length).toBe(previewCalls);
		await act(async () => buttonWithText("克隆、登记项目并认领到本机")?.click());
		expect(claimQuery.startPeerTaskClaimFromExplicitUserGesture).toHaveBeenCalledWith(
			expect.objectContaining({
				targetProjectRegistration: {
					kind: "clone_repository",
					gitUrl: "https://example.invalid/acme/kanban.git",
					targetPath: "/Users/me/Documents/GitHub/acme-kanban",
				},
			}),
		);
	});

	it("预选会按目标重新预检时，不先展示按「没有目标」算的那一份预检", async () => {
		const candidate = { repositoryPath: FOUND_PATH, matchedBy: "origin_url", previewFingerprint: "f".repeat(64) };
		const withoutTarget = previewResponse({
			unregisteredLocalRepositoryCandidates: [candidate],
			selectedUnregisteredLocalRepositoryPath: FOUND_PATH,
		});
		withoutTarget.source.tasks[0] = {
			...withoutTarget.source.tasks[0],
			blockers: [{ code: "git_working_state_not_transferable", message: "按完整历史估算超限（不该闪现）" }],
		} as never;
		claimQuery.previewPeerTaskClaim.mockResolvedValueOnce(withoutTarget).mockResolvedValueOnce(
			previewResponse({
				unregisteredLocalRepositoryCandidates: [candidate],
				selectedUnregisteredLocalRepositoryPath: FOUND_PATH,
			}),
		);
		// act 结束时 DOM 已是最终状态：用 MutationObserver 记下中途插入过的文字，确认那一份从没渲染出来。
		const insertedTexts: string[] = [];
		const observer = new MutationObserver((records) => {
			for (const record of records) for (const node of record.addedNodes) insertedTexts.push(node.textContent ?? "");
		});
		observer.observe(document.body, { childList: true, subtree: true, characterData: true });
		await renderTaskDialog();
		for (const record of observer.takeRecords())
			for (const node of record.addedNodes) insertedTexts.push(node.textContent ?? "");
		observer.disconnect();
		expect(claimQuery.previewPeerTaskClaim).toHaveBeenCalledTimes(2);
		expect(insertedTexts.join("\n")).not.toContain("不该闪现");
		expect(buttonWithText("登记项目并认领到本机")?.disabled).toBe(false);
	});

	it("重新预检后随认领登记的仓库带最新的预检指纹；候选不在了就清空选择", async () => {
		const stale = { repositoryPath: FOUND_PATH, matchedBy: "origin_url", previewFingerprint: "f".repeat(64) };
		const fresh = { ...stale, previewFingerprint: "a".repeat(64) };
		claimQuery.previewPeerTaskClaim
			.mockResolvedValueOnce(
				previewResponse({
					unregisteredLocalRepositoryCandidates: [stale],
					selectedUnregisteredLocalRepositoryPath: FOUND_PATH,
				}),
			)
			.mockResolvedValueOnce(
				previewResponse({
					unregisteredLocalRepositoryCandidates: [fresh],
					selectedUnregisteredLocalRepositoryPath: FOUND_PATH,
				}),
			);
		await renderTaskDialog();
		await act(async () => buttonWithText("登记项目并认领到本机")?.click());
		expect(claimQuery.startPeerTaskClaimFromExplicitUserGesture).toHaveBeenCalledWith(
			expect.objectContaining({
				targetProjectRegistration: expect.objectContaining({ previewFingerprint: fresh.previewFingerprint }),
			}),
		);

		act(() => root.unmount());
		root = createRoot(container);
		claimQuery.previewPeerTaskClaim.mockReset();
		claimQuery.previewPeerTaskClaim
			.mockResolvedValueOnce(
				previewResponse({
					unregisteredLocalRepositoryCandidates: [stale],
					selectedUnregisteredLocalRepositoryPath: FOUND_PATH,
				}),
			)
			// 按目标重新预检时这个仓库已不在候选里（例如刚被登记）：清空选择、按「没有目标」再预检，不替用户选回去。
			.mockResolvedValue(previewResponse());
		await renderTaskDialog();
		expect(claimQuery.previewPeerTaskClaim).toHaveBeenCalledTimes(3);
		expect(claimQuery.previewPeerTaskClaim).toHaveBeenLastCalledWith(
			expect.not.objectContaining({ targetUnregisteredRepositoryPath: expect.anything() }),
		);
		expect(buttonWithText("认领到本机")?.disabled).toBe(true);
	});

	it("发起后没有受理：连同逐项阻塞一起说明", async () => {
		claimQuery.previewPeerTaskClaim.mockResolvedValue(
			previewResponse({
				cloneSuggestion: {
					gitUrl: "https://example.invalid/acme/kanban.git",
					defaultTargetPath: "/Users/me/Documents/GitHub/kanban",
				},
			}),
		);
		claimQuery.startPeerTaskClaimFromExplicitUserGesture.mockResolvedValue({
			target: null,
			claims: [],
			notStarted: [
				{
					taskId: "t1",
					message: "来源上的这张卡当前不能迁出。",
					blockers: [
						{
							code: "card_only_base_ref_missing_on_claiming_instance",
							message: "本机仓库里没有这张卡的 base ref feature/x。",
						},
					],
				},
			],
		});
		await renderTaskDialog();
		await act(async () => buttonWithText("克隆、登记项目并认领到本机")?.click());
		expect(document.body.textContent).toContain(
			"来源上的这张卡当前不能迁出：本机仓库里没有这张卡的 base ref feature/x。",
		);
	});

	it("整项目认领一张都没受理时留在表单、说明逐卡原因，不切进空的进度视图", async () => {
		claimQuery.listClaimableSourceTasksOfPeerProject.mockResolvedValue({
			tasks: [{ taskId: "t1", title: "一", boardColumnId: "in_progress" }],
			truncated: false,
		});
		claimQuery.previewPeerTaskClaim.mockResolvedValue(
			previewResponse({
				cloneSuggestion: {
					gitUrl: "https://example.invalid/acme/kanban.git",
					defaultTargetPath: "/Users/me/Documents/GitHub/kanban",
				},
			}),
		);
		claimQuery.startPeerTaskClaimFromExplicitUserGesture.mockResolvedValueOnce({
			target: null,
			claims: [],
			notStarted: [
				{
					taskId: "t1",
					message: "来源上的这张卡当前不能迁出。",
					blockers: [{ code: "task_shelved", message: "这张卡已被搁置。" }],
				},
			],
		});
		await act(async () =>
			root.render(
				<TooltipProvider>
					<ClaimProjectToThisInstanceDialog
						remoteProjectId={`${SOURCE_INSTANCE_ID}~ws-a`}
						onClose={() => undefined}
					/>
				</TooltipProvider>,
			),
		);
		await act(async () => buttonWithText("克隆、登记项目并认领 1 张卡到本机")?.click());
		expect(document.body.textContent).toContain("t1：来源上的这张卡当前不能迁出：这张卡已被搁置。");
		expect(buttonWithText("关闭（认领在后台继续）")).toBeUndefined();
		expect(buttonWithText("克隆、登记项目并认领 1 张卡到本机")).toBeDefined();

		// 发起失败（例如登记目标项目失败）同样留在表单里说明。
		claimQuery.startPeerTaskClaimFromExplicitUserGesture.mockRejectedValueOnce(
			new Error("没能登记目标项目：权限不足"),
		);
		await act(async () => buttonWithText("克隆、登记项目并认领 1 张卡到本机")?.click());
		expect(document.body.textContent).toContain("没能登记目标项目：权限不足");
		expect(buttonWithText("克隆、登记项目并认领 1 张卡到本机")).toBeDefined();
	});

	it("整项目认领同样随认领登记本机找到的仓库", async () => {
		claimQuery.listClaimableSourceTasksOfPeerProject.mockResolvedValue({
			tasks: [{ taskId: "t1", title: "一", boardColumnId: "in_progress" }],
			truncated: false,
		});
		const candidate = { repositoryPath: FOUND_PATH, matchedBy: "origin_url", previewFingerprint: "e".repeat(64) };
		claimQuery.previewPeerTaskClaim.mockResolvedValue(
			previewResponse({
				unregisteredLocalRepositoryCandidates: [candidate],
				selectedUnregisteredLocalRepositoryPath: FOUND_PATH,
			}),
		);
		await act(async () =>
			root.render(
				<TooltipProvider>
					<ClaimProjectToThisInstanceDialog
						remoteProjectId={`${SOURCE_INSTANCE_ID}~ws-a`}
						onClose={() => undefined}
					/>
				</TooltipProvider>,
			),
		);
		await act(async () => buttonWithText("登记项目并认领 1 张卡到本机")?.click());
		expect(claimQuery.startPeerTaskClaimFromExplicitUserGesture).toHaveBeenCalledWith(
			expect.objectContaining({
				taskIds: ["t1"],
				targetProjectRegistration: expect.objectContaining({ repositoryPath: FOUND_PATH }),
			}),
		);
	});

	function makeClaimRecord(overrides: Record<string, unknown> = {}) {
		return {
			claimId: "claim-1",
			phase: "copying",
			sourcePeerInstance: {
				persistentKanbanInstanceId: SOURCE_INSTANCE_ID,
				displayName: "Peer A",
			},
			sourceTask: {
				workspaceId: "ws-a",
				taskId: "t1",
				taskIncarnationCreatedAtEpochMs: 3,
			},
			sourceTaskTitle: "要认领的卡",
			reservedTargetTaskId: "local-1",
			sourceWaitingFor: null,
			sessionImport: null,
			sideStoreImport: null,
			outcome: null,
			rejectionBlockers: [],
			notices: [],
			lastError: null,
			copyReconciliation: null,
			...overrides,
		};
	}

	it("宿主切换认领对象时按 key 重新挂载，避免旧 claimId 串线到新卡", async () => {
		claimQuery.previewPeerTaskClaim.mockImplementation(async (input: { taskIds: string[] }) =>
			previewResponse({
				targetProjectCandidates: [{ workspaceId: "ws-local", name: "Local", path: "/repos/local" }],
				selectedTargetWorkspaceId: "ws-local",
				existingOpenClaims:
					input.taskIds[0] === "task-a" ? [{ claimId: "claim-a", sourceTaskId: "task-a", phase: "copying" }] : [],
			}),
		);
		claimQuery.readPeerTaskClaimRecord.mockResolvedValue(
			makeClaimRecord({
				claimId: "claim-a",
				phase: "copying",
				sourceTask: { workspaceId: "ws-a", taskId: "task-a", taskIncarnationCreatedAtEpochMs: 3 },
			}),
		);

		let hostOpen!: NonNullable<ReturnType<typeof usePeerTaskClaimDialogHost>>["open"];
		function HostTrigger() {
			const host = usePeerTaskClaimDialogHost();
			if (host) hostOpen = host.open;
			return null;
		}
		await act(async () =>
			root.render(
				<TooltipProvider>
					<PeerTaskClaimDialogHostProvider>
						<HostTrigger />
					</PeerTaskClaimDialogHostProvider>
				</TooltipProvider>,
			),
		);

		await act(async () => {
			hostOpen({ kind: "claim_to_this_instance", remoteProjectId: `${SOURCE_INSTANCE_ID}~ws-a`, taskId: "task-a" });
		});
		expect(claimQuery.previewPeerTaskClaim).toHaveBeenCalledWith(expect.objectContaining({ taskIds: ["task-a"] }));

		// 切到 task-b：必须重新挂载并发起 task-b 预检，不得沿用 claim-a。
		await act(async () => {
			hostOpen({ kind: "claim_to_this_instance", remoteProjectId: `${SOURCE_INSTANCE_ID}~ws-a`, taskId: "task-b" });
		});
		expect(claimQuery.previewPeerTaskClaim).toHaveBeenCalledWith(expect.objectContaining({ taskIds: ["task-b"] }));
		expect(document.body.querySelector('[data-floating-form-ownership-label=""]')?.textContent).toContain("task-b");
		expect(buttonWithText("关闭（认领在后台继续）")).toBeUndefined();
	});

	it("单卡认领在发起期阻止关闭，转为独立副本对账分叉时标红并冻结耗时（父重渲染不漂移）", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-09T12:00:00.000Z"));
		try {
			claimQuery.previewPeerTaskClaim.mockResolvedValue(
				previewResponse({
					targetProjectCandidates: [{ workspaceId: "ws-local", name: "Local", path: "/repos/local" }],
					selectedTargetWorkspaceId: "ws-local",
				}),
			);
			let resolveStart!: (value: { claims: Array<{ claimId: string }>; notStarted: unknown[] }) => void;
			claimQuery.startPeerTaskClaimFromExplicitUserGesture.mockReturnValueOnce(
				new Promise((resolve) => {
					resolveStart = resolve;
				}),
			);
			claimQuery.readPeerTaskClaimRecord.mockResolvedValue(
				makeClaimRecord({
					claimId: "claim-copy-1",
					phase: "copied_as_independent_task",
					copyReconciliation: { state: "diverged", detail: "双边历史已分叉" },
				}),
			);
			const onOpenChange = vi.fn();
			const renderDialog = (extraKey = 0) =>
				root.render(
					<TooltipProvider>
						<div data-rerender={extraKey}>
							<ClaimTaskToThisInstanceDialog
								open
								onOpenChange={(nextOpen) => onOpenChange(nextOpen)}
								remoteProjectId={`${SOURCE_INSTANCE_ID}~ws-a`}
								taskId="t1"
							/>
						</div>
					</TooltipProvider>,
				);
			await act(async () => renderDialog(0));

			// 点击发起后，处于 isStarting 阶段，Cancel 与关闭按钮不得关闭弹窗。
			await act(async () => {
				buttonWithText("认领到本机")?.click();
			});
			expect(buttonWithText("取消")?.disabled).toBe(true);
			await act(async () => {
				document.body.querySelector<HTMLButtonElement>('button[aria-label="关闭认领任务到本机"]')?.click();
			});
			expect(onOpenChange).not.toHaveBeenCalledWith(false);

			await act(async () => {
				vi.advanceTimersByTime(4000);
				resolveStart({ claims: [{ claimId: "claim-copy-1" }], notStarted: [] });
			});
			await act(async () => {
				await Promise.resolve();
			});

			expect(
				document.body
					.querySelector('[data-floating-form-submission-bar=""]')
					?.getAttribute("data-submission-status"),
			).toBe("failed");
			const frozenElapsed = document.body.querySelector('[data-floating-form-submission-elapsed=""]')?.textContent;
			expect(frozenElapsed).toBe("4s");

			// 推进时间并触发父组件以新闭包重渲染，失败耗时仍保持冻结。
			await act(async () => {
				vi.advanceTimersByTime(9000);
				renderDialog(1);
			});
			expect(document.body.querySelector('[data-floating-form-submission-elapsed=""]')?.textContent).toBe(
				frozenElapsed,
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it("整项目认领在记录缺失且无进行中任务时标红而非永久停留在 running", async () => {
		vi.useFakeTimers();
		try {
			claimQuery.listClaimableSourceTasksOfPeerProject.mockResolvedValue({
				tasks: [
					{ taskId: "t1", title: "一", boardColumnId: "in_progress" },
					{ taskId: "t2", title: "二", boardColumnId: "in_progress" },
				],
				truncated: false,
			});
			claimQuery.previewPeerTaskClaim.mockResolvedValue(
				previewResponse({
					source: {
						...previewResponse().source,
						tasks: [
							...previewResponse().source.tasks,
							{ ...previewResponse().source.tasks[0], taskId: "t2", title: "第二张" },
						],
					},
					targetProjectCandidates: [{ workspaceId: "ws-local", name: "Local", path: "/repos/local" }],
					selectedTargetWorkspaceId: "ws-local",
				}),
			);
			claimQuery.startPeerTaskClaimFromExplicitUserGesture.mockResolvedValue({
				claims: [{ claimId: "c1" }, { claimId: "c2" }],
				notStarted: [],
			});
			// 只返回了 1/2 条记录且该条已 active，另一条记录缺失。
			claimQuery.readPeerTaskClaimRecords.mockResolvedValue([
				makeClaimRecord({
					claimId: "c1",
					phase: "active",
				}),
			]);

			const onClose = vi.fn();
			await act(async () =>
				root.render(
					<TooltipProvider>
						<ClaimProjectToThisInstanceDialog
							remoteProjectId={`${SOURCE_INSTANCE_ID}~ws-a`}
							onClose={() => onClose()}
						/>
					</TooltipProvider>,
				),
			);
			await act(async () => {
				buttonWithText("认领 2 张卡到本机")?.click();
			});
			await act(async () => {
				await Promise.resolve();
			});

			expect(onClose).not.toHaveBeenCalled();
			expect(
				document.body
					.querySelector('[data-floating-form-submission-bar=""]')
					?.getAttribute("data-submission-status"),
			).toBe("failed");
		} finally {
			vi.useRealTimers();
		}
	});
});
