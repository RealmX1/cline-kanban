import { ArrowRight, GitMerge, Pin } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { usePageActive } from "@/hooks/use-page-activity";
import { reacquireKanbanWebUiPageLoadRequestOriginNonceUnlessAlreadyReplacedSince } from "@/runtime/kanban-web-ui-page-load-request-origin-nonce-store";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { PublicMainConfirmation, RuntimeProjectSummary } from "@/runtime/types";
import { createRandomUuidV4WithInsecureContextFallback } from "@/utils/create-random-uuid-v4-with-insecure-context-fallback";

const collapseAfterMs = 60_000;
const independentRequest = { context: { sendAsIndependentHttpRequest: true } };
type Publication = PublicMainConfirmation & {
	key: string;
	workspaceId: string;
	receivedAt: number;
	project: string;
	device: string;
};
type Source = { workspaceId: string; revision: string; project: string; device: string };
type Batch = { revision: string; requests: Publication[]; failed: boolean };

function canReadConfirmations(project: RuntimeProjectSummary) {
	const peer = project.owningPeerKanbanInstance;
	return (
		project.availability?.status === "available" &&
		(!peer ||
			(peer.grantedPermissionLevel === "act_as_user" &&
				peer.peerProtocolVersionCompatible === true &&
				peer.reachabilityStatus === "reachable"))
	);
}

function confirmationSource(project: RuntimeProjectSummary): Source[] {
	if (!project.publicMainConfirmationRevision || !canReadConfirmations(project)) return [];
	return [
		{
			workspaceId: project.id,
			revision: project.publicMainConfirmationRevision,
			project: project.name,
			device: project.owningPeerKanbanInstance?.displayName ?? "本机",
		},
	];
}

function isForeground() {
	return document.visibilityState === "visible" && document.hasFocus();
}

