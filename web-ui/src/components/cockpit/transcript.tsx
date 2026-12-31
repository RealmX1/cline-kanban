import { BookOpen, PanelRightClose, PanelRightOpen } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { TaskConversationTranscriptDocumentReaderPanel } from "@/components/detail-panels/task-conversation-transcript-document-reader-panel";
import { Button } from "@/components/ui/button";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { usePageActive } from "@/hooks/use-page-activity";
import { useTaskConversationHistory } from "@/hooks/use-task-conversation-history";
import type { RuntimeTaskChatMessage } from "@/runtime/types";
import { useBooleanLocalStorageValue, useJsonLocalStorageValue } from "@/utils/react-use";
import type { DetailItem } from "./inbox";

function normalize(value: string) {
	return value.replace(/\s+/gu, " ").trim();
}

export function findQuestionMessage(
	item: Pick<DetailItem, "orderedQuestions" | "question" | "askedAt">,
	messages: readonly RuntimeTaskChatMessage[],
) {
	const originals = [item.question, ...item.orderedQuestions.map((q) => q.questionMarkdown)].filter(
		(t): t is string => !!t?.trim(),
	);
	const texts = originals.map(normalize);
	const quoted = originals.map((t) => JSON.stringify(t).slice(1, -1));
	const ids = new Set(item.orderedQuestions.map((q) => q.decisionQuestionId));
	let best: { id: string; score: number; distance: number } | undefined;
	for (const message of messages) {
		const display = message.meta?.structuredDecisionDisplay;
		if (
			(message.role !== "assistant" && message.role !== "tool") ||
			message.meta?.toolRole === "result" ||
			display?.pairingRole === "answer_only"
		)
			continue;
		const matches = display?.questions.some((q) => texts.includes(normalize(q.questionText)));
		const content = normalize(message.content);
		const exact = display?.questions.some((q) => ids.has(q.id) && texts.includes(normalize(q.questionText)));
		const score = exact
			? 4
			: matches
				? 3
				: texts.includes(content)
					? 2
					: texts.some((t, i) => t.length >= 8 && (content.includes(t) || message.content.includes(quoted[i]!)))
						? 1
						: 0;
		const distance = item.askedAt == null ? -message.createdAt : Math.abs(item.askedAt - message.createdAt);
		if (score && (!best || score > best.score || (score === best.score && distance <= best.distance)))
			best = { id: message.id, score, distance };
	}
	return best?.id;
}

function Reader({ item, clearance }: { item: DetailItem; clearance: number }) {
	const active = usePageActive();
	const scope = {
		workspaceId: item.owner ? `${item.owner}~${item.workspaceId}` : item.workspaceId,
		workspaceTaskId: item.taskId!,
		taskConversationSessionId: item.conversationSessionId!,
		taskIncarnationCreatedAtEpochMs: item.taskCreatedAt,
	};
	const history = useTaskConversationHistory({
		...scope,
		transcriptReadConsistency: "stable_snapshot",
		// CLI 提问通常在工具参数中，骨架页会把超过 256 字节的工具正文置空。
		detailLevel: item.source === "ask" ? "full" : "skeleton",
		primaryMessageLimit: 20,
	});
	const { page, isLoading, isRefreshing, error, loadOlder, cacheFallbackMode } = history;
	const ref = useRef<HTMLElement | null>(null);
	const visited = useRef(new Set<string>());
	const [position, setPosition] = useState<{ message?: string; filtered?: boolean } | null>(null);
	const question = !!item.question || !!item.orderedQuestions.length;
	const match = position?.message ?? (page && question ? findQuestionMessage(item, page.messages) : undefined);
	useEffect(() => {
		if (
			!active ||
			position ||
			isLoading ||
			isRefreshing ||
			!page?.messages.length ||
			page.availability === "unavailable"
		)
			return;
		// 手动翻页不重新抢走阅读位置。初次查找至多再取两页。
		if (
			question &&
			!match &&
			!error &&
			cacheFallbackMode === "live" &&
			page.nextCursor &&
			visited.current.size < 2 &&
			!visited.current.has(page.nextCursor)
		) {
			visited.current.add(page.nextCursor);
			void loadOlder();
			return;
		}
		const frame = requestAnimationFrame(() => {
			const container = ref.current;
			if (!container) return;
			const target = match && container.querySelector<HTMLElement>('[data-spotlight-message="true"]');
			if (target) {
				container.scrollTop += target.getBoundingClientRect().top - container.getBoundingClientRect().top - 12;
				setPosition({ message: match });
			} else setPosition({ filtered: !!match });
		});
		return () => cancelAnimationFrame(frame);
	}, [active, position, isLoading, isRefreshing, page, match, question, loadOlder, error, cacheFallbackMode]);
	const missing = page?.availability === "unavailable" && !page.notice;
	return (
		<>
			{(missing || error) && (
				<p role="status" className="px-3 py-2 text-xs text-status-orange">
					{item.owner ? "对端会话暂不可读，请核对设备连接、版本和权限。" : "暂时无法读取这条会话。"}
				</p>
			)}
			{position && !position.message && question && (
				<p className="px-3 py-1 text-xs text-text-secondary" role="status">
					{position.filtered
						? "提问被当前阅读筛选隐藏，已转到最新记录。可切换到全部记录查看。"
						: "未在可见记录中定位到提问，已转到最新记录。"}
				</p>
			)}
			<TaskConversationTranscriptDocumentReaderPanel
				{...scope}
				externalHistory={history}
				isVisible={active}
				embeddedMode
				manualSpeechOnly
				reserveCorner={clearance}
				scrollContainerRef={ref}
				spotlightMessageId={position ? position.message : match}
				scrollToLatestRequestNonce={position && !position.message ? 1 : 0}
			/>
		</>
	);
}

