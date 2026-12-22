import type { Exchange } from "@chief-conversation";
import { DismissableLayer } from "@radix-ui/react-dismissable-layer";
import { FocusScope } from "@radix-ui/react-focus-scope";
import type { CockpitItem } from "@runtime-contract";
import { ArrowLeft, ArrowUpRight, CheckCircle2, ChevronDown } from "lucide-react";
import { type ComponentType, type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { CockpitActions } from "./actions";
import { cockpitClient } from "./entry";

type Reference = Pick<Exchange, "inputId" | "itemRef" | "conflictRef">;
type Subject = Omit<Reference, "inputId">;

// 两个工作树独立交付。组合构建时静态包含同源组件，缺文件与服务未启用是两种状态。
export type ConversationProps = {
	subject: Subject | null;
	renderReference: (reference: Reference) => ReactNode;
	restoreInputId: string | null;
};
const [CockpitConversation] = Object.values(
	import.meta.glob<ComponentType<ConversationProps>>("/src/chief-of-staff/cockpit-conversation.tsx", {
		eager: true,
		import: "CockpitConversation",
	}),
);

function subjectOf(item: CockpitItem | null, part: string | null): Subject | null {
	if (!item) return null;
	const { itemId, occurrenceId, revision, questionId, conflictId } = item;
	if (item.source === "conflict") {
		if (!conflictId) return null;

		return {
			conflictRef: {
				conflictId,
				revision,
				...(part && item.evidence.some((p) => p.partId === part) ? { partId: part } : {}),
			},
		};
	}
	return { itemRef: { itemId, occurrenceId, revision, ...(questionId ? { questionId } : {}) } };
}

function matches(item: CockpitItem | null, { itemRef: r, conflictRef: c }: Subject) {
	if (!item || !!r === !!c) return false;
	if (c)
		return (
			item.source === "conflict" &&
			c.conflictId === item.conflictId &&
			c.revision === item.revision &&
			(!c.partId || item.evidence.some((e) => e.partId === c.partId))
		);
	return (
		!!r &&
		item.source !== "conflict" &&
		r.itemId === item.itemId &&
		r.revision === item.revision &&
		r.occurrenceId === item.occurrenceId &&
		(r.questionId === undefined || r.questionId === item.questionId)
	);
}

function hrefFor({ itemRef: r, conflictRef: c }: Subject) {
	const p = new URLSearchParams({ view: "cockpit" });
	if (c) {
		p.set("conflict", c.conflictId);
		p.set("rev", c.revision);
		if (c.partId) p.set("part", c.partId);
	} else if (r) {
		p.set("item", r.itemId);
		p.set("occ", r.occurrenceId);
		p.set("rev", r.revision);
		if (r.questionId) p.set("question", r.questionId);
	}
	return `${location.pathname}?${p}`;
}

type View = {
	selected: CockpitItem | null;
	online: boolean;
	generation: string;
	openDetail: (href: string, inputId: string) => void;
	changed: () => void;
};

type CardProps = View & { reference: Reference; expanded: boolean; expand: (open: boolean) => void };
const delivery = {
	not_delivered: "没送到",
	unknown: "结果未知 · 请勿重发",
	pending: "待送",
	delivered: "已送达",
	not_applicable: "",
};

export function ConversationCard({
	reference,
	selected,
	online,
	generation,
	openDetail,
	changed,
	expanded,
	expand,
}: CardProps) {
	const { inputId, itemRef, conflictRef } = reference;
	const href = hrefFor(reference);
	const same = matches(selected, reference);
	const [loaded, setLoaded] = useState<{ generation: string; detail: CockpitItem | null; failed?: boolean }>();
	const [retry, setRetry] = useState(0);
	const root = useRef<HTMLDivElement>(null);
	const [visible, setVisible] = useState(false);
	useEffect(() => {
		const el = root.current;
		if (!el) return;
		if (typeof IntersectionObserver === "undefined") {
			setVisible(true);
			return;
		}
		const observer = new IntersectionObserver(([entry]) => setVisible(Boolean(entry?.isIntersecting)), {
			rootMargin: "180px",
		});
		observer.observe(el);
		return () => observer.disconnect();
	}, []);
	// 非当前项按可见范围读取。相同修订的多条消息只携带引用，不能从聊天文字恢复题面或推断结果。
	const request = JSON.stringify({ itemRef, conflictRef });
	useEffect(() => {
		if (!online || same || !visible || !generation) return;
		let active = true;
		const { itemRef: r, conflictRef: c } = JSON.parse(request) as Subject;
		if (!!r === !!c || !(r?.revision || c?.revision) || (r && (!r.itemId || !r.occurrenceId))) {
			setLoaded({ generation, detail: null });
			return;
		}
		void cockpitClient()
			.then((client) => (c ? client.getConflict.mutate(c) : r ? client.getItem.mutate(r) : null))
			.then((detail) => {
				if (active) setLoaded({ detail, generation });
			})
			.catch(() => {
				if (active) setLoaded({ detail: null, generation, failed: true });
			});
		return () => {
			active = false;
		};
	}, [generation, request, online, same, visible, retry]);
	const data = same ? selected : (loaded?.detail ?? null);
	const current = online && (same || loaded?.generation === generation);
	const item = matches(data, reference) ? data : null;
	const link = (
		<a
			href={href}
			className="inline-flex min-h-11 items-center gap-1 text-accent hover:underline"
			onClick={(e) => {
				if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
				e.preventDefault();
				openDetail(href, inputId);
			}}
		>
			查看详情
			<ArrowUpRight size={14} />
		</a>
	);
	const answer =
		item?.capabilities.includes("answer") &&
		item.questionId &&
		itemRef?.questionId === item.questionId &&
		!item.historical;
	const handled = item?.section === "handled";
	return (
		<div
			ref={root}
			className="mt-2 min-w-0 space-y-2 rounded-lg border border-border-bright bg-surface-2 p-3 text-sm text-text-primary [overflow-wrap:anywhere]"
		>
			{!online ? (
				<p className="text-xs text-status-orange">连接中断，原引用待核对</p>
			) : !item ? (
				current && loaded?.failed ? (
					<div role="status">
						暂时无法读取引用。
						<Button
							variant="ghost"
							className="min-h-11"
							onClick={() => {
								setLoaded(undefined);
								setRetry((n) => n + 1);
							}}
						>
							重试读取
						</Button>
					</div>
				) : (
					<>
						<p className="text-xs text-text-secondary">
							{current ? "原引用不可用，请核对来源。" : "正在读取引用…"}
						</p>
						{current && !!itemRef !== !!conflictRef && link}
					</>
				)
			) : (
				<>
					<div className="flex flex-wrap items-center gap-2 text-xs text-text-secondary">
						{handled ? (
							<span className="inline-flex items-center gap-1 text-status-green">
								<CheckCircle2 size={14} />
								已处理
							</span>
						) : item.section === "held" ? (
							item.revisitAt ? (
								`已留中 · ${new Date(item.revisitAt).toLocaleString()} 再看`
							) : (
								"已留中"
							)
						) : conflictRef ? (
							"已知矛盾"
						) : item.section === "notice" ? (
							"告知"
						) : item.section === "review" ? (
							"待核对"
						) : item.section === "pending" && item.waitingOn ? (
							`在等${item.waitingOn}`
						) : (
							item.sourceStatus
						)}
						{item.historical && <span>历史修订</span>}
						{delivery[item.deliveryOutcome] && (
							<span className="text-status-orange">{delivery[item.deliveryOutcome]}</span>
						)}
					</div>
					<p className="line-clamp-3 font-medium">{item.headline}</p>
					{item.risk && <p className="text-xs text-status-orange">{item.risk}</p>}
					{item.recommendation && <p className="line-clamp-2 text-xs">建议　{item.recommendation}</p>}
					{item.handling && <p className="text-xs">{item.handling}</p>}
					{item.missingInstanceId && (
						<p className="text-xs text-status-orange">这次回答已记下，但不能作为原话证据</p>
					)}
					<div className="flex flex-wrap items-center justify-between gap-1">
						{link}
						{answer && (
							<Button
								size="sm"
								className="min-h-11"
								disabled={!current}
								aria-expanded={expanded}
								onClick={() => expand(!expanded)}
								icon={<ChevronDown size={14} />}
							>
								{expanded ? "收起答卷" : "在这里回答"}
							</Button>
						)}
					</div>
					{item.source === "native" && (
						<CockpitActions
							channel="conversation"
							expanded={!!answer && expanded}
							item={item}
							readonly={!online}
							refreshing={!current}
							part={null}
							closePart={() => expand(false)}
							move={(url) => openDetail(url, inputId)}
							onChange={changed}
						/>
					)}
				</>
			)}
		</div>
	);
}

export function ConversationDock({
	wide,
	part,
	open,
	close,
	restoreInputId,
	resumeFollowing,
	...view
}: View & {
	wide: boolean;
	part: string | null;
	open: boolean;
	close: () => void;
	restoreInputId: string | null;
	resumeFollowing: () => void;
}) {
	const [expanded, setExpanded] = useState<string>();
	const dismiss = useRef<HTMLButtonElement>(null);
	const modal = open && !wide;
	const [started, setStarted] = useState(wide);
	useEffect(() => {
		if (open || wide) setStarted(true);
	}, [open, wide]);
	useEffect(() => {
		if (modal && !document.getElementById("cockpit-chat")?.contains(document.activeElement)) dismiss.current?.focus();
	}, [modal, restoreInputId]);
	return (
		<FocusScope
			asChild
			trapped={modal}
			loop={modal}
			onMountAutoFocus={(e) => e.preventDefault()}
			onUnmountAutoFocus={(e) => e.preventDefault()}
		>
			<DismissableLayer
				role={wide ? "complementary" : "dialog"}
				aria-label="助理对话"
				aria-modal={modal || undefined}
				id="cockpit-chat"
				onSubmitCapture={resumeFollowing}
				onEscapeKeyDown={(e) => {
					if (modal && !e.isComposing && !e.defaultPrevented && document.activeElement === document.body) {
						e.preventDefault();
						close();
					}
				}}
				onKeyDownCapture={(e) => {
					if (
						e.key === "Enter" &&
						!e.shiftKey &&
						!e.nativeEvent.isComposing &&
						e.target instanceof HTMLTextAreaElement &&
						e.target.form
					)
						resumeFollowing();
				}}
				onInputCapture={(e) => {
					if (e.target instanceof HTMLTextAreaElement && e.target.form) resumeFollowing();
				}}
				onKeyDown={(e) => {
					if (modal && e.key === "Escape" && !e.defaultPrevented && !e.nativeEvent.isComposing) {
						e.preventDefault();
						close();
					}
				}}
				className={cn(
					"min-h-0 min-w-0 flex-col bg-surface-1",
					wide ? "flex w-[32%] max-w-[28rem] shrink-0" : modal ? "fixed inset-0 z-40 flex h-dvh" : "hidden",
				)}
			>
				{modal && (
					<div className="flex shrink-0 border-b border-border px-2">
						<Button
							ref={dismiss}
							variant="ghost"
							className="min-h-11"
							onClick={close}
							icon={<ArrowLeft size={16} />}
						>
							返回驾驶舱
						</Button>
					</div>
				)}
				<div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
					{!started && !wide && !open ? null : CockpitConversation ? (
						<CockpitConversation
							subject={view.online ? subjectOf(view.selected, part) : null}
							restoreInputId={restoreInputId}
							renderReference={(reference) => (
								<ConversationCard
									key={JSON.stringify(reference)}
									{...view}
									reference={reference}
									expanded={expanded === reference.inputId}
									expand={(value) => setExpanded(value ? reference.inputId : undefined)}
								/>
							)}
						/>
					) : (
						<p role="status" className="px-4 py-6 text-sm text-text-secondary">
							当前版本未包含助理对话组件
						</p>
					)}
				</div>
			</DismissableLayer>
		</FocusScope>
	);
}