// 项目推流只通知版本变化。撤权、断线时清空明细。更新中的旧批次仅供已打开的弹窗只读展示。
function useConfirmationBatches(projects: readonly RuntimeProjectSummary[]) {
	const pageActive = usePageActive();
	const [pageId] = useState(createRandomUuidV4WithInsecureContextFallback);
	const lastInput = useRef<number | null>(null);
	const reads = useRef(new Map<string, { revision: string; selection: AbortController }>());
	useEffect(() => {
		if (!pageActive) return;
		const pending = reads.current;
		const record = (event: Event) => {
			if (event.isTrusted && isForeground()) lastInput.current = performance.now();
		};
		const withdraw = () => {
			for (const read of pending.values()) read.selection.abort();
		};
		const onVisibilityChange = () => {
			if (!isForeground()) withdraw();
		};
		const events = ["pointerdown", "keydown", "input", "wheel", "touchstart", "touchmove"];
		for (const name of events) document.addEventListener(name, record, { capture: true, passive: true });
		window.addEventListener("blur", withdraw);
		document.addEventListener("visibilitychange", onVisibilityChange);
		return () => {
			withdraw();
			pending.clear();
			for (const name of events) document.removeEventListener(name, record, true);
			window.removeEventListener("blur", withdraw);
			document.removeEventListener("visibilitychange", onVisibilityChange);
		};
	}, [pageActive]);
	const sources = useMemo(() => projects.flatMap(confirmationSource), [projects]);
	const [batches, setBatches] = useState(new Map<string, Batch>());
	const load = useCallback(
		async (source: Source) => {
			const { workspaceId, revision } = source;
			reads.current.get(workspaceId)?.selection.abort();
			const read = { revision, selection: new AbortController() };
			const { signal } = read.selection;
			reads.current.set(workspaceId, read);
			let items: PublicMainConfirmation[] | null;
			let selection: Promise<PublicMainConfirmation[]> | undefined;
			try {
				// 项目首帧可能先于页面 nonce 到达。共享已在途的签发，签发完成后再核对本次读取是否仍有效。
				await reacquireKanbanWebUiPageLoadRequestOriginNonceUnlessAlreadyReplacedSince(null);
				if (reads.current.get(workspaceId) !== read) return;
				// 明细供所有页面立即使用。只有符合条件的页面并行参选，撤回或落选都不影响手动确认。
				const list = getRuntimeTrpcClient(workspaceId).workspace.listPublicMainConfirmations;
				const details = list.mutate({}, independentRequest);
				const age = lastInput.current === null ? null : Math.floor(performance.now() - lastInput.current);
				if (!signal.aborted && isForeground() && age !== null && age >= 0 && age <= 300_000) {
					selection = list
						.mutate({ pageId, interactionAgeMs: age }, { ...independentRequest, signal })
						.catch(() => []);
				}
				items = await details;
			} catch {
				items = null;
			}
			if (reads.current.get(workspaceId) !== read) return;
			if (!items?.length) read.selection.abort();
			const now = Date.now();
			setBatches((previous) => {
				const prior = previous.get(workspaceId)?.requests;
				const requests = (items ?? []).map((item) => ({
					...item,
					...source,
					autoOpen: selection ? undefined : false,
					key: `${workspaceId}/${item.id}`,
					receivedAt: prior?.find((request) => request.id === item.id)?.receivedAt ?? now,
				}));
				return new Map(previous).set(workspaceId, { revision, requests, failed: items === null });
			});
			if (!selection || !items?.length) return;
			const elected = await selection;
			if (reads.current.get(workspaceId) !== read) return;
			const eligible = !signal.aborted && isForeground();
			// 参选结果只赋予同一请求自动展示资格，不能替换明细或让已移除的请求重新出现。
			setBatches((previous) => {
				const batch = previous.get(workspaceId);
				if (!batch || batch.revision !== revision) return previous;
				const requests = batch.requests.map((item) => ({
					...item,
					autoOpen:
						eligible &&
						elected.some(
							(candidate) =>
								candidate.autoOpen && candidate.id === item.id && candidate.approval === item.approval,
						),
				}));
				return new Map(previous).set(workspaceId, { ...batch, requests });
			});
		},
		[pageId],
	);

	useEffect(() => {
		if (!pageActive) return;
		const ids = new Set(sources.map((source) => source.workspaceId));
		for (const id of reads.current.keys()) {
			if (ids.has(id)) continue;
			reads.current.get(id)?.selection.abort();
			reads.current.delete(id);
			setBatches((previous) => {
				const next = new Map(previous);
				next.delete(id);
				return next;
			});
		}
		for (const source of sources) {
			if (reads.current.get(source.workspaceId)?.revision !== source.revision) void load(source);
		}
	}, [pageActive, sources, load]);

	const requests: Publication[] = [];
	const refreshing: Publication[] = [];
	const unavailable: Source[] = [];
	for (const source of sources) {
		const batch = batches.get(source.workspaceId);
		if (!batch) continue;
		if (batch.revision !== source.revision) {
			refreshing.push(...batch.requests);
			continue;
		}
		if (batch.failed) unavailable.push(source);
		else requests.push(...batch.requests);
	}
	return {
		requests: requests.sort((a, b) => a.receivedAt - b.receivedAt),
		refreshing,
		unavailable,
		retry: () => {
			for (const source of unavailable) void load({ ...source });
		},
	};
}

type Selection = {
	key: string;
	workspaceId: string;
	collapseAt: number | null;
	status: "open" | "sending" | "expired" | "error";
};
type DecisionStatus = Selection["status"] | "refreshing" | "unavailable";

function openRequest({ key, workspaceId }: Publication, automatic: boolean): Selection {
	return { key, workspaceId, status: "open", collapseAt: automatic ? Date.now() + collapseAfterMs : null };
}

