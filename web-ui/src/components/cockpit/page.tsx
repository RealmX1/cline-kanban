import type { CockpitItem, CockpitList, CockpitRead, CockpitRow, CockpitTarget } from "@runtime-contract";
import {
	ArrowLeft,
	ChevronLeft,
	ChevronRight,
	ClipboardCheck,
	Compass,
	Inbox,
	List,
	MessageCircle,
	RefreshCw,
	TriangleAlert,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Dialog, DialogBody, DialogHeader } from "@/components/ui/dialog";
import { useIsMobile } from "@/hooks/use-is-mobile";
import { cockpitClient } from "./entry";

const sections = { pending: "等你决定", held: "留中", notice: "告知", handled: "已处理", review: "待核对" };
const sources = { native: "任务提问", monitor: "监控", review: "Review" };
const delivery = {
	not_applicable: "",
	pending: "待送",
	delivered: "已送达",
	not_delivered: "没送到",
	unknown: "结果未知 · 请勿重发",
};
const health = { ok: "可读", partial: "部分可读", uninitialized: "尚未初始化", unavailable: "暂不可读" };

function initialTarget(): CockpitTarget | null {
	const p = new URLSearchParams(location.search);
	return p.has("item")
		? { itemId: p.get("item") ?? "", occurrenceId: p.get("occ") ?? undefined, revision: p.get("rev") ?? undefined }
		: null;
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
function Detail({ item }: { item: CockpitItem }) {
	const part = new URLSearchParams(location.search).get("part");
	useEffect(() => {
		if (part) document.getElementById(`part-${part}`)?.focus();
	}, [part]);
	return (
		<article className="min-w-0 space-y-4 p-4 text-sm [overflow-wrap:anywhere] md:p-7">
			<div className="flex flex-wrap items-center gap-2 text-xs text-text-secondary">
				<span className="rounded bg-status-blue/10 px-2 py-1 font-medium text-status-blue">
					{item.waitingOn && item.section === "pending" ? `在等${item.waitingOn}` : sections[item.section]}
				</span>
				<span>{[sources[item.source], item.workspaceId, item.taskId].filter(Boolean).join(" · ")}</span>
				<Delivery row={item} />
			</div>
			<h1 className="whitespace-pre-wrap text-lg font-semibold leading-snug md:text-2xl">{item.headline}</h1>
			{item.question && item.question !== item.headline && <p className="whitespace-pre-wrap">{item.question}</p>}
			{item.orderedQuestions.map((q) => (
				<div className="space-y-1" key={q.decisionQuestionId}>
					{q.questionMarkdown !== item.headline && <p className="font-medium">{q.questionMarkdown}</p>}
					{q.options.map((o) => (
						<p key={o.optionId} className="text-text-secondary">
							· {o.label} {o.description}
						</p>
					))}
				</div>
			))}
			{item.risk && (
				<p className="flex items-start gap-2 rounded-md bg-status-orange/10 p-3 text-status-orange">
					<TriangleAlert size={17} className="shrink-0" />
					{item.risk}
				</p>
			)}
			{item.recommendation && <p className="whitespace-pre-wrap leading-relaxed">建议　{item.recommendation}</p>}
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
									history.replaceState(history.state, "", detailsLink(item, e.partId));
									document.getElementById(`part-${e.partId}`)?.focus();
								}
							}}
							href={detailsLink(item, e.partId)}
							className="text-text-secondary hover:underline"
						>
							{e.label}
						</a>
						<span className="whitespace-pre-wrap">{e.text}</span>
					</div>
				))}
				{!item.evidence.length && <p className="p-3 text-text-secondary">暂未取得核验材料</p>}
			</section>
			{item.nextStep && (
				<p className="leading-relaxed">
					{item.section === "notice" ? "告知 · 无需回答　" : ""}
					{item.nextStep}
				</p>
			)}
			{item.handling && (
				<p role="status" className="text-status-green">
					{item.handling}
				</p>
			)}
			<details className="text-xs leading-6 text-text-secondary">
				<summary className="cursor-pointer">来源与时间</summary>
				<p>
					本次观察　
					<time dateTime={new Date(item.observedAt).toISOString()} title={new Date(item.observedAt).toISOString()}>
						{new Date(item.observedAt).toLocaleString()}
					</time>
				</p>
				<p>原始发现　{item.detectedAt === null ? "未知" : new Date(item.detectedAt).toLocaleString()}</p>
				<p>最早迹象　{item.earliestSignAt === null ? "未知" : new Date(item.earliestSignAt).toLocaleString()}</p>
				<p>来源现状　{item.sourceStatus}</p>
			</details>
		</article>
	);
}
function Placeholder() {
	return (
		<section className="space-y-3 p-5">
			<h2 className="flex items-center gap-2 font-medium">
				<MessageCircle size={17} />
				助理对话
			</h2>
			<p className="text-sm text-text-secondary">对话尚未接入</p>
		</section>
	);
}

