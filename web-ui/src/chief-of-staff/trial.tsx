import { AlertCircle, Check, CircleStop, Pause, Play, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { cockpitClient } from "@/components/cockpit/entry";
import { Button } from "@/components/ui/button";
import { usePageActive } from "@/hooks/use-page-activity";
import type { TaskMessageDraftTarget } from "@/hooks/use-task-message-draft";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";

const api = () => getRuntimeTrpcClient(null).chiefTrial;
type Api = ReturnType<typeof api>;
type View = NonNullable<Awaited<ReturnType<Api["status"]["mutate"]>>>;
type Action = Parameters<Api["act"]["mutate"]>[0]["action"];
type Target = Pick<TaskMessageDraftTarget, "taskId" | "workspaceId" | "taskCreatedAtEpochMs">;

const changed = "chief-trial-changed";
export function useTrial(target?: Target) {
	const pageActive = usePageActive();
	const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
	const [view, setView] = useState<View | null>(null);
	const [pending, setPending] = useState<Action | null>(null);
	const [left, setLeft] = useState<string[]>([]);
	const [error, setError] = useState("");
	const serial = useRef(0);
	const failures = useRef(0);
	const watching = useRef(false);
	const { taskId, workspaceId, taskCreatedAtEpochMs } = target ?? {};
	const refresh = useCallback(async () => {
		if (workspaceId?.includes("~")) return false;
		const id = ++serial.current;
		try {
			const read = () =>
				api().status.mutate(
					{
						target:
							taskId && workspaceId && taskCreatedAtEpochMs !== undefined
								? { taskId, workspaceId, taskCreatedAtEpochMs }
								: undefined,
					},
					{ signal: AbortSignal.timeout(12000) },
				);
			await cockpitClient();
			const next = await read().catch(async (cause) => {
				const code = cause?.data?.code;
				if (!["FORBIDDEN", "UNAUTHORIZED", "PRECONDITION_FAILED"].includes(code)) throw cause;
				await cockpitClient(true);
				return read();
			});
			if (id !== serial.current) return false;
			setStatus("ready");
			failures.current = 0;
			watching.current = next !== null;
			if (taskId && next?.mode === "ended") {
				setLeft(next.deliveries);
				setView(null);
			} else {
				if (taskId) setLeft([]);
				setView(next);
			}
			return next !== null;
		} catch {
			// 失联保留当前画面。只恢复读取，不自动重试写请求。
			if (id !== serial.current) return false;
			setStatus("error");
			failures.current++;
			return watching.current || failures.current <= 3;
		}
	}, [taskId, workspaceId, taskCreatedAtEpochMs]);
	useEffect(() => {
		if (!pageActive) return;
		let disposed = false;
		let timer: number | undefined;
		const again = () => {
			window.clearTimeout(timer);
			if (document.hidden) return;
			void refresh().then((watch) => {
				if (!disposed && watch) {
					window.clearTimeout(timer);
					timer = window.setTimeout(again, Math.min(30000, 3500 * 2 ** failures.current));
				}
			});
		};
		again();
		window.addEventListener(changed, again);
		window.addEventListener("focus", again);
		window.addEventListener("online", again);
		document.addEventListener("visibilitychange", again);
		return () => {
			disposed = true;
			serial.current++;
			window.clearTimeout(timer);
			window.removeEventListener(changed, again);
			window.removeEventListener("focus", again);
			window.removeEventListener("online", again);
			document.removeEventListener("visibilitychange", again);
		};
	}, [pageActive, refresh]);
	const act = async (action: Action) => {
		if (!view) return;
		setPending(action);
		setError("");
		try {
			const attempt = ++serial.current;
			const result = await api().act.mutate(
				{
					action,
					revision: ["end", "freeze", "stop"].includes(action) ? view.stopRevision : view.revision,
					ticket: action === "sign" ? view.ticket : undefined,
				},
				{ context: { sendAsIndependentHttpRequest: true }, signal: AbortSignal.timeout(90000) },
			);
			if (!target && attempt === serial.current) setView(result);
			else if (result?.mode === "ended") {
				setView(null);
				setLeft(result.deliveries);
			}
		} catch {
			setError("操作结果还未确认，请核对当前状态。");
		} finally {
			setPending((p) => (p === action ? null : p));
			window.dispatchEvent(new Event(changed));
		}
	};
	return { view, pending, error, act, refresh, left, status };
}

export const trialManaged = "这张卡由全局 Agent 管理";
const trialBlocked = `${trialManaged}。要直接给执行卡发消息，请先结束试用。`;
export function isTrialNotice(text?: string | null) {
	return !!text && text.includes(trialManaged);
}
/** 保留草稿和终端。仅阻止任务页直接派送，用户可在原位拿回这张卡。 */
export function useTrialMessageGuard(target: TaskMessageDraftTarget, notice?: string) {
	const { view, pending, error, act, refresh, left } = useTrial(target);
	useEffect(() => {
		if (isTrialNotice(notice)) void refresh();
	}, [notice, refresh]);
	if (!view)
		return {
			blocked: false,
			notice: left.length ? (
				<aside role="status" className="max-h-32 overflow-auto text-xs text-status-orange">
					试用已结束。{left.join("。")}
				</aside>
			) : null,
		};
	return {
		blocked: true,
		notice: (
			<div
				role="status"
				className="flex flex-wrap items-center gap-2 rounded-md border border-status-orange/30 bg-surface-2 px-3 py-2 text-xs text-text-primary"
			>
				<span className="min-w-0 flex-1">{trialBlocked}</span>
				<Button size="sm" variant="default" disabled={pending === "end"} onClick={() => void act("end")}>
					结束试用
				</Button>
				{error && <span role="alert">{error}</span>}
			</div>
		),
	};
}

export function TrialTaskNotice({ target }: { target: TaskMessageDraftTarget }) {
	return useTrialMessageGuard(target).notice;
}

export function TrialBar({ expanded }: { expanded?: boolean } = {}) {
	return <TrialControls trial={useTrial()} expanded={expanded} />;
}

export function TrialControls({ trial, expanded }: { trial: ReturnType<typeof useTrial>; expanded?: boolean }) {
	const { view, pending, error, act } = trial;
	if (!view) return expanded ? <p className="px-4 py-2 text-sm text-text-secondary">暂未接入全局 Agent 试用</p> : null;
	const { mode } = view;
	const paused = mode === "paused";
	const active = mode === "active";
	const managed = paused || active || mode === "ending";
	const operating = !!pending || view.busy;
	const stopped = mode === "off" || mode === "ended";
	if (
		expanded === false &&
		!managed &&
		!operating &&
		!error &&
		!view.reason &&
		!view.ticket &&
		!view.retryFreeze &&
		!view.deliveries.length
	)
		return null;
	return (
		<section
			aria-label="全局 Agent 试用"
			data-testid="chief-trial"
			className="max-h-[45dvh] shrink-0 overflow-y-auto border-b border-border bg-surface-1 px-3 py-2 text-sm text-text-primary"
		>
			<div className="flex flex-wrap items-center gap-2">
				{paused ? (
					<AlertCircle className="size-4 text-status-orange" />
				) : active ? (
					<Check className="size-4 text-status-green" />
				) : null}
				<div className="min-w-44 flex-1">
					<div role="status" className="font-medium">
						{paused
							? "试用已暂停，需要你重新确认"
							: active
								? "全局 Agent 正在跟进"
								: mode === "ending"
									? "正在归还这张卡"
									: mode === "ended"
										? "试用已结束"
										: mode === "readOnly"
											? "仅查看，不会发消息或派活"
											: mode === "chat"
												? view.questionsOnly
													? "现在只能问答，还不能派活"
													: "可以聊天，尚未允许派活"
												: "全局 Agent 试用尚未启动"}
					</div>
					{managed || view.basis ? (
						<div className="break-words text-xs text-text-secondary">
							《{view.title}》 · {new Date(view.createdAt).toLocaleString()} 创建
						</div>
					) : null}
				</div>
				{managed && (
					<Button
						size="sm"
						variant="default"
						className="text-status-orange"
						onClick={() => void act("end")}
						disabled={pending === "end"}
					>
						结束试用
					</Button>
				)}
				{(view.retryFreeze || active || view.busy || pending === "sign") && (
					<Button size="sm" variant="danger" onClick={() => void act("freeze")} disabled={pending === "freeze"}>
						<Pause className="size-3.5" />
						{view.retryFreeze ? "重试停写" : "紧急停写"}
					</Button>
				)}
				{mode === "off" && (
					<Button size="sm" variant="default" disabled={operating} onClick={() => void act("readOnly")}>
						仅查看
					</Button>
				)}
				{(mode === "off" || mode === "readOnly" || mode === "ended") && !view.retryFreeze && (
					<Button size="sm" disabled={operating} onClick={() => void act("start")}>
						<Play className="size-3.5" />
						启动全局 Agent
					</Button>
				)}
				{!stopped && mode !== "ending" && (
					<Button size="sm" variant="ghost" disabled={pending === "stop"} onClick={() => void act("stop")}>
						<CircleStop className="size-3.5" />
						停止全局 Agent
					</Button>
				)}
			</div>
			{view.ticket && (
				<div className="mt-2 space-y-2 rounded-md border border-border p-2">
					<p className="whitespace-pre-wrap break-words">{view.basis}</p>
					<p className="text-xs text-text-secondary">
						{paused
							? "恢复对这张卡的跟进，补读暂停期间的回报。不会重发旧消息。"
							: "只开始这张卡，按你的要求跟进、传达改动，把进展带回来。"}
						随时可以停写或结束试用。已经开始的工作会继续。
					</p>
					<Button size="sm" disabled={operating} onClick={() => void act("sign")}>
						{paused ? (
							<>
								<RotateCcw className="size-3.5" />
								重新确认
							</>
						) : (
							"确认并开始这张卡"
						)}
					</Button>
				</div>
			)}
			{active && (
				<p className="mt-1 text-xs text-text-secondary">
					{view.received ? "执行卡已收到任务" : "尚未确认执行卡收到任务"} · {view.candidate}
					。停写会阻止后续派送，已开始的工作会继续。
				</p>
			)}
			{view.reason && <div className="mt-1 text-xs text-status-orange">{view.reason}</div>}
			{error && (
				<div role="alert" className="mt-1 text-xs text-status-orange">
					{error}
				</div>
			)}
			{view.deliveries.length > 0 && (
				<details className="mt-1 text-xs text-status-orange" open={expanded}>
					<summary>未送出或待核对的消息（{view.deliveries.length}）</summary>
					<ul>
						{view.deliveries.map((message, i) => (
							<li key={i + message} className="break-words py-1">
								{message}
							</li>
						))}
					</ul>
				</details>
			)}
			{view.reports.length > 0 && (
				<details className="mt-1 text-xs">
					<summary>查看最近的进展</summary>
					{view.reports.map((line, i) => (
						<p key={i + line} className="break-words py-1">
							{line}
						</p>
					))}
				</details>
			)}
		</section>
	);
}
