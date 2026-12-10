import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AddProjectDialog } from "@/components/add-project-dialog";
import * as trpcClientModule from "@/runtime/trpc-client";

vi.mock("@/components/app-toaster", () => ({
	showAppToast: vi.fn(),
	notifyError: vi.fn(),
}));

const actEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

describe("AddProjectDialog 自动收起、进度条与完成关闭时机", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;
	let addMutateMock: ReturnType<typeof vi.fn>;
	let listDirectoryContentsQueryMock: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
		actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
		addMutateMock = vi.fn();
		listDirectoryContentsQueryMock = vi.fn(async () => ({
			ok: true,
			rootPath: "/Users/test",
			currentPath: "/Users/test",
			parentPath: null,
			entries: [],
		}));
		vi.spyOn(trpcClientModule, "getRuntimeTrpcClient").mockReturnValue({
			projects: {
				add: { mutate: addMutateMock },
				listDirectoryContents: { query: listDirectoryContentsQueryMock },
			},
		} as unknown as ReturnType<typeof trpcClientModule.getRuntimeTrpcClient>);
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(async () => {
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

	it("遇到 requiresGitInitialization 时不关闭并自动恢复展开以展示初始化确认", async () => {
		let resolveAddMutation!: (value: { ok: false; project: null; requiresGitInitialization: true }) => void;
		addMutateMock.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveAddMutation = resolve;
				}),
		);
		const onOpenChange = vi.fn();
		const onProjectAdded = vi.fn();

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

		const pathInput = document.body.querySelector<HTMLInputElement>("#add-project-path-input");
		await act(async () => {
			if (pathInput) setInputValue(pathInput, "/plain-folder");
		});
		await act(async () => {
			findButton("Add Project")?.click();
		});

		const dialog = document.body.querySelector<HTMLElement>('[data-non-modal-floating-form-window=""]');
		expect(dialog?.getAttribute("data-collapsed")).toBe("true");

		await act(async () => {
			resolveAddMutation({ ok: false, project: null, requiresGitInitialization: true });
		});

		expect(onOpenChange).not.toHaveBeenCalledWith(false);
		expect(onProjectAdded).not.toHaveBeenCalled();
		expect(dialog?.getAttribute("data-collapsed")).toBe("false");
		expect(document.body.textContent).toContain("Initialize Git Repository");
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

	it("克隆带凭据的 Git URL 时，进度详情与剪贴板自动复制均脱敏用户名和令牌", async () => {
		const writeText = vi.fn(async (_text: string) => undefined);
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: { writeText },
		});
		let resolveClone!: (value: { ok: boolean; project: { id: string } | null; error?: string }) => void;
		addMutateMock.mockReturnValueOnce(
			new Promise((resolve) => {
				resolveClone = resolve;
			}),
		);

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
			if (gitUrlInput)
				setInputValue(gitUrlInput, "https://alice:ghp_secretToken123@github.com/org/private-repo.git");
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
		expect(detailsText).toContain("https://***@github.com/org/private-repo.git");
		expect(detailsText).not.toContain("ghp_secretToken123");
		expect(detailsText).not.toContain("alice:");
		expect(writeText).toHaveBeenCalledTimes(1);
		const copied = writeText.mock.calls[0]?.[0] ?? "";
		expect(copied).toContain("https://***@github.com/org/private-repo.git");
		expect(copied).not.toContain("ghp_secretToken123");
		expect(copied).not.toContain("alice:");

		await act(async () => {
			resolveClone({ ok: false, project: null, error: "cancelled" });
		});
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
			error: "git clone https://bob:ghp_topSecret999@github.com/org/private.git exited with 128",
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
			if (gitUrlInput) setInputValue(gitUrlInput, "https://bob:ghp_topSecret999@github.com/org/private.git");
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
		expect(detailsText).toContain("https://***@github.com/org/private.git");
		expect(detailsText).not.toContain("ghp_topSecret999");
		expect(detailsText).not.toContain("bob:");
		const copied = writeText.mock.calls.at(-1)?.[0] ?? "";
		expect(copied).toContain("https://***@github.com/org/private.git");
		expect(copied).not.toContain("ghp_topSecret999");
		expect(copied).not.toContain("bob:");
	});

	it("项目已克隆注册但界面切换超时后重试，只重跑切换而不重复调用 projects.add 克隆", async () => {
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

		// 再次点击 Clone & Add 重试：不再调用 projects.add，仅重跑 onProjectAdded("cloned-project-1") 并关闭。
		await act(async () => {
			findButton("Clone & Add")?.click();
		});
		expect(addMutateMock).toHaveBeenCalledTimes(1);
		expect(onProjectAdded).toHaveBeenCalledTimes(2);
		expect(onProjectAdded).toHaveBeenLastCalledWith("cloned-project-1");
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});
});
