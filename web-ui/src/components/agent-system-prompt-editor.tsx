import {
	getNativeBaseSystemPromptUnsupportedReason,
	systemPromptSaveRequestSchema,
	usesStartupUserPromptForSystemPromptAppend,
} from "@runtime-agent-system-prompt-contract";
import { FileSliders } from "lucide-react";
import { type KeyboardEvent, type MouseEvent, useEffect, useId, useRef, useState } from "react";
import {
	useNonModalFloatingFormWindowHost,
	useNonModalFloatingFormWindowSession,
} from "@/components/non-modal-floating-form-window-host-provider";
import { PromptMarkdownField } from "@/components/prompt-markdown-field";
import { AgentBrandIcon } from "@/components/ui/agent-brand-icon";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { DialogBody, DialogHeader } from "@/components/ui/dialog";
import { NonModalFormDialog } from "@/components/ui/non-modal-form-dialog";
import { Tooltip } from "@/components/ui/tooltip";
import {
	readAgentSystemPromptEditor,
	type SystemPromptEditorData,
	type SystemPromptHarness,
	type SystemPromptLayer,
	type SystemPromptTaskTarget,
	saveAgentSystemPromptLayer,
} from "@/runtime/agent-system-prompt-query";
import type { RuntimeAgentId } from "@/runtime/types";

const harnesses = [
	["claude", "Claude Code"],
	["codex", "Codex"],
	["cursor", "Cursor"],
	["gemini", "Gemini CLI"],
	["opencode", "OpenCode"],
	["kimi", "Kimi Code"],
	["omp", "Oh My Pi"],
	["antigravity", "Antigravity"],
] as const satisfies ReadonlyArray<readonly [SystemPromptHarness, string]>;

const layerLabels: Record<SystemPromptLayer, string> = {
	taskGuidance: "Kanban 内置指导",
	extraAppend: "额外追加",
	nativeBase: "Harness 原生基础提示词",
};

const layerDescriptions: Record<SystemPromptLayer, string> = {
	taskGuidance: "替换 Kanban 为任务会话自动注入的工作流指导模板（支持模板变量）。",
	extraAppend: "在内置或自定义指导之外，额外追加给该 Harness 的系统提示词。",
	nativeBase: "替换 Harness 自身的基础系统提示词（显式原生配置优先；Cursor 与 Antigravity 暂不支持）。",
};

const statuses: Record<SystemPromptEditorData["nativeBaseEvidence"]["status"], string> = {
	unrecorded: "未记录",
	handed_to_harness: "已交给 Harness",
	native_record: "原生记录",
	awaiting_user_prompt: "等待首条用户请求",
};

const statusBadgeStyles: Record<SystemPromptEditorData["nativeBaseEvidence"]["status"], string> = {
	unrecorded: "bg-surface-3 text-text-secondary",
	handed_to_harness: "bg-accent/15 text-accent",
	native_record: "bg-status-green/15 text-status-green",
	awaiting_user_prompt: "bg-status-gold/15 text-status-gold",
};

function PromptText({ label, text }: { label: string; text: string | null }) {
	if (text === null) return null;
	return (
		<details className="rounded border border-border bg-surface-0">
			<summary className="cursor-pointer px-3 py-2 text-sm text-text-primary">{label}</summary>
			<pre className="max-h-[50vh] overflow-auto whitespace-pre-wrap break-words px-3 pb-3 text-sm leading-relaxed">
				{text}
			</pre>
		</details>
	);
}

