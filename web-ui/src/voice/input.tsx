import * as Popover from "@radix-ui/react-popover";
import { looksLikePeerKanbanInstanceQualifiedWorkspaceId } from "@runtime-peer-kanban-instance-qualified-workspace-id";
import { TRPCClientError } from "@trpc/client";
import { History, Mic, Square, X } from "lucide-react";
import { type Ref, type RefObject, useEffect, useImperativeHandle, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Button } from "@/components/ui/button";
import { usePageActive, usePagePortal } from "@/hooks/use-page-activity";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import { isMacPlatform } from "@/utils/platform";
import { deviceName, voiceDevice } from "./device";
import { useVoiceEngine, VoiceEngine } from "./engine";
import { Replay, VoiceHistory } from "./history";
import { maximumSeconds, startRecording } from "./record";
import { type Clip, deleteClip, encodeAudio, lifetime, pendingClip, saveClip } from "./retry";
import { cancelSpeech } from "./speech";

const errors = {
	configuration: "请在 AI 与播报设置中配置 OpenAI 密钥",
	denied: "OpenAI 拒绝了访问，请检查密钥和模型权限",
	limited: "OpenAI 暂时无法受理，请稍后重试",
	network: "无法连接识别服务，请检查网络",
	empty: "没有听清，请靠近麦克风",
	format: "录音格式或长度不合要求",
	provider: "识别服务暂时不可用",
};
type Props = {
	floating?: boolean;
	toggleRef?: Ref<() => void>;
	buttonClassName?: string;
	onBusyChange?: (busy: boolean) => void;
	workspaceId: string | null;
	taskId?: string | null;
	purpose: "task_message" | "cockpit_comment" | "chief_conversation";
	target: string;
	textarea: RefObject<HTMLTextAreaElement | null>;
	value: string;
	originalLength?: number;
	onChange: (value: string, original?: string, typed?: boolean) => void;
	disabled?: boolean;
};
type Correction = {
	start: number;
	original: string;
	choices: string[];
	exact: boolean;
	labels: Record<string, string>;
};
type Suggestion = Correction & { selected: string };
type Transcript = {
	historyId?: string | null;
	text: string;
	incomplete: boolean;
	accounted: boolean;
	corrections: Correction[];
};
const inFlight = new Set<string>();
const ready = new Map<string, Transcript>();

export function VoiceInput(props: Props) {
	const remote = props.workspaceId && looksLikePeerKanbanInstanceQualifiedWorkspaceId(props.workspaceId);
	return <Recorder key={props.target} {...props} workspaceId={remote ? null : props.workspaceId} />;
}

