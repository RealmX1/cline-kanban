import * as Popover from "@radix-ui/react-popover";
import type {
	CockpitItem,
	CockpitList,
	CockpitRead,
	CockpitReceipt,
	CockpitRow,
	CockpitTarget,
} from "@runtime-contract";
import {
	ArrowLeft,
	ChevronLeft,
	ChevronRight,
	ClipboardCheck,
	Compass,
	Ellipsis,
	Inbox,
	List,
	MessageCircle,
	Orbit,
	RefreshCw,
	Send,
	TriangleAlert,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { TrialBar } from "@/chief-of-staff/trial";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Dialog, DialogBody, DialogHeader } from "@/components/ui/dialog";
import { useIsMobile } from "@/hooks/use-is-mobile";
import { useMedia } from "@/utils/react-use";
import { CockpitActions, clearAnswerDrafts } from "./actions";
import { Annotations } from "./annotations";
import { ConversationDock, delivery } from "./conversation";
import { cockpitEvidenceText, cockpitLabel } from "./entry";
import { Context, type Mark, Original } from "./evidence";
import { QuestionOptions } from "./question";
import { accessLost, type OnChange, readCockpit } from "./request";

const sections = {
	pending: "等你决定",
	held: "稍后再定",
	notice: "告知",
	handled: "已处理",
	review: "待核对",
	decisions: "决定",
	materials: "核验材料",
	conflicts: "已知矛盾",
};
const sources = {
	native: "任务提问",
	ask: "任务提问",
	monitor: "监控",
	review: "Review",
	decision: "决定",
	patrol: "巡查",
	handback: "交回",
	deployment: "部署",
	verification: "部署核验",
	conflict: "已知矛盾",
};
const health = { ok: "可读", partial: "部分可读", uninitialized: "尚未初始化", unavailable: "暂不可读" };

type Target = CockpitTarget & { conflictId?: string };
function initialTarget(): Target | null {
	const p = new URLSearchParams(location.search);
	if (p.has("conflict"))
		return { itemId: "", conflictId: p.get("conflict") ?? "", revision: p.get("rev") ?? undefined };
	return p.has("item")
		? {
				questionId: p.get("question") ?? undefined,
				itemId: p.get("item") ?? "",
				occurrenceId: p.get("occ") ?? undefined,
				revision: p.get("rev") ?? undefined,
			}
		: null;
}