function LaunchEvidence({ data }: { data: SystemPromptEditorData }) {
	const launch = data.recordedLaunch;
	type Evidence = SystemPromptEditorData["nativeBaseEvidence"];
	type Source = { label: string; evidence?: Evidence };
	const groups: { text: string | null; sources: Source[] }[] = [];
	function record(label: string, text: string | null, evidence?: Evidence) {
		if (text === null && !evidence) return;
		const same = text !== null && groups.find((group) => group.text === text);
		const source = { label, evidence };
		if (same) same.sources.push(source);
		else groups.push({ text, sources: [source] });
	}
	record("原生基础提示词", data.nativeBaseEvidence.text, data.nativeBaseEvidence);
	const append = launch?.append ?? ({ status: "unrecorded", source: null, text: null } as const);
	record(launch?.explicitAppendOverride ? "追加渠道 · 显式配置覆盖" : "追加渠道", append.text, append);
	if (launch) {
		if (launch.nativeAppend) record("原生追加", launch.nativeAppend.text, launch.nativeAppend);
		record("启动时的 Kanban 指导", launch.kanbanGuidance);
		for (const part of launch.generatedGuidance) record(part.title, part.text);
		record("额外追加", launch.extraAppend);
	}
	return (
		<>
			<p className="text-xs leading-relaxed text-text-secondary">
				看板追加内容由启动指导、会话说明和额外追加组成。投递与来源见渠道记录。
			</p>
			{groups.map(({ text, sources }) => {
				const key = sources.map((source) => source.label).join("/");
				const title = (
					<span
						key={key}
						className="inline-flex max-w-[calc(100%-1.25rem)] flex-wrap items-center gap-1.5 align-middle"
					>
						{sources.map(({ label, evidence }) => (
							<span key={label} className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
								<span className="text-sm font-medium text-text-primary">{label}</span>
								{evidence && (
									<>
										<span className={cn("rounded px-1.5 py-0.5 text-xs", statusBadgeStyles[evidence.status])}>
											{statuses[evidence.status]}
										</span>
										{evidence.source && (
											<span className="break-all text-xs text-text-secondary">· {evidence.source}</span>
										)}
									</>
								)}
							</span>
						))}
						{sources.length > 1 && <span className="text-xs text-text-tertiary">同一正文</span>}
					</span>
				);

				return text === null ? (
					<div key={key} className="px-3 py-1">
						{title}
					</div>
				) : (
					<details key={key} className="rounded border border-border bg-surface-0">
						<summary className="cursor-pointer px-3 py-2">{title}</summary>
						<pre className="max-h-[50vh] overflow-auto whitespace-pre-wrap break-words px-3 pb-3 text-sm leading-relaxed">
							{text}
						</pre>
					</details>
				);
			})}
		</>
	);
}

