import { systemPromptSaveRequestSchema } from "@runtime-agent-system-prompt-contract";
import { FileSliders } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { hostNonModalFloatingForm } from "@/components/host-non-modal-floating-form";
import { useNonModalFloatingFormWindowSession } from "@/components/non-modal-floating-form-window-host-provider";
import { Button } from "@/components/ui/button";
import { DialogBody, DialogHeader } from "@/components/ui/dialog";
import { NativeSelect } from "@/components/ui/native-select";
import { NonModalFormDialog } from "@/components/ui/non-modal-form-dialog";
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
] as const satisfies ReadonlyArray<readonly [SystemPromptHarness, string]>;

const layerLabels: Record<SystemPromptLayer, string> = {
	taskGuidance: "Kanban 内置指导",
	sidebarGuidance: "Sidebar 指导模板",
	extraAppend: "额外追加",
	nativeBase: "Harness 原生基础提示词",
};

const statuses: Record<SystemPromptEditorData["nativeBaseEvidence"]["status"], string> = {
	unrecorded: "未记录",
	handed_to_harness: "已交给 Harness",
	native_record: "原生记录",
	awaiting_user_prompt: "等待首条用户请求",
};

function PromptText({ label, text }: { label: string; text: string | null }) {
	if (text === null) return null;
	return (
		<details className="rounded border border-border bg-surface-0">
			<summary className="cursor-pointer px-3 py-2 text-sm text-text-primary">{label}</summary>
			<pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words px-3 pb-3 text-xs">{text}</pre>
		</details>
	);
}