function EvidenceText({ text }: { text: string }) {
	return (
		<span className="whitespace-pre-wrap">
			{text.split(/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/g).map((part, index) =>
				index % 2 && Number.isFinite(Date.parse(part)) ? (
					<time key={`${index}-${part}`} title={part} dateTime={part}>
						{new Date(part).toLocaleString("zh-CN", { hour12: false })}
					</time>
				) : (
					part
				),
			)}
		</span>
	);
}
function detailsLink(row: CockpitRow, partId?: string) {
	const url = new URL(row.href, location.origin);
	if (partId) url.searchParams.set("part", partId);
	return location.pathname + url.search;
}
function Delivery({ row }: { row: CockpitRow }) {
	const text = delivery[row.deliveryOutcome];
	return text ? (
		<span
			className={cn(
				"text-xs font-medium",
				row.deliveryOutcome === "unknown" || row.deliveryOutcome === "not_delivered"
					? "text-status-orange"
					: "text-text-secondary",
			)}
		>
			{text}
		</span>
	) : null;
}
function Detail({
	paging,
	onPartChange,
	item,
	onChange,
	readonly,
	move,
}: {
	paging: ReactNode;
	move: (href: string) => void;
	onPartChange: (part: string) => void;
	item: CockpitItem;
	onChange: OnChange;
	readonly: boolean;
}) {
	const [footer, setFooter] = useState<HTMLDivElement | null>(null);
	const [mark, setMark] = useState<Mark | null>(null);
	const part = new URLSearchParams(location.search).get("part");
	useEffect(() => {
		if (part) document.getElementById(`part-${part}`)?.focus();
	}, [part]);
	const actions = (
		<CockpitActions
			footer={footer}
			move={move}
			readonly={readonly}
			item={item}
			onChange={onChange}
			part={mark?.partId ?? null}
			point={mark?.point}
			closePart={() => setMark(null)}
		/>
	);
	const hasAnswers = item.capabilities.includes("answer");
	return (
		<article className="flex min-h-0 min-w-0 flex-1 flex-col text-sm [overflow-wrap:anywhere]">
			<div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 md:p-6">
				<div className="flex flex-wrap items-center gap-2 text-xs text-text-secondary">
					<span className="rounded bg-status-blue/10 px-2 py-1 font-medium text-status-blue">
						{item.waitingOn && item.section === "pending"
							? `在等${cockpitLabel(item.waitingOn)}`
							: sections[item.section]}
					</span>
					<span>
						{[
							sources[item.source] === sections[item.section] ? null : sources[item.source],
							item.workspaceId,
							item.taskId,
						]
							.filter(Boolean)
							.join(" · ")}
					</span>
					<Delivery row={item} />
					<div className="ml-auto min-[1200px]:hidden">{paging}</div>
				</div>
				<h1 className="whitespace-pre-wrap text-lg font-semibold leading-snug md:text-2xl">{item.headline}</h1>
				{item.historical && (
					<div className="flex items-center gap-2 text-xs text-text-secondary">
						<span>
							{item.capabilities.includes("comment") ? "历史修订" : "只读"} · {cockpitLabel(item.sourceStatus)}
						</span>
						{(item.currentRevision || item.source === "decision") && (
							<Button
								size="sm"
								onClick={() =>
									move(`${location.pathname}?view=cockpit&item=${encodeURIComponent(item.itemId)}`)
								}
							>
								查看当前版本
							</Button>
						)}
					</div>
				)}
				{item.question && item.question !== item.headline && <p className="whitespace-pre-wrap">{item.question}</p>}
				{!hasAnswers &&
					item.orderedQuestions.map((q, index) => (
						<QuestionOptions key={q.decisionQuestionId} headline={item.headline} question={q} index={index} />
					))}
				{item.risk && (
					<p className="flex items-start gap-2 rounded-md bg-status-orange/10 p-3 text-status-orange">
						<TriangleAlert size={17} className="shrink-0" />
						{item.risk}
					</p>
				)}
				{item.recommendation && <p className="whitespace-pre-wrap leading-relaxed">建议　{item.recommendation}</p>}
				{hasAnswers && actions}
				<section className="rounded-lg border border-border-bright">
					<h2 className="flex items-center gap-2 border-b border-border bg-surface-2 px-3 py-2 font-semibold">
						<ClipboardCheck size={16} />
						核验材料
						<span className="ml-auto text-xs font-normal text-text-secondary">
							{item.confidence ?? cockpitLabel(item.sourceStatus)}
						</span>
					</h2>
					{item.evidence.map((e) => (
						<div
							key={e.partId}
							tabIndex={-1}
							id={`part-${e.partId}`}
							className="grid grid-cols-[5em_minmax(0,1fr)] gap-2 border-b border-border p-3 last:border-0 focus:outline-accent"
						>
							<a
								onClick={(event) => {
									if (!event.metaKey && !event.ctrlKey) {
										event.preventDefault();
										history.replaceState(history.state, "", detailsLink(item, e.partId));
										onPartChange(e.partId);
										document.getElementById(`part-${e.partId}`)?.focus();
									}
								}}
								href={detailsLink(item, e.partId)}
								className="text-text-secondary hover:underline"
							>
								{e.label}
							</a>
							<div className="flex min-w-0 gap-2 items-start justify-between">
								<div className="min-w-0 flex-1">
									{[
										"observations",
										"when",
										"_receipt",
										"deployment",
										"asked",
										"withdrawal",
										"notification",
									].includes(e.partId) ? (
										<EvidenceText text={e.text} />
									) : (
										<span className="whitespace-pre-wrap">{cockpitEvidenceText(item.source, e)}</span>
									)}
									{e.originalKind && (
										<Original
											item={item}
											onChange={onChange}
											partId={e.partId}
											mark={!readonly && item.capabilities.includes("comment") ? setMark : undefined}
										/>
									)}
								</div>
								{item.capabilities.includes("comment") && (
									<Button
										size="sm"
										variant="ghost"
										aria-label={`评论${e.label}`}
										disabled={readonly}
										onClick={() => setMark({ partId: e.partId })}
										icon={<MessageCircle size={16} />}
									/>
								)}
							</div>
						</div>
					))}
					{!item.evidence.length && <p className="p-3 text-text-secondary">暂未取得核验材料</p>}
				</section>
				<Context item={item} move={move} />
				{item.nextStep && (
					<p className="leading-relaxed">
						{item.section === "notice" ? "告知 · 无需回答　" : ""}
						{item.nextStep}
					</p>
				)}
				{item.handling && (
					<p role="status" className="text-text-primary">
						{item.handling}
					</p>
				)}
				{!hasAnswers && actions}
				<details className="text-xs leading-6 text-text-secondary">
					<summary className="cursor-pointer">来源与时间</summary>
					<p>
						本次观察　
						<time
							dateTime={new Date(item.observedAt).toISOString()}
							title={new Date(item.observedAt).toISOString()}
						>
							{new Date(item.observedAt).toLocaleString()}
						</time>
					</p>
					<p>原始发现　{item.detectedAt === null ? "未知" : new Date(item.detectedAt).toLocaleString()}</p>
					<p>最早迹象　{item.earliestSignAt === null ? "未知" : new Date(item.earliestSignAt).toLocaleString()}</p>
					<p>来源现状　{cockpitLabel(item.sourceStatus)}</p>
				</details>
			</div>
			<div
				data-testid="decision-actions"
				className="@container shrink-0 border-t border-border bg-surface-1 px-2 pt-2 pb-[max(.5rem,env(safe-area-inset-bottom))] empty:hidden md:px-4"
				ref={setFooter}
			/>
		</article>
	);
}
function RecentReceipts({ onChange }: { onChange: OnChange }) {
	const [records, setRecords] = useState<CockpitReceipt[]>([]);
	useEffect(() => {
		let active = true;
		void readCockpit((c) => c.listRecentHandlingRequests.mutate())
			.then((r) => {
				if (active && Array.isArray(r)) setRecords(r);
			})
			.catch((error) => {
				if (active && accessLost(error)) onChange("accessLost");
			});
		return () => {
			active = false;
		};
	}, [onChange]);
	const names = {
		answer: "回答",
		hold: "稍后再定",
		noOpinion: "没意见",
		returnQuestion: "标注退回",
		resume: "恢复",
		reschedule: "改期",
		comment: "评论",
		cancelUnreceived: "取消",
		acceptAsIs: "就这样",
	};
	return (
		<details className="mt-3 border-t border-border py-3 text-sm">
			<summary>近期操作回执</summary>
			{records.map((r) => (
				<a
					key={r.recordId}
					className="block py-2 hover:underline"
					href={`?view=cockpit&item=${encodeURIComponent(r.itemId)}&occ=${encodeURIComponent(r.occurrenceId)}&rev=${encodeURIComponent(r.revision)}`}
				>
					{new Date(r.recordedAt).toLocaleString()} · {names[r.kind]} ·{" "}
					{r.result === "cancelled"
						? "未受理"
						: r.result === "superseded"
							? "已由终端取代"
							: delivery[r.deliveryOutcome] || "已记录"}
					{r.missingInstanceId && <span className="text-status-orange"> · 缺少所属实例，不能作为原话证据</span>}
				</a>
			))}
		</details>
	);
}

