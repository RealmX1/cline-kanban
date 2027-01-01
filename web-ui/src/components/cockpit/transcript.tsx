import { BookOpen, PanelRightClose, PanelRightOpen } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { TaskConversationTranscriptDocumentReaderPanel } from "@/components/detail-panels/task-conversation-transcript-document-reader-panel";
import { Button } from "@/components/ui/button";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { usePageActive } from "@/hooks/use-page-activity";
import { useTaskConversationHistory } from "@/hooks/use-task-conversation-history";
import type { RuntimeTaskChatMessage } from "@/runtime/types";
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
		const native = message.meta?.userDecision;
		if (
			message.meta?.source === "codex_app_server" &&
			native?.questions?.some((q) => ids.has(q.id) && texts.includes(normalize(q.question)))
		) {
			const distance = item.askedAt == null ? -message.createdAt : Math.abs(item.askedAt - message.createdAt);
			if (!best || best.score < 5 || distance <= best.distance) best = { id: message.id, score: 5, distance };
			continue;
		}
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

function Reader({ item, clearance, expanded }: { item: DetailItem; clearance: number; expanded: boolean }) {
	const active = usePageActive() && expanded;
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

export function TranscriptToggle({
	expanded,
	toggle,
	disabled,
}: {
	expanded: boolean;
	toggle: () => void;
	disabled: boolean;
}) {
	return (
		<Button
			aria-label={expanded ? "收起原会话" : "展开原会话"}
			title={expanded ? "收起原会话" : "展开原会话"}
			aria-expanded={expanded}
			variant="ghost"
			className="min-h-11 min-w-11"
			icon={expanded ? <PanelRightClose size={18} /> : <PanelRightOpen size={18} />}
			onClick={toggle}
			disabled={disabled}
		/>
	);
}
export function TranscriptPane({
	expanded,
	clearance,
	item,
	wide,
	width,
	only,
	close,
	problem,
}: {
	clearance: number;
	item: DetailItem | null;
	wide: boolean;
	expanded: boolean;
	width: number;
	only: boolean;
	close: () => void;
	problem?: string;
}) {
	// 同一事项收起时保留阅读位置。收起后切换到新事项，等展开时再读取。
	const readerKey = JSON.stringify([
		item?.owner,
		item?.workspaceId,
		item?.taskId,
		item?.taskCreatedAt,
		item?.conversationSessionId,
		item?.itemId,
		item?.occurrenceId,
		item?.revision,
	]);
	const [visited, setVisited] = useState<string>();
	useEffect(() => {
		setVisited((previous) => {
			if (problem) return undefined;
			if (expanded) return readerKey;
			return previous === readerKey ? previous : undefined;
		});
	}, [expanded, readerKey, problem]);
	const content =
		!expanded && visited !== readerKey ? null : problem ? (
			<p className="p-4 text-sm text-status-orange">{problem}</p>
		) : item?.workspaceId && item.taskId && item.conversationSessionId ? (
			<Reader expanded={expanded} clearance={wide ? clearance : 0} key={readerKey} item={item} />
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
			style={{ width, display: expanded ? undefined : "none" }}
			className="relative flex min-h-0 min-w-0 shrink-0 flex-col bg-surface-0"
		>
			<div className="flex h-10 shrink-0 items-center gap-2 border-b border-border pl-3 text-sm font-semibold">
				<BookOpen size={16} className="text-status-blue" />
				原会话
				<span className="min-w-0 flex-1 truncate text-xs font-normal text-text-secondary">
					{item?.conversationSessionId && `${item.conversationSessionId} · `}只读
				</span>
				<Button
					disabled={only}
					variant="ghost"
					aria-label="收起会话记录"
					onClick={close}
					icon={<PanelRightClose size={16} />}
				/>
			</div>
			{content}
		</aside>
	);
}
