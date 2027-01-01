import * as Popover from "@radix-ui/react-popover";
import type { CockpitList, CockpitRead, CockpitReceipt, CockpitRow } from "@runtime-contract";
import {
	AppWindow,
	ArrowLeft,
	ChevronLeft,
	ChevronRight,
	ClipboardCheck,
	Compass,
	Ellipsis,
	Inbox,
	List,
	MessageCircle,
	MonitorOff,
	MonitorSmartphone,
	Orbit,
	PanelLeftClose,
	PanelTopClose,
	RefreshCw,
	Send,
	TriangleAlert,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { TrialControls, useTrial } from "@/chief-of-staff/trial";
import { AgentConversationMarkdownContent } from "@/components/detail-panels/agent-conversation-markdown-content";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Dialog, DialogBody, DialogHeader } from "@/components/ui/dialog";
import { useIsMobile } from "@/hooks/use-is-mobile";
import { usePageActive, usePagePortal } from "@/hooks/use-page-activity";
import { useDocumentEvent, useInterval, useMedia } from "@/utils/react-use";
import { CockpitActions, clearAnswerDrafts, hasUnsavedAnswers } from "./actions";
import { Annotations } from "./annotations";
import { ConversationDock, delivery } from "./conversation";
import { cockpitClient, plainClick } from "./entry";
import { Context, localHref, type Mark, Original } from "./evidence";
import { type DetailItem, type Located, peerProblem, type Target, useInbox } from "./inbox";
import { LayoutMenu, useCockpitLayout } from "./layout";
import {
	changedCockpitTarget,
	closeDetached,
	isCockpit,
	isDetached,
	popOutCockpit,
	replaceCockpitLocation,
} from "./navigation";
import { QuestionOptions, QuestionText, splitHeadline } from "./question";
import {
	accessLost,
	confirmPendingPeerRequest,
	lookupReceipt,
	type OnChange,
	pendingPeerRequests,
	readCockpit,
	usePendingPeerCount,
} from "./request";
import { Moment, PendingTime, Purpose, purposes, reasons } from "./timing";
import { TranscriptPane, TranscriptToggle } from "./transcript";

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
	native: "原生提问",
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