export function usePublicMainConfirmations(projects: readonly RuntimeProjectSummary[]) {
	const pageActive = usePageActive();
	const batches = useConfirmationBatches(projects);
	const [resolved, setResolved] = useState<ReadonlySet<string>>(new Set());
	const [selected, setSelected] = useState<Selection | null>(null);
	const offered = useRef(new Set<string>());
	const sending = useRef<string | null>(null);
	const requests = batches.requests.filter((item) => !resolved.has(item.key));
	const authorized = selected && projects.some((p) => p.id === selected.workspaceId && canReadConfirmations(p));
	// 自动弹出和用户从铃铛打开都绑定到同一笔请求。刷新、失效或自动收起均不能让其他目标接替确认按钮。
	useEffect(() => {
		if (!pageActive) return;
		const first = requests.find((item) => item.autoOpen && !offered.current.has(item.key));
		for (const item of requests) if (item.autoOpen !== undefined) offered.current.add(item.key);
		if (!selected && first && isForeground()) setSelected(openRequest(first, true));
		if (authorized === false && selected?.status === "open") setSelected(null);
	}, [pageActive, requests, authorized, selected]);

	// 已经显示的自动弹窗随页面进入后台而收起。手动打开和在途决定不受影响。
	useEffect(() => {
		const collapse = () => {
			if (!pageActive || !isForeground())
				setSelected((item) => (item?.status === "open" && item.collapseAt !== null ? null : item));
		};
		if (!pageActive) collapse();
		document.addEventListener("visibilitychange", collapse);
		window.addEventListener("blur", collapse);
		return () => {
			document.removeEventListener("visibilitychange", collapse);
			window.removeEventListener("blur", collapse);
		};
	}, [pageActive]);
	const current = requests.find((item) => item.key === selected?.key);
	const active = current ?? batches.refreshing.find((item) => item.key === selected?.key);
	// 广播移除请求或连接中断可能先于决定回执。保留在途状态和错误，失权时不再显示任何提交明细。
	let status: DecisionStatus = selected?.status ?? "open";
	if (selected && authorized && !current && (status === "open" || (status === "error" && active))) {
		if (active) status = "refreshing";
		else if (batches.unavailable.some((source) => source.workspaceId === selected.workspaceId))
			status = "unavailable";
		else status = "expired";
	}
	const verifiedKey = useRef<string | undefined>(undefined);
	useLayoutEffect(() => {
		verifiedKey.current = current?.key;
		return () => {
			verifiedKey.current = undefined;
		};
	}, [current?.key]);
	useEffect(() => {
		if (!selected || selected.collapseAt === null) return;
		const timeout = window.setTimeout(
			() => setSelected((value) => (value === selected && !sending.current ? null : value)),
			Math.min(collapseAfterMs, Math.max(0, selected.collapseAt - Date.now())),
		);
		return () => window.clearTimeout(timeout);
	}, [selected]);

	const select = (item: Publication) => {
		if (sending.current) return;
		offered.current.add(item.key);
		setSelected(openRequest(item, false));
	};
	const complete = (key: string) => {
		setResolved((previous) => new Set(previous).add(key));
		setSelected((current) => (current?.key === key ? null : current));
	};
	const dismiss = () => {
		if (sending.current || status === "sending") return;
		if (current && status === "expired") return complete(current.key);
		setSelected(null);
	};
	const decide = async (approved: boolean) => {
		if (!current || !selected || sending.current || (status !== "open" && status !== "error")) return;
		const { key, workspaceId, id, approval } = current;
		// 从此刻起保留弹窗，慢请求及错误反馈均不再触发一分钟自动收起。
		sending.current = key;
		setSelected({ ...selected, collapseAt: null, status: "sending" });
		try {
			await reacquireKanbanWebUiPageLoadRequestOriginNonceUnlessAlreadyReplacedSince(null);
			if (verifiedKey.current !== key) throw new Error("待确认请求已变化。");
			const accepted = await getRuntimeTrpcClient(workspaceId).workspace.decidePublicMainConfirmation.mutate(
				{
					id,
					approval,
					approved,
				},
				independentRequest,
			);
			if (accepted) complete(key);
			else setSelected((current) => (current?.key === key ? { ...current, status: "expired" } : current));
		} catch {
			setSelected((current) => (current?.key === key ? { ...current, status: "error" } : current));
		} finally {
			if (sending.current === key) sending.current = null;
		}
	};
	return {
		requests,
		active,
		status,
		dismiss,
		select,
		decide,
		unavailable: batches.unavailable,
		retry: batches.retry,
		dialogKey: selected?.key,
	};
}

