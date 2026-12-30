import { DismissableLayer } from "@radix-ui/react-dismissable-layer";
import { FocusScope } from "@radix-ui/react-focus-scope";
import { ArrowLeft, GripHorizontal, Minus, MoveDiagonal, Play } from "lucide-react";
import {
	type KeyboardEvent,
	type PointerEvent,
	type RefObject,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import {
	type NonModalFloatingFormWindowBounds as Bounds,
	clampNonModalFloatingFormWindowPosition,
	readFloatingFormVisualViewport,
} from "@/components/non-modal-floating-form-window";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { useJsonLocalStorageValue } from "@/utils/react-use";
import { AgentAvatar, AvatarMenu, useAgentAvatar } from "./avatar";
import { CockpitConversation } from "./cockpit-conversation";
import type { ReferenceProps } from "./conversation-panel";
import type { useTrial } from "./trial";

type Trial = ReturnType<typeof useTrial>;
export type AgentWindowProps = ReferenceProps & {
	wide: boolean;
	avoidFooter?: boolean;
	footerHeight?: number;
	host?: { id: string; label: string; browserOrigin?: string; supportsConversation?: boolean };
	hostProblem?: string;
	open: boolean;
	show: () => void;
	close: () => void;
	trigger: RefObject<HTMLButtonElement>;
	trial: Trial;
};

function HostLink({ host, hostProblem }: Pick<AgentWindowProps, "host" | "hostProblem">) {
	if (!host)
		return (
			<p className="my-auto text-sm text-text-secondary">
				{hostProblem ?? "本机未配置全局 Agent。请在已配置的设备上打开驾驶舱。"}
			</p>
		);
	const label = host.label;
	const origin = host.browserOrigin;
	const link =
		origin?.startsWith("https://") && URL.canParse(origin) && new URL(origin).origin === origin.replace(/\/$/u, "")
			? new URL("/?view=cockpit", origin).href
			: null;
	return (
		<div className="my-auto space-y-2 text-sm">
			<h3 className="font-semibold">
				全局 Agent 目前住在 {label}
				{!link && "，请在那台的看板打开"}
			</h3>
			{link && (
				<a className="inline-block py-2 text-status-blue underline" rel="noreferrer" href={link}>
					打开 {label} 驾驶舱 ↗
				</a>
			)}
		</div>
	);
}

function useWindowLayout(footerHeight: number) {
	const [viewport, setViewport] = useState(readFloatingFormVisualViewport);
	const [saved, save] = useJsonLocalStorageValue<Bounds | null>("chief.window.bounds", null);
	const drag = useRef<{ id: number; x: number; y: number; bounds: Bounds; resize: boolean }>();
	useEffect(() => {
		const update = () => setViewport(readFloatingFormVisualViewport());
		window.addEventListener("resize", update);
		window.visualViewport?.addEventListener("resize", update);
		window.visualViewport?.addEventListener("scroll", update);
		return () => {
			window.removeEventListener("resize", update);
			window.visualViewport?.removeEventListener("resize", update);
			window.visualViewport?.removeEventListener("scroll", update);
		};
	}, []);
	// 给答题操作栏留出空间，包括窄列中换行的标注框。
	const area = { ...viewport, height: Math.max(0, viewport.height - footerHeight) };
	function constrain(bounds: Bounds) {
		const width = Math.min(area.width - 16, Math.max(340, bounds.width));
		const height = Math.min(area.height - 16, Math.max(360, bounds.height));
		return { ...clampNonModalFloatingFormWindowPosition(bounds, width, height, area), width, height };
	}
	const bounds = constrain(
		saved && [saved.top, saved.left, saved.width, saved.height].every(Number.isFinite)
			? saved
			: {
					left: area.left + area.width - 470,
					top: area.top + area.height - 584,
					width: 448,
					height: 560,
				},
	);
	function change(from: Bounds, x: number, y: number, resize: boolean) {
		save(
			constrain(
				resize
					? { ...from, width: from.width + x, height: from.height + y }
					: { ...from, left: from.left + x, top: from.top + y },
			),
		);
	}
	function handle(resize: boolean) {
		return {
			onPointerDown(event: PointerEvent<HTMLButtonElement>) {
				if (event.button !== 0) return;
				drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, bounds, resize };
				event.currentTarget.setPointerCapture(event.pointerId);
			},
			onPointerMove(event: PointerEvent<HTMLButtonElement>) {
				const start = drag.current;
				if (start && start.id === event.pointerId && start.resize === resize)
					change(start.bounds, event.clientX - start.x, event.clientY - start.y, resize);
			},
			onLostPointerCapture() {
				drag.current = undefined;
			},
			onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
				const x = event.key === "ArrowLeft" ? -16 : event.key === "ArrowRight" ? 16 : 0;
				const y = event.key === "ArrowUp" ? -16 : event.key === "ArrowDown" ? 16 : 0;
				if (!x && !y) return;
				event.preventDefault();
				change(bounds, x, y, resize);
			},
		};
	}
	return { bounds, handle };
}