function PromptLayerEditor({
	data,
	workspaceId,
	harness,
	task,
	layer,
	minimumPreviewRevision,
	onSaveRevision,
	onSaved,
	onReload,
}: {
	data: SystemPromptEditorData;
	workspaceId: string | null;
	harness: SystemPromptHarness;
	task?: SystemPromptTaskTarget;
	layer: SystemPromptLayer;
	minimumPreviewRevision: number;
	onSaveRevision: (revision: number) => void;
	onSaved: (data: SystemPromptEditorData) => void;
	onReload: () => void;
}) {
	const editorId = useId();
	const defaultText = layer === "taskGuidance" ? data.templates[layer] : "";
	const [draft, setDraft] = useState(data.settings[layer]);
	const [baseline, setBaseline] = useState(data.settings[layer]);
	const [preview, setPreview] = useState<{
		revision: number;
		nextLaunch: SystemPromptEditorData["nextLaunch"];
	} | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<"saved" | "saved_preview_unavailable" | null>(null);
	const [working, setWorking] = useState(false);
	const nativeBaseUnsupportedReason =
		layer === "nativeBase" ? getNativeBaseSystemPromptUnsupportedReason(harness) : null;
	const supportsEditing = nativeBaseUnsupportedReason === null;
	const isCustomized = data.settings[layer] !== null;
	const startupPromptAppendNote =
		layer !== "nativeBase" && usesStartupUserPromptForSystemPromptAppend(harness)
			? "注意：当前 Harness 通过启动用户消息前拼注入，仅在启动时携带非空初始 Prompt 时生效。"
			: null;
	function update(value: string | null) {
		setDraft(value);
		setPreview(null);
		setNotice(null);
		setError(null);
	}

	async function saveOrPreview(action: "save" | "preview" | "refresh_saved_preview") {
		setError(null);
		setNotice(null);
		setWorking(true);
		let saved = action === "refresh_saved_preview";
		try {
			if (action === "preview") {
				const result = await readAgentSystemPromptEditor(workspaceId, {
					harness,
					task,
					draft: { layer, value: draft },
				});
				setPreview({ revision: result.settings.revision, nextLaunch: result.nextLaunch });
				return;
			}
			if (action === "save") {
				const settings = await saveAgentSystemPromptLayer(workspaceId, {
					harness,
					layer,
					expectedValue: baseline,
					value: draft,
				});
				saved = true;
				setBaseline(settings[layer]);
				onSaveRevision(settings.revision);
			}
			const refreshed = await readAgentSystemPromptEditor(workspaceId, {
				harness,
				task,
			});
			onSaved(refreshed);
			setPreview({ revision: refreshed.settings.revision, nextLaunch: refreshed.nextLaunch });
			setNotice("saved");
		} catch (cause) {
			if (saved) setNotice("saved_preview_unavailable");
			else setError(cause instanceof Error ? cause.message : "系统提示词操作失败");
		} finally {
			setWorking(false);
		}
	}

	const currentPreview = preview && preview.revision >= minimumPreviewRevision ? preview.nextLaunch : null;
	const displayedPreview =
		currentPreview ??
		((task || data.nextLaunch.configurationError) && data.settings.revision >= minimumPreviewRevision
			? data.nextLaunch
			: null);
	return (
		<div className="space-y-4">
			<div className="space-y-2">
				<div className="space-y-1">
					<div className="flex flex-wrap items-center gap-2">
						{supportsEditing ? (
							<label htmlFor={editorId} className="text-sm font-medium text-text-primary">
								{layerLabels[layer]}
							</label>
						) : (
							<span className="text-sm font-medium text-text-primary">{layerLabels[layer]}</span>
						)}
						<span
							className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
								!supportsEditing
									? "bg-surface-3 text-text-tertiary"
									: isCustomized
										? "bg-accent/15 text-accent"
										: "bg-surface-3 text-text-secondary"
							}`}
						>
							{!supportsEditing ? "不支持" : isCustomized ? "已自定义" : "默认"}
						</span>
					</div>
					<p className="text-xs text-text-secondary">{layerDescriptions[layer]}</p>
					{startupPromptAppendNote && (
						<p role="note" className="text-xs text-status-gold">
							{startupPromptAppendNote}
						</p>
					)}
				</div>
				{!supportsEditing && (
					<p
						role="note"
						className="rounded border border-border bg-surface-2/50 px-3 py-2.5 text-sm text-text-secondary"
					>
						{nativeBaseUnsupportedReason}
					</p>
				)}
				{supportsEditing && (
					<>
						<PromptMarkdownField
							aria-label={layerLabels[layer]}
							id={editorId}
							className="block h-80 min-h-40 w-full resize-y rounded border border-border bg-surface-0 p-2 font-mono text-sm text-text-primary"
							value={draft ?? defaultText}
							onValueChange={update}
							disabled={working}
							maxLength={120_000}
						/>
						{defaultText && (
							<p className="break-words text-xs text-text-secondary">
								变量：
								{"{{taskId}}、{{workspacePath}}、{{agentId}}、{{commandPrefix}}、{{commandReferencePath}}"}
							</p>
						)}
						<div className="flex flex-wrap items-center gap-2">
							{layer === "nativeBase" && (
								<label className="cursor-pointer rounded border border-border px-2 py-1 text-xs text-text-primary focus-within:ring">
									导入 Harness 导出的原文
									<input
										type="file"
										className="sr-only"
										accept="text/*,.md,.txt,.prompt"
										disabled={working}
										onChange={(event) => {
											const file = event.currentTarget.files?.[0];
											event.currentTarget.value = "";
											if (!file) return;
											setNotice(null);
											setError(null);
											setWorking(true);
											void file
												.text()
												.then(
													(text) => {
														const validation = systemPromptSaveRequestSchema.safeParse({
															harness,
															layer,
															expectedValue: baseline,
															value: text,
														});
														if (!validation.success) {
															setError(validation.error.issues[0]?.message ?? "提示词文件无效。");
															return;
														}
														update(text);
													},
													() => setError("读取文件失败。"),
												)
												.finally(() => setWorking(false));
										}}
									/>
								</label>
							)}
							<Button
								size="sm"
								variant="ghost"
								onClick={() => update(null)}
								disabled={working || draft === null}
							>
								恢复默认
							</Button>
							<Button size="sm" variant="ghost" onClick={() => void saveOrPreview("preview")} disabled={working}>
								预览展开
							</Button>
							<Button
								size="sm"
								variant="primary"
								onClick={() => void saveOrPreview("save")}
								disabled={working || draft === baseline}
							>
								保存此项
							</Button>
							{notice && (
								<span role="status" className="text-xs text-text-secondary">
									{notice === "saved" ? "已保存" : "已保存，预览刷新失败。"}
								</span>
							)}
						</div>
					</>
				)}
				{(error || notice === "saved_preview_unavailable") && (
					<div className="flex flex-wrap items-center gap-2">
						{error && (
							<p role="alert" className="text-sm text-status-red">
								{error}
							</p>
						)}
						<Button
							size="sm"
							variant="ghost"
							onClick={() => {
								if (notice === "saved_preview_unavailable") void saveOrPreview("refresh_saved_preview");
								else onReload();
							}}
						>
							重新读取
						</Button>
					</div>
				)}
			</div>
			{displayedPreview && (
				<section
					aria-label="下次新会话预览"
					className="space-y-2 rounded-md border border-border bg-surface-2/30 p-3"
				>
					<div className="flex items-center justify-between gap-2">
						<h3 className="text-xs font-semibold tracking-wide text-text-primary">下次新会话预览</h3>
						<span className="rounded bg-surface-3 px-1.5 py-0.5 text-[11px] font-medium text-text-secondary">
							预览
						</span>
					</div>
					{displayedPreview.configurationError && (
						<p role="alert" className="text-sm text-status-red">
							{displayedPreview.configurationError}
						</p>
					)}
					<PromptText label="Kanban 内置指导" text={displayedPreview.kanbanGuidance} />
					{displayedPreview.generatedGuidance.map(({ title, text }) => (
						<PromptText key={title} label={title} text={text} />
					))}
					<PromptText label="额外追加" text={displayedPreview.extraAppend} />
					{displayedPreview.explicitAppendSource && (
						<p className="text-xs text-text-secondary">
							{displayedPreview.kanbanGuidance === null ? "原生追加来源优先" : "原生追加来源"} ·{" "}
							{displayedPreview.explicitAppendSource}
						</p>
					)}
					{displayedPreview.nativeBase === null ? (
						<p className="text-xs text-text-secondary">
							{displayedPreview.explicitBaseSource
								? `原生基础来源优先 · ${displayedPreview.explicitBaseSource}`
								: "基础提示词由 Harness 加载。"}
						</p>
					) : (
						<PromptText label="自定义基础提示词" text={displayedPreview.nativeBase} />
					)}
				</section>
			)}
		</div>
	);
}

function SystemPromptHarnessEditor({
	workspaceId,
	harness,
	task,
}: {
	workspaceId: string | null;
	harness: SystemPromptHarness;
	task?: SystemPromptTaskTarget;
}) {
	const [layer, setLayer] = useState<SystemPromptLayer>("taskGuidance");
	const [data, setData] = useState<SystemPromptEditorData | null>(null);
	const [readError, setReadError] = useState<string | null>(null);
	const [refresh, setRefresh] = useState(0);
	const [lastSavedRevision, setLastSavedRevision] = useState(0);
	const taskId = task?.taskId;
	const createdAt = task?.createdAt;
	const conversationSessionId = task?.conversationSessionId;

	useEffect(() => {
		const controller = new AbortController();
		setReadError(null);
		setData(null);
		void readAgentSystemPromptEditor(
			workspaceId,
			{
				harness,
				task:
					taskId && createdAt !== undefined && conversationSessionId
						? { taskId, createdAt, conversationSessionId }
						: undefined,
			},
			controller.signal,
		).then(
			(response) => {
				if (!controller.signal.aborted) setData(response);
			},
			(error) => {
				if (!controller.signal.aborted) setReadError(error instanceof Error ? error.message : "读取失败");
			},
		);
		return () => controller.abort();
	}, [workspaceId, harness, taskId, createdAt, conversationSessionId, refresh]);

	const layers: SystemPromptLayer[] = ["taskGuidance", "extraAppend", "nativeBase"];
	if (readError)
		return (
			<div className="flex flex-wrap items-center gap-2">
				<p role="alert" className="text-sm text-status-red">
					{readError}
				</p>
				<Button size="sm" variant="ghost" onClick={() => setRefresh((current) => current + 1)}>
					重新读取
				</Button>
			</div>
		);
	if (!data)
		return (
			<p role="status" className="text-sm text-text-secondary">
				正在读取系统提示词…
			</p>
		);
	return (
		<div className="space-y-4">
			{task && (
				<section
					aria-label="本次启动记录"
					className="space-y-2 rounded-md border border-border bg-surface-2/40 p-3"
				>
					<div className="flex items-center justify-between gap-2">
						<h3 className="text-xs font-semibold tracking-wide text-text-primary">本次启动记录</h3>
						<span className="rounded bg-surface-3 px-1.5 py-0.5 text-[11px] font-medium text-text-secondary">
							只读
						</span>
					</div>
					<LaunchEvidence data={data} />
				</section>
			)}
			<section aria-label="提示词配置" className="space-y-3 rounded-md border border-border bg-surface-1 p-3">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<h3 className="text-xs font-semibold tracking-wide text-text-primary">提示词配置</h3>
					<span className="text-[11px] text-text-secondary">
						保存后仅应用于此实例上该 Harness 的新独立会话，显式原生配置优先
					</span>
				</div>
				<div className="flex flex-wrap gap-1.5" role="group" aria-label="提示词配置项">
					{layers.map((value) => {
						const isActive = layer === value;
						const isUnsupported =
							value === "nativeBase" && getNativeBaseSystemPromptUnsupportedReason(harness) !== null;
						const isCustomized = data.settings[value] !== null;
						const badgeText = isUnsupported ? "不支持" : isCustomized ? "已自定义" : "默认";
						const badgeClassName = isUnsupported
							? isActive
								? "bg-accent-fg/15 text-accent-fg/80"
								: "bg-surface-3 text-text-tertiary"
							: isCustomized
								? isActive
									? "bg-accent-fg/20 text-accent-fg"
									: "bg-accent/15 text-accent"
								: isActive
									? "bg-accent-fg/15 text-accent-fg/90"
									: "bg-surface-3 text-text-secondary";
						return (
							<Button
								key={value}
								size="sm"
								variant={isActive ? "primary" : "ghost"}
								aria-label={layerLabels[value]}
								aria-pressed={isActive}
								onClick={() => setLayer(value)}
							>
								<span>{layerLabels[value]}</span>
								<span className={`rounded px-1 py-0.5 text-[10px] leading-none font-medium ${badgeClassName}`}>
									{badgeText}
								</span>
							</Button>
						);
					})}
				</div>
				{layers.map((value) => (
					<div key={value} hidden={layer !== value}>
						<PromptLayerEditor
							data={data}
							workspaceId={workspaceId}
							harness={harness}
							task={task}
							layer={value}
							minimumPreviewRevision={Math.max(lastSavedRevision, data.settings.revision)}
							onSaveRevision={(revision) => setLastSavedRevision((current) => Math.max(current, revision))}
							onSaved={(next) =>
								setData((current) =>
									!current || next.settings.revision >= current.settings.revision ? next : current,
								)
							}
							onReload={() => setRefresh((current) => current + 1)}
						/>
					</div>
				))}
			</section>
		</div>
	);
}

interface SystemPromptDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	workspaceId: string | null;
	initialHarness: SystemPromptHarness;
	task?: SystemPromptTaskTarget;
}

function SystemPromptDialogForm({ open, onOpenChange, workspaceId, initialHarness, task }: SystemPromptDialogProps) {
	const floatingFormSession = useNonModalFloatingFormWindowSession();
	const requestedHarness = (floatingFormSession?.revealDetail as SystemPromptHarness | undefined) ?? initialHarness;
	const [harness, setHarness] = useState(requestedHarness);
	const radioButtonRefs = useRef<Partial<Record<SystemPromptHarness, HTMLButtonElement | null>>>({});
	useEffect(() => setHarness(requestedHarness), [requestedHarness]);
	const handleHarnessRadioKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
		let nextIndex: number | null = null;
		if (event.key === "ArrowRight" || event.key === "ArrowDown") {
			nextIndex = (currentIndex + 1) % harnesses.length;
		} else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
			nextIndex = (currentIndex - 1 + harnesses.length) % harnesses.length;
		} else if (event.key === "Home") {
			nextIndex = 0;
		} else if (event.key === "End") {
			nextIndex = harnesses.length - 1;
		}
		if (nextIndex === null) {
			return;
		}
		event.preventDefault();
		const nextHarness = harnesses[nextIndex]?.[0];
		if (!nextHarness) {
			return;
		}
		setHarness(nextHarness);
		radioButtonRefs.current[nextHarness]?.focus();
	};
	return (
		<NonModalFormDialog open={open} onOpenChange={onOpenChange} contentClassName="!max-w-[72rem]">
			<DialogHeader title="系统提示词" icon={<FileSliders size={16} />} />
			<DialogBody>
				<div
					className="space-y-4"
					data-verification-anchor={task ? `task-system-prompt:${task.taskId}` : undefined}
				>
					{task ? (
						<h2 className="inline-flex items-center gap-1.5 text-sm font-semibold">
							<AgentBrandIcon agentId={harness} size={15} />
							<span>{harnesses.find(([id]) => id === harness)?.[1]}</span>
						</h2>
					) : (
						<div role="radiogroup" aria-label="Harness" className="flex flex-wrap gap-1.5">
							{harnesses.map(([id, label], index) => {
								const selected = harness === id;
								return (
									<button
										key={id}
										ref={(element) => {
											radioButtonRefs.current[id] = element;
										}}
										type="button"
										role="radio"
										data-harness={id}
										aria-checked={selected}
										tabIndex={selected ? 0 : -1}
										onClick={() => setHarness(id)}
										onKeyDown={(event) => handleHarnessRadioKeyDown(event, index)}
										className={cn(
											"inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors",
											selected
												? "border-accent bg-accent/15 text-text-primary"
												: "border-border bg-surface-1 text-text-secondary hover:bg-surface-2 hover:text-text-primary",
										)}
									>
										<AgentBrandIcon agentId={id} size={13} />
										<span>{label}</span>
									</button>
								);
							})}
						</div>
					)}
					<SystemPromptHarnessEditor key={harness} workspaceId={workspaceId} harness={harness} task={task} />
				</div>
			</DialogBody>
		</NonModalFormDialog>
	);
}

export function AgentSystemPromptButton({
	workspaceId,
	agentId,
	task,
	compact = false,
	disabledReason = null,
	buttonClassName,
}: {
	workspaceId: string | null;
	agentId: RuntimeAgentId | null;
	task?: SystemPromptTaskTarget;
	compact?: boolean;
	disabledReason?: string | null;
	buttonClassName?: string;
}) {
	const host = useNonModalFloatingFormWindowHost();
	const [localOpen, setLocalOpen] = useState(false);
	const harness = harnesses.find(([id]) => id === agentId)?.[0];
	const unsupportedAgentReason =
		task && !harness
			? agentId
				? `当前 Agent（${agentId}）暂不支持系统提示词配置`
				: "当前会话尚未确定 Agent，暂不支持系统提示词配置"
			: null;
	const resolvedDisabledReason = disabledReason ?? unsupportedAgentReason;
	const isDisabled = resolvedDisabledReason !== null;
	const targetHarness: SystemPromptHarness = harness ?? "claude";
	const instanceIdentity = JSON.stringify([
		workspaceId,
		task?.taskId,
		task?.createdAt,
		task?.conversationSessionId,
		task ? targetHarness : null,
	]);
	const handleOpen = (event: MouseEvent<HTMLButtonElement>) => {
		if (isDisabled) return;
		if (host) {
			host.openWindow({
				formKind: "AgentSystemPromptDialog",
				focusReturnElementCapturedAtOpeningRequest: event.currentTarget,
				instanceIdentity,
				ownership: task
					? {
							workspaceId,
							taskId: task.taskId,
							taskIncarnationCreatedAtEpochMs: task.createdAt,
						}
					: { workspaceId },
				revealDetail: targetHarness,
				render: (session) => (
					<SystemPromptDialogForm
						open
						onOpenChange={(nextOpen) => {
							if (!nextOpen) session.close();
						}}
						workspaceId={workspaceId}
						initialHarness={targetHarness}
						task={task}
					/>
				),
			});
			return;
		}
		setLocalOpen(true);
	};
	const tooltipContent = resolvedDisabledReason
		? `系统提示词 · ${resolvedDisabledReason}`
		: compact
			? "系统提示词"
			: null;
	const button = (
		<Button
			size="sm"
			variant="ghost"
			className={buttonClassName ?? (compact ? "shrink-0" : undefined)}
			aria-label="系统提示词"
			disabled={isDisabled}
			icon={<FileSliders size={14} />}
			onClick={handleOpen}
		>
			{compact ? null : "系统提示词"}
		</Button>
	);
	return (
		<>
			<Tooltip side="bottom" content={tooltipContent}>
				{button}
			</Tooltip>
			{!host && localOpen && !isDisabled && (
				<SystemPromptDialogForm
					key={instanceIdentity}
					open={localOpen}
					onOpenChange={setLocalOpen}
					workspaceId={workspaceId}
					initialHarness={targetHarness}
					task={task}
				/>
			)}
		</>
	);
}
