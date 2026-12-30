import type { CreationRequest, CreationResult, ProjectDraft } from "@runtime-contract";
import { FolderOpen, LockKeyhole } from "lucide-react";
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
import {
	ensureVerifiedWebUiPageLoadNonceReady,
	fetchPairedPeersWithLiveStatus,
} from "@/runtime/peer-kanban-instance-admin-query";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import { isBrowserOnTheSameMachineAsAgentRuntimeHost } from "@/utils/resolve-project-filesystem-access-route-for-browser";

/** 清除 Git URL 中的内嵌凭据，防止写入诊断详情或自动复制到剪贴板。 */
function redactCredentialsInGitUrl(rawUrl: string): string {
	const trimmed = rawUrl.trim();
	if (!trimmed) {
		return trimmed;
	}
	try {
		const parsed = new URL(trimmed);
		parsed.search = "";
		parsed.hash = "";
		if (parsed.username || parsed.password) {
			parsed.username = "***";
			parsed.password = "";
			return parsed.toString();
		}
		return parsed.toString();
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
	onProjectAdded: (id: string) => void | Promise<void>;
	currentProjectId: string | null;
	openingRequestSequence?: number;
}
type Mode = ProjectDraft["mode"];
type Preview = Extract<CreationResult, { kind: "preview" }>;
type Environment = Extract<CreationResult, { kind: "environment" }>;
const modes = { new: "新建项目", path: "已有目录", clone: "Git Clone" } as const;
const field =
	"w-full rounded-md border border-border bg-surface-2 px-2.5 h-9 text-[13px] text-text-primary focus:outline-none focus:border-accent disabled:opacity-60";
const label = "flex flex-col gap-1.5 text-xs text-text-secondary";
// 只在当前浏览器标签页保留最后一次提交的回执引用。重试仍由目标机核对授权与实际文件。
type Recovery = { mode: Mode; preview: Preview; localOnly: boolean; url?: string; canRegister?: boolean };
function storeRecovery(key: string, value: Recovery | null) {
	try {
		if (value) sessionStorage.setItem(key, JSON.stringify(value));
		else sessionStorage.removeItem(key);
	} catch {
		/* 隐私模式仍可在浮窗内重试。 */
	}
}
function readRecovery(key: string): Recovery | null {
	try {
		const value = JSON.parse(sessionStorage.getItem(key) ?? "null") as Recovery | null;
		return value?.preview?.id && typeof value.preview.path === "string" && Object.hasOwn(modes, value.mode)
			? value
			: null;
	} catch {
		return null;
	}
}
async function provision(owner: string | null, request: CreationRequest): Promise<CreationResult> {
	await ensureVerifiedWebUiPageLoadNonceReady();
	return getRuntimeTrpcClient(null).projects.provision.mutate({ owner, request });
}
function AddProjectDialogForm({ open, onOpenChange, onProjectAdded }: AddProjectDialogProps): ReactElement {
	const [peers, setPeers] = useState<Awaited<ReturnType<typeof fetchPairedPeersWithLiveStatus>>>([]);
	const [peerError, setPeerError] = useState(false);
	const [owner, setOwner] = useState<string | null>(null);
	const [mode, setMode] = useState<Mode>("new");
	const [environment, setEnvironment] = useState<Environment | null>(null);
	const [reload, setReload] = useState(0);
	const [name, setName] = useState("");
	const [url, setUrl] = useState("");
	const [github, setGithub] = useState(true);
	const [paths, setPaths] = useState<Partial<Record<Mode, string>>>({});
	const path = paths[mode] ?? (environment ? `${environment.parent}/` : "");
	function setPath(path: string) {
		setPaths((previous) => ({ ...previous, [mode]: path }));
	}
	const urlRef = useRef<HTMLInputElement>(null);
	useEffect(() => {
		if (mode === "clone") urlRef.current?.focus();
	}, [mode]);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [preview, setPreview] = useState<Preview | null>(null);
	const recoveryKey = `kanban.projectCreation.${owner ?? "local"}`;
	const [recovery, setRecovery] = useState<Recovery | null>(null);
	const [localRetry, setLocalRetry] = useState(false);
	const previewRef = useRef(preview);
	previewRef.current = preview;
	const [canRegister, setCanRegister] = useState(false);
	const registered = useRef<string | null>(null);
	const submitting = useRef(false);
	const progress = useFloatingFormSubmissionProgress();
	function reset() {
		registered.current = null;
		setLocalRetry(false);
		setPreview(null);
		setCanRegister(false);
		setError("");
		progress.clear();
	}
	useEffect(() => {
		if (!open) return;
		let cancelled = false;
		void fetchPairedPeersWithLiveStatus()
			.then((value) => {
				if (!cancelled) {
					setPeers(value);
					setPeerError(false);
				}
			})
			.catch(() => {
				if (!cancelled) setPeerError(true);
			});
		return () => {
			cancelled = true;
		};
	}, [open, reload]);
	useEffect(() => {
		if (!open) return;
		let cancelled = false;
		setRecovery(readRecovery(recoveryKey));
		setEnvironment(null);
		void provision(owner, { action: "environment" })
			.then((result) => {
				if (cancelled) return;
				if (result.kind !== "environment") {
					setError(result.kind === "failure" ? result.message : "无法读取目标设备");
					return;
				}
				setEnvironment(result);
				if (!previewRef.current) setError("");
			})
			.catch(() => {
				if (!cancelled) setError("无法读取目标设备，请检查连接和授权。");
			});
		return () => {
			cancelled = true;
		};
	}, [open, owner, reload, recoveryKey]);
	const listDirectories = useCallback(
		async (parent: string, prefix: string) => {
			const response = { ok: true, currentPath: parent, parentPath: null, rootPath: "/" };
			const roots = environment?.roots ?? [];
			if (
				!environment ||
				(parent === "/" && !prefix) ||
				(owner && !parent.startsWith("/~/") && !roots.some((root) => parent.startsWith(`${root}/`)))
			) {
				return {
					...response,
					entries: roots
						.filter((path) => path.startsWith(parent))
						.map((path) => ({ path, name: path.slice(parent.length), isGitRepository: false })),
				};
			}
			const result = await provision(owner, { action: "directories", path: parent, prefix });
			return {
				...response,
				entries:
					result.kind === "directories"
						? result.paths.map((path) => ({ path, name: path.split("/").pop() ?? path, isGitRepository: false }))
						: [],
			};
		},
		[owner, environment],
	);

	const folder =
		mode === "clone"
			? name.trim() ||
				url
					.trim()
					.replace(/\/+$/u, "")
					.split(/[/:]/u)
					.pop()
					?.replace(/\.git$/iu, "") ||
				""
			: name.trim();
	const location = path.trim().replace(/\/+$/u, "") || "/";
	const destination = mode === "path" ? location : `${location.replace(/\/$/u, "")}/${folder}`;
	const slug = mode === "new" && github && environment?.login ? `${environment.login}/${folder}` : null;
	const disabled =
		busy ||
		!environment ||
		(!preview &&
			(!path.trim() ||
				location === "/" ||
				(mode !== "path" && !folder) ||
				(mode === "clone" && !url.trim()) ||
				(mode === "new" && github && !environment.login)));
	async function pick() {
		setBusy(true);
		try {
			const picked = await getRuntimeTrpcClient(null).projects.pickDirectory.mutate();
			if (picked.ok && picked.path) {
				reset();
				setPath(picked.path);
			} else if (picked.error && picked.error !== "No directory was selected.") setError(picked.error);
		} catch {
			setError("无法打开系统选择器，请输入路径。");
		} finally {
			setBusy(false);
		}
	}
	async function submit(localOnly = localRetry) {
		if (disabled || submitting.current) return;
		submitting.current = true;
		setBusy(true);
		setError("");
		setCanRegister(false);
		const stage =
			mode === "new" ? "创建仓库并登记项目" : mode === "clone" ? "克隆远程仓库并注册项目" : "校验路径并注册项目";
		const detail = mode === "clone" ? redactCredentialsInGitUrl(url) : (preview?.path ?? destination);
		progress.begin({
			currentStageLabel: stage,
			activeStageId: "create",
			stages: [
				{ id: "create", label: stage },
				{ id: "switch", label: "同步项目列表并切换到新项目" },
			],
			detailSummary: detail,
			diagnostics: { owner, mode, detail },
		});
		try {
			let projectId = registered.current;
			if (!projectId) {
				let pending = preview;
				if (!pending) {
					if (mode === "clone" && (/^[a-z]+:\/\/(?!git@)[^/]*@/iu.test(url.trim()) || /[?#]/u.test(url)))
						throw new Error("请移除克隆地址中的凭据和查询参数，使用目标设备的凭据。");
					const draft: ProjectDraft =
						mode === "new"
							? { mode, parent: location, name: folder, github }
							: mode === "path"
								? { mode, path: location }
								: { mode, parent: location, name: folder, url: url.trim() };
					const result = await provision(owner, { action: "preview", draft });
					if (result.kind !== "preview") throw new Error(result.kind === "failure" ? result.message : "预览失败");
					pending = result;
					setPreview(pending);
					// A changed account, normalized path or initial commit of existing files requires a second gesture.
					if (pending.existing || pending.initialize || pending.slug !== slug || pending.path !== destination) {
						progress.clear();
						return;
					}
				}
				setLocalRetry(localOnly);
				if (localOnly) setGithub(false);
				const saved = { mode, preview: pending, localOnly, url: mode === "clone" ? url : undefined, canRegister };
				setRecovery(saved);
				storeRecovery(recoveryKey, saved);
				const result = await provision(owner, {
					action: "submit",
					id: pending.id,
					initialize: pending.initialize,
					localOnly,
				}).catch(() => ({
					kind: "failure" as const,
					message: "结果尚未确认，请使用原请求重试。",
					canRegisterLocal: false,
				}));
				if (result.kind === "failure") {
					const fallback = result.canRegisterLocal || !!(pending.slug && canRegister);
					setCanRegister(fallback);
					setRecovery({ ...saved, canRegister: fallback });
					storeRecovery(recoveryKey, { ...saved, canRegister: fallback });
					throw new Error(result.message);
				}
				if (result.kind !== "registered") throw new Error("登记结果未知，请重试。");
				projectId = result.projectId;
				registered.current = projectId;
			}
			progress.advanceStage("switch", {
				currentStageLabel: "正在同步项目列表并切换到新项目…",
				diagnostics: { projectId },
			});
			await onProjectAdded(projectId);
			storeRecovery(recoveryKey, null);
			progress.complete({ currentStageLabel: "项目已添加并切换就绪" });
			progress.clear();
			onOpenChange(false);
		} catch (e) {
			const message = redactCredentialsInText(e instanceof Error ? e.message : "添加项目失败");

			setError(message);
			progress.fail(message, { diagnostics: { owner, mode, detail } });
			showAppToast({ intent: "danger", icon: "warning-sign", message, timeout: 7000 });
		} finally {
			setBusy(false);
			submitting.current = false;
		}
	}
	const shortcut = useFormPrimaryActionSubmitKeyboardShortcut({ onSubmit: () => submit(), disabled });
	const primary = registered.current
		? "重试切换"
		: localRetry
			? "重试本地登记"
			: preview?.initialize
				? "Initialize Git Repository"
				: preview && preview.id !== recovery?.preview.id && !error
					? "确认添加"
					: mode === "new"
						? preview
							? "重试创建"
							: "创建项目"
						: mode === "path"
							? "Add Project"
							: "Clone & Add";
	return (
		<Dialog
			open={open}
			collapseControlLabel="添加项目"
			submissionProgress={progress.progress}
			onOpenChange={(value) => {
				if (!busy) onOpenChange(value);
			}}
			contentClassName="max-w-lg"
			contentAriaDescribedBy="add-project-dialog-description"
			onKeyDown={shortcut}
			onEscapeKeyDown={(event) => {
				if (document.activeElement instanceof HTMLInputElement) {
					event.preventDefault();
					if (document.activeElement.getAttribute("role") !== "combobox") document.activeElement.blur();
				}
			}}
		>
			<DialogHeader title="Add Project" icon={<FolderOpen size={16} />} />
			<div
				className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain bg-surface-1 p-4"
				data-verification-anchor="add-project-form"
			>
				<label className={label}>
					目标设备
					<select
						className={field}
						value={owner ?? ""}
						disabled={busy}
						onChange={(e) => {
							reset();
							setOwner(e.target.value || null);
							setEnvironment(null);
							setPaths({});
							setUrl("");
						}}
					>
						<option value="">当前看板所在设备</option>
						{peers.map(({ peer, reachabilityStatus, grantedPermissionLevel, peerProtocolVersionCompatible }) => {
							const reason =
								reachabilityStatus === "peer_reported_error"
									? "设备异常"
									: peerProtocolVersionCompatible === false
										? "版本不兼容"
										: reachabilityStatus === "unreachable"
											? "离线"
											: reachabilityStatus === "access_denied" ||
													(grantedPermissionLevel && grantedPermissionLevel !== "act_as_user")
												? "需要视同本人权限"
												: "";
							return (
								<option
									key={peer.persistentKanbanInstanceId}
									value={peer.persistentKanbanInstanceId}
									disabled={!!reason}
								>
									{peer.displayName}
									{reason ? ` · ${reason}` : ""}
								</option>
							);
						})}
					</select>
				</label>
				{!preview && recovery && environment && (
					<button
						type="button"
						disabled={busy}
						className="text-left text-xs text-accent break-all"
						onClick={() => {
							reset();
							setMode(recovery.mode);
							setPreview(recovery.preview);
							setLocalRetry(recovery.localOnly);
							setCanRegister(!!recovery.canRegister || recovery.localOnly);
							setUrl(recovery.url ?? "");
							setGithub(!!recovery.preview.slug && !recovery.localOnly);
							setPaths({
								[recovery.mode]:
									recovery.mode === "path"
										? recovery.preview.path
										: recovery.preview.path.slice(0, recovery.preview.path.lastIndexOf("/")),
							});
							setName(recovery.preview.path.split("/").pop() ?? "");
							setError("请核对上次的目标目录，再重试未完成的步骤。");
						}}
					>
						找回上次提交 · {recovery.preview.path}
					</button>
				)}
				{peerError && <span className="text-xs text-status-orange">未能读取配对设备。</span>}
				<div className="grid grid-cols-3 gap-1 rounded-md bg-surface-2 p-1">
					{(Object.keys(modes) as Mode[]).map((tab) => (
						<button
							key={tab}
							type="button"
							disabled={busy}
							aria-pressed={tab === mode}
							onClick={() => {
								if (tab === mode) return;
								reset();
								setMode(tab);
								setName("");
							}}
							className={cn(
								"cursor-pointer rounded-sm px-1 py-1.5 text-xs font-medium",
								mode === tab ? "bg-surface-4 text-text-primary" : "text-text-secondary hover:text-text-primary",
							)}
						>
							{modes[tab]}
						</button>
					))}
				</div>
				{!environment && !error && <Spinner size={14} />}
				{mode === "clone" && (
					<label className={label}>
						仓库地址
						<input
							className={field}
							id="add-project-git-url-input"
							aria-label="Git URL input"
							ref={urlRef}
							placeholder="https://github.com/owner/repo.git"
							value={url}
							disabled={busy}
							onChange={(e) => {
								reset();
								setUrl(e.target.value);
							}}
						/>
					</label>
				)}
				{mode !== "path" && (
					<label className={label}>
						{mode === "new" ? "项目名称" : "目录名称（可选）"}
						<input
							className={field}
							id="add-project-folder-name-input"
							placeholder={folder || "my-project"}
							value={name}
							disabled={busy}
							onChange={(e) => {
								reset();
								setName(e.target.value);
							}}
						/>
					</label>
				)}
				<div
					className={label}
					data-verification-anchor={mode === "path" ? "add-project-server-path-form" : undefined}
				>
					<label htmlFor="add-project-path-input">{mode === "path" ? "项目目录" : "存放位置"}</label>
					<div className="flex gap-2">
						<div className="min-w-0 flex-1">
							<DirectoryAutocomplete
								key={(owner ?? "local") + mode}
								workspaceId={null}
								listDirectories={listDirectories}
								value={path}
								id="add-project-path-input"
								ariaLabel={mode === "clone" ? "Clone destination path" : "Server path input"}
								disabled={busy}
								onChange={(value) => {
									reset();
									setPath(value);
								}}
							/>
						</div>
						{!owner && isBrowserOnTheSameMachineAsAgentRuntimeHost() && (
							<Button variant="default" disabled={busy} onClick={() => void pick()} aria-label="选择目录">
								<FolderOpen size={15} />
							</Button>
						)}
					</div>
				</div>
				{mode === "new" && (
					<label className="flex items-center gap-2 text-sm">
						<input
							type="checkbox"
							checked={github}
							disabled={
								busy || !!(preview && recovery?.preview.id === preview.id && !canRegister && !localRetry)
							}
							onChange={(e) => {
								if (preview?.slug && (canRegister || localRetry)) {
									setLocalRetry(!e.target.checked);
								} else reset();
								setGithub(e.target.checked);
							}}
						/>
						创建 GitHub 私有仓库 <LockKeyhole size={13} />
					</label>
				)}
				{mode === "new" && github && environment && !environment.login && (
					<p className="text-xs text-status-orange">
						目标机未登录 GitHub CLI 或连接失败。请登录后刷新，或取消勾选仅创建本地仓库。
					</p>
				)}
				<div
					id="add-project-dialog-description"
					className="rounded-md border border-border bg-surface-2 p-3 text-xs break-all text-text-secondary"
				>
					{preview?.path ?? destination}
					{!localRetry && (preview ? preview.slug : slug) && (
						<div className="mt-1">github.com/{preview ? preview.slug : slug} · 私有</div>
					)}
					{preview?.existing && <p>该仓库已登记。确认后切换到已有项目。</p>}
					{preview &&
						preview.id !== recovery?.preview.id &&
						!preview.initialize &&
						!preview.existing &&
						!error && <p>实际路径或 GitHub 账号与输入不同，请核对后确认。</p>}
					{preview?.initialize && (
						<p className="mt-2 text-status-orange">
							初始化 Git 将把该目录内所有未忽略的文件纳入首次本地提交，不会推送至 GitHub。
						</p>
					)}
				</div>
				{error && (
					<p role="alert" className="text-xs break-words text-status-orange">
						{error}
					</p>
				)}
				{!busy && (
					<button
						type="button"
						className="self-start text-xs text-accent"
						onClick={() => {
							setReload((n) => n + 1);
						}}
					>
						刷新设备信息
					</button>
				)}
			</div>
			<DialogFooter>
				<Button variant="default" disabled={busy} onClick={() => onOpenChange(false)}>
					取消
				</Button>
				{canRegister && !localRetry && (
					<Button variant="default" disabled={busy} onClick={() => void submit(true)}>
						仅登记本地项目
					</Button>
				)}
				<Button
					variant="primary"
					{...FORM_PRIMARY_ACTION_SUBMIT_SHORTCUT_BUTTON_PROPS}
					disabled={disabled}
					onClick={() => void submit()}
				>
					{busy ? <Spinner size={14} /> : primary}
				</Button>
			</DialogFooter>
		</Dialog>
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
