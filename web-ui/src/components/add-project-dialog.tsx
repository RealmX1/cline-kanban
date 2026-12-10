import { FolderOpen, GitBranch, Search } from "lucide-react";
import { type ReactElement, useCallback, useEffect, useRef, useState } from "react";
import { showAppToast } from "@/components/app-toaster";
import { DirectoryAutocomplete } from "@/components/directory-autocomplete";
import { useFloatingFormSubmissionProgress } from "@/components/floating-form-submission-progress";
import { hostNonModalFloatingForm } from "@/components/host-non-modal-floating-form";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { NonModalFormDialog as Dialog } from "@/components/ui/non-modal-form-dialog";
import { Spinner } from "@/components/ui/spinner";
import {
	FORM_PRIMARY_ACTION_SUBMIT_SHORTCUT_BUTTON_PROPS,
	useFormPrimaryActionSubmitKeyboardShortcut,
} from "@/hooks/use-form-primary-action-submit-keyboard-shortcut";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import {
	deriveMostCommonRegisteredProjectParentDirectoryPath,
	normalizeServerPath,
	toServerAbsolute,
	toUiRelative,
} from "@/utils/server-path";

type AddProjectTab = "path" | "clone";

/** 清除 Git URL 中的内嵌凭据（如 https://user:token@host/repo.git），防止写入诊断详情或自动复制到剪贴板。 */
function redactCredentialsInGitUrl(rawUrl: string): string {
	const trimmed = rawUrl.trim();
	if (!trimmed) {
		return trimmed;
	}
	try {
		const parsed = new URL(trimmed);
		if (parsed.username || parsed.password) {
			parsed.username = "***";
			parsed.password = "";
			return parsed.toString();
		}
		return trimmed;
	} catch {
		return trimmed.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/iu, "$1***@");
	}
}

/** 清除错误文本或命令行输出中夹带的 URL 内嵌凭据，防止失败详情展开时复制到剪贴板。 */
function redactCredentialsInText(rawText: string): string {
	return rawText.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s'"`]+)@/giu, "$1***@");
}

export interface AddProjectDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onProjectAdded: (projectId: string) => void | Promise<void>;
	currentProjectId: string | null;
	registeredProjectPaths?: readonly string[];
	/** When set, the dialog opens directly to the git-init confirmation for this absolute path. */
	initialGitInitPath?: string | null;
	openingRequestSequence?: number;
}

