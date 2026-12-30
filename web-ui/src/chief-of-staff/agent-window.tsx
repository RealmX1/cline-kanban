import { DismissableLayer } from "@radix-ui/react-dismissable-layer";
import { FocusScope } from "@radix-ui/react-focus-scope";
import { ArrowLeft, GripHorizontal, Minus, MoveDiagonal, Play } from "lucide-react";
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { useIsMobile } from "@/hooks/use-is-mobile";
import { AgentAvatar, AvatarMenu, useAgentAvatar } from "./avatar";
import { CockpitConversation } from "./cockpit-conversation";
import type { ReferenceProps } from "./conversation-panel";
import type { useTrial } from "./trial";
import { useAgentWindowLayout } from "./use-agent-window-layout";

type Trial = ReturnType<typeof useTrial>;
export type AgentWindowProps = ReferenceProps & {
	wide: boolean;
	area?: HTMLElement | null;
	onClearanceChange?: (height: number) => void;
	host?: { id: string; label: string; browserOrigin?: string; supportsConversation?: boolean };
	hostProblem?: { label: keyof typeof indicators; message: string };
	open: boolean;
	show: () => void;
	close: () => void;
	trigger: RefObject<HTMLButtonElement>;
	trial: Trial;
};

function HostLink({
	host,
	hostProblem,
	needsUpdate,
}: Pick<AgentWindowProps, "host" | "hostProblem"> & { needsUpdate: boolean }) {
	if (!host)
		return (
			<p className="my-auto text-sm text-text-secondary">
				{hostProblem?.message ?? "本机未配置全局 Agent。请在已配置的设备上打开驾驶舱。"}
			</p>
		);
	const label = host.label;
	const origin = host.browserOrigin;
	const link =
		origin?.startsWith("https://") && URL.canParse(origin) && new URL(origin).origin === origin.replace(/\/$/u, "")
			? new URL("/?view=cockpit", origin).href
			: null;
	return (
		<div className="my-auto text-sm [overflow-wrap:anywhere]">
			{needsUpdate && <p>{label} 需要更新。更新后即可在这里对话。</p>}
			{link ? (
				<a className="inline-block py-2 text-status-blue underline" rel="noreferrer" href={link}>
					打开 {label} 驾驶舱 ↗
				</a>
			) : (
				<p>请在 {label} 上打开驾驶舱。</p>
			)}
		</div>
	);
}

type Activity = Parameters<NonNullable<ReferenceProps["onActivity"]>>[0];
const indicators = {
	空闲: "bg-status-green",
	正在回答: "bg-status-orange",
	有新回复: "bg-status-blue ring-2 ring-white",
	未启动: "bg-text-secondary",
	正在启动: "bg-status-orange",
	未连接: "bg-text-secondary",
	需要更新: "bg-status-orange",
	连不上: "bg-status-red",
	权限不足: "bg-status-red",
	请核对: "bg-status-orange",
	已停用: "bg-text-secondary",
	连接中: "bg-surface-3",
	"全局 Agent": "bg-surface-3",
	连接异常: "bg-status-red",
};