export function PinnedPublication({ request, onOpen }: { request: Publication; onOpen: () => void }) {
	return (
		<button
			type="button"
			onClick={onOpen}
			className="flex w-full items-center gap-2 rounded-md bg-accent/10 px-2 py-2 text-left hover:bg-accent/15 focus-visible:ring-2 focus-visible:ring-border-focus"
		>
			<Pin size={15} className="shrink-0 text-accent" />
			<span className="min-w-0 flex-1">
				<span className="block truncate text-[13px] font-semibold text-text-primary">
					待确认远端推送 · {request.project}
				</span>
				<span className="block truncate text-xs text-text-secondary">
					{request.device} · {request.taskId} · {request.candidate.slice(0, 8)}
				</span>
			</span>
		</button>
	);
}

export function PublicMainConfirmationDialog({
	request,
	status,
	onDismiss,
	onDecide,
}: {
	request: Publication | undefined;
	status: DecisionStatus;
	onDismiss: () => void;
	onDecide: (approved: boolean) => Promise<void>;
}) {
	const sending = status === "sending";
	const expired = status === "expired";
	const disabled = !request || (status !== "open" && status !== "error");
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !sending) onDismiss();
			}}
		>
			<DialogHeader title="确认远端推送" icon={<GitMerge size={16} />} />
			<DialogBody className="space-y-3 text-sm">
				{request ? (
					<>
						<DialogDescription className="text-text-primary">
							将 {request.count} 个提交推送到 <strong>origin/main</strong>
							。所有有权读取该仓库的人都能看到提交内容、说明和作者信息。若仓库公开，任何人都能查看。
						</DialogDescription>
						<div className="space-y-1 rounded-md bg-surface-2 p-3 text-xs">
							<p className="break-words font-semibold">
								{request.device} · {request.project} · {request.taskId}
							</p>
							<p className="break-all text-text-secondary" dir="ltr">
								{request.target}
							</p>
							<p className="flex flex-wrap items-center gap-1 break-all font-mono" dir="ltr">
								<span>{request.base}</span>
								<ArrowRight size={12} className="shrink-0 text-text-secondary" aria-hidden="true" />
								<span className="sr-only"> 到 </span>
								<span>{request.candidate}</span>
							</p>
						</div>
						<p className="text-xs text-text-secondary">
							稍后处理会把请求保留在通知顶部。确认后仍会复核远端主线，请在任务中查看推送结果。
						</p>
						{request.count > request.commits.length && (
							<p className="text-xs text-text-primary">
								仅显示前 {request.commits.length} 个提交。请在任务中核对完整提交范围后再确认。
							</p>
						)}
						<ol aria-label="待推送提交" className="space-y-2 break-words">
							{request.commits.map((commit) => (
								<li key={commit.sha} className="border-t border-border pt-2">
									<bdi>{commit.title}</bdi>
									<p className="text-xs text-text-secondary">
										<code dir="ltr">{commit.sha.slice(0, 12)}</code> · <bdi>{commit.author}</bdi>
									</p>
								</li>
							))}
						</ol>
					</>
				) : (
					<DialogDescription>待确认列表已更新，请在任务中核对推送结果。</DialogDescription>
				)}
			</DialogBody>
			<DialogFooter className="flex-wrap gap-2">
				{(sending || status === "refreshing") && (
					<p role="status" className="w-full text-xs">
						{sending ? "正在提交决定…" : "正在重新核对待确认请求…"}
					</p>
				)}
				{status === "unavailable" && (
					<p className="w-full text-xs text-status-red" role="alert">
						无法更新待确认请求，请从通知顶部重试。
					</p>
				)}
				{(expired || status === "error") && (
					<p className="w-full text-xs text-status-red" role="alert">
						{expired ? "请求已失效或已在其他设备处理。" : "未能确认操作结果，请检查设备连接和权限后重试。"}
					</p>
				)}
				<Button className="max-md:min-h-11" variant="ghost" disabled={sending} onClick={onDismiss}>
					{expired || !request ? "关闭" : "稍后处理"}
				</Button>
				<Button className="max-md:min-h-11" disabled={disabled} onClick={() => void onDecide(false)}>
					拒绝
				</Button>
				<Button
					className="max-md:min-h-11"
					variant="primary"
					disabled={disabled}
					onClick={() => void onDecide(true)}
				>
					确认推送
				</Button>
			</DialogFooter>
		</Dialog>
	);
}