function AddProjectDialogForm({
	open,
	onOpenChange,
	onProjectAdded,
	currentProjectId,
	registeredProjectPaths,
	initialGitInitPath,
}: AddProjectDialogProps): ReactElement {
	const [activeTab, setActiveTab] = useState<AddProjectTab>("path");
	const [pathInput, setPathInput] = useState("");
	const [isAddingByPath, setIsAddingByPath] = useState(false);
	const [pendingGitInitPath, setPendingGitInitPath] = useState<string | null>(null);
	const [isInitializingGit, setIsInitializingGit] = useState(false);
	const [gitUrlInput, setGitUrlInput] = useState("");
	const [cloneDestInput, setCloneDestInput] = useState("");
	const [cloneFolderName, setCloneFolderName] = useState("");
	const [isCloning, setIsCloning] = useState(false);
	const pathInputRef = useRef<HTMLInputElement>(null);
	const gitUrlInputRef = useRef<HTMLInputElement>(null);
	const [serverRootPath, setServerRootPath] = useState<string | null>(null);
	const registeredProjectPathsRef = useRef(registeredProjectPaths);
	registeredProjectPathsRef.current = registeredProjectPaths;
	const pathInputWasEditedRef = useRef(false);
	const cloneDestinationWasEditedRef = useRef(false);
	// 若后端已完成克隆/注册、仅前端切项目同步超时，记录已注册的 projectId，重试时直接切入而不重复克隆。
	const registeredProjectPendingSwitchRef = useRef<{ requestKey: string; projectId: string } | null>(null);
	const {
		progress: submissionProgress,
		begin: beginSubmissionProgress,
		advanceStage: advanceSubmissionStage,
		complete: completeSubmissionProgress,
		fail: failSubmissionProgress,
		clear: clearSubmissionProgress,
	} = useFloatingFormSubmissionProgress();

	useEffect(() => {
		if (!open) {
			registeredProjectPendingSwitchRef.current = null;
			clearSubmissionProgress();
			return;
		}
		registeredProjectPendingSwitchRef.current = null;
		clearSubmissionProgress();
		setActiveTab("path");
		setPathInput("/");
		setGitUrlInput("");
		setCloneDestInput("/");
		setCloneFolderName("");
		setIsAddingByPath(false);
		setIsCloning(false);
		setPendingGitInitPath(initialGitInitPath ?? null);
		setIsInitializingGit(false);
		pathInputWasEditedRef.current = false;
		cloneDestinationWasEditedRef.current = false;
		const mostCommonParentDirectoryPath = deriveMostCommonRegisteredProjectParentDirectoryPath(
			registeredProjectPathsRef.current ?? [],
		);
		let initialDirectoryPrefillCancelled = false;

		// 预填只使用宿主项目路径；异步根目录响应不能覆盖访问端已经编辑的草稿。
		const fetchRoot = async () => {
			try {
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				const response = await trpcClient.projects.listDirectoryContents.query({});
				if (!initialDirectoryPrefillCancelled && response.ok && response.rootPath) {
					setServerRootPath(response.rootPath);
					const normalizedRootPath = normalizeServerPath(response.rootPath).replace(/\/+$/, "");
					if (mostCommonParentDirectoryPath?.startsWith(`${normalizedRootPath}/`)) {
						const relativeParentDirectoryPath = toUiRelative(response.rootPath, mostCommonParentDirectoryPath);
						const initialDirectoryInput = `/${relativeParentDirectoryPath}`;
						if (!pathInputWasEditedRef.current && !initialGitInitPath) setPathInput(initialDirectoryInput);
						if (!cloneDestinationWasEditedRef.current) setCloneDestInput(initialDirectoryInput);
					}
				}
			} catch {
				// Best effort — display will be blank if fetch fails
			}
		};
		void fetchRoot();
		return () => {
			initialDirectoryPrefillCancelled = true;
		};
	}, [open, currentProjectId, initialGitInitPath, clearSubmissionProgress]);

	// Focus the git URL input when switching to the clone tab (since it
	// doesn't have a dropdown that would pop open). We intentionally do NOT
	// auto-focus the path input to avoid the autocomplete dropdown opening
	// immediately when the dialog appears.
	useEffect(() => {
		if (!open || activeTab !== "clone") {
			return;
		}
		const timer = setTimeout(() => {
			gitUrlInputRef.current?.focus();
		}, 50);
		return () => clearTimeout(timer);
	}, [open, activeTab]);

	// Convert the relative path (e.g. "/kanban/") to an absolute path
	// by combining with the server root.  Uses the server's native
	// separator so Windows paths like "C:\workspace\repo" are handled.
	const resolveToAbsolutePath = useCallback(
		(relativePath: string): string => {
			const cleaned = relativePath.replace(/^[\\/]+/, "").replace(/[\\/]+$/, "");
			if (!serverRootPath) {
				return cleaned;
			}
			return toServerAbsolute(serverRootPath, cleaned);
		},
		[serverRootPath],
	);

	const handleAddByPath = useCallback(
		async (path: string, initializeGit = false) => {
			const absolutePath = resolveToAbsolutePath(path);
			if (!absolutePath) {
				return;
			}
			const trimmed = absolutePath;
			const requestKey = JSON.stringify(["path", trimmed, initializeGit]);
			const alreadyRegisteredProjectId =
				registeredProjectPendingSwitchRef.current?.requestKey === requestKey
					? registeredProjectPendingSwitchRef.current.projectId
					: null;
			if (initializeGit) {
				setIsInitializingGit(true);
			} else {
				setIsAddingByPath(true);
			}
			beginSubmissionProgress({
				currentStageLabel: alreadyRegisteredProjectId
					? "正在同步项目列表并切换到新项目…"
					: initializeGit
						? "正在初始化 Git 仓库并注册项目…"
						: "正在校验路径并注册项目…",
				stages: initializeGit
					? [
							{ id: "init_git", label: "初始化 Git 仓库并创建初始提交" },
							{ id: "sync_and_switch", label: "同步项目列表并切换到新项目" },
						]
					: [
							{ id: "validate_and_register", label: "校验路径并注册项目" },
							{ id: "sync_and_switch", label: "同步项目列表并切换到新项目" },
						],
				activeStageId: alreadyRegisteredProjectId
					? "sync_and_switch"
					: initializeGit
						? "init_git"
						: "validate_and_register",
				detailSummary: `目标路径：${trimmed}`,
				diagnostics: { mode: initializeGit ? "init_git" : "path", path: trimmed },
			});
			try {
				let projectId = alreadyRegisteredProjectId;
				if (!projectId) {
					const trpcClient = getRuntimeTrpcClient(currentProjectId);
					const added = await trpcClient.projects.add.mutate({ path: trimmed, initializeGit });
					if (!added.ok || !added.project) {
						if (added.requiresGitInitialization) {
							setPendingGitInitPath(trimmed);
							clearSubmissionProgress();
							return;
						}
						throw new Error(added.error ?? "Could not add project.");
					}
					projectId = added.project.id;
					registeredProjectPendingSwitchRef.current = { requestKey, projectId };
					setPendingGitInitPath(null);
					advanceSubmissionStage("sync_and_switch", {
						currentStageLabel: "正在同步项目列表并切换到新项目…",
						diagnostics: { projectId, path: trimmed },
					});
				}
				await onProjectAdded(projectId);
				registeredProjectPendingSwitchRef.current = null;
				completeSubmissionProgress({ currentStageLabel: "项目已添加并切换就绪" });
				clearSubmissionProgress();
				onOpenChange(false);
			} catch (error) {
				const message = redactCredentialsInText(error instanceof Error ? error.message : String(error));
				failSubmissionProgress(message, {
					diagnostics: { mode: initializeGit ? "init_git" : "path", path: trimmed },
				});
				showAppToast({ intent: "danger", icon: "warning-sign", message, timeout: 7000 });
			} finally {
				setIsAddingByPath(false);
				setIsInitializingGit(false);
			}
		},
		[
			advanceSubmissionStage,
			beginSubmissionProgress,
			clearSubmissionProgress,
			completeSubmissionProgress,
			currentProjectId,
			failSubmissionProgress,
			onOpenChange,
			onProjectAdded,
			resolveToAbsolutePath,
		],
	);

	// Initialize git and add a project using an already-absolute path.
	// pendingGitInitPath is always an absolute path (either resolved by
	// handleAddByPath or provided via initialGitInitPath from the native
	// OS picker), so it must not go through resolveToAbsolutePath again.
	const handleInitializeGit = useCallback(
		async (absolutePath: string) => {
			const requestKey = JSON.stringify(["init_git", absolutePath]);
			const alreadyRegisteredProjectId =
				registeredProjectPendingSwitchRef.current?.requestKey === requestKey
					? registeredProjectPendingSwitchRef.current.projectId
					: null;
			setIsInitializingGit(true);
			beginSubmissionProgress({
				currentStageLabel: alreadyRegisteredProjectId
					? "正在同步项目列表并切换到新项目…"
					: "正在初始化 Git 仓库并注册项目…",
				stages: [
					{ id: "init_git", label: "初始化 Git 仓库并创建初始提交" },
					{ id: "sync_and_switch", label: "同步项目列表并切换到新项目" },
				],
				activeStageId: alreadyRegisteredProjectId ? "sync_and_switch" : "init_git",
				detailSummary: `目标路径：${absolutePath}`,
				diagnostics: { mode: "init_git", path: absolutePath },
			});
			try {
				let projectId = alreadyRegisteredProjectId;
				if (!projectId) {
					const trpcClient = getRuntimeTrpcClient(currentProjectId);
					const added = await trpcClient.projects.add.mutate({ path: absolutePath, initializeGit: true });
					if (!added.ok || !added.project) {
						throw new Error(added.error ?? "Could not add project.");
					}
					projectId = added.project.id;
					registeredProjectPendingSwitchRef.current = { requestKey, projectId };
					setPendingGitInitPath(null);
					advanceSubmissionStage("sync_and_switch", {
						currentStageLabel: "正在同步项目列表并切换到新项目…",
						diagnostics: { projectId, path: absolutePath },
					});
				}
				await onProjectAdded(projectId);
				registeredProjectPendingSwitchRef.current = null;
				completeSubmissionProgress({ currentStageLabel: "项目已初始化并切换就绪" });
				clearSubmissionProgress();
				onOpenChange(false);
			} catch (error) {
				const message = redactCredentialsInText(error instanceof Error ? error.message : String(error));
				failSubmissionProgress(message, {
					diagnostics: { mode: "init_git", path: absolutePath },
				});
				showAppToast({ intent: "danger", icon: "warning-sign", message, timeout: 7000 });
			} finally {
				setIsInitializingGit(false);
			}
		},
		[
			advanceSubmissionStage,
			beginSubmissionProgress,
			clearSubmissionProgress,
			completeSubmissionProgress,
			currentProjectId,
			failSubmissionProgress,
			onOpenChange,
			onProjectAdded,
		],
	);

	const handleClone = useCallback(async () => {
		const trimmedUrl = gitUrlInput.trim();
		if (!trimmedUrl) {
			return;
		}
		setIsCloning(true);
		const mutationInput: { gitUrl: string; path?: string } = { gitUrl: trimmedUrl };
		const trimmedDest = cloneDestInput.trim();
		const trimmedFolder = cloneFolderName.trim();

		if (trimmedDest && trimmedDest !== "/") {
			// Append custom folder name to the destination if provided
			const resolvedDest = resolveToAbsolutePath(trimmedDest);
			mutationInput.path = trimmedFolder ? toServerAbsolute(resolvedDest, trimmedFolder) : resolvedDest;
		} else if (trimmedFolder) {
			// Custom folder name with default destination (server root)
			mutationInput.path = serverRootPath ? toServerAbsolute(serverRootPath, trimmedFolder) : trimmedFolder;
		}
		const redactedGitUrl = redactCredentialsInGitUrl(trimmedUrl);
		const requestKey = JSON.stringify(["clone", trimmedUrl, mutationInput.path ?? null]);
		const alreadyRegisteredProjectId =
			registeredProjectPendingSwitchRef.current?.requestKey === requestKey
				? registeredProjectPendingSwitchRef.current.projectId
				: null;
		beginSubmissionProgress({
			currentStageLabel: alreadyRegisteredProjectId ? "正在同步项目列表并切换到新项目…" : "正在克隆远程仓库…",
			stages: [
				{ id: "clone_repo", label: "克隆远程仓库并注册项目" },
				{ id: "sync_and_switch", label: "同步项目列表并切换到新项目" },
			],
			activeStageId: alreadyRegisteredProjectId ? "sync_and_switch" : "clone_repo",
			detailSummary: mutationInput.path
				? `仓库：${redactedGitUrl}\n目录：${mutationInput.path}`
				: `仓库：${redactedGitUrl}`,
			diagnostics: { mode: "clone", gitUrl: redactedGitUrl, destinationPath: mutationInput.path ?? null },
		});
		try {
			let projectId = alreadyRegisteredProjectId;
			if (!projectId) {
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				const added = await trpcClient.projects.add.mutate(mutationInput);
				if (!added.ok || !added.project) {
					throw new Error(added.error ?? "Clone failed.");
				}
				projectId = added.project.id;
				registeredProjectPendingSwitchRef.current = { requestKey, projectId };
				advanceSubmissionStage("sync_and_switch", {
					currentStageLabel: "正在同步项目列表并切换到新项目…",
					diagnostics: {
						projectId,
						gitUrl: redactedGitUrl,
						destinationPath: mutationInput.path ?? null,
					},
				});
			}
			await onProjectAdded(projectId);
			registeredProjectPendingSwitchRef.current = null;
			showAppToast({ intent: "success", message: "Repository cloned and added successfully.", timeout: 4000 });
			completeSubmissionProgress({ currentStageLabel: "仓库已克隆并切换就绪" });
			clearSubmissionProgress();
			onOpenChange(false);
		} catch (error) {
			const message = redactCredentialsInText(error instanceof Error ? error.message : String(error));
			failSubmissionProgress(message, {
				diagnostics: { mode: "clone", gitUrl: redactedGitUrl, destinationPath: mutationInput.path ?? null },
			});
			showAppToast({ intent: "danger", icon: "warning-sign", message, timeout: 7000 });
		} finally {
			setIsCloning(false);
		}
	}, [
		advanceSubmissionStage,
		beginSubmissionProgress,
		clearSubmissionProgress,
		cloneDestInput,
		cloneFolderName,
		completeSubmissionProgress,
		currentProjectId,
		failSubmissionProgress,
		gitUrlInput,
		onOpenChange,
		onProjectAdded,
		resolveToAbsolutePath,
		serverRootPath,
	]);

	// Prevent Escape from closing the dialog when any input is focused.
	// For combobox inputs (DirectoryAutocomplete), just prevent close and
	// let the autocomplete handle its own escape logic (close dropdown → blur).
	// For regular inputs, blur immediately.
	const handleDialogEscapeKeyDown = useCallback((event: KeyboardEvent) => {
		const active = document.activeElement;
		if (active instanceof HTMLInputElement) {
			event.preventDefault();
			// Let DirectoryAutocomplete handle its own Escape internally
			if (active.role !== "combobox") {
				active.blur();
			}
		}
	}, []);

	const isBusy = isAddingByPath || isCloning || isInitializingGit;
	const primaryActionDisabled =
		isBusy ||
		(activeTab === "path"
			? pendingGitInitPath === null && (pathInput.trim() === "/" || !pathInput.trim())
			: !gitUrlInput.trim());
	const submitPrimaryAction = () =>
		activeTab === "clone"
			? handleClone()
			: pendingGitInitPath
				? handleInitializeGit(pendingGitInitPath)
				: handleAddByPath(pathInput);
	const handlePrimaryActionKeyDown = useFormPrimaryActionSubmitKeyboardShortcut({
		onSubmit: submitPrimaryAction,
		disabled: primaryActionDisabled,
	});

	return (
		<>
			<Dialog
				onKeyDown={handlePrimaryActionKeyDown}
				open={open}
				collapseControlLabel="添加项目"
				submissionProgress={submissionProgress}
				onOpenChange={(isOpen) => {
					if (!isOpen && isBusy) {
						return;
					}
					onOpenChange(isOpen);
				}}
				contentClassName="max-w-lg"
				contentAriaDescribedBy="add-project-dialog-description"
				onEscapeKeyDown={handleDialogEscapeKeyDown}
			>
				<DialogHeader title="Add Project" icon={<FolderOpen size={16} />} />
				<div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain p-4 bg-surface-1">
					{/* Tab switcher */}
					<div className="rounded-md bg-surface-2 p-1">
						<div className="grid grid-cols-2 gap-1">
							<button
								type="button"
								onClick={() => {
									setActiveTab("path");
									setPendingGitInitPath(null);
								}}
								disabled={isBusy}
								className={cn(
									"cursor-pointer rounded-sm px-2 py-1 text-xs font-medium inline-flex items-center justify-center gap-1.5",
									activeTab === "path"
										? "bg-surface-4 text-text-primary"
										: "text-text-secondary hover:text-text-primary",
									isBusy && "cursor-not-allowed opacity-50",
								)}
							>
								<Search size={12} />
								Server Path
							</button>
							<button
								type="button"
								onClick={() => {
									setActiveTab("clone");
									setPendingGitInitPath(null);
								}}
								disabled={isBusy}
								className={cn(
									"cursor-pointer rounded-sm px-2 py-1 text-xs font-medium inline-flex items-center justify-center gap-1.5",
									activeTab === "clone"
										? "bg-surface-4 text-text-primary"
										: "text-text-secondary hover:text-text-primary",
									isBusy && "cursor-not-allowed opacity-50",
								)}
							>
								<GitBranch size={12} />
								Git Clone
							</button>
						</div>
					</div>

					{activeTab === "path" ? (
						<PathTabContent
							pathInput={pathInput}
							setPathInput={(v) => {
								pathInputWasEditedRef.current = true;
								setPathInput(v);
								setPendingGitInitPath(null);
							}}
							pathInputRef={pathInputRef}
							isAddingByPath={isAddingByPath}
							isInitializingGit={isInitializingGit}
							pendingGitInitPath={pendingGitInitPath}
							onSubmitPath={() => void handleAddByPath(pathInput)}
							onSubmitGitInit={() => {
								if (pendingGitInitPath) void handleInitializeGit(pendingGitInitPath);
							}}
							currentProjectId={currentProjectId}
						/>
					) : (
						<CloneTabContent
							gitUrlInput={gitUrlInput}
							setGitUrlInput={setGitUrlInput}
							cloneDestInput={cloneDestInput}
							setCloneDestInput={(value) => {
								cloneDestinationWasEditedRef.current = true;
								setCloneDestInput(value);
							}}
							cloneFolderName={cloneFolderName}
							setCloneFolderName={setCloneFolderName}
							gitUrlInputRef={gitUrlInputRef}
							isCloning={isCloning}
							onSubmitClone={() => void handleClone()}
							currentProjectId={currentProjectId}
						/>
					)}
				</div>
				<DialogFooter>
					<Button variant="default" onClick={() => onOpenChange(false)} disabled={isBusy}>
						Cancel
					</Button>
					{activeTab === "path" ? (
						pendingGitInitPath === null ? (
							<Button
								variant="primary"
								{...FORM_PRIMARY_ACTION_SUBMIT_SHORTCUT_BUTTON_PROPS}
								onClick={() => void submitPrimaryAction()}
								disabled={primaryActionDisabled}
							>
								{isAddingByPath ? (
									<>
										<Spinner size={14} />
										Adding...
									</>
								) : (
									"Add Project"
								)}
							</Button>
						) : (
							<Button
								variant="primary"
								{...FORM_PRIMARY_ACTION_SUBMIT_SHORTCUT_BUTTON_PROPS}
								onClick={() => void submitPrimaryAction()}
								disabled={primaryActionDisabled}
							>
								{isInitializingGit ? (
									<>
										<Spinner size={14} />
										Initializing...
									</>
								) : (
									"Initialize Git Repository"
								)}
							</Button>
						)
					) : (
						<Button
							variant="primary"
							{...FORM_PRIMARY_ACTION_SUBMIT_SHORTCUT_BUTTON_PROPS}
							onClick={() => void submitPrimaryAction()}
							disabled={primaryActionDisabled}
						>
							{isCloning ? (
								<>
									<Spinner size={14} />
									Cloning...
								</>
							) : (
								"Clone & Add"
							)}
						</Button>
					)}
				</DialogFooter>
			</Dialog>
		</>
	);
}

