import type { CreationRequest } from "@runtime-contract";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AddProjectDialog } from "@/components/add-project-dialog";
import * as trpcClientModule from "@/runtime/trpc-client";

vi.mock("@/runtime/kanban-web-ui-page-load-request-origin-nonce-store", () => ({
	readKanbanWebUiPageLoadRequestOriginNonceForOutgoingRuntimeRequests: () => "nonce",
}));
vi.mock("@/components/app-toaster", () => ({
	showAppToast: vi.fn(),
	notifyError: vi.fn(),
}));

const actEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

describe("AddProjectDialog 自动收起、进度条与完成关闭时机", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;
	type Submission = (
		request: CreationRequest,
	) => Promise<
		{ ok: true; project: { id: string } } | { ok: false; project: null; error: string; canRegisterLocal?: boolean }
	>;
	let addMutateMock: ReturnType<typeof vi.fn<Submission>>;
	let provision: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
		actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
		addMutateMock = vi.fn<Submission>();
		provision = vi.fn(async ({ request }: { request: CreationRequest }) => {
			if (request.action === "environment")
				return { kind: "environment", login: "alice", parent: "/isolated/projects", roots: ["/isolated/projects"] };
			if (request.action === "directories") return { kind: "directories", paths: [] };
			if (request.action === "preview") {
				const d = request.draft;
				return {
					kind: "preview",
					id: "request-1",
					initialize: false,
					path: d.mode === "path" ? d.path : `${d.parent}/${d.name}`,
					slug: d.mode === "new" && d.github ? `alice/${d.name}` : null,
				};
			}
			const result = await addMutateMock(request);

			return result.ok
				? { kind: "registered", projectId: result.project.id }
				: { kind: "failure", message: result.error, canRegisterLocal: result.canRegisterLocal };
		});
		vi.spyOn(trpcClientModule, "getRuntimeTrpcClient").mockReturnValue({
			peerInstanceAccess: {
				listPairedPeersWithLiveStatus: {
					query: async () => ({
						peers: [
							{
								peer: { displayName: "Studio", persistentKanbanInstanceId: "abcdefghijkl" },
								grantedPermissionLevel: "act_as_user",
							},
						],
					}),
				},
			},
			projects: { provision: { mutate: provision } },
		} as unknown as ReturnType<typeof trpcClientModule.getRuntimeTrpcClient>);
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(async () => {
		sessionStorage.clear();
		vi.restoreAllMocks();
		await act(async () => {
			root.unmount();
		});
		container.remove();
		actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
	});

	function setInputValue(input: HTMLInputElement, value: string) {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
		input.dispatchEvent(new Event("change", { bubbles: true }));
	}

	function findButton(label: string): HTMLButtonElement | undefined {
		return Array.from(document.body.querySelectorAll("button")).find(
			(button) => button.textContent?.trim() === label,
		);
	}

	it("提交路径后自动收起并展示阶段，等待 onProjectAdded Promise 达成后才关闭浮窗", async () => {
		let resolveAddMutation!: (value: { ok: true; project: { id: string } }) => void;
		addMutateMock.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveAddMutation = resolve;
				}),
		);
		let resolveProjectSwitch!: () => void;
		const onProjectAdded = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					resolveProjectSwitch = resolve;
				}),
		);
		const onOpenChange = vi.fn();

		await act(async () => {
			root.render(
				<AddProjectDialog
					open
					onOpenChange={onOpenChange}
					onProjectAdded={onProjectAdded}
					currentProjectId="existing-project"
				/>,
			);
		});

		await act(async () => {
			findButton("已有目录")?.click();
		});
		const pathInput = document.body.querySelector<HTMLInputElement>("#add-project-path-input");
		expect(pathInput).not.toBeNull();
		await act(async () => {
			if (pathInput) setInputValue(pathInput, "/my-repo");
		});
		await act(async () => {
			findButton("Add Project")?.click();
		});

		const dialog = document.body.querySelector<HTMLElement>('[data-non-modal-floating-form-window=""]');
		expect(dialog?.getAttribute("data-collapsed")).toBe("true");
		expect(document.body.querySelector('[data-floating-form-submission-stage-label=""]')?.textContent).toContain(
			"校验路径并注册项目",
		);
		expect(onOpenChange).not.toHaveBeenCalledWith(false);

		await act(async () => {
			resolveAddMutation({ ok: true, project: { id: "new-project-id" } });
		});
		expect(onProjectAdded).toHaveBeenCalledWith("new-project-id");
		// 仍在等待项目列表同步与切换，此时不能过早关闭窗口。
		expect(onOpenChange).not.toHaveBeenCalledWith(false);
		expect(document.body.querySelector('[data-floating-form-submission-stage-label=""]')?.textContent).toContain(
			"同步项目列表并切换到新项目",
		);

		await act(async () => {
			resolveProjectSwitch();
		});
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});

	it("清空路径禁止写到根目录，结果未知时只能原键重试", async () => {
		await act(async () => {
			root.render(<AddProjectDialog open onOpenChange={vi.fn()} onProjectAdded={vi.fn()} currentProjectId={null} />);
		});
		const input = document.body.querySelector<HTMLInputElement>("#add-project-path-input")!;
		await act(async () => {
			setInputValue(document.body.querySelector<HTMLInputElement>("#add-project-folder-name-input")!, "demo");
			setInputValue(input, "");
		});
		expect(findButton("创建项目")?.disabled).toBe(true);
		await act(async () => {
			setInputValue(input, "isolated/projects/");
		});
		addMutateMock.mockRejectedValueOnce(new Error("network"));
		await act(async () => {
			findButton("创建项目")?.click();
		});
		expect(findButton("仅登记本地项目")).toBeUndefined();
		expect(findButton("重试创建")?.disabled).toBe(false);
	});
	it("已有文件首次提交必须单独确认", async () => {
		await act(async () => {
			root.render(<AddProjectDialog open onOpenChange={vi.fn()} onProjectAdded={vi.fn()} currentProjectId={null} />);
		});
		await act(async () => {
			findButton("已有目录")?.click();
		});
		provision.mockResolvedValueOnce({
			kind: "preview",
			id: "confirm",
			initialize: true,
			path: "/isolated/projects/demo",
			slug: null,
		});
		await act(async () => {
			findButton("Add Project")?.click();
		});
		expect(document.body.textContent).toContain("未忽略的文件");
		expect(addMutateMock).not.toHaveBeenCalled();
		addMutateMock.mockResolvedValueOnce({ ok: true, project: { id: "demo" } });
		await act(async () => {
			findButton("Initialize Git Repository")?.click();
		});
		expect(addMutateMock).toHaveBeenCalledWith(expect.objectContaining({ initialize: true, id: "confirm" }));
	});
	it("在指定设备默认创建私有仓库，失败后用同一请求仅登记本地项目", async () => {
		const added = vi.fn();
		await act(async () => {
			root.render(<AddProjectDialog open onOpenChange={vi.fn()} onProjectAdded={added} currentProjectId={null} />);
		});
		const select = document.body.querySelector("select")!;
		await act(async () => {
			select.value = "abcdefghijkl";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		await act(async () => {
			setInputValue(document.body.querySelector<HTMLInputElement>("#add-project-folder-name-input")!, "demo");
		});
		expect(document.body.textContent).toContain("github.com/alice/demo");
		addMutateMock
			.mockResolvedValueOnce({ ok: false, project: null, error: "push failed", canRegisterLocal: true })
			.mockResolvedValueOnce({ ok: true, project: { id: "abcdefghijkl~demo" } });
		await act(async () => {
			findButton("创建项目")?.click();
		});
		expect(provision).toHaveBeenCalledWith({
			owner: "abcdefghijkl",
			request: {
				action: "preview",
				draft: { mode: "new", parent: "/isolated/projects", name: "demo", github: true },
			},
		});
		await act(async () => {
			findButton("仅登记本地项目")?.click();
		});
		expect(addMutateMock).toHaveBeenLastCalledWith(expect.objectContaining({ id: "request-1", localOnly: true }));
		expect(added).toHaveBeenCalledWith("abcdefghijkl~demo");
	});
	it("克隆失败时进度条标红并自动展开表单以保留输入", async () => {
		addMutateMock.mockResolvedValueOnce({
			ok: false,
			project: null,
			error: "仓库地址不可达",
		});
		const onOpenChange = vi.fn();

		await act(async () => {
			root.render(
				<AddProjectDialog
					open
					onOpenChange={onOpenChange}
					onProjectAdded={vi.fn()}
					currentProjectId="existing-project"
				/>,
			);
		});

		await act(async () => {
			findButton("Git Clone")?.click();
		});
		const gitUrlInput = document.body.querySelector<HTMLInputElement>("#add-project-git-url-input");
		expect(gitUrlInput).not.toBeNull();
		await act(async () => {
			if (gitUrlInput) setInputValue(gitUrlInput, "https://example.com/bad.git");
		});
		await act(async () => {
			findButton("Clone & Add")?.click();
		});

		const dialog = document.body.querySelector<HTMLElement>('[data-non-modal-floating-form-window=""]');
		expect(onOpenChange).not.toHaveBeenCalledWith(false);
		expect(dialog?.getAttribute("data-collapsed")).toBe("false");
		expect(
			document.body.querySelector('[data-floating-form-submission-bar=""]')?.getAttribute("data-submission-status"),
		).toBe("failed");
		expect(gitUrlInput?.value).toBe("https://example.com/bad.git");
	});

	function exampleUrl(username: string, password = "") {
		const url = new URL("https://example.invalid/org/private.git");
		Object.assign(url, { username, password });
		return url.href;
	}

	it("克隆带凭据的 Git URL 时，进度详情与剪贴板自动复制均脱敏用户名和令牌", async () => {
		const writeText = vi.fn(async (_text: string) => undefined);
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: { writeText },
		});
		await act(async () => {
			root.render(
				<AddProjectDialog
					open
					onOpenChange={vi.fn()}
					onProjectAdded={vi.fn(async () => {})}
					currentProjectId="existing-project"
				/>,
			);
		});

		await act(async () => {
			findButton("Git Clone")?.click();
		});
		const gitUrlInput = document.body.querySelector<HTMLInputElement>("#add-project-git-url-input");
		expect(gitUrlInput).not.toBeNull();
		await act(async () => {
			if (gitUrlInput) setInputValue(gitUrlInput, exampleUrl("alice", "sample-a"));
		});
		await act(async () => {
			findButton("Clone & Add")?.click();
		});

		const progressToggleButton = document.body.querySelector<HTMLButtonElement>(
			'[data-floating-form-submission-bar=""] > button',
		);
		expect(progressToggleButton).not.toBeNull();
		await act(async () => {
			progressToggleButton?.click();
		});

		const detailsText = document.body.querySelector('[data-floating-form-submission-details=""]')?.textContent ?? "";
		expect(detailsText).toContain(exampleUrl("***"));
		expect(detailsText).not.toContain("sample-a");
		expect(detailsText).not.toContain("alice:");
		expect(addMutateMock).not.toHaveBeenCalled();
		expect(writeText).toHaveBeenCalledTimes(1);
		const copied = writeText.mock.calls[0]?.[0] ?? "";
		expect(copied).toContain(exampleUrl("***"));
		expect(copied).not.toContain("sample-a");
		expect(copied).not.toContain("alice:");
	});

	it("克隆失败错误文案夹带 URL 凭据时，展开失败详情与自动复制均脱敏", async () => {
		const writeText = vi.fn(async (_text: string) => undefined);
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: { writeText },
		});
		addMutateMock.mockResolvedValueOnce({
			ok: false,
			project: null,
			error: `git clone ${exampleUrl("bob", "sample-b")} exited with 128`,
		});

		await act(async () => {
			root.render(
				<AddProjectDialog
					open
					onOpenChange={vi.fn()}
					onProjectAdded={vi.fn(async () => {})}
					currentProjectId="existing-project"
				/>,
			);
		});

		await act(async () => {
			findButton("Git Clone")?.click();
		});
		const gitUrlInput = document.body.querySelector<HTMLInputElement>("#add-project-git-url-input");
		await act(async () => {
			if (gitUrlInput) setInputValue(gitUrlInput, "https://github.com/org/private.git");
		});
		await act(async () => {
			findButton("Clone & Add")?.click();
		});

		const progressToggleButton = document.body.querySelector<HTMLButtonElement>(
			'[data-floating-form-submission-bar=""] > button',
		);
		await act(async () => {
			progressToggleButton?.click();
		});

		const detailsText = document.body.querySelector('[data-floating-form-submission-details=""]')?.textContent ?? "";
		expect(detailsText).toContain(exampleUrl("***"));
		expect(detailsText).not.toContain("sample-b");
		expect(detailsText).not.toContain("bob:");
		const copied = writeText.mock.calls.at(-1)?.[0] ?? "";
		expect(copied).toContain(exampleUrl("***"));
		expect(copied).not.toContain("sample-b");
		expect(copied).not.toContain("bob:");
	});

	it("项目已克隆注册但界面切换超时后重试，只重跑切换而不重复调用 项目登记 克隆", async () => {
		addMutateMock.mockResolvedValueOnce({
			ok: true,
			project: { id: "cloned-project-1" },
		});
		const onProjectAdded = vi
			.fn<(projectId: string) => Promise<void>>()
			.mockRejectedValueOnce(new Error("项目已注册，但界面切换至新工作区超时"))
			.mockResolvedValueOnce(undefined);
		const onOpenChange = vi.fn();

		await act(async () => {
			root.render(
				<AddProjectDialog
					open
					onOpenChange={onOpenChange}
					onProjectAdded={onProjectAdded}
					currentProjectId="existing-project"
				/>,
			);
		});

		await act(async () => {
			findButton("Git Clone")?.click();
		});
		const gitUrlInput = document.body.querySelector<HTMLInputElement>("#add-project-git-url-input");
		await act(async () => {
			if (gitUrlInput) setInputValue(gitUrlInput, "https://github.com/org/demo.git");
		});
		await act(async () => {
			findButton("Clone & Add")?.click();
		});

		expect(addMutateMock).toHaveBeenCalledTimes(1);
		expect(onProjectAdded).toHaveBeenCalledTimes(1);
		expect(onOpenChange).not.toHaveBeenCalledWith(false);

		// 再次点击 Clone & Add 重试：不再调用 项目登记，仅重跑 onProjectAdded("cloned-project-1") 并关闭。
		await act(async () => {
			findButton("重试切换")?.click();
		});
		expect(addMutateMock).toHaveBeenCalledTimes(1);
		expect(onProjectAdded).toHaveBeenCalledTimes(2);
		expect(onProjectAdded).toHaveBeenLastCalledWith("cloned-project-1");
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});
});