export function AgentWindow({
	wide,
	open,
	close,
	show,
	trigger,
	trial,
	area,
	onClearanceChange,
	host,
	hostProblem,
	...props
}: AgentWindowProps) {
	const [design, select] = useAgentAvatar();
	const desktop = !useIsMobile();
	const { launcher, bounds, handle, isClick, reset, fits } = useAgentWindowLayout(desktop, area, onClearanceChange);
	const dismiss = useRef<HTMLButtonElement>(null);
	const modal = open && !wide;
	const [activity, setActivity] = useState<Activity>();
	const [unread, setUnread] = useState(false);
	const last = useRef<Activity>();
	const update = useCallback((next: Activity) => {
		if (next.available) {
			if (last.current && next.latest && last.current.latest !== next.latest) setUnread(true);
			last.current = next;
		} else {
			last.current = undefined;
			setUnread(false);
		}
		setActivity(next);
	}, []);
	useEffect(() => {
		if (open && unread) setUnread(false);
	}, [open, unread]);
	useLayoutEffect(() => {
		if (open && !document.getElementById("cockpit-chat")?.contains(document.activeElement))
			dismiss.current?.focus({ preventScroll: true });
	}, [open, wide, props.restoreInputId]);
	const { view, status } = trial;
	const remote = !props.peer && status === "ready" && !view && !activity?.available;
	const start = view && ["off", "ended", "readOnly"].includes(view.mode) && !view.retryFreeze;
	const needsUpdate = !!host && (!host.supportsConversation || activity?.issue === "需要更新");
	function statusLabel(): keyof typeof indicators {
		// 收起后取消长等待，不能把最后一次回合状态当成实时结果。
		if (!open && (props.peer || remote)) return "全局 Agent";
		if (status === "ready" && !view && needsUpdate) return "需要更新";
		if (props.peer && activity?.issue) return activity.issue;
		if (remote) return hostProblem?.label ?? "未连接";
		if (start) return "未启动";
		if (activity?.busy) return "正在回答";
		if (unread) return "有新回复";
		if (activity?.available) return "空闲";
		if (status === "error") return "连接异常";
		return view ? "未启动" : "连接中";
	}
	const label = statusLabel();
	const description =
		open && host && !view && status === "ready"
			? label === "连不上"
				? `连不上 ${host.label}，请检查网络和对方看板`
				: `${host.label} · ${label}`
			: open && remote && hostProblem
				? hostProblem.message
				: label;
	return (
		<>
			<button
				type="button"
				ref={trigger}
				style={launcher}
				aria-label="全局 Agent 对话"
				title={label === "全局 Agent" ? label : `全局 Agent · ${description}`}
				aria-description={`${description}。拖动或用方向键移动，Home 恢复默认位置，回车打开对话。`}
				aria-controls="cockpit-chat"
				aria-expanded={open}
				className={cn(
					"group fixed z-30 flex touch-none cursor-grab select-none flex-col items-center rounded-full focus-visible:outline-accent active:cursor-grabbing",
					(open || !fits) && "hidden",
				)}
				{...handle("launcher")}
				onClick={(event) => {
					if (isClick(event)) show();
				}}
			>
				<span
					style={{ width: Math.max(0, Math.min(launcher.width, launcher.height - 18)) }}
					className={cn(
						"grid aspect-square shrink-0 place-items-center rounded-full border border-status-blue/40 bg-radial from-status-blue/25 to-surface-0 shadow-lg ring-4 ring-status-blue/5 group-hover:border-status-blue group-hover:ring-status-blue/15 [&>svg]:size-full",
						design === "owl" && "p-[6%]",
						design === "orbit" && "p-[3%]",
					)}
				>
					<AgentAvatar design={design} />
				</span>
				<span
					className={cn(
						"relative -mt-1 flex h-[22px] max-w-full shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-border-bright bg-surface-2 px-2 font-medium leading-none text-text-primary shadow-md",
						desktop ? "text-[13px]" : "text-xs",
					)}
				>
					{label !== "全局 Agent" && <span className={cn("size-2 shrink-0 rounded-full", indicators[label])} />}
					<span className="truncate">{label}</span>
				</span>
			</button>
			<FocusScope
				asChild
				trapped={modal}
				loop={modal}
				onMountAutoFocus={(e) => e.preventDefault()}
				onUnmountAutoFocus={(e) => e.preventDefault()}
			>
				<DismissableLayer
					role={wide ? "complementary" : "dialog"}
					aria-modal={modal || undefined}
					aria-label="全局 Agent 对话"
					id="cockpit-chat"
					onEscapeKeyDown={(e) => {
						if (
							open &&
							!e.isComposing &&
							e.keyCode !== 229 &&
							!e.defaultPrevented &&
							document.activeElement === document.body
						) {
							e.preventDefault();
							close();
						}
					}}
					onKeyDown={(e) => {
						if (e.key === "Escape" && !e.defaultPrevented && !e.nativeEvent.isComposing && e.keyCode !== 229) {
							e.preventDefault();
							close();
						}
					}}
					style={wide ? bounds : undefined}
					className={cn(
						"fixed z-40 min-h-0 min-w-0 flex-col overflow-hidden bg-surface-1",
						open ? "flex" : "hidden",
						wide ? "rounded-xl border border-border-bright shadow-2xl" : "inset-0 h-dvh",
					)}
				>
					<div className="flex shrink-0 items-center border-b border-border bg-surface-2 px-2">
						<AvatarMenu design={design} select={select} resetPosition={reset} />
						{wide && (
							<button
								type="button"
								className="flex h-9 flex-1 touch-none cursor-grab items-center gap-2 text-xs text-text-secondary active:cursor-grabbing"
								aria-label="移动全局 Agent 窗口"
								title="拖动或使用方向键移动"
								{...handle("move")}
							>
								<GripHorizontal size={16} />
								{label}
							</button>
						)}

						<Button
							ref={dismiss}
							variant="ghost"
							className={wide ? "h-9" : "min-h-11"}
							onClick={close}
							icon={wide ? <Minus size={16} /> : <ArrowLeft size={16} />}
						>
							{wide ? "收起" : "返回驾驶舱"}
						</Button>
					</div>
					{start && (
						<div className="flex items-center gap-2 p-2 text-sm">
							<span className="flex-1">{trial.error || "全局 Agent 未启动"}</span>
							<Button
								variant="primary"
								size="sm"
								icon={<Play size={14} />}
								disabled={!!trial.pending || view.busy}
								onClick={() => void trial.act("start")}
							>
								启动
							</Button>
						</div>
					)}
					<div className={cn("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden", wide && "pb-5")}>
						<CockpitConversation
							{...props}
							panelVisible={open}
							trialMode={view?.mode}
							onActivity={update}
							unavailableLabel={remote || status === "error" ? label : undefined}
							unavailableContent={
								remote || props.peer ? (
									open ? (
										<HostLink host={host} hostProblem={hostProblem} needsUpdate={needsUpdate} />
									) : (
										<span />
									)
								) : (
									<p className="my-auto text-sm text-text-secondary">
										{start
											? "启动后即可在这里对话。"
											: status === "error"
												? "设备状态读取失败，请检查连接。"
												: status === "loading"
													? "正在核对全局 Agent 状态…"
													: "对话暂不可用，请在全局 Agent 试用栏核对当前状态。"}
									</p>
								)
							}
						/>
					</div>
					{wide && (
						<button
							type="button"
							className="absolute bottom-0 right-0 grid size-6 touch-none cursor-nwse-resize place-content-center rounded-tl-md bg-surface-2 text-text-secondary"
							aria-label="调整全局 Agent 窗口大小"
							title="拖动或使用方向键调整大小"
							{...handle("resize")}
						>
							<MoveDiagonal size={15} />
						</button>
					)}
				</DismissableLayer>
			</FocusScope>
		</>
	);
}