function Recorder({
	floating,
	toggleRef,
	buttonClassName,
	onBusyChange,
	workspaceId,
	taskId,
	target,
	purpose,
	textarea,
	onChange,
	disabled,
	value,
	originalLength,
}: Props) {
	const selectedEngine = useVoiceEngine();
	const provider = purpose === "task_message" ? selectedEngine : "openai";
	const pageActive = usePageActive();
	const portal = usePagePortal();
	const microphone = useRef<HTMLButtonElement>(null);
	const [panel, setPanel] = useState<"history" | "feedback" | null>(null);
	const [version, refreshHistory] = useState(0);
	const [archivalWarning, setArchivalWarning] = useState("");
	const [phase, setPhase] = useState<"idle" | "opening" | "live" | "processing">("idle");
	const [remaining, setRemaining] = useState(maximumSeconds);
	const [error, setError] = useState("");
	const [clip, setClip] = useState<Clip>();
	const [changes, setChanges] = useState<Suggestion[]>([]);
	const [download, setDownload] = useState<Blob>();
	const [link, setLink] = useState("");
	const keep = useRef(false);
	const stop = useRef<(discard?: boolean) => void>(undefined);
	useEffect(() => {
		if (!pageActive) stop.current?.();
	}, [pageActive]);
	const mounted = useRef(false);
	const write = useRef(onChange);
	write.current = onChange;
	const current = useRef("");
	const active = useRef(false);

	useEffect(() => {
		mounted.current = true;
		let disposed = false;
		void pendingClip(target)
			.then((previous) => {
				if (previous && !disposed && !active.current) {
					setClip(previous);
					setError("上次录音尚未完成识别");
				}
			})
			.catch(() => {});
		return () => {
			disposed = true;
			mounted.current = false;
			stop.current?.();
		};
	}, [target]);
	useEffect(() => {
		if (!download) {
			setLink("");
			return;
		}
		const url = URL.createObjectURL(download);
		setLink(url);
		return () => URL.revokeObjectURL(url);
	}, [download]);
	useEffect(() => {
		if (!clip) return;
		const timer = window.setTimeout(
			() => {
				void deleteClip(clip.id).catch(() => {});
				setPreview(undefined);
				setClip(undefined);
				setError("录音已过期");
			},
			Math.max(0, clip.expires - Date.now()),
		);
		return () => window.clearTimeout(timer);
	}, [clip]);
	useEffect(() => {
		if (phase !== "live") return;
		const started = Date.now();
		const timer = window.setInterval(
			() => setRemaining(Math.max(0, maximumSeconds - Math.floor((Date.now() - started) / 1000))),
			1000,
		);
		return () => window.clearInterval(timer);
	}, [phase]);

	const lengths = useRef(originalLength);
	lengths.current = originalLength;
	const [preview, setPreview] = useState<Transcript>();
	const [temporary, setTemporary] = useState(false);
	const memoryOnly = useRef(false);
	async function remove(record: Clip) {
		ready.delete(record.id);
		try {
			if (!record.fromHistory) await deleteClip(record.id);
		} catch {
			if (!memoryOnly.current) {
				setError("未能删除本机录音，请重试删除");
				return;
			}
		}
		setPreview(undefined);
		setClip(undefined);
		setTemporary(false);
		const other = await pendingClip(target).catch(() => undefined);
		if (other && mounted.current) {
			setClip(other);
			setError("还有待处理的录音");
		}
	}
	async function insert(record: Clip, result: Transcript) {
		const field = textarea.current;
		const originalLimit = purpose === "task_message" ? 500000 : 48000;
		const previous = lengths.current ?? 0;
		setPreview(result);
		if (!field || field.disabled || field.readOnly) {
			setError("输入框暂不可用，可稍后插入，无需重新识别");
			return;
		}
		if (previous + result.text.length + Number(previous > 0) > originalLimit) {
			setError("累积的识别原文过长，请先处理已有草稿");
			return;
		}
		const at = field.selectionStart;
		let delta = 0;
		let text = result.text;
		const suggestions = result.corrections.map((change) => {
			const selected = change.exact ? (change.choices[0] ?? change.original) : change.original;
			const start = change.start + delta;
			text = text.slice(0, start) + selected + text.slice(start + change.original.length);
			delta += selected.length - change.original.length;
			return { ...change, start: at + start, selected };
		});
		const next = field.value.slice(0, at) + text + field.value.slice(at);
		if (next.length > (field.maxLength > 0 ? field.maxLength : 500000)) {
			setError("输入框空间不足，缩短草稿后可直接插入");
			return;
		}
		current.current = next;
		// 在用户能再次选中文字前同步落下光标，下一帧再移动会抢走刚做好的全选。
		flushSync(() => write.current(next, result.text));
		if (field.value !== next) {
			setError("草稿发生变化，请核对后再插入");
			return;
		}
		field.setSelectionRange(at + text.length, at + text.length);
		if (result.historyId) {
			void getRuntimeTrpcClient(null)
				.voice.markInserted.mutate({ target, id: result.historyId })
				.then((marked) => {
					if (!marked) setArchivalWarning("未能更新插入状态");
					refreshHistory((n) => n + 1);
				})
				.catch(() => setArchivalWarning("未能更新插入状态"));
		}
		setChanges(suggestions);
		setPreview(undefined);
		setError(result.accounted ? "" : "已识别，但用量保存失败");
		await remove(record);
	}

	async function recognize(record: Clip) {
		if (inFlight.has(record.id)) {
			setError("上次识别仍在进行，完成后可在这里取回。");
			return;
		}
		const cached = ready.get(record.id);
		if (cached) {
			ready.delete(record.id);
			setPreview(cached);
			setError("上次识别已完成，请核对后插入。");
			return;
		}
		if (record.expires <= Date.now()) {
			setError("录音已过期");
			await remove(record);
			return;
		}
		inFlight.add(record.id);
		active.current = true;
		setPreview(undefined);
		setPhase("processing");
		setError("");
		setClip(record);
		try {
			const saved =
				!record.fromHistory &&
				(await saveClip(record).then(
					() => true,
					() => false,
				));
			if (!mounted.current) return;
			memoryOnly.current = !saved;
			setTemporary(!saved);
			if (!navigator.onLine && provider === "openai") throw new Error();
			const result = await getRuntimeTrpcClient(workspaceId).voice.transcribe.mutate(
				{
					provider,
					...(record.archive ? { historyTarget: target } : {}),
					purpose,
					deviceId: voiceDevice(),
					deviceName: deviceName(),
					taskId: taskId ?? undefined,
					audio: await encodeAudio(record.audio),
				},
				{ context: { sendAsIndependentHttpRequest: true }, signal: AbortSignal.timeout(360_000) },
			);
			if (!mounted.current) {
				if (result.ok && !record.fromHistory) {
					ready.set(record.id, result);
					window.setTimeout(
						() => ready.delete(record.id),
						Math.min(300000, Math.max(0, record.expires - Date.now())),
					);
				}
				return;
			}
			if (!result.ok) {
				const message =
					provider === "openvoice" && result.reason === "configuration"
						? "未连接本机 OpenVoice，请检查模型服务"
						: errors[result.reason];
				setError(`${message}。也可用系统听写。`);
				return;
			}
			if (record.archive) {
				refreshHistory((n) => n + 1);
				if (!result.historyId) {
					setArchivalWarning("历史保存失败，请在离开前下载录音");
					setDownload(record.audio);
				} else setArchivalWarning("");
			}
			if (record.fromHistory && !result.incomplete) {
				setPreview(result);
				setError("已重新识别，请核对后插入。");
				return;
			}
			if (result.incomplete) {
				setPreview(result);
				setError("这一段可能没识别全。请核对后插入，或重试识别。");
				return;
			}
			await insert(record, result);
		} catch (reason) {
			const data = reason instanceof Error && "data" in reason ? reason.data : null;
			const response = reason instanceof TRPCClientError ? reason.meta?.response : null;
			const httpStatus = response instanceof Response ? response.status : undefined;
			const code = data && typeof data === "object" && "code" in data ? data.code : "";
			const explanation = !navigator.onLine
				? "网络已断开，联网后可重试"
				: code === "BAD_REQUEST"
					? "看板未接受录音，请检查任务或录音格式"
					: code === "FORBIDDEN" || code === "UNAUTHORIZED" || httpStatus === 401 || httpStatus === 403
						? "需要重新登录看板才能识别"
						: "未能连接看板，请检查网络";
			setError(`${explanation}。也可用系统听写。`);
		} finally {
			inFlight.delete(record.id);
			active.current = false;
			setPhase("idle");
		}
	}

	function begin() {
		if (active.current) return;
		active.current = true;
		setPhase("opening");
		setError("");
		setRemaining(maximumSeconds);
		keep.current = false;
		try {
			cancelSpeech();
			let discarded = false;
			const stopRecording = startRecording(
				() => setPhase("live"),
				(audio, reason) => {
					stop.current = undefined;
					if (discarded || !audio) {
						active.current = false;
						setPhase("idle");
						setError(discarded || reason === "" ? "" : `${reason ?? "没有录到声音"}。也可用系统听写。`);
						return;
					}
					if (keep.current) setDownload(audio);
					void recognize({
						id: crypto.randomUUID(),
						target,
						expires: Date.now() + lifetime,
						audio,
						provider,
						archive: floating,
					});
				},
			);
			stop.current = (discard = false) => {
				discarded ||= discard;
				stopRecording();
			};
		} catch (reason) {
			active.current = false;
			setPhase("idle");
			setError(reason instanceof Error ? reason.message : "无法开始录音");
		}
	}

	function choose(s: Suggestion, value: string) {
		const field = textarea.current;
		if (!field || field.value !== current.current) {
			setChanges([]);
			setError("草稿已修改，请在输入框中手动核对编号");
			return;
		}
		const next = field.value.slice(0, s.start) + value + field.value.slice(s.start + s.selected.length);
		if (next.length > (field.maxLength > 0 ? field.maxLength : 500000)) {
			setError("输入框空间不足");
			return;
		}
		current.current = next;
		write.current(next, undefined, true);
		setChanges(
			changes.map((c) =>
				c === s
					? { ...s, selected: value }
					: c.start > s.start
						? { ...c, start: c.start + value.length - s.selected.length }
						: c,
			),
		);
	}

	const recording = phase === "live" || phase === "opening";
	const history = panel === "history";
	const lockPanel = (recording && !history) || (phase === "processing" && !!clip?.fromHistory);
	const open =
		history ||
		(panel === "feedback" &&
			Boolean(
				phase !== "idle" ||
					clip ||
					error ||
					archivalWarning ||
					download ||
					(changes.length && value === current.current),
			));
	if (panel === "feedback" && !open) setPanel(null);
	useEffect(() => {
		onBusyChange?.(open || phase !== "idle");
		return () => onBusyChange?.(false);
	}, [phase, open, onBusyChange]);
	function toggleRecording() {
		if (recording) {
			stop.current?.(phase === "opening");
			return;
		}
		if (!pageActive || disabled) return;
		if (phase === "processing") {
			if (floating && !open) setPanel("feedback");
			return;
		}
		if (clip) {
			if (floating) setPanel("history");
			return;
		}
		if (floating) {
			if (document.activeElement?.closest("[data-terminal-voice-panel]"))
				microphone.current?.focus({ preventScroll: true });
			setPanel("feedback");
		}
		begin();
	}
	useImperativeHandle(toggleRef, () => toggleRecording);

	const action =
		phase === "opening"
			? "取消录音"
			: recording
				? "停止录音"
				: clip && phase === "idle"
					? "处理待识别录音"
					: "开始录音";
	const shortcut = toggleRef && !disabled ? (isMacPlatform ? "⌃⌥M" : "Ctrl+Alt+M") : null;
	const engine = provider === "openvoice" ? "在看板主机识别" : "录音、筛选后的任务关键词和确认过的术语会发送至 OpenAI";
	const controls = (
		<div className="flex min-w-0 flex-wrap items-center gap-1 text-xs text-text-secondary">
			{floating && recording && (
				<Button size="sm" onClick={() => stop.current?.(true)} title="丢弃本段，不上传、不转写">
					取消录音
				</Button>
			)}
			{!floating && purpose === "task_message" && <VoiceEngine compact disabled={phase !== "idle"} />}
			{!floating && !clip && (
				<Button
					size="sm"
					variant={recording ? "primary" : "ghost"}
					className="min-h-10 min-w-10"
					aria-label={recording ? "停止录音" : "开始录音"}
					title={
						recording
							? "停止录音"
							: provider === "openvoice"
								? "在看板主机识别"
								: "说话转文字，录完送至 OpenAI，核对后再发送"
					}
					disabled={!recording && (disabled || phase !== "idle")}
					icon={recording ? <Square size={15} /> : <Mic size={16} />}
					onClick={toggleRecording}
				>
					{phase === "live"
						? remaining <= 60
							? `剩 ${remaining} 秒`
							: "结束"
						: phase === "opening"
							? "取消"
							: null}
				</Button>
			)}
			{phase === "live" && (
				<label>
					<input
						type="checkbox"
						onChange={(e) => {
							keep.current = e.target.checked;
						}}
					/>{" "}
					保留本次 WAV 供下载
				</label>
			)}
			{phase === "processing" && <span role="status">识别中，可继续输入…</span>}
			{error && (
				<span role="status" className="text-status-orange">
					{error}
				</span>
			)}
			{floating && clip && <Replay audio={clip.audio} />}
			{clip && phase === "idle" && (
				<>
					{preview && (
						<>
							<p className="max-h-32 w-full overflow-y-auto whitespace-pre-wrap">{preview.text}</p>
							<Button size="sm" disabled={disabled} onClick={() => void insert(clip, preview)}>
								插入这段文字
							</Button>
						</>
					)}
					<span>
						{clip.fromHistory
							? "重新识别仅供核对，原录音仍保存在历史中"
							: temporary
								? "存储不可用，仅当前页面可重试"
								: "浏览器暂存，最长 24 小时"}
					</span>
					<Button size="sm" disabled={disabled} onClick={() => void recognize(clip)}>
						重试识别
						{clip.provider && clip.provider !== provider
							? provider === "openai"
								? "（发送至 OpenAI）"
								: "（本机）"
							: ""}
					</Button>
					<Button
						size="sm"
						onClick={() => {
							setError("");
							void remove(clip);
						}}
					>
						{clip.fromHistory ? "结束核对" : preview?.historyId ? "清除暂存" : "删除录音"}
					</Button>
					<Button size="sm" onClick={() => setDownload(clip.audio)}>
						保留 WAV
					</Button>
				</>
			)}
			{link && (
				<>
					<a className="underline" download="voice.wav" href={link}>
						下载录音
					</a>
					<Button size="xs" onClick={() => setDownload(undefined)}>
						移除下载
					</Button>
				</>
			)}
			{value && changes.length > 0 && value === current.current && (
				<div className="max-h-28 w-full overflow-y-auto" role="group" aria-label="核对编号">
					{changes.map((s) => (
						<div className="flex flex-wrap items-center gap-1" key={s.start}>
							<span>
								{s.exact && s.choices[0] !== s.original ? "已校正" : "请核对"} {s.original} →
							</span>
							{[...new Set([...s.choices, s.original])].map((c) => (
								<Button
									size="sm"
									key={c}
									aria-pressed={s.selected === c}
									variant={s.selected === c ? "primary" : "ghost"}
									onClick={() => choose(s, c)}
								>
									{s.choices.includes(c) ? [c, s.labels[c]].filter(Boolean).join(" · ") : "原文"}
								</Button>
							))}
						</div>
					))}
				</div>
			)}
		</div>
	);
	if (!floating)
		return (
			<>
				{controls}
				{archivalWarning && <p role="status">{archivalWarning}</p>}
			</>
		);
	return (
		<Popover.Root
			open={pageActive && open}
			onOpenChange={(next) => {
				if (lockPanel) return;
				if (!next && recording) {
					microphone.current?.focus({ preventScroll: true });
					setPanel("feedback");
					return;
				}
				if (!next && clip?.fromHistory && phase === "idle") {
					setError("");
					void remove(clip);
				}
				setPanel(next ? "history" : null);
			}}
		>
			<Popover.Anchor className="pointer-events-none absolute right-0 top-0" />
			<Button
				size="sm"
				variant={recording ? "primary" : "ghost"}
				ref={microphone}
				aria-label={action}
				aria-keyshortcuts={shortcut ? "Control+Alt+M" : undefined}
				title={`${action}${shortcut ? `（${shortcut}）` : ""} · ${engine}，成功后保存在录音历史`}
				disabled={!recording && (disabled || phase === "processing")}
				icon={recording ? <Square size={15} /> : <Mic size={16} />}
				className={buttonClassName}
				onClick={toggleRecording}
			/>
			<Popover.Trigger asChild>
				<Button
					size="sm"
					variant="ghost"
					aria-label="录音历史"
					title={clip ? "有待处理的录音" : "录音历史与识别引擎"}
					className={buttonClassName}
					onClick={(event) => {
						if (open && !history) {
							event.preventDefault();
							setPanel("history");
						}
					}}
					icon={
						<span className="relative flex h-5 w-5 items-start" aria-hidden>
							<Mic size={15} />
							<History
								size={12}
								strokeWidth={2.5}
								className="absolute bottom-0 right-0 rounded-full bg-surface-2"
							/>
							{clip && phase === "idle" && (
								<span className="absolute right-0 top-0 size-1.5 rounded-full bg-status-orange" />
							)}
						</span>
					}
				/>
			</Popover.Trigger>
			<Popover.Portal container={portal}>
				<Popover.Content
					data-terminal-voice-panel=""
					aria-label={history ? "录音历史" : "语音输入"}
					onOpenAutoFocus={(event) => {
						if (!history) event.preventDefault();
					}}
					onCloseAutoFocus={(event) => {
						if (document.activeElement !== document.body) event.preventDefault();
					}}
					side="top"
					align="end"
					sideOffset={6}
					collisionPadding={8}
					onEscapeKeyDown={(e) => {
						e.stopPropagation();
						if (lockPanel) e.preventDefault();
					}}
					onInteractOutside={(e) => {
						if (
							recording ||
							lockPanel ||
							(e.target instanceof Node && microphone.current?.contains(e.target)) ||
							e.target === textarea.current ||
							(clip?.fromHistory &&
								e.target instanceof Element &&
								e.target.closest('[data-testid="task-message-composer"]'))
						)
							e.preventDefault();
					}}
					data-mobile-focus-view-idle-collapse-suspension=""
					className="z-50 max-h-[var(--radix-popover-content-available-height)] w-96 max-w-[calc(100vw-1rem)] space-y-2 overflow-y-auto rounded-lg border border-border-bright bg-surface-1 p-3 text-xs text-text-primary shadow-lg"
				>
					<div className="flex items-center justify-between">
						<strong>{history ? "录音历史" : "语音输入"}</strong>
						{recording && (
							<span role="timer">
								{phase === "opening"
									? "正在打开麦克风…"
									: `录音中 · 剩 ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}`}
							</span>
						)}
						<Popover.Close asChild>
							<Button
								size="sm"
								variant="ghost"
								disabled={lockPanel}
								aria-label="关闭语音面板"
								icon={<X size={14} />}
							/>
						</Popover.Close>
					</div>
					{history || (clip && phase === "idle") ? (
						<VoiceEngine disabled={phase !== "idle"} />
					) : (
						<p className="text-text-secondary">
							{engine}。录音和转写成功后保存在看板主机，直至手动删除。请核对后再发送。
						</p>
					)}
					{history && (
						<p className="text-text-secondary">
							本会话的成功录音和转写保存在看板主机，直至手动删除。请核对后再发送。
						</p>
					)}
					{controls}
					{archivalWarning && (
						<p role="status" className="text-status-orange">
							{archivalWarning}
						</p>
					)}
					{history && (
						<VoiceHistory
							target={target}
							version={version}
							disabled={!!clip || phase !== "idle" || !!disabled}
							onRetry={(audio) =>
								void recognize({
									id: crypto.randomUUID(),
									target,
									audio,
									expires: Date.now() + lifetime,
									provider,
									archive: true,
									fromHistory: true,
								})
							}
						/>
					)}
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}