export function useTranscriptPane(wide: boolean) {
	const [collapsed, setCollapsed] = useBooleanLocalStorageValue("cockpit.transcript.collapsed", false);
	const [overlay, setOverlay] = useState(false);
	const expanded = wide ? !collapsed : overlay;
	const toggle = () => (wide ? setCollapsed(!collapsed) : setOverlay(!overlay));
	return {
		expanded,
		toggle,
		button: (
			<Button
				aria-label={expanded ? "收起原会话" : "展开原会话"}
				title={expanded ? "收起原会话" : "展开原会话"}
				aria-expanded={expanded}
				variant="ghost"
				className="min-h-11 min-w-11"
				icon={expanded ? <PanelRightClose size={18} /> : <PanelRightOpen size={18} />}
				onClick={toggle}
			/>
		),
	};
}

export function TranscriptPane({
	clearance,
	item,
	wide,
	close,
	problem,
}: {
	clearance: number;
	item: DetailItem | null;
	wide: boolean;
	close: () => void;
	problem?: string;
}) {
	const [size, setSize] = useJsonLocalStorageValue("cockpit.transcript.width", 32);
	const width = Number.isFinite(size) ? Math.min(45, Math.max(24, size)) : 32;
	const content = problem ? (
		<p className="p-4 text-sm text-status-orange">{problem}</p>
	) : item?.workspaceId && item.taskId && item.conversationSessionId ? (
		<Reader
			clearance={wide ? clearance : 0}
			key={JSON.stringify([
				item.owner,
				item.workspaceId,
				item.taskId,
				item.taskCreatedAt,
				item.conversationSessionId,
				item.itemId,
				item.occurrenceId,
				item.revision,
			])}
			item={item}
		/>
	) : (
		<p className="p-4 text-sm text-text-secondary">
			{item ? "这件事项没有关联的原会话。" : "选择事项后查看提问所在的会话。"}
		</p>
	);
	if (!wide)
		return (
			<Dialog
				open
				onOpenChange={(open) => {
					if (!open) close();
				}}
				contentAriaDescribedBy={undefined}
				contentClassName="flex h-[90dvh] flex-col"
			>
				<DialogHeader title="原会话" />
				{content}
			</Dialog>
		);
	return (
		<aside
			aria-label="原会话"
			style={{ width: `${width}%` }}
			className="relative flex min-h-0 min-w-0 shrink-0 flex-col bg-surface-0"
		>
			<button
				type="button"
				aria-label="调整原会话宽度"
				title="拖动或使用左右方向键调整宽度"
				className="absolute -left-1 top-0 z-10 h-full w-2 touch-none cursor-col-resize hover:bg-accent/50 focus-visible:bg-accent/50"
				onPointerDown={(event) => {
					if (event.button === 0) event.currentTarget.setPointerCapture(event.pointerId);
				}}
				onPointerMove={(event) => {
					if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
					const box = event.currentTarget.closest("main")?.getBoundingClientRect();
					if (box?.width) setSize(Math.min(45, Math.max(24, ((box.right - event.clientX) * 100) / box.width)));
				}}
				onKeyDown={(event) => {
					if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
					event.preventDefault();
					setSize(width + (event.key === "ArrowLeft" ? 2 : -2));
				}}
			/>
			<div className="flex h-10 shrink-0 items-center gap-2 border-b border-border pl-3 text-sm font-semibold">
				<BookOpen size={16} className="text-status-blue" />
				原会话
				<span className="min-w-0 flex-1 truncate text-xs font-normal text-text-secondary">
					{item?.conversationSessionId && `${item.conversationSessionId} · `}只读
				</span>
				<Button variant="ghost" aria-label="收起会话记录" onClick={close} icon={<PanelRightClose size={16} />} />
			</div>
			{content}
		</aside>
	);
}