type Activity = Parameters<NonNullable<ReferenceProps["onActivity"]>>[0];
const indicators = {
	空闲: "bg-status-green",
	正在回答: "bg-status-orange",
	有新回复: "bg-status-blue ring-2 ring-white",
	未启动: "bg-text-secondary",
	正在启动: "bg-status-orange",
	未连接: "bg-text-secondary",
	不在这台: "border-2 border-text-secondary bg-surface-0",
	连接中: "bg-surface-3",
	远端对话: "bg-surface-3",
	连接异常: "bg-status-red",
};

export function AgentWindow({
	wide,
	open,
	close,
	show,
	trigger,
	trial,
	avoidFooter,
	footerHeight = 0,
	host,
	hostProblem,
	...props
}: AgentWindowProps) {
	const [design, select] = useAgentAvatar();
	const { bounds, handle } = useWindowLayout(footerHeight);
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
	const remote = !props.peer && status === "ready" && !view && activity?.available === false;
	const start = view && ["off", "ended", "readOnly"].includes(view.mode) && !view.retryFreeze;
	const label =
		props.peer && !open
			? "远端对话"
			: props.peer && activity?.issue
				? activity.issue
				: remote
					? "不在这台"
					: start
						? "未启动"
						: activity?.busy
							? "正在回答"
							: unread
								? "有新回复"
								: activity?.available
									? "空闲"
									: status === "error"
										? "连接异常"
										: view
											? "未启动"
											: "连接中";
	return (
		<>
			<button
				type="button"
				ref={trigger}
				style={avoidFooter ? { bottom: footerHeight + 12 } : undefined}
				aria-label="全局 Agent 对话"
				title={`全局 Agent · ${label}`}
				aria-description={label}
				aria-controls="cockpit-chat"
				aria-expanded={open}
				className={cn(
					"fixed right-4 z-30 size-12 rounded-full border border-border-bright bg-surface-0 p-[5px] shadow-xl hover:border-accent focus-visible:outline-accent",
					avoidFooter ? "right-2" : "bottom-4",
					open && "hidden",
				)}
				onClick={show}
			>
				<AgentAvatar design={design} />
				<span
					className={cn("absolute right-0 bottom-0 size-3 rounded-full ring-2 ring-surface-0", indicators[label])}
				/>
				<span
					className={cn(
						"absolute right-0 bottom-full mb-1 whitespace-nowrap rounded-md bg-surface-2 px-2 py-0.5 text-[11px] text-text-primary shadow",
						!wide && label !== "有新回复" && "sr-only",
					)}
				>
					{label}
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
						<AvatarMenu design={design} select={select} />
						{wide && (
							<button
								type="button"
								className="flex h-9 flex-1 touch-none cursor-grab items-center gap-2 text-xs text-text-secondary active:cursor-grabbing"
								aria-label="移动全局 Agent 窗口"
								title="拖动或使用方向键移动"
								{...handle(false)}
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
							unavailableContent={
								remote || props.peer ? (
									open ? (
										<HostLink host={host} hostProblem={hostProblem} />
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
							{...handle(true)}
						>
							<MoveDiagonal size={15} />
						</button>
					)}
				</DismissableLayer>
			</FocusScope>
		</>
	);
}