function PromptEvidence({
	label,
	evidence,
}: {
	label: string;
	evidence: SystemPromptEditorData["nativeBaseEvidence"] | undefined;
}) {
	const statusText = statuses[evidence?.status ?? "unrecorded"];
	const source = evidence?.source ? ` · ${evidence.source}` : "";
	if (evidence?.text == null)
		return (
			<p className="text-xs text-text-secondary">
				{label} · {statusText}
				{source}
			</p>
		);
	return <PromptText label={`${label} · ${statusText}${source}`} text={evidence.text} />;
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
	const defaultText = layer === "taskGuidance" || layer === "sidebarGuidance" ? data.templates[layer] : "";
	const [draft, setDraft] = useState(data.settings[layer]);
	const [baseline, setBaseline] = useState(data.settings[layer]);
	const [preview, setPreview] = useState<{
		revision: number;
		nextLaunch: SystemPromptEditorData["nextLaunch"];
	} | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<"saved" | "saved_preview_unavailable" | null>(null);
	const [working, setWorking] = useState(false);
	const supportsEditing = layer !== "nativeBase" || harness !== "cursor";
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
			let savedValue = baseline;
			if (action === "save") {
				const settings = await saveAgentSystemPromptLayer(workspaceId, {
					harness,
					layer,
					expectedValue: baseline,
					value: draft,
				});
				saved = true;
				savedValue = settings[layer];
				setBaseline(savedValue);
				onSaveRevision(settings.revision);
			}
			const refreshed = await readAgentSystemPromptEditor(workspaceId, {
				harness,
				task,
				draft: layer === "sidebarGuidance" ? { layer, value: savedValue } : undefined,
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
				<label htmlFor={editorId} className="text-sm font-medium text-text-primary">
					{layerLabels[layer]}
				</label>
				{!supportsEditing && (
					<p className="text-sm text-text-secondary">Cursor CLI 未提供基础系统提示词替换入口。</p>
				)}
				{supportsEditing && (
					<>
						<textarea
							id={editorId}
							className="block min-h-40 w-full resize-y rounded border border-border bg-surface-0 p-2 font-mono text-sm text-text-primary"
							value={draft ?? defaultText}
							onChange={(event) => update(event.currentTarget.value)}
							disabled={working}
							maxLength={120_000}
							spellCheck={false}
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
				<section aria-label="下次新会话预览" className="space-y-2 border-t border-border pt-3">
					<h3 className="text-sm font-semibold">下次新会话预览</h3>
					{displayedPreview.configurationError && (
						<p role="alert" className="text-sm text-status-red">
							{displayedPreview.configurationError}
						</p>
					)}
					<PromptText
						label={layer === "sidebarGuidance" ? "Sidebar 指导" : "Kanban 内置指导"}
						text={displayedPreview.kanbanGuidance}
					/>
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

	const layers: SystemPromptLayer[] = task
		? ["taskGuidance", "extraAppend", "nativeBase"]
		: ["taskGuidance", "sidebarGuidance", "extraAppend", "nativeBase"];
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
			<p className="text-xs text-text-secondary">
				保存后仅应用于此实例上该 Harness 的新独立会话。显式原生配置优先。
			</p>
			{task && (
				<section aria-label="本次启动记录" className="space-y-2">
					<h3 className="text-sm font-semibold">本次启动记录</h3>
					<PromptEvidence label="基础提示词" evidence={data.nativeBaseEvidence} />
					<PromptEvidence label="追加渠道" evidence={data.recordedLaunch?.append} />
					{data.recordedLaunch?.nativeAppend && (
						<PromptEvidence label="原生追加" evidence={data.recordedLaunch.nativeAppend} />
					)}
					<PromptText label="启动时的 Kanban 指导" text={data.recordedLaunch?.kanbanGuidance ?? null} />
					{data.recordedLaunch?.generatedGuidance.map(({ title, text }) => (
						<PromptText key={title} label={title} text={text} />
					))}
				</section>
			)}
			<div className="flex flex-wrap gap-1" role="group" aria-label="提示词配置项">
				{layers.map((value) => (
					<Button
						key={value}
						size="sm"
						variant={layer === value ? "primary" : "ghost"}
						aria-pressed={layer === value}
						onClick={() => setLayer(value)}
					>
						{layerLabels[value]}
					</Button>
				))}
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
		</div>
	);
}

interface SystemPromptDialogProps {
	open: boolean;
	openingRequestSequence: number;
	onOpenChange: (open: boolean) => void;
	workspaceId: string | null;
	initialHarness: SystemPromptHarness;
	task?: SystemPromptTaskTarget;
}

function SystemPromptDialogForm({ open, onOpenChange, workspaceId, initialHarness, task }: SystemPromptDialogProps) {
	const floatingFormSession = useNonModalFloatingFormWindowSession();
	const requestedHarness = (floatingFormSession?.revealDetail as SystemPromptHarness | undefined) ?? initialHarness;
	const [harness, setHarness] = useState(requestedHarness);
	useEffect(() => setHarness(requestedHarness), [requestedHarness]);
	return (
		<NonModalFormDialog open={open} onOpenChange={onOpenChange} contentClassName="!max-w-[740px]">
			<DialogHeader title="系统提示词" icon={<FileSliders size={16} />} />
			<DialogBody>
				<div
					className="space-y-4"
					data-verification-anchor={task ? `task-system-prompt:${task.taskId}` : undefined}
				>
					{task ? (
						<h2 className="text-sm font-semibold">{harnesses.find(([id]) => id === harness)?.[1]}</h2>
					) : (
						<NativeSelect
							aria-label="Harness"
							value={harness}
							onChange={(event) => {
								const selected = harnesses.find(([id]) => id === event.currentTarget.value);
								if (selected) setHarness(selected[0]);
							}}
						>
							{harnesses.map(([id, label]) => (
								<option key={id} value={id}>
									{label}
								</option>
							))}
						</NativeSelect>
					)}
					<SystemPromptHarnessEditor key={harness} workspaceId={workspaceId} harness={harness} task={task} />
				</div>
			</DialogBody>
		</NonModalFormDialog>
	);
}
const SystemPromptDialog = hostNonModalFloatingForm(SystemPromptDialogForm, {
	formKind: "AgentSystemPromptDialog",
	isOpen: (props) => props.open,
	openingRequestIdentity: (props) => props.openingRequestSequence,
	revealDetail: (props) => props.initialHarness,
	instanceIdentity: (props) =>
		JSON.stringify([
			props.workspaceId,
			props.task?.taskId,
			props.task?.createdAt,
			props.task?.conversationSessionId,
			props.task ? props.initialHarness : null,
		]),
	ownership: (props) =>
		props.task
			? {
					workspaceId: props.workspaceId,
					taskId: props.task.taskId,
					taskIncarnationCreatedAtEpochMs: props.task.createdAt,
				}
			: { workspaceId: props.workspaceId },
	withClose: (props, close) => ({
		...props,
		open: true,
		onOpenChange: (open) => {
			if (!open) close();
		},
	}),
	onClosed: (props) => props.onOpenChange(false),
});

export function AgentSystemPromptButton({
	workspaceId,
	agentId,
	task,
	compact = false,
}: {
	workspaceId: string | null;
	agentId: RuntimeAgentId | null;
	task?: SystemPromptTaskTarget;
	compact?: boolean;
}) {
	const [open, setOpen] = useState(false);
	const [openingRequestSequence, setOpeningRequestSequence] = useState(0);
	const harness = harnesses.find(([id]) => id === agentId)?.[0];
	if (task && !harness) return null;
	return (
		<>
			<Button
				size="sm"
				variant="ghost"
				aria-label="系统提示词"
				title="系统提示词"
				icon={<FileSliders size={14} />}
				onClick={() => {
					setOpeningRequestSequence((current) => current + 1);
					setOpen(true);
				}}
			>
				{compact ? null : "系统提示词"}
			</Button>
			{open && (
				<SystemPromptDialog
					open={open}
					openingRequestSequence={openingRequestSequence}
					onOpenChange={setOpen}
					workspaceId={workspaceId}
					initialHarness={harness ?? "claude"}
					task={task}
				/>
			)}
		</>
	);
}