function initialTarget(): Target | null {
	const p = new URLSearchParams(location.search);
	const owner = p.has("owner") ? p.get("owner") || "invalid" : undefined;
	if (p.has("conflict"))
		return { owner, itemId: "", conflictId: p.get("conflict") ?? "", revision: p.get("rev") ?? undefined };
	return p.has("item")
		? {
				owner,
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
function detailsLink(row: Located<CockpitRow>, partId?: string) {
	const url = new URL(row.href, location.origin);
	if (partId) url.searchParams.set("part", partId);
	return localHref(url.href, row.owner);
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
	collapse,
	clearance,
	onFooterResize,
	paging,
	onPartChange,
	device,
	item,
	onChange,
	readonly,
	move,
}: {
	clearance: number;
	collapse: ReactNode;
	onFooterResize: (height: number) => void;
	paging: ReactNode;
	move: (href: string) => void;
	onPartChange: (part: string) => void;
	item: DetailItem;
	device?: string;
	onChange: OnChange;
	readonly: boolean;
}) {
	const [footer, setFooter] = useState<HTMLDivElement | null>(null);
	useEffect(() => {
		if (!footer) return;
		const resize = () => onFooterResize(footer.offsetHeight);
		const observer = new ResizeObserver(resize);
		observer.observe(footer);
		resize();
		return () => {
			observer.disconnect();
			onFooterResize(0);
		};
	}, [footer, onFooterResize]);
	const [mark, setMark] = useState<Mark | null>(null);
	const active = usePageActive();
	const lastPart = useRef<string | null>(null);
	const part = active ? new URLSearchParams(location.search).get("part") : lastPart.current;
	useEffect(() => {
		lastPart.current = part;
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
	const isQuestion = item.source === "ask" || item.source === "native";
	const { title, body } = isQuestion ? splitHeadline(item.headline) : { title: item.headline, body: "" };
	const extra = item.question && item.question !== item.headline ? item.question : "";
	const background = [body, extra].filter(Boolean).join("\n\n");
	// 长背景全文放在选项后。表前保留短首段，并摘出后续明示限制和代价的原段落，不改写选择条件。
	const [lead = "", ...rest] = background.split(/\n\s*\n/u);
	const defer = item.orderedQuestions.some((q) => q.options.length) && background.length > 160;
	const brief = !defer ? background : lead.length <= 150 ? lead : "";
	const tail = !defer ? "" : brief ? rest.join("\n\n") : background;
	const constraints = tail
		.split(/\n\s*\n/u)
		.filter((line) =>
			/限制|代价|风险|前提|仅限|不得|不允许|不能|不可|必须|上限|至少|最多|不超过|\b(?:must|cost|risk|only)\b/iu.test(
				line,
			),
		)
		.join("\n\n");
	return (
		<article className="flex min-h-0 min-w-0 flex-1 flex-col text-sm [overflow-wrap:anywhere]">
			<div
				style={clearance ? { paddingBottom: clearance, scrollPaddingBottom: clearance } : undefined}
				className="min-h-0 flex-1 space-y-2 overflow-y-auto px-3 py-3 md:px-4"
			>
				<div className="flex flex-wrap items-center gap-2 text-xs text-text-secondary">
					<span className="rounded bg-status-blue/10 px-2 py-1 font-medium text-status-blue">
						{item.waitingOn && item.section === "pending" ? `在等${item.waitingOn}` : sections[item.section]}
					</span>
					<span className="min-w-0 [overflow-wrap:anywhere]">
						<Purpose row={item} />
						{[
							device,
							sources[item.source] === sections[item.section] ? null : sources[item.source],
							item.workspaceId,
							item.taskId,
						]
							.filter(Boolean)
							.join(" · ")}
					</span>
					<Delivery row={item} />
					{item.section === "pending" && <PendingTime row={item} />}
					<div className="ml-auto flex items-center gap-1">
						<div className="min-[1280px]:hidden">{paging}</div>
						{collapse}
					</div>
				</div>
				<h1 className="whitespace-pre-wrap text-lg font-semibold leading-snug">
					{isQuestion ? <QuestionText text={title} /> : title}
				</h1>
				{(brief || constraints) && (
					<div className={cn("space-y-1", defer && "max-h-[21dvh] overflow-y-auto")}>
						{brief && <AgentConversationMarkdownContent content={brief} promptPreview />}
						{constraints && (
							<div className="border-l-2 border-status-orange pl-2">
								<AgentConversationMarkdownContent content={constraints} promptPreview />
							</div>
						)}
					</div>
				)}
				{tail && (
					<button
						type="button"
						onClick={() => document.getElementById("question-background")?.focus()}
						className="text-xs text-status-blue underline"
					>
						查看选项后的完整背景与限制 ↓
					</button>
				)}
				{item.historical && (
					<div className="flex items-center gap-2 text-xs text-text-secondary">
						<span>
							{item.capabilities.includes("comment") ? "历史修订" : "只读"} · {item.sourceStatus}
						</span>
						{(item.currentRevision || item.source === "decision") && (
							<Button
								size="sm"
								onClick={() =>
									move(
										localHref(
											`${location.pathname}?view=cockpit&item=${encodeURIComponent(item.itemId)}`,
											item.owner,
										),
									)
								}
							>
								查看当前版本
							</Button>
						)}
					</div>
				)}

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
				{tail && (
					<section id="question-background" tabIndex={-1} className="space-y-2 border-t border-border-bright pt-3">
						<h2 className="font-semibold">背景与限制</h2>
						<AgentConversationMarkdownContent content={tail} promptPreview />
					</section>
				)}
				<section className="rounded-lg border border-border-bright">
					<h2 className="flex items-center gap-2 border-b border-border bg-surface-2 px-3 py-2 font-semibold">
						<ClipboardCheck size={16} />
						核验材料
						<span className="ml-auto text-xs font-normal text-text-secondary">
							{item.confidence ?? item.sourceStatus}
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
										replaceCockpitLocation(detailsLink(item, e.partId));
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
										<span className="whitespace-pre-wrap">{e.text}</span>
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
					{item.conversationSessionId && <p>会话编号　{item.conversationSessionId}</p>}
					{item.askedAt != null && (
						<p>
							提问时间　
							<Moment at={item.askedAt} />
						</p>
					)}
					{item.section === "pending" && (
						<p>
							最近归队　
							{item.pendingReturn ? (
								<>
									{reasons[item.pendingReturn.reason]} <Moment at={item.pendingReturn.at} />
								</>
							) : (
								"未知（无可核对记录）"
							)}
						</p>
					)}
					{item.source === "monitor" && (
						<p>
							首次发现　
							<Moment at={item.firstDetectedAt} />
						</p>
					)}
					{(item.source === "monitor" || item.detectedAt != null) && (
						<p>
							本次发现　
							<Moment at={item.detectedAt} />
						</p>
					)}
					{item.earliestSignAt != null && (
						<p>
							最早迹象　
							<Moment at={item.earliestSignAt} />
						</p>
					)}
					<p>
						本次观察　
						<Moment at={item.observedAt} />
					</p>
					<p>来源现状　{item.sourceStatus}</p>
				</details>
			</div>
			<div
				data-testid="decision-actions"
				className="@container max-h-1/2 shrink-0 overflow-y-auto border-t border-border bg-surface-1 px-2 pt-1 pb-[max(.25rem,env(safe-area-inset-bottom))] empty:hidden md:px-4"
				ref={setFooter}
			/>
		</article>
	);
}
// 提交和订阅可能同时断开。即使详情被卸载，核对入口也由页面保留。
function PendingResults({
	disabledDevice,
	owner,
	label,
	online,
	onChange,
}: {
	owner: string;
	label: string;
	online: boolean;
	disabledDevice: boolean;
	onChange: OnChange;
}) {
	const count = usePendingPeerCount(owner);
	const [checked, setChecked] = useState<CockpitReceipt>();
	const [checking, setChecking] = useState(false);
	const [missed, setMissed] = useState(false);
	const inFlight = useRef(false);
	const check = useCallback(async () => {
		if (inFlight.current) return;
		inFlight.current = true;
		setChecking(true);
		setMissed(false);
		let found = false;
		try {
			for (const { key, itemId, requestId } of pendingPeerRequests(owner)) {
				try {
					const receipt = await lookupReceipt(owner, itemId, requestId);
					if (receipt) {
						confirmPendingPeerRequest(key, receipt);
						setChecked(receipt);
						found = true;
					} else setMissed(true);
				} catch (e) {
					if (accessLost(e)) {
						onChange("accessLost");
						break;
					}
					setMissed(true);
				}
			}
		} finally {
			inFlight.current = false;
			setChecking(false);
			if (found) onChange();
		}
	}, [owner, onChange]);
	const last = useRef(online);
	useEffect(() => {
		if (online && !last.current) void check();
		last.current = online;
	}, [check, online]);
	if (!count && !checked) return null;
	return (
		<div role="status" className="flex flex-wrap items-center gap-x-2 px-3 py-1">
			<span className="truncate">
				{label} ·{" "}
				{count
					? `${count} 项结果未知，请勿重发`
					: checked?.result === "cancelled"
						? "未受理，已取消"
						: checked?.result === "superseded"
							? "已由终端取代"
							: `已核对回执 · ${(checked && delivery[checked.deliveryOutcome]) || "已记录"}`}
			</span>
			{count > 0 && checked && <span>部分已核对</span>}
			{count > 0 && missed && disabledDevice && (
				<span>未查到回执，请稍后核对。查看原事项前请在数据来源中恢复该设备。</span>
			)}
			{count > 0 && missed && !disabledDevice && (
				<a className="shrink-0 underline" href={pendingPeerRequests(owner)[0]?.href}>
					未查到，查看原事项
				</a>
			)}
			{count ? (
				<button
					className="shrink-0 underline"
					type="button"
					disabled={(!online && !disabledDevice) || checking}
					onClick={() => void check()}
				>
					{checking ? "核对中" : "核对处理结果"}
				</button>
			) : (
				<button className="shrink-0 underline" type="button" onClick={() => setChecked(undefined)}>
					知道了
				</button>
			)}
		</div>
	);
}
function RecentReceipts({ onChange, owner }: { onChange: OnChange; owner?: string }) {
	const [records, setRecords] = useState<CockpitReceipt[]>([]);
	const [unresolved, setUnresolved] = useState(false);
	useEffect(() => {
		let active = true;
		void readCockpit((c) => c.listRecentHandlingRequests.mutate(), false, owner)
			.then(async (r) => {
				if (!active || !Array.isArray(r)) return;
				setRecords(r);
				if (!owner) return;
				for (const { key, itemId, requestId } of pendingPeerRequests(owner)) {
					const receipt = await lookupReceipt(owner, itemId, requestId);
					if (!active) return;
					if (!receipt) {
						setUnresolved(true);
						continue;
					}
					confirmPendingPeerRequest(key, receipt);
					setRecords((prev) => [receipt, ...prev.filter((value) => value.requestId !== requestId)]);
				}
			})
			.catch((error) => {
				if (active && accessLost(error)) onChange("accessLost");
				else if (active) setUnresolved(true);
			});
		return () => {
			active = false;
		};
	}, [onChange, owner]);
	const names = {
		answer: "回答",
		hold: "稍后再定",
		noOpinion: "保留中立",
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
			{unresolved && <p className="text-status-orange">部分结果未知，请稍后再核对，勿重发。</p>}
			{records.map((r) => (
				<a
					key={r.recordId}
					className="block py-2 hover:underline"
					href={localHref(
						`?view=cockpit&item=${encodeURIComponent(r.itemId)}&occ=${encodeURIComponent(r.occurrenceId)}&rev=${encodeURIComponent(r.revision)}`,
						owner,
					)}
				>
					{new Date(r.recordedAt).toLocaleString()} ·{" "}
					{r.kind === "resume" && r.seenStatus ? "重新打开" : names[r.kind]} ·{" "}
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
		pending: ["任务提问", "原生提问", "Codex 会话", "监控", "处理记录", "停止状态"],
		notice: ["巡查", "监控"],
		review: ["巡查", "Review", "任务提问", "原生提问", "Codex 会话", "监控", "处理记录", "停止状态"],
		held: ["监控", "任务提问", "停止状态", "原生提问", "Codex 会话", "处理记录"],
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
	useEffect(() => {
		if (isCockpit()) document.title = "驾驶舱 · Kanban";
	}, []);
	const active = usePageActive();
	const portal = usePagePortal();
	const mobile = useIsMobile();
	const trial = useTrial();
	const [trialOpen, setTrialOpen] = useState(false);
	const [menu, setMenu] = useState(false);
	const [sourcesOpen, setSourcesOpen] = useState(false);
	const wide = useMedia(
		"(min-width: 1100px)",
		typeof window.matchMedia === "function" && window.matchMedia("(min-width: 1100px)").matches,
	);
	const layout = useCockpitLayout(wide, mobile);
	const { reveal } = layout;
	const [openAtStart] = useState(() => {
		// 弹窗和历史恢复会携带自动定位的事项 URL，继续使用用户已保存的布局。
		if (mobile || isDetached() || !initialTarget()) return false;
		const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
		return navigation?.name !== location.href || navigation.type === "navigate";
	});
	useEffect(() => {
		if (openAtStart) reveal();
	}, [openAtStart, reveal]);
	const [footerHeight, setFooterHeight] = useState(0);
	const cockpit = useRef<HTMLDivElement>(null);
	// 手机软键盘只缩小视觉视口，100dvh 仍可能延伸到键盘后。缩放时保留浏览器的平移行为。
	useEffect(() => {
		const viewport = window.visualViewport;
		const root = cockpit.current;
		if (!root || !viewport || !mobile || !active) return;
		let frame = 0;
		let previousHeight = window.innerHeight;
		const update = (event?: Event) => {
			const compact = viewport.scale === 1 && viewport.height < window.innerHeight - 1;
			root.style.height = compact ? `${viewport.height}px` : "";
			root.style.top = compact ? `${viewport.offsetTop}px` : "";
			if (event?.type === "scroll") return;
			const shrinking = viewport.height < previousHeight - 1;
			previousHeight = viewport.height;
			cancelAnimationFrame(frame);
			if (compact && shrinking)
				frame = requestAnimationFrame(() => {
					const field = document.activeElement;
					if (field instanceof HTMLTextAreaElement && root.contains(field) && field.closest("article")) {
						field.scrollIntoView({ block: "nearest", inline: "nearest" });
					}
				});
		};
		update();
		viewport.addEventListener("resize", update, true);
		viewport.addEventListener("scroll", update, true);
		return () => {
			cancelAnimationFrame(frame);
			root.style.height = "";
			root.style.top = "";
			viewport.removeEventListener("resize", update, true);
			viewport.removeEventListener("scroll", update, true);
		};
	}, [active, mobile]);
	const [agentArea, setAgentArea] = useState<HTMLDivElement | null>(null);
	const [clearance, setClearance] = useState(0);
	const [chatOpen, setChatOpen] = useState(false);
	const chatTrigger = useRef<HTMLButtonElement>(null);
	const [originMessage, setOriginMessage] = useState<string | null>(null);
	const [restoreInputId, setRestoreInputId] = useState<string | null>(null);
	const [part, setPart] = useState(() => new URLSearchParams(location.search).get("part"));
	const detailPane = useRef<HTMLDivElement>(null);
	const focusOnArrival = useRef(false);

	function closeChat() {
		setChatOpen(false);
		setRestoreInputId(null);
		requestAnimationFrame(() => chatTrigger.current?.focus());
	}
	function backToMessage() {
		setRestoreInputId(originMessage);
		setOriginMessage(null);
		setChatOpen(true);
	}

	const [request, setRequest] = useState<CockpitRead>({});
	const [feedback, setFeedback] = useState("");
	const conflict = useRef<Pick<DetailItem, "owner" | "itemId" | "revision"> | undefined>(undefined);
	const [target, setTarget] = useState(initialTarget);
	// 只有从链接抵达才让列表定位。行内选中不改变取景，也不重启各端订阅。
	const [anchor, setAnchor] = useState(initialTarget);
	const [item, setItem] = useState<DetailItem | null>(null);
	const [error, setError] = useState("");
	const [showList, setShowList] = useState(false);
	const showInbox = mobile ? showList : layout.visible.includes("inbox");
	const showDetail = mobile ? !showList : layout.visible.includes("detail");
	const onlyInbox = showInbox && !showDetail && !(wide && layout.transcript);
	const [refresh, setRefresh] = useState(0);
	// 新到达的事项也要从当前时刻算起，不能沿用上一次分钟刻度。
	const [, setTick] = useState(0);
	const tick = useCallback(() => setTick((n) => n + 1), []);
	useInterval(tick, active && showInbox ? 60000 : null);
	useDocumentEvent("visibilitychange", active && showInbox ? tick : null);
	const now = Date.now();
	const [change, setChange] = useState(0);

	const lastOnPage = useRef(false);
	const [busy, setBusy] = useState(true);
	const [denied, setDenied] = useState(false);
	const accessVersion = useRef(0);
	const changed = useCallback<OnChange>((reason, subject) => {
		if (reason !== "accessLost") {
			if (reason === "conflict") conflict.current = subject;
			setChange((n) => n + 1);
			return;
		}
		// 同一会话的任何一处明确拒绝都要遮蔽已读内容，旧请求迟到时不得再显示。
		accessVersion.current++;
		clearAnswerDrafts();
		setDenied(true);

		setItem(null);
		setRestoreInputId(null);
		setSourcesOpen(false);
		setChatOpen(false);
		setBusy(false);
	}, []);
	useEffect(() => {
		function protectDraft(event: BeforeUnloadEvent) {
			if (hasUnsavedAnswers()) event.preventDefault();
		}
		window.addEventListener("beforeunload", protectDraft);
		return () => {
			window.removeEventListener("beforeunload", protectDraft);
			clearAnswerDrafts();
		};
	}, []);

	const {
		page,
		slices,
		host,
		hostProblem,
		offline,
		waiting,
		lookupFailed,
		directoryReady,
		toggleDevice,
		saving,
		deviceError,
	} = useInbox(request, anchor, refresh, change, denied, changed);
	const paired = slices.length > 1;
	// 其他浏览器也可能停用当前设备，清掉旧链接与带设备限定的项目筛选。
	useEffect(() => {
		if (
			!active ||
			!slices.some(
				(s) =>
					s.disabled &&
					(s.id === target?.owner || s.id === anchor?.owner || request.workspaceId?.startsWith(`${s.id}~`)),
			)
		)
			return;
		setTarget(null);
		setAnchor(null);
		setItem(null);
		setPart(null);
		setError("");
		setFeedback("");
		setOriginMessage(null);
		replaceCockpitLocation(`${location.pathname}?view=cockpit`);
		setRequest({ section: request.section, filter: request.filter });
	}, [active, slices, target, anchor, request]);
	const label = (owner?: string) => (paired ? slices.find((s) => s.id === (owner ?? ""))?.label : undefined);
	const projectLabel = (key: string) => {
		const [first, second] = key.split("~");
		return [label(second ? first : undefined), second ?? first].join(" · ");
	};
	useEffect(() => {
		if (denied) return;
		function sync() {
			if (!isCockpit() || !changedCockpitTarget()) return;
			const next = initialTarget();
			if (next && !mobile) reveal();
			setAnchor(next);
			setTarget(next);
			setPart(new URLSearchParams(location.search).get("part"));
			setOriginMessage(null);
			setRequest({});
		}
		window.addEventListener("popstate", sync);
		return () => window.removeEventListener("popstate", sync);
	}, [denied, mobile, reveal]);

	const [retryDetail, setRetryDetail] = useState(0);

	const first = lastOnPage.current ? page?.rows.at(-1) : page?.rows[0];
	const selected = target ?? first;
	const selectedSource = slices.find((s) => s.id === (selected?.owner ?? ""));
	const selectedFailure = selectedSource?.error;
	const selectedPage = selectedSource?.page;
	const selectedLabel = selectedSource?.label;
	const unavailable = directoryReady && !selectedSource;
	const loading = waiting || (!page && !offline);
	useEffect(() => {
		if (!active || denied) return;
		if (selectedSource?.disabled) return;
		if (target?.owner && (selectedFailure || unavailable)) {
			setItem(null);
			setError(`${selectedLabel ?? target.owner.slice(0, 16)} · 所属设备暂不可用，请核对连接和权限。`);
			setBusy(false);
			return;
		}
		if (loading) return;
		if (!selected) {
			setItem(null);
			setBusy(false);
			return;
		}
		const owner = selected.owner;
		if (owner && !selectedPage) return;
		let current = true;
		let retryTimer: number | undefined;
		const access = accessVersion.current;
		setBusy(true);
		const part = new URLSearchParams(location.search).get("part") ?? undefined;
		async function load(row: Located<CockpitRow> | Target) {
			const conflictId = target?.conflictId;
			const pending = conflict.current;
			const resolving =
				pending && pending.itemId === row.itemId && pending.owner === owner && pending.revision === row.revision;
			const detail =
				conflictId !== undefined
					? /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,159}$/.test(conflictId) &&
						(!target?.revision || target.revision.length <= 160) &&
						(!part || part.length <= 160)
						? await readCockpit(
								(c) =>
									c.getConflict.mutate({
										conflictId,
										revision: resolving ? undefined : target?.revision,
										partId: resolving ? undefined : part,
									}),
								false,
								owner,
							)
						: null
					: row.itemId &&
							[row.itemId, row.occurrenceId, row.revision, target?.questionId].every(
								(id) => id === undefined || (id.length > 0 && id.length <= 160),
							)
						? await readCockpit(
								(c) =>
									c.getItem.mutate(
										resolving
											? { itemId: row.itemId }
											: {
													itemId: row.itemId,
													questionId: target?.questionId,
													occurrenceId: row.occurrenceId,
													revision: row.revision,
												},
									),
								false,
								owner,
							)
						: null;
			if (!current || access !== accessVersion.current) return;
			if (resolving) {
				conflict.current = undefined;
				const replacement = detail?.related?.find((r) => r.relation === "改问为");
				if (replacement) {
					setFeedback("问题已更新，请核对新问题。");
					setItem(null);
					replaceCockpitLocation(localHref(replacement.href, owner));
					setAnchor(initialTarget());
					setTarget(initialTarget());
					return;
				}
				setFeedback(
					detail?.revision !== row.revision
						? "问题已更新，请核对新问题。"
						: detail?.section === "handled"
							? "已在别处处理"
							: "事项已变化，请核对最新版。",
				);
			}
			lastOnPage.current = false;
			const located = detail ? { ...detail, owner } : null;
			if (
				located &&
				target &&
				((target.conflictId && !target.itemId) ||
					(!request.filter && located.section !== (request.section ?? "pending")))
			) {
				// 进入新分区时改为定位当前事项，不能让之前点过的深链决定另一台的分区。
				setAnchor({ owner, itemId: located.itemId, conflictId: located.conflictId });
			}
			if ((!target?.revision || resolving || (target.conflictId && !target.itemId)) && located) {
				setTarget({
					owner,
					itemId: located.itemId,
					occurrenceId: located.occurrenceId,
					revision: located.revision,
					conflictId: located.conflictId,
				});
				replaceCockpitLocation(detailsLink(located, part));
			}
			setItem(located);
			setError(!detail ? "原位置不可用，事项可能已经更新。" : "");
			if (target && detail && !request.filter && detail.section !== (request.section ?? "pending"))
				setRequest({ section: detail.section, workspaceId: request.workspaceId });
		}
		void load(selected)
			.catch((err) => {
				if (!current || access !== accessVersion.current) return;
				if (accessLost(err)) changed("accessLost");
				else {
					setItem(null);
					retryTimer = window.setTimeout(() => {
						if (!document.hidden) setRetryDetail((v) => v + 1);
					}, 10000);
					setError(
						owner
							? `${selectedLabel ?? owner} · ${peerProblem(err)}，暂时无法读取事项。`
							: "暂时无法读取事项，请刷新。",
					);
				}
			})
			.finally(() => {
				if (current) setBusy(false);
			});
		return () => {
			current = false;
			window.clearTimeout(retryTimer);
		};
	}, [
		active,
		retryDetail,
		target,
		unavailable,
		selectedSource?.disabled,
		selectedFailure,
		selectedLabel,
		selected,
		selectedPage,
		loading,
		change,
		denied,
		offline,
		request,
		changed,
	]);
	const move = (href: string, onPage = false) => {
		if (!isCockpit()) return;
		if (!mobile && !showDetail) reveal();
		focusOnArrival.current = false;
		setError("");
		setFeedback("");
		conflict.current = undefined;
		setShowList(false);
		setOriginMessage(null);
		setItem(null);
		replaceCockpitLocation(href);
		if (!onPage) setAnchor(initialTarget());
		else if (anchor) {
			setAnchor(null);
			if (page) setRequest({ ...request, section: page.section, offset: page.offset });
		}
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
		if (!active || !focusOnArrival.current || !originMessage || busy || (!item && !error)) return;
		focusOnArrival.current = false;
		if (!part || !document.getElementById(`part-${part}`)) detailPane.current?.focus({ preventScroll: true });
	}, [active, originMessage, item, part, error, busy]);
	const select = (r: Located<CockpitRow>) => move(detailsLink(r), true);
	function latest() {
		if (!target) return;
		const p = new URLSearchParams({ view: "cockpit" });
		if (target.owner) p.set("owner", target.owner);
		if (target.conflictId) p.set("conflict", target.conflictId);
		else p.set("item", target.itemId);
		move(`${location.pathname}?${p}`);
	}
	const status = (name: string) => {
		const matching = page?.sources.filter((s) => s.source === name || s.source === "项目目录") ?? [];
		if (matching.some((s) => s.status === "unavailable" || s.status === "partial")) return "unavailable";
		return (
			matching.find((s) => s.source === name && s.status === "ok")?.status ??
			matching.find((s) => s.source === name)?.status
		);
	};
	const conflictState = status("已知矛盾");
	const conflictEmpty =
		conflictState === "ok"
			? "暂无有依据的矛盾"
			: conflictState === "uninitialized"
				? "已知矛盾尚未接入"
				: "已知矛盾暂不可读";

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
	const index = rows.findIndex((r) => r.itemId === item?.itemId && r.owner === item?.owner);
	const navigate = (delta: number) => {
		if (!mobile && !showDetail) reveal();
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
		replaceCockpitLocation(`${location.pathname}?view=cockpit`);
		setFeedback("");
		setError("");
		conflict.current = undefined;
		setAnchor(null);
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
	const modal = active && chatOpen && !wide;
	const collapseDetail = !mobile && !layout.only && (
		<Button
			variant="ghost"
			size="sm"
			className="shrink-0 self-end"
			title="收起事项详情"
			aria-label="收起事项详情"
			icon={<PanelTopClose size={16} />}
			onClick={() => layout.toggle("detail")}
		/>
	);

	const deviceProblem = !!deviceError || lookupFailed || offline || slices.some((s) => s.error);
	const deviceLabel = deviceProblem ? "设备连接异常，查看详情" : "设备与数据来源";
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
			count: page ? sectionCount(page, "conflicts", request.workspaceId) : "—",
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
					inMenu ? "w-full justify-start px-3" : small && "max-[460px]:hidden",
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
	const total = page?.filter
		? page.filter === "delivery"
			? filterCount
			: handbackCount
		: page
			? sectionCount(page, page.section, request.workspaceId)
			: "—";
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
	function canLeave() {
		return (
			!hasUnsavedAnswers() ||
			window.confirm("有答复草稿尚未保存，可能包括之前查看的事项。继续切换可能丢失草稿，仍要继续吗？")
		);
	}
	const back = (label = false) => (
		<a
			href={location.pathname}
			className={cn(
				"flex h-11 shrink-0 items-center hover:bg-surface-3",
				label ? "gap-2 px-3 min-[1000px]:hidden" : "w-11 justify-center",
			)}
			aria-label="返回看板"
			onClick={(event) => {
				if (!plainClick(event)) return;
				if (!history.state?.fromBoard && !canLeave()) {
					event.preventDefault();
					return;
				}
				if (closeDetached()) {
					event.preventDefault();
					return;
				}
				if (history.state?.fromBoard) {
					event.preventDefault();
					history.back();
				}
			}}
		>
			<ArrowLeft size={18} />
			{label && "返回看板"}
		</a>
	);
	const popOutButton = !isDetached() && (
		<Button
			variant="ghost"
			className="min-h-11 min-w-11"
			title="弹出独立窗口"
			aria-label="弹出独立窗口"
			icon={<AppWindow size={18} />}
			onClick={() => {
				setMenu(false);
				if (canLeave()) popOutCockpit();
			}}
		>
			<span className="min-[1000px]:hidden">弹出独立窗口</span>
		</Button>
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
				void cockpitClient(true)
					.then(() => setRefresh((n) => n + 1))
					.catch((e) => {
						if (accessLost(e)) changed("accessLost");
						else setRefresh((n) => n + 1);
					});
			}}
			icon={<RefreshCw size={16} className={busy ? "animate-spin" : ""} />}
		/>
	);
	return (
		<div
			ref={cockpit}
			className={cn("flex h-dvh flex-col bg-surface-0 text-text-primary", mobile && "fixed inset-x-0 top-0")}
		>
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
				<div className="hidden min-[1280px]:flex">{paging}</div>
				<div className="hidden items-center min-[1180px]:flex">
					{trialButton}
					{refreshButton}
				</div>
				<div className="hidden min-[1000px]:flex">{popOutButton}</div>
				{active && !mobile && <LayoutMenu layout={layout} />}
				<TranscriptToggle
					expanded={layout.transcript}
					toggle={layout.toggleTranscript}
					disabled={wide && layout.only && layout.transcript}
				/>
				<Button
					variant="ghost"
					aria-label={deviceLabel}
					title={deviceLabel}
					className={cn("min-h-11 min-w-11", deviceProblem && "text-status-orange!")}
					onClick={() => setSourcesOpen(true)}
					icon={deviceProblem ? <MonitorOff size={18} /> : <MonitorSmartphone size={18} />}
				/>
				<Popover.Root open={active && menu} onOpenChange={setMenu}>
					<Popover.Trigger asChild>
						<Button
							variant="ghost"
							className="min-h-11 min-w-11"
							aria-label="更多"
							icon={<Ellipsis size={19} />}
						/>
					</Popover.Trigger>
					<Popover.Portal container={portal}>
						<Popover.Content
							align="end"
							sideOffset={4}
							collisionPadding={6}
							className="z-50 flex max-h-[80dvh] w-60 flex-col overflow-y-auto rounded-xl border border-border-bright bg-surface-1 p-2 text-sm shadow-xl"
						>
							{back(true)}
							<div className="min-[1000px]:hidden">{popOutButton}</div>
							<div className="hidden max-[460px]:block">
								{top(views[1], true)}
								{top(views[2], true)}
							</div>
							<div className="flex items-center justify-between min-[1180px]:hidden">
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
			<TrialControls trial={trial} expanded={trialOpen} />
			{offline && (
				<p role="alert" className="bg-surface-1 px-3 py-1 text-sm text-status-orange">
					本机连接中断，待重新核对
				</p>
			)}
			<div className="mx-auto flex min-h-0 w-full max-w-[1680px] flex-1 flex-col">
				{feedback && (
					<p role="status" className="px-3 py-1 text-sm text-status-orange">
						{feedback}
					</p>
				)}
				<div className="max-h-16 shrink-0 overflow-auto text-xs text-status-orange">
					{slices
						.filter((s) => s.id)
						.map((s) => (
							<PendingResults
								disabledDevice={s.disabled}
								key={s.id}
								owner={s.id}
								label={s.label}
								online={!!s.page}
								onChange={changed}
							/>
						))}
				</div>
				<main
					ref={layout.measure}
					data-testid="inbox-main"
					className="relative flex min-h-0 flex-1 overflow-hidden bg-surface-1"
				>
					{/* 由宿主划定可移动范围，浮窗本身无需知道清单、顶栏和答题操作的布局。 */}
					<div
						ref={setAgentArea}
						aria-hidden="true"
						className={cn(
							"pointer-events-none absolute right-0 border-none",
							onlyInbox && mobile ? "bottom-0 h-24 max-h-full" : "top-0",
						)}
						style={{
							left: showInbox && !onlyInbox ? layout.sizes.inbox + 1 : 0,
							bottom: showDetail ? footerHeight : 0,
						}}
					/>
					{(!mobile || showInbox) && (
						<nav
							aria-hidden={modal || undefined}
							aria-label="收件箱"
							style={{
								display: showInbox ? undefined : "none",
								width: mobile ? "100%" : layout.sizes.inbox,
								paddingBottom: onlyInbox && !mobile && clearance ? clearance : undefined,
							}}
							className={cn("shrink-0 space-y-1 overflow-auto bg-surface-0 p-2", onlyInbox && mobile && "mb-24")}
						>
							<div className="flex items-center justify-between gap-2 px-3 py-2">
								<strong className="shrink-0">收件箱</strong>
								{!mobile && (
									<Button
										variant="ghost"
										size="sm"
										disabled={layout.only}
										title="收起收件箱"
										aria-label="收起收件箱"
										icon={<PanelLeftClose size={16} />}
										onClick={() => layout.toggle("inbox")}
									/>
								)}
								{page && (page.projects?.length > 1 || request.workspaceId) && (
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
											setAnchor(null);
											setTarget(null);
											setItem(null);
											replaceCockpitLocation(`${location.pathname}?view=cockpit`);
										}}
									>
										<option value="">{paired ? "所有项目" : "所有本机项目"}</option>
										{page.projects.map((p) => (
											<option key={p} value={p}>
												{paired ? projectLabel(p) : p}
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
										{section === "pending" && section === page.section && (
											<p className="px-3 pb-2 text-xs text-text-secondary">按提问或本次发现时间，最早在前</p>
										)}
										{section === page.section &&
											rows.map((r) => (
												<button
													type="button"
													key={JSON.stringify([r.owner, r.itemId])}
													aria-current={r.itemId === item?.itemId && r.owner === item?.owner}
													onClick={() => select(r)}
													className={cn(
														"flex w-full flex-col items-start gap-1 rounded-md border-l-2 px-3 py-3 text-left text-sm [overflow-wrap:anywhere]",
														r.itemId === item?.itemId && r.owner === item?.owner
															? "border-accent bg-accent/10"
															: "border-transparent hover:bg-surface-2",
													)}
												>
													<span className="line-clamp-2">
														{r.source === "ask" || r.source === "native" ? (
															<QuestionText text={splitHeadline(r.headline).title} />
														) : (
															r.headline
														)}
													</span>
													<span
														className={cn("text-xs text-text-secondary", paired && "max-w-full truncate")}
														title={[
															r.questionPurpose && purposes[r.questionPurpose],
															r.taskId && `#${r.taskId}`,
															sources[r.source],
															r.workspaceId,
															label(r.owner),
															r.revisitAt && `${new Date(r.revisitAt).toLocaleString()} 再看`,
														]
															.filter(Boolean)
															.join(" · ")}
													>
														<Purpose row={r} />
														{[
															r.taskId && `#${r.taskId}`,
															sources[r.source],
															r.workspaceId,
															label(r.owner),
														]
															.filter(Boolean)
															.join(" · ")}
														{r.revisitAt ? ` · ${new Date(r.revisitAt).toLocaleString()} 再看` : ""}
													</span>
													{section === "pending" && <PendingTime row={r} now={now} />}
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
					{layout.separator("inbox")}
					{(!mobile || showDetail) && (
						<div
							ref={detailPane}
							style={{ display: showDetail ? undefined : "none" }}
							aria-hidden={modal || undefined}
							tabIndex={-1}
							className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto focus:outline-none"
							key={JSON.stringify([item?.owner, item?.href])}
						>
							{!item && collapseDetail}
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
									{!offline &&
										!selectedFailure &&
										!unavailable &&
										(target?.revision || target?.occurrenceId || target?.conflictId) && (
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
										collapse={collapseDetail}
										clearance={wide && layout.transcript ? 0 : clearance}
										onFooterResize={setFooterHeight}
										key={JSON.stringify([item.owner, item.itemId, item.occurrenceId, item.revision])}
										device={label(item.owner)}
										paging={paging}
										onPartChange={setPart}
										item={item}
										move={move}
										readonly={(!item.owner && offline) || !!error}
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
					{layout.separator("detail")}
					{(wide || layout.transcript) && (
						<TranscriptPane
							expanded={layout.transcript}
							width={layout.sizes.transcript}
							only={wide && layout.only}
							clearance={clearance ? clearance + (showDetail ? footerHeight : 0) : 0}
							item={item}
							wide={wide}
							close={layout.toggleTranscript}
							problem={
								selectedFailure || error || (offline && !item?.owner ? "本机连接中断，请等待重新连接。" : "")
							}
						/>
					)}
				</main>
				<ConversationDock
					trial={trial}
					area={agentArea}
					onClearanceChange={setClearance}
					host={host}
					hostProblem={hostProblem}
					trigger={chatTrigger}
					show={() => {
						setRestoreInputId(null);
						setChatOpen(true);
					}}
					part={part}
					wide={wide}
					open={active && chatOpen}
					close={closeChat}
					restoreInputId={restoreInputId}
					selected={error || (showList && mobile) ? null : item}
					generation={page ? JSON.stringify([page.generation, refresh]) : ""}
					online={!!page && !offline}
					openDetail={openDetail}
					changed={changed}
				/>
			</div>
			<Dialog open={active && sourcesOpen} onOpenChange={setSourcesOpen} contentAriaDescribedBy={undefined}>
				<DialogHeader title="数据来源" />
				<DialogBody>
					{deviceError && (
						<p role="alert" className="px-3 py-1 text-xs text-status-orange">
							{deviceError}
						</p>
					)}
					{lookupFailed && (
						<p role="alert" className="px-3 py-1 text-sm text-status-orange">
							配对设备清单暂不可读
						</p>
					)}
					{slices
						.filter((s) => s.id && s.error)
						.map((s) => {
							let time = 0;
							try {
								time = Number(localStorage.getItem(`cockpit.lastRead.${s.id}`));
							} catch {
								/* 未能保留时间。 */
							}
							return (
								<p role="alert" key={s.id} className="flex items-center gap-2 py-1 text-xs text-status-orange">
									<span className="min-w-0 [overflow-wrap:anywhere]">
										{s.label} · {s.error} ·{" "}
										{time ? `上次读取 ${new Date(time).toLocaleString()}` : "尚无成功读取时间"}
									</span>
									<button
										type="button"
										className="ml-auto min-h-7 shrink-0 px-1 font-medium underline underline-offset-2 disabled:opacity-50"
										disabled={!!saving}
										onClick={() => void toggleDevice(s.id, true)}
									>
										先不看这台
									</button>
								</p>
							);
						})}

					{[...slices]
						.sort((a, b) => Number(b.disabled) - Number(a.disabled))
						.map((source) => (
							<section key={source.id}>
								{paired && (
									<div className="mt-2 flex items-center gap-2">
										<h3 className="min-w-0 flex-1 truncate font-semibold" title={source.label}>
											{source.label}
										</h3>
										{source.disabled && <span className="text-xs text-text-secondary">已停用</span>}
										{source.id && !source.error && (
											<Button
												size="sm"
												variant="ghost"
												disabled={!!saving}
												onClick={() => void toggleDevice(source.id, !source.disabled)}
											>
												{source.disabled ? "恢复" : "先不看这台"}
											</Button>
										)}
									</div>
								)}
								{source.page?.sources.map((s) => (
									<p className="py-2 text-sm" key={JSON.stringify([s.workspaceId, s.source])}>
										{s.workspaceId} {s.source} · {health[s.status]}{" "}
										{s.observedAt ? new Date(s.observedAt).toLocaleTimeString() : ""}
									</p>
								))}
								{source.page && (
									<>
										<RecentReceipts owner={source.id || undefined} onChange={changed} />
										<Annotations
											owner={source.id || undefined}
											move={(href) => {
												setSourcesOpen(false);
												setRequest({});
												move(href);
											}}
											onChange={changed}
											projects={source.page.projects ?? []}
										/>
									</>
								)}
							</section>
						))}
				</DialogBody>
			</Dialog>
		</div>
	);
}