export function CockpitPage() {
	const mobile = useIsMobile();
	const [panel, setPanel] = useState<"sources" | "conflict" | "chat" | null>(null);
	const [request, setRequest] = useState<CockpitRead>({});
	const [page, setPage] = useState<CockpitList | null>(null);
	const [target, setTarget] = useState(initialTarget);
	const [item, setItem] = useState<CockpitItem | null>(null);
	const [error, setError] = useState("");
	const [showList, setShowList] = useState(false);
	const [refresh, setRefresh] = useState(0);
	const lastRefresh = useRef(0);
	const lastOnPage = useRef(false);
	const [busy, setBusy] = useState(true);
	useEffect(() => {
		function sync() {
			setTarget(initialTarget());
			setRequest({});
		}
		window.addEventListener("popstate", sync);
		return () => window.removeEventListener("popstate", sync);
	}, []);
	useEffect(() => {
		let current = true;
		setBusy(true);
		async function load() {
			const manual = refresh !== lastRefresh.current;
			const client = await cockpitClient(manual);
			const next = await client.listItems.mutate({
				...request,
				around: target?.itemId && target.itemId.length <= 160 ? target.itemId : undefined,
				refresh: manual,
			});
			const selected = target ?? (lastOnPage.current ? next.rows.at(-1) : next.rows[0]);
			const detail =
				selected?.itemId &&
				[selected.itemId, selected.occurrenceId, selected.revision].every(
					(id) => id === undefined || (id.length > 0 && id.length <= 160),
				)
					? await client.getItem.mutate({
							itemId: selected.itemId,
							occurrenceId: selected.occurrenceId,
							revision: selected.revision,
						})
					: null;
			if (!current) return;
			lastOnPage.current = false;
			lastRefresh.current = refresh;
			setPage(next);
			setItem(detail);
			setError(selected && !detail ? "原位置不可用，事项可能已经更新。" : "");
			if ((!target || !target.revision) && detail) history.replaceState(history.state, "", detailsLink(detail));
			if (target && detail && detail.section !== next.section)
				setRequest({ section: detail.section, workspaceId: request.workspaceId });
		}
		void load()
			.catch(() => {
				if (current) {
					setError("暂时无法读取驾驶舱，请重新连接。");
					setPage(null);
					setItem(null);
				}
			})
			.finally(() => {
				if (current) setBusy(false);
			});
		return () => {
			current = false;
		};
	}, [request, target, refresh]);
	const select = (r: CockpitRow) => {
		setShowList(false);
		setItem(null);
		history.replaceState(history.state, "", detailsLink(r));
		setTarget({ itemId: r.itemId, occurrenceId: r.occurrenceId, revision: r.revision });
	};
	const rows = page?.rows ?? [];
	const index = rows.findIndex((r) => r.itemId === item?.itemId);
	const navigate = (delta: number) => {
		const r = rows[index + delta];
		if (r) select(r);
		else if (page) {
			lastOnPage.current = delta < 0;
			openSection(page.section, delta > 0 ? (page.nextOffset ?? page.offset) : Math.max(0, page.offset - 50));
		}
	};
	const openSection = (section: CockpitList["section"], offset = 0) => {
		history.replaceState(history.state, "", `${location.pathname}?view=cockpit`);
		setTarget(null);
		setItem(null);
		setRequest({ section, offset, version: page?.version, workspaceId: request.workspaceId });
	};
	return (
		<div className="flex h-dvh flex-col bg-surface-0 text-text-primary">
			<header className="flex min-h-12 shrink-0 items-center gap-1 border-b border-border bg-surface-1 px-2 md:gap-3 md:px-5">
				<a
					href={location.pathname}
					className="flex size-11 items-center justify-center hover:bg-surface-3"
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
				</a>
				<Compass size={19} className="hidden text-status-blue md:block" />
				<strong className="text-sm">驾驶舱</strong>
				<span className="flex-1" />
				<Button variant="ghost" size="sm" onClick={() => setPanel("conflict")} icon={<TriangleAlert size={15} />}>
					已知矛盾
				</Button>
				<Button
					variant="ghost"
					className="min-h-11 min-w-11 min-[1100px]:hidden"
					aria-label="助理对话"
					onClick={() => setPanel("chat")}
					icon={<MessageCircle size={17} />}
				/>
				<Button
					variant="ghost"
					aria-label="刷新"
					className="min-h-11 min-w-11"
					onClick={() => setRefresh((n) => n + 1)}
					icon={<RefreshCw size={16} className={busy ? "animate-spin" : ""} />}
				/>
			</header>
			<div className="mx-auto flex min-h-0 w-full max-w-[1500px] flex-1 flex-col md:px-5 md:pb-5">
				<div className="flex shrink-0 items-center gap-2 px-3 py-1.5 text-sm md:py-4">
					{mobile ? (
						<Button
							variant="ghost"
							icon={<List size={17} />}
							onClick={() => setShowList(!showList)}
							className="min-h-11"
						>
							{showList ? "单件" : "清单"}
						</Button>
					) : (
						<strong className="text-lg">收件箱</strong>
					)}
					<button
						type="button"
						className={cn("min-h-8 text-xs", page?.complete ? "text-text-secondary" : "text-status-orange")}
						onClick={() => setPanel("sources")}
					>
						{page ? (page.complete ? `${page.counts.pending} 件等你决定` : "部分来源未就绪") : "来源"}
					</button>
					<div className="ml-auto flex items-center gap-1 tabular-nums">
						{index >= 0 && !showList && (
							<>
								<Button
									variant="ghost"
									aria-label="上一件"
									className="min-h-11"
									disabled={index === 0 && !page?.offset}
									onClick={() => navigate(-1)}
									icon={<ChevronLeft size={17} />}
								/>
								<span className="text-xs">
									{index + 1 + (page?.offset ?? 0)} / {page?.counts[page.section]}
								</span>
								<Button
									variant="ghost"
									aria-label="下一件"
									className="min-h-11"
									disabled={index === rows.length - 1 && !page?.nextOffset}
									onClick={() => navigate(1)}
									icon={<ChevronRight size={17} />}
								/>
							</>
						)}
					</div>
				</div>
				<main className="flex min-h-0 flex-1 divide-x divide-border overflow-hidden border-border-bright bg-surface-1 md:rounded-xl md:border">
					{(!mobile || showList) && (
						<nav
							aria-label="收件箱"
							className="w-full shrink-0 space-y-1 overflow-auto p-2 min-[769px]:w-[28%] min-[769px]:max-w-80"
						>
							{page && page.projects?.length > 1 && (
								<select
									aria-label="项目"
									className="w-full rounded bg-surface-2 p-2 text-sm"
									value={request.workspaceId ?? ""}
									onChange={(event) => {
										setRequest({ section: page.section, workspaceId: event.target.value || undefined });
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
							{page &&
								(Object.keys(sections) as CockpitList["section"][]).map((section) => (
									<div key={section}>
										<button
											type="button"
											aria-expanded={section === page.section}
											onClick={() => openSection(section)}
											className="flex min-h-11 w-full items-center justify-between px-3 text-sm font-semibold hover:bg-surface-2"
										>
											<span>{sections[section]}</span>
											<span className="text-text-secondary">{page.counts[section]}</span>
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
														{r.workspaceId} · {sources[r.source]}
													</span>
													<Delivery row={r} />
												</button>
											))}
										{section === page.section && (
											<div className="flex justify-around">
												{page.offset > 0 && (
													<Button onClick={() => openSection(section, Math.max(0, page.offset - 50))}>
														上一页
													</Button>
												)}
												{page.nextOffset !== null && (
													<Button onClick={() => openSection(section, page.nextOffset ?? 0)}>
														下一页
													</Button>
												)}
											</div>
										)}
									</div>
								))}
						</nav>
					)}
					{(!mobile || !showList) && (
						<div className="min-w-0 flex-1 overflow-y-auto pb-[env(safe-area-inset-bottom)]" key={item?.href}>
							{error ? (
								<div className="p-6 text-sm" role="alert">
									{error}{" "}
									{target?.revision && (
										<Button onClick={() => setTarget({ itemId: target.itemId })}>查看当前版本</Button>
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
								<Detail item={item} />
							) : (
								<div className="grid min-h-60 place-content-center justify-items-center gap-3 p-4 text-sm text-text-secondary">
									<Inbox />
									<p>
										{busy
											? "读取中…"
											: page?.complete
												? page.section === "pending"
													? "当前没有等你决定的事"
													: `暂无「${sections[page.section]}」事项`
												: "已读取的来源中暂无此类事项"}
									</p>
								</div>
							)}
						</div>
					)}
					<aside className="hidden w-[24%] max-w-80 min-[1100px]:block">
						<Placeholder />
					</aside>
				</main>
			</div>
			<Dialog
				open={!!panel}
				onOpenChange={(open) => {
					if (!open) setPanel(null);
				}}
				contentAriaDescribedBy={undefined}
			>
				<DialogHeader title={panel === "sources" ? "数据来源" : panel === "conflict" ? "已知矛盾" : "对话"} />
				<DialogBody>
					{panel === "sources" ? (
						page?.sources.map((s) => (
							<p className="py-2 text-sm" key={JSON.stringify([s.workspaceId, s.source])}>
								{s.workspaceId} {s.source} · {health[s.status]}{" "}
								{s.observedAt ? new Date(s.observedAt).toLocaleTimeString() : ""}
							</p>
						))
					) : panel === "chat" ? (
						<Placeholder />
					) : (
						"尚未接入"
					)}
				</DialogBody>
			</Dialog>
		</div>
	);
}