function PathTabContent({
	pathInput,
	setPathInput,
	pathInputRef,
	isAddingByPath,
	isInitializingGit,
	pendingGitInitPath,
	onSubmitPath,
	onSubmitGitInit,
	currentProjectId,
}: {
	pathInput: string;
	setPathInput: (value: string) => void;
	pathInputRef: React.RefObject<HTMLInputElement>;
	isAddingByPath: boolean;
	isInitializingGit: boolean;
	pendingGitInitPath: string | null;
	onSubmitPath: () => void;
	onSubmitGitInit: () => void;
	currentProjectId: string | null;
}): ReactElement {
	const handleSubmit = (e: React.FormEvent) => {
		e.preventDefault();
		if (pendingGitInitPath) {
			onSubmitGitInit();
		} else {
			onSubmitPath();
		}
	};

	return (
		<form
			onSubmit={handleSubmit}
			className="flex flex-col gap-3"
			data-verification-anchor="add-project-server-path-form"
		>
			<div>
				<span className="block text-[12px] text-text-secondary mb-1.5">Directory path</span>
				<DirectoryAutocomplete
					inputRef={pathInputRef}
					value={pathInput}
					onChange={setPathInput}
					placeholder="Search directories…"
					disabled={isAddingByPath || isInitializingGit}
					id="add-project-path-input"
					ariaLabel="Server path input"
					workspaceId={currentProjectId}
				/>
			</div>
			{pendingGitInitPath !== null ? (
				<div className="rounded-md border border-status-orange/30 bg-status-orange/5 px-3 py-2.5 flex flex-col gap-2">
					<p className="text-[13px] text-text-primary">
						This directory is not a git repository. Kanban requires git to manage worktrees for tasks.
					</p>
					<p className="font-mono text-[11px] text-text-secondary break-all">{pendingGitInitPath}</p>
					<Button variant="primary" size="sm" type="submit" disabled={isInitializingGit} className="self-start">
						{isInitializingGit ? (
							<>
								<Spinner size={14} />
								Initializing...
							</>
						) : (
							"Initialize Git Repository"
						)}
					</Button>
				</div>
			) : null}
			<p id="add-project-dialog-description" className="sr-only">
				Add a project by entering a server path, browsing the remote filesystem, or cloning a git repository.
			</p>
		</form>
	);
}