function sectionCount(page: CockpitList, section: CockpitList["section"], workspaceId?: string) {
	const groups = {
		decisions: ["决定"],
		materials: ["交回与部署材料", "部署核验"],
		conflicts: ["已知矛盾", "处理记录"],
		pending: ["任务提问", "原生提问", "监控", "处理记录", "停止状态"],
		notice: ["巡查", "监控"],
		review: ["巡查", "Review", "任务提问", "原生提问", "监控", "处理记录", "停止状态"],
		held: ["监控", "任务提问", "停止状态", "原生提问", "处理记录"],
		handled: ["处理记录", "任务提问", "原生提问", "监控", "巡查"],
	};
	const sources = page.sources.filter(
		(s) =>
			(!workspaceId || !s.workspaceId || workspaceId === s.workspaceId) &&
			(groups[section].includes(s.source) || s.source === "项目目录"),
	);
	const uncertain = sources.some((s) => s.status === "unavailable" || s.status === "partial");
	const count = page.counts[section];
	if (uncertain) return count ? `≥${count}` : "—";
	if (!count && sources.length && sources.every((s) => s.status === "uninitialized")) return "—";
	return count;
}
export function CockpitPage() {
	const mobile = useIsMobile();
	const [trialOpen, setTrialOpen] = useState(false);
	const [menu, setMenu] = useState(false);
	const [sourcesOpen, setSourcesOpen] = useState(false);
	const wide = useMedia(
		"(min-width: 1100px)",
		typeof window.matchMedia === "function" && window.matchMedia("(min-width: 1100px)").matches,
	);
	const [chatOpen, setChatOpen] = useState(false);
	const chatTrigger = useRef<HTMLButtonElement>(null);
	const [originMessage, setOriginMessage] = useState<string | null>(null);
	const [restoreInputId, setRestoreInputId] = useState<string | null>(null);
	const [part, setPart] = useState(() => new URLSearchParams(location.search).get("part"));
	const detailPane = useRef<HTMLDivElement>(null);
	const focusOnArrival = useRef(false);
	useEffect(() => {
		if (wide) setChatOpen(false);
	}, [wide]);
	function closeChat() {
		setChatOpen(false);
		setRestoreInputId(null);
		requestAnimationFrame(() => chatTrigger.current?.focus());
	}
	function backToMessage() {
		setRestoreInputId(originMessage);
		setOriginMessage(null);
		if (!wide) setChatOpen(true);
	}

	const [request, setRequest] = useState<CockpitRead>({});
	const [page, setPage] = useState<CockpitList | null>(null);
	const [target, setTarget] = useState(initialTarget);
	const [item, setItem] = useState<CockpitItem | null>(null);
	const [error, setError] = useState("");
	const [showList, setShowList] = useState(false);
	const [refresh, setRefresh] = useState(0);
	const [change, setChange] = useState(0);
	const [offline, setOffline] = useState(false);
	const retry = useRef(1000);
	const lastRefresh = useRef(0);
	const lastOnPage = useRef(false);
	const [busy, setBusy] = useState(true);
	const [denied, setDenied] = useState(false);
	const accessVersion = useRef(0);
	const changed = useCallback<OnChange>((reason) => {
		if (reason !== "accessLost") {
			setChange((n) => n + 1);
			return;
		}
		// 同一会话的任何一处明确拒绝都要遮蔽已读内容，旧请求迟到时不得再显示。
		accessVersion.current++;
		clearAnswerDrafts();
		setDenied(true);
		setPage(null);
		setItem(null);
		setRestoreInputId(null);
		setSourcesOpen(false);
		setChatOpen(false);
		setBusy(false);
	}, []);
	useEffect(() => clearAnswerDrafts, []);
	useEffect(() => {
		if (denied || (!page?.generation && !offline) || busy) return;
		const controller = new AbortController();
		const { signal } = controller;
		let timer: number | undefined;
		const recover = () => {
			if (!document.hidden && !signal.aborted) setRefresh((v) => v + 1);
		};
		if (offline) {
			timer = window.setTimeout(recover, retry.current);
			retry.current = Math.min(30000, retry.current * 2);
		} else if (page) {
			const subscribe = async () => {
				try {
					const generation = await readCockpit((client) =>
						client.waitForChange.mutate(
							{ generation: page.generation },
							{ signal, context: { sendAsIndependentHttpRequest: true } },
						),
					);
					if (!signal.aborted && !document.hidden && generation === page.generation) {
						timer = window.setTimeout(() => void subscribe(), 1000);
						return;
					}
					if (!signal.aborted && !document.hidden) timer = window.setTimeout(() => setChange((n) => n + 1), 160);
				} catch (error) {
					if (signal.aborted) return;
					if (accessLost(error)) changed("accessLost");
					else setOffline(true);
				}
			};
			void subscribe();
		}
		document.addEventListener("visibilitychange", recover);
		window.addEventListener("online", recover);
		return () => {
			controller.abort();
			window.clearTimeout(timer);
			document.removeEventListener("visibilitychange", recover);
			window.removeEventListener("online", recover);
		};
	}, [page, offline, refresh, busy, changed, denied]);
	useEffect(() => {
		if (denied) return;
		function sync() {
			setTarget(initialTarget());
			setPart(new URLSearchParams(location.search).get("part"));
			setOriginMessage(null);
			setRequest({});
		}
		window.addEventListener("popstate", sync);
		return () => window.removeEventListener("popstate", sync);
	}, [denied]);
	useEffect(() => {
		if (denied) return;
		let current = true;
		const access = accessVersion.current;
		setBusy(true);
		async function load() {
			const manual = refresh !== lastRefresh.current;
			const part = new URLSearchParams(location.search).get("part") ?? undefined;
			const conflictId = target?.conflictId;
			const next = await readCockpit(
				(client) =>
					client.listItems.mutate({
						...request,
						section: conflictId !== undefined ? "conflicts" : request.section,
						around: target?.itemId && target.itemId.length <= 160 ? target.itemId : undefined,
						refresh: manual,
					}),
				manual,
			);
			if (!current || access !== accessVersion.current) return;
			const conflict =
				conflictId !== undefined &&
				/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,159}$/.test(conflictId) &&
				(!target?.revision || target.revision.length <= 160) &&
				(!part || part.length <= 160)
					? await readCockpit((client) =>
							client.getConflict.mutate({
								conflictId,
								revision: target?.revision,
								partId: part,
							}),
						)
					: null;
			const selected = target ?? (lastOnPage.current ? next.rows.at(-1) : next.rows[0]);
			const detail =
				conflictId !== undefined
					? conflict
					: selected?.itemId &&
							[selected.itemId, selected.occurrenceId, selected.revision, target?.questionId].every(
								(id) => id === undefined || (id.length > 0 && id.length <= 160),
							)
						? await readCockpit((client) =>
								client.getItem.mutate({
									itemId: selected.itemId,
									questionId: target?.questionId,
									occurrenceId: selected.occurrenceId,
									revision: selected.revision,
								}),
							)
						: null;
			if (!current || access !== accessVersion.current) return;
			lastOnPage.current = false;
			lastRefresh.current = refresh;
			setOffline(false);
			retry.current = 1000;
			if (!target?.revision && detail)
				setTarget({
					itemId: detail.itemId,
					occurrenceId: detail.occurrenceId,
					revision: detail.revision,
					conflictId: detail.conflictId,
				});
			setPage(next);
			setItem(detail);
			setError(selected && !detail ? "原位置不可用，事项可能已经更新。" : "");
			if ((!target || !target.revision) && detail)
				history.replaceState(history.state, "", detailsLink(detail, part));
			if (target && detail && !request.filter && detail.section !== next.section)
				setRequest({ section: detail.section, workspaceId: request.workspaceId });
		}
		void load()
			.catch((err) => {
				if (current && access === accessVersion.current) {
					if (accessLost(err)) {
						changed("accessLost");
						return;
					}
					setOffline(true);
					setError("暂时无法读取驾驶舱，正在重新连接。");
				}
			})
			.finally(() => {
				if (current) setBusy(false);
			});
		return () => {
			current = false;
		};
	}, [request, target, refresh, change, changed, denied]);
	const move = (href: string) => {
		focusOnArrival.current = false;
		setError("");
		setShowList(false);
		setOriginMessage(null);
		setItem(null);
		history.replaceState(history.state, "", href);
		setPart(new URLSearchParams(location.search).get("part"));
		setTarget(initialTarget());
	};
	function openDetail(href: string, inputId: string) {
		setChatOpen(false);
		setRestoreInputId(null);
		setRequest({});
		move(href);
		focusOnArrival.current = true;
		setOriginMessage(inputId);
	}
	useEffect(() => {
		if (!focusOnArrival.current || !originMessage || busy || (!item && !error)) return;
		focusOnArrival.current = false;
		if (!part || !document.getElementById(`part-${part}`)) detailPane.current?.focus({ preventScroll: true });
	}, [originMessage, item, part, error, busy]);
	const select = (r: CockpitRow) => move(detailsLink(r));
	function latest() {
		if (!target) return;
		const p = new URLSearchParams({ view: "cockpit" });
		if (target.conflictId) p.set("conflict", target.conflictId);
		else p.set("item", target.itemId);
		move(`${location.pathname}?${p}`);
	}
	const conflictState = page?.sources?.find((s) => s.source === "已知矛盾")?.status;
	const conflictEmpty =
		conflictState === "ok"
			? "暂无有依据的矛盾"
			: conflictState === "uninitialized"
				? "已知矛盾尚未接入"
				: "已知矛盾暂不可读";
	const status = (name: string) => page?.sources?.find((s) => s.source === name)?.status;
	const emptySource =
		page?.section === "decisions" && status("决定") === "unavailable"
			? "决定暂不可读"
			: page?.section === "decisions" && status("决定") === "uninitialized"
				? "尚未登记决定"
				: page?.section === "materials" && [status("部署核验"), status("交回与部署材料")].includes("unavailable")
					? "核验材料暂不可完整读取"
					: page?.section === "materials" && status("交回与部署材料") === "uninitialized"
						? "材料生产方尚未接入，当前范围暂无部署核验记录"
						: null;
	const rows = page?.rows ?? [];
	const index = rows.findIndex((r) => r.itemId === item?.itemId);
	const navigate = (delta: number) => {
		const r = rows[index + delta];
		if (r) select(r);
		else if (page) {
			lastOnPage.current = delta < 0;
			openSection(
				page.section,
				delta > 0 ? (page.nextOffset ?? page.offset) : Math.max(0, page.offset - 50),
				page.filter,
			);
		}
	};
	const openSection = (section: CockpitList["section"], offset = 0, filter?: CockpitRead["filter"]) => {
		setOriginMessage(null);
		setPart(null);
		history.replaceState(history.state, "", `${location.pathname}?view=cockpit`);
		setTarget(null);
		setItem(null);
		setRequest({
			section,
			filter,
			offset,
			version: page?.version,
			workspaceId: request.workspaceId,
		});
	};
	if (denied)
		return (
			<div className="grid h-dvh place-content-center gap-3 p-4" role="alert">
				会话已失效，请重新连接看板。
				<Button onClick={() => location.reload()}>重新连接</Button>
			</div>
		);
	const modal = chatOpen && !wide;
	const [filterCount, handbackCount] = (["delivery", "handback"] as const).map((kind) => {
		const count = page?.filterCounts?.[kind];
		if (count === undefined) return "—";
		const uncertain = page?.sources.some(
			(s) =>
				(!s.workspaceId || !request.workspaceId || s.workspaceId === request.workspaceId) &&
				["项目目录", "监控", ...(kind === "delivery" ? ["任务提问", "原生提问", "巡查", "处理记录"] : [])].includes(
					s.source,
				) &&
				(s.status === "partial" || s.status === "unavailable"),
		);
		return uncertain ? (count ? `≥${count}` : "—") : String(count);
	});
	const pendingCount = page ? sectionCount(page, "pending", request.workspaceId) : "—";
	const views = [
		{ key: "pending", name: "待决定", icon: List, count: pendingCount },
		{ key: "delivery", name: "消息送达", icon: Send, count: filterCount },
		{ key: "handback", name: "监控交回", icon: ClipboardCheck, count: handbackCount },
		{
			key: "conflicts",
			name: "已知矛盾",
			icon: TriangleAlert,
			count: page?.counts.conflicts || (conflictState === "unavailable" || conflictState === "partial" ? "—" : 0),
		},
	] as const;
	const choose = (key: (typeof views)[number]["key"]) => {
		setMenu(false);
		if (key === "delivery" || key === "handback") openSection("notice", 0, key);
		else openSection(key);
		setShowList(false);
	};
	const top = (v: (typeof views)[number], inMenu = false) => {
		const selected = (request.filter ?? page?.section) === v.key;
		const small = v.key === "delivery" || v.key === "handback";
		return (
			<button
				key={v.key}
				type="button"
				title={`${v.name} · ${v.count}`}
				aria-label={v.name + (v.count ? ` · ${v.count}` : "")}
				aria-pressed={selected}
				onClick={() => choose(v.key)}
				className={cn(
					"flex h-11 min-w-11 shrink-0 items-center justify-center gap-1 whitespace-nowrap px-1 text-sm font-medium text-text-secondary hover:bg-surface-2 sm:gap-2 sm:px-3",
					inMenu ? "w-full justify-start px-3" : small && "max-[380px]:hidden",
					selected && "text-status-blue",
					selected && !inMenu && "border-b-2 border-accent",
					v.key === "conflicts" && !!page?.unacknowledgedConflicts && "text-status-orange",
				)}
			>
				<v.icon size={17} className={cn(v.key === "pending" && !inMenu && "max-md:hidden")} />
				<span className={cn(!inMenu && v.key !== "pending" && "max-[740px]:hidden")}>{v.name}</span>
				<span className="max-w-10 truncate rounded-md bg-current/10 px-1.5 text-xs tabular-nums">{v.count}</span>
			</button>
		);
	};
	const total = page?.filter ? (page.filter === "delivery" ? filterCount : handbackCount) : page?.counts[page.section];
	const paging = index >= 0 && page && !showList && (
		<div className="flex items-center gap-1 whitespace-nowrap text-xs tabular-nums">
			<Button
				variant="ghost"
				aria-label="上一件"
				className="min-h-11 min-w-11"
				disabled={index === 0 && !page.offset}
				onClick={() => navigate(-1)}
				icon={<ChevronLeft size={17} />}
			/>
			<span>
				{index + 1 + page.offset} / {total ?? "—"}
			</span>
			<Button
				variant="ghost"
				aria-label="下一件"
				className="min-h-11 min-w-11"
				disabled={index === rows.length - 1 && page.nextOffset === null}
				onClick={() => navigate(1)}
				icon={<ChevronRight size={17} />}
			/>
		</div>
	);
	const back = (label = false) => (
		<a
			href={location.pathname}
			className={cn(
				"flex h-11 shrink-0 items-center hover:bg-surface-3",
				label ? "gap-2 px-3 min-[1000px]:hidden" : "w-11 justify-center",
			)}
			aria-label="返回看板"
			onClick={(event) => {
				if (document.referrer && new URL(document.referrer).origin === location.origin) {
					event.preventDefault();
					if (history.length === 1) {
						window.close();
						window.setTimeout(() => location.replace(location.pathname), 100);
					} else history.back();
				}
			}}
		>
			<ArrowLeft size={18} />
			{label && "返回看板"}
		</a>
	);
	const trialButton = (
		<Button
			className="min-h-11"
			variant="ghost"
			icon={<Orbit size={16} />}
			aria-expanded={trialOpen}
			onClick={() => {
				setMenu(false);
				setTrialOpen((value) => !value);
			}}
		>
			全局 Agent 试用
		</Button>
	);
	const refreshButton = (
		<Button
			variant="ghost"
			aria-label="刷新"
			className="min-h-11 min-w-11"
			onClick={() => {
				setMenu(false);
				setRefresh((n) => n + 1);
			}}
			icon={<RefreshCw size={16} className={busy ? "animate-spin" : ""} />}
		/>
	);
	return (
		<div className="flex h-dvh flex-col bg-surface-0 text-text-primary">
			<header
				data-testid="cockpit-header"
				aria-hidden={modal || undefined}
				className="flex h-12 shrink-0 items-center justify-between gap-0 border-b border-border-bright bg-surface-1 px-1 md:justify-start min-[920px]:px-4"
			>
				<div className="mr-3 hidden items-center gap-2 border-r border-border-bright pr-4 min-[1000px]:flex">
					{back()}
					<Compass size={19} className="text-status-blue" />
					<strong>驾驶舱</strong>
				</div>
				{mobile && (
					<Button
						aria-label={showList ? "单件" : "清单"}
						variant="ghost"
						className="min-h-11 min-w-11"
						icon={<List size={18} />}
						onClick={() => setShowList(!showList)}
					/>
				)}
				{views.map((v) => top(v))}
				<span className="hidden flex-1 md:block" />
				<div className="hidden min-[1200px]:flex">{paging}</div>
				<div className="hidden items-center min-[920px]:flex">
					{trialButton}
					{refreshButton}
				</div>
				<Button
					variant="ghost"
					className="min-h-11 min-w-11 min-[1100px]:hidden"
					aria-label="全局 Agent 对话"
					aria-controls="cockpit-chat"
					aria-expanded={chatOpen}
					ref={chatTrigger}
					onClick={() => {
						setRestoreInputId(null);
						setChatOpen(true);
					}}
					icon={<MessageCircle size={18} />}
				/>
				<Popover.Root open={menu} onOpenChange={setMenu}>
					<Popover.Trigger asChild>
						<Button
							variant="ghost"
							className="min-h-11 min-w-11"
							aria-label="更多"
							icon={<Ellipsis size={19} />}
						/>
					</Popover.Trigger>
					<Popover.Portal>
						<Popover.Content
							align="end"
							sideOffset={4}
							collisionPadding={6}
							className="z-50 flex max-h-[80dvh] w-60 flex-col overflow-y-auto rounded-xl border border-border-bright bg-surface-1 p-2 text-sm shadow-xl"
						>
							{back(true)}
							<div className="hidden max-[380px]:block">
								{top(views[1], true)}
								{top(views[2], true)}
							</div>
							<div className="flex items-center justify-between min-[920px]:hidden">
								{trialButton}
								{refreshButton}
							</div>
							<Button
								variant="ghost"
								className="min-h-11 justify-start"
								onClick={() => {
									setMenu(false);
									setSourcesOpen(true);
								}}
							>
								数据来源、回执与标注
							</Button>
						</Popover.Content>
					</Popover.Portal>
				</Popover.Root>
			</header>
			<TrialBar expanded={trialOpen} />
			<div className="mx-auto flex min-h-0 w-full max-w-[1680px] flex-1 flex-col">
				{offline && (
					<p role="alert" className="p-2 text-sm text-status-orange">
						连接中断，待重新核对
					</p>
				)}
				<main
					data-testid="inbox-main"
					className="flex min-h-0 flex-1 divide-x divide-border-bright overflow-hidden bg-surface-1"
				>
					{(!mobile || showList) && (
						<nav
							aria-hidden={modal || undefined}
							aria-label="收件箱"
							className="w-full shrink-0 space-y-1 overflow-auto bg-surface-0 p-2 min-[769px]:w-[25%] min-[769px]:max-w-[300px]"
						>
							<div className="flex items-center justify-between gap-2 px-3 py-2">
								<strong>收件箱</strong>
								{page && page.projects?.length > 1 && (
									<select
										aria-label="项目"
										className="min-w-0 max-w-36 rounded bg-surface-2 p-2 text-sm"
										value={request.workspaceId ?? ""}
										onChange={(event) => {
											setOriginMessage(null);
											setPart(null);
											setRequest({
												section: page.section,
												filter: page.filter,
												workspaceId: event.target.value || undefined,
											});
											setTarget(null);
											setItem(null);
											history.replaceState(history.state, "", `${location.pathname}?view=cockpit`);
										}}
									>
										<option value="">所有本机项目</option>
										{page.projects.map((p) => (
											<option key={p} value={p}>
												{p}
											</option>
										))}
									</select>
								)}
							</div>
							{page &&
								(Object.keys(sections) as CockpitList["section"][]).map((section) => (
									<div key={section}>
										<button
											type="button"
											aria-expanded={section === page.section}
											onClick={() => openSection(section)}
											className="flex min-h-11 w-full items-center justify-between px-3 text-sm font-semibold hover:bg-surface-2"
										>
											<span>
												{page.filter && section === page.section
													? page.filter === "delivery"
														? "消息送达"
														: "监控交回"
													: sections[section]}
											</span>
											<span className="text-text-secondary">
												{page.filter && section === page.section
													? page.filter === "delivery"
														? filterCount
														: handbackCount
													: sectionCount(page, section, request.workspaceId)}
											</span>
										</button>
										{section === page.section &&
											rows.map((r) => (
												<button
													type="button"
													key={r.itemId}
													aria-current={r.itemId === item?.itemId}
													onClick={() => select(r)}
													className={cn(
														"flex w-full flex-col items-start gap-1 rounded-md border-l-2 px-3 py-3 text-left text-sm [overflow-wrap:anywhere]",
														r.itemId === item?.itemId
															? "border-accent bg-accent/10"
															: "border-transparent hover:bg-surface-2",
													)}
												>
													<span className="line-clamp-2">{r.headline}</span>
													<span className="text-xs text-text-secondary">
														{[r.workspaceId, sources[r.source]].filter(Boolean).join(" · ")}
														{r.revisitAt ? ` · ${new Date(r.revisitAt).toLocaleString()} 再看` : ""}
													</span>
													<Delivery row={r} />
												</button>
											))}
										{section === page.section && (
											<div className="flex justify-around">
												{page.offset > 0 && (
													<Button
														onClick={() =>
															openSection(section, Math.max(0, page.offset - 50), page.filter)
														}
													>
														上一页
													</Button>
												)}
												{page.nextOffset !== null && (
													<Button onClick={() => openSection(section, page.nextOffset ?? 0, page.filter)}>
														下一页
													</Button>
												)}
											</div>
										)}
									</div>
								))}
							<Button
								variant="ghost"
								className="w-full min-h-11 justify-start"
								onClick={() => setSourcesOpen(true)}
							>
								数据来源、回执与标注
							</Button>
						</nav>
					)}
					{(!mobile || !showList) && (
						<div
							ref={detailPane}
							aria-hidden={modal || undefined}
							tabIndex={-1}
							className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto focus:outline-none"
							key={item?.href}
						>
							{originMessage && (
								<Button
									className="mx-3 mt-1 min-h-10 shrink-0 self-start"
									onClick={backToMessage}
									icon={<MessageCircle size={16} />}
								>
									返回对话
								</Button>
							)}
							{error && !item ? (
								<div className="p-6 text-sm" role="alert">
									{error}{" "}
									{!offline && (target?.revision || target?.occurrenceId || target?.conflictId) && (
										<Button onClick={latest}>查看当前版本</Button>
									)}{" "}
									<Button
										onClick={() => {
											openSection("pending");
											setShowList(mobile);
										}}
									>
										回清单
									</Button>
								</div>
							) : item ? (
								<>
									<Detail
										paging={paging}
										onPartChange={setPart}
										item={item}
										move={move}
										readonly={offline || !!error}
										onChange={changed}
									/>
								</>
							) : (
								<div className="grid min-h-60 place-content-center justify-items-center gap-3 p-4 text-sm text-text-secondary">
									<Inbox />
									<p>
										{busy
											? "读取中…"
											: page?.filter
												? page.filter === "delivery"
													? filterCount === "—"
														? "消息送达数据待核对"
														: "暂无送达异常"
													: handbackCount === "—"
														? "监控交回数据待核对"
														: "暂无监控交回"
												: page?.section === "conflicts"
													? conflictEmpty
													: (emptySource ??
														(page?.complete
															? page.section === "pending"
																? "当前没有等你决定的事"
																: `暂无「${sections[page.section]}」事项`
															: "已读取的来源中暂无此类事项"))}
									</p>
								</div>
							)}
						</div>
					)}
					<ConversationDock
						part={part}
						wide={wide}
						open={chatOpen}
						close={closeChat}
						restoreInputId={restoreInputId}
						selected={error || (showList && mobile) ? null : item}
						generation={page ? JSON.stringify([page.generation, lastRefresh.current]) : ""}
						online={!!page && !offline}
						openDetail={openDetail}
						changed={changed}
					/>
				</main>
			</div>
			<Dialog open={sourcesOpen} onOpenChange={setSourcesOpen} contentAriaDescribedBy={undefined}>
				<DialogHeader title="数据来源" />
				<DialogBody>
					{page?.sources.map((s) => (
						<p className="py-2 text-sm" key={JSON.stringify([s.workspaceId, s.source])}>
							{s.workspaceId} {s.source} · {health[s.status]}{" "}
							{s.observedAt ? new Date(s.observedAt).toLocaleTimeString() : ""}
						</p>
					))}
					<RecentReceipts onChange={changed} />
					<Annotations
						move={(href) => {
							setSourcesOpen(false);
							setRequest({});
							move(href);
						}}
						onChange={changed}
						projects={page?.projects ?? []}
					/>
				</DialogBody>
			</Dialog>
		</div>
	);
}