/** Derive a display-friendly repo name from a git URL for use as placeholder text. */
function deriveRepoNameFromUrl(gitUrl: string): string {
	const trimmed = gitUrl.trim().replace(/\/+$/, "");
	if (!trimmed) {
		return "";
	}
	// Handle SSH-style URLs: git@host:user/repo.git
	const sshMatch = trimmed.match(/^[^@]+@[^:]+:(.+)$/);
	const pathPart = sshMatch?.[1] ?? trimmed;
	const lastSegment = pathPart.split("/").pop() ?? "";
	return lastSegment.endsWith(".git") ? lastSegment.slice(0, -4) : lastSegment;
}

function CloneTabContent({
	gitUrlInput,
	setGitUrlInput,
	cloneDestInput,
	setCloneDestInput,
	cloneFolderName,
	setCloneFolderName,
	gitUrlInputRef,
	isCloning,
	onSubmitClone,
	currentProjectId,
}: {
	gitUrlInput: string;
	setGitUrlInput: (value: string) => void;
	cloneDestInput: string;
	setCloneDestInput: (value: string) => void;
	cloneFolderName: string;
	setCloneFolderName: (value: string) => void;
	gitUrlInputRef: React.RefObject<HTMLInputElement>;
	isCloning: boolean;
	onSubmitClone: () => void;
	currentProjectId: string | null;
}): ReactElement {
	const handleSubmit = (e: React.FormEvent) => {
		e.preventDefault();
		onSubmitClone();
	};

	const derivedName = deriveRepoNameFromUrl(gitUrlInput);

	return (
		<form onSubmit={handleSubmit} className="flex flex-col gap-3">
			<div>
				<label htmlFor="add-project-git-url-input" className="block text-[12px] text-text-secondary mb-1.5">
					Git repository URL
				</label>
				<input
					ref={gitUrlInputRef}
					type="text"
					id="add-project-git-url-input"
					value={gitUrlInput}
					onChange={(e) => setGitUrlInput(e.target.value)}
					placeholder="e.g. https://github.com/user/repo.git"
					className="w-full h-8 px-2.5 text-[13px] font-mono rounded-md border border-border bg-surface-2 text-text-primary placeholder:text-text-tertiary focus:outline-none focus:border-accent"
					disabled={isCloning}
					aria-label="Git URL input"
				/>
			</div>
			<div className="grid grid-cols-2 gap-2">
				<div>
					<span className="block text-[12px] text-text-secondary mb-1.5">Clone into</span>
					<DirectoryAutocomplete
						value={cloneDestInput}
						onChange={setCloneDestInput}
						placeholder="Search directories…"
						disabled={isCloning}
						id="add-project-clone-dest-input"
						ariaLabel="Clone destination path"
						workspaceId={currentProjectId}
					/>
				</div>
				<div>
					<label htmlFor="add-project-folder-name-input" className="block text-[12px] text-text-secondary mb-1.5">
						Folder name
					</label>
					<input
						type="text"
						id="add-project-folder-name-input"
						value={cloneFolderName}
						onChange={(e) => setCloneFolderName(e.target.value.replace(/[\\/]/g, ""))}
						placeholder={derivedName || "repo-name"}
						className="w-full h-8 px-2.5 text-[13px] font-mono rounded-md border border-border bg-surface-2 text-text-primary placeholder:text-text-tertiary focus:outline-none focus:border-accent"
						disabled={isCloning}
						aria-label="Clone folder name"
					/>
				</div>
			</div>
			{isCloning ? (
				<div className="flex items-center gap-2 text-[13px] text-text-secondary">
					<Spinner size={14} />
					Cloning repository... This may take a moment.
				</div>
			) : null}
		</form>
	);
}

export const AddProjectDialog = hostNonModalFloatingForm(AddProjectDialogForm, {
	formKind: "AddProjectDialog",
	isOpen: (props) => props.open,
	openingRequestIdentity: (props) => props.openingRequestSequence,
	instanceIdentity: () => "add-project",
	ownership: (props) => ({ workspaceId: props.currentProjectId }),
	withClose: (props, close) => ({
		...props,
		open: true,
		onOpenChange: (open) => {
			if (!open) close();
		},
	}),
	onClosed: (props) => props.onOpenChange(false),
});
