import type { ConversationInput, DraftHistory } from "@chief-conversation";
import type { RuntimeAppRouter } from "@runtime-trpc";
import type { inferRouterOutputs } from "@trpc/server";
import {
	ArrowUp,
	BookOpenText,
	CircleDot,
	CornerDownLeft,
	History,
	LoaderCircle,
	Orbit,
	Quote,
	Search,
	Square,
	X,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { usePageActive } from "@/hooks/use-page-activity";
import type { RuntimeTaskChatMessage } from "@/runtime/types";
import { VoiceInput } from "@/voice/input";
import { useAnswerPlayback } from "@/voice/playback";
import { editVoice, keyboardEdit, type VoiceSource } from "@/voice/source";
import { AgentBrandIcon } from "../components/ui/agent-brand-icon";
import { cn } from "../components/ui/cn";

type HostingStatus = { host: string; change: string; targets: { board: string; ready: boolean; recovery?: string }[] };
type LocalSnapshot = NonNullable<inferRouterOutputs<RuntimeAppRouter>["chiefConversation"]["snapshot"]>;
export type Snapshot = Omit<LocalSnapshot, "opening"> & {
	opening?: LocalSnapshot["opening"];
	hosting?: HostingStatus | null;
	generation?: string;
};
interface QuoteResult {
	id: string;
	text: string;
	at: string | null;
	source: string;
}
type Pending = ConversationInput;
export type ConversationReference = Pick<Pending, "inputId" | "itemRef" | "conflictRef">;
type Subject = Omit<ConversationReference, "inputId">;
export type ReferenceProps = {
	peer?: { id: string; label: string };
	foreignItem?: boolean;
	panelVisible?: boolean;
	trialMode?: string;
	onActivity?: (activity: {
		busy: boolean;
		latest?: string;
		available: boolean;
		issue?: "未启动" | "连接异常" | "正在启动" | "连接中" | "请核对" | "需要更新" | "连不上" | "权限不足";
	}) => void;
	unavailableContent?: ReactNode;
	unavailableLabel?: string;
	subject?: Subject | null;
	renderReference?: (reference: ConversationReference) => ReactNode;
	restoreInputId?: string | null;
};
export type ChangeSelection = {
	action: "confirmChange" | "keepChange";
	inputId: string;
	revision: string;
	selectionId: string;
};
export interface ConversationTransport {
	snapshot: (inputId?: string, signal?: AbortSignal) => Promise<Snapshot | null>;
	start?: (revision: string) => Promise<void>;
	wait: (after: string, signal: AbortSignal) => Promise<string | null>;
	send: (input: Pending) => Promise<Snapshot | null>;
	stop: (inputId: string, turnId?: string) => Promise<Snapshot | null>;
	reconsider?: (inputId: string, revision: string) => Promise<void>;
	decideChange?: (selection: ChangeSelection) => Promise<void>;
}
export class RemoteUnavailable extends Error {
	constructor(
		readonly reason: "off" | "old" | "denied" | "busy" | "offline",
		readonly revision?: string | null,
	) {
		super(reason);
	}
}
export class RejectedInput extends Error {}
export class BrowserAccessLost extends Error {}
export class StaleReference extends RejectedInput {}
const previewKeys = {
	movingDraftKey: "chief-preview-moving-draft",
	pendingKey: "chief-preview-pending",
	legacyKey: "chief-preview-draft",
	draftKey: "chief-preview-draft-v2",
	replyKey: "chief-preview-reply",
};
const embeddedKeys = {
	movingDraftKey: "chief-embedded-moving",
	pendingKey: "chief-embedded-pending",
	legacyKey: "chief-embedded-draft",
	draftKey: "chief-embedded-draft-v2",
	replyKey: "chief-embedded-reply",
};
function selectedSubject(referenceKey: string) {
	try {
		const data = JSON.parse(sessionStorage.getItem(referenceKey) ?? "null") as Subject | null;
		if (data && !!data.itemRef !== !!data.conflictRef) return data;
	} catch {
		/* 失效记录不拼到下一次发送 */
	}
	return null;
}
function sameSubject(a: Subject, b?: Subject | null) {
	if (a.itemRef && b?.itemRef)
		return (
			a.itemRef.itemId === b.itemRef.itemId &&
			a.itemRef.revision === b.itemRef.revision &&
			a.itemRef.questionId === b.itemRef.questionId &&
			a.itemRef.occurrenceId === b.itemRef.occurrenceId
		);
	return (
		!!a.conflictRef &&
		a.conflictRef.conflictId === b?.conflictRef?.conflictId &&
		a.conflictRef.revision === b.conflictRef.revision &&
		a.conflictRef.partId === b.conflictRef.partId
	);
}
type Draft = {
	unverifiedInsertion?: true;
	voiceInput?: VoiceSource;
	text: string;
	history?: DraftHistory;
	usedIme?: boolean;
};

function emptyDraft(): Draft {
	return { text: "", history: { edits: 0, pasted: false, dropped: false, programmatic: false } };
}

function draftStores(keys: typeof previewKeys) {
	return keys === previewKeys ? [sessionStorage, localStorage] : [sessionStorage];
}
function readDraft(keys: typeof previewKeys): Draft {
	const { draftKey, legacyKey } = keys;
	for (const store of draftStores(keys)) {
		const raw = store.getItem(draftKey);
		if (raw) {
			try {
				const draft = JSON.parse(raw);
				if (typeof draft?.text === "string") {
					if (!draft.text) return emptyDraft();
					const source = draft.voiceInput;
					const voiceInput =
						keys !== previewKeys &&
						typeof source?.original === "string" &&
						source.original.length > 0 &&
						source.original.length <= 48000 &&
						typeof source.composed === "boolean"
							? { original: source.original, composed: source.composed }
							: undefined;
					const h = draft.history;
					if (
						h &&
						Number.isSafeInteger(h.edits) &&
						h.edits > 0 &&
						typeof h.pasted === "boolean" &&
						typeof h.dropped === "boolean" &&
						typeof h.programmatic === "boolean"
					)
						return {
							text: draft.text,
							voiceInput,
							unverifiedInsertion: draft.unverifiedInsertion === true ? true : undefined,
							history: { edits: h.edits, pasted: h.pasted, dropped: h.dropped, programmatic: h.programmatic },
							usedIme: draft.usedIme === true,
						};
					return { text: draft.text, voiceInput: voiceInput ? { ...voiceInput, composed: true } : undefined };
				}
			} catch {
				/* 无法还原撰写来源时保留旧文字，不凭推断升级。 */
			}
		}
		const legacy = store.getItem(legacyKey);
		if (legacy !== null) return legacy ? { text: legacy } : emptyDraft();
	}
	return emptyDraft();
}

function saveDraft(draft: Draft, keys: typeof previewKeys) {
	const { draftKey, legacyKey } = keys;
	const raw = JSON.stringify(draft);
	for (const store of draftStores(keys)) {
		store.setItem(draftKey, raw);
		store.removeItem(legacyKey);
	}
}

function inputSource({ history, usedIme }: Draft): Pending["inputEvidence"] {
	if (!history) return "unknown";
	if (history.pasted || history.dropped) return history.edits === 1 && history.pasted ? "pasted" : "mixed";
	if (history.programmatic) return history.edits === 1 ? "template" : "mixed";
	return usedIme ? "ime" : "typed";
}

const keyboardEdits = new Set([
	"insertText",
	"insertLineBreak",
	"insertParagraph",
	"insertCompositionText",
	"insertFromComposition",
	"insertFromDictation",
]);
type Transfer = "paste" | "drop";

// 系统短语展开也可能报 insertReplacementText。仅允许已知来源的草稿在短距离纠错时延续原记录。
function shortCorrection(before: string, after: string) {
	if (!before.trim()) return false;
	let start = 0;
	while (start < before.length && before[start] === after[start]) start++;
	let end = 0;
	while (end < Math.min(before.length, after.length) - start && before.at(-end - 1) === after.at(-end - 1)) end++;
	const replaced = before.slice(start, before.length - end);
	const inserted = after.slice(start, after.length - end);
	return replaced.length <= 32 && inserted.length <= 32 && !/[\r\n]/u.test(replaced + inserted);
}

function updateDraft(previous: Draft, value: string, inputType: string, transfer?: Transfer): Draft {
	if (!value) return emptyDraft();
	// 浏览器的撤销栈可能越过清空、切换和发送边界，不能用当前记录替历史内容作证。
	const history = previous.history;
	if (!history || inputType === "historyUndo" || inputType === "historyRedo") return { text: value };
	const paste = transfer === "paste" || inputType.startsWith("insertFromPaste") || inputType === "insertFromYank";
	const drop = transfer === "drop" || inputType === "insertFromDrop";
	const keyboard =
		keyboardEdits.has(inputType) ||
		inputType.startsWith("delete") ||
		((inputType === "insertReplacementText" || inputType === "insertTranspose") &&
			history.edits > 0 &&
			shortCorrection(previous.text, value));
	if (!keyboard && !paste && !drop && inputType !== "programmatic") return { text: value };
	return {
		text: value,
		usedIme: previous.usedIme || inputType === "insertCompositionText" || inputType === "insertFromComposition",
		history: {
			edits: history.edits + 1,
			pasted: history.pasted || paste,
			dropped: history.dropped || drop,
			programmatic: history.programmatic || inputType === "programmatic",
		},
	};
}

async function request<T>(body: object): Promise<T> {
	const response = await fetch("/api", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-Page-Nonce": document.querySelector<HTMLMetaElement>('meta[name="page-nonce"]')?.content ?? "",
		},
		body: JSON.stringify(body),
	});
	const result = await response.json();
	if (!response.ok) {
		if (response.status >= 400 && response.status < 500) throw new RejectedInput(String(result));
		throw new Error("暂时无法读取");
	}
	return result;
}
function clock(date: string | number) {
	return new Date(date).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

function Context({ opening, onClose }: { opening: LocalSnapshot["opening"]; onClose: () => void }) {
	const [query, setQuery] = useState("");
	const [matches, setMatches] = useState<QuoteResult[] | null>(null);
	const [error, setError] = useState(false);
	useEffect(() => {
		let current = true;
		const timer = setTimeout(() => {
			void request<QuoteResult[]>({ action: "search", text: query.trim() })
				.then((list) => {
					if (current) {
						setMatches(list);
						setError(false);
					}
				})
				.catch(() => {
					if (current) setError(true);
				});
		}, 150);
		return () => {
			current = false;
			clearTimeout(timer);
		};
	}, [query, opening.asOf]);
	return (
		<aside className="flex h-full min-h-0 flex-col overflow-y-auto border-l border-border bg-surface-1 px-6 pb-7 text-sm">
			<div className="flex items-center gap-2 py-6 text-base font-semibold">
				<BookOpenText className="text-orange-300" size={18} />
				开场记录
				<button type="button" className="ml-auto p-1 lg:hidden" aria-label="关闭记录" onClick={onClose}>
					<X size={19} />
				</button>
			</div>
			<div className="space-y-5 border-b border-border pb-6">
				<section>
					<h3 className="mb-2 text-xs text-text-secondary">长期 · 目标和偏好</h3>
					<p>{opening.longTerm}</p>
				</section>
				<section>
					<h3 className="mb-2 text-xs text-text-secondary">中期 · 最近决定</h3>
					{opening.decisions.map((d) => (
						<div key={d.reference} className="rounded-xl border border-orange-300/20 bg-orange-300/5 p-4">
							<Quote size={16} className="mb-3 text-orange-300" />
							<p className="leading-6">{d.quote}</p>
							<details className="mt-3 text-xs text-text-secondary">
								<summary className="cursor-pointer text-orange-200">
									{d.reference} · {d.date} · {d.status}
								</summary>
								<p className="mt-2 break-all leading-5">{d.source}</p>
							</details>
						</div>
					))}
					{!opening.decisions.length && <span>暂无可引用的决定</span>}
				</section>
				<section>
					<h3 className="mb-2 text-xs text-text-secondary">短期 · 截至 {clock(opening.asOf)}</h3>
					<p className="whitespace-pre-wrap break-words">{opening.shortTerm}</p>
				</section>
			</div>
			<div className="flex items-center gap-2 pt-6 pb-3 font-medium">
				<History size={17} />
				找回原话
			</div>
			<label className="flex shrink-0 items-center gap-2 rounded-lg border border-border-bright bg-surface-0 px-3 py-2 focus-within:border-orange-300">
				<Search size={16} className="text-text-secondary" />
				<input
					className="w-full min-w-0 bg-transparent outline-none"
					aria-label="搜索原话"
					value={query}
					maxLength={256}
					placeholder="搜索体验记录"
					onChange={(e) => setQuery(e.target.value)}
				/>
			</label>
			<div className="pt-2">
				{error ? (
					<p className="mt-3 text-orange-200">记录暂不可读</p>
				) : (
					matches?.map((m) => (
						<div key={m.id} className="border-b border-border py-3 last:border-0">
							<p className="whitespace-pre-wrap break-words leading-6" title={`${m.source} · ${m.id}`}>
								{m.text}
							</p>
							<p className="mt-1 text-xs text-text-secondary">
								{m.at ? new Date(m.at).toLocaleString("zh-CN", { timeZoneName: "short" }) : "时间未知"}
							</p>
						</div>
					))
				)}
				{!error && matches?.length === 0 && <p className="mt-3 text-text-secondary">本次体验记录中没有匹配项</p>}
			</div>
			{opening.gaps.map((g) => (
				<p key={g} className="mt-4 text-xs leading-5 text-text-secondary">
					{g}
				</p>
			))}
		</aside>
	);
}

function HostSelector({ status, refresh }: { status: HostingStatus; refresh: () => Promise<void> }) {
	const [pending, setPending] = useState(false);
	const [failed, setFailed] = useState(false);
	const next = status.host === "本机" ? "候补机" : "本机";
	const blocked = status.targets.filter((t) => !t.ready);
	async function rotate(reclaim?: HostingStatus["targets"][number]) {
		if (reclaim && !window.confirm(`确认吊销${reclaim.board}当前的主持凭证，将主持权交给${status.host}？`)) return;
		setPending(true);
		try {
			const result = await request<HostingStatus>(
				reclaim
					? { action: "reclaim", change: status.change, board: reclaim.board, recovery: reclaim.recovery }
					: blocked.length
						? { action: "retryHosting", change: status.change }
						: { action: "switchHost", change: status.change, host: next },
			);
			setFailed(result.targets.some((t) => !t.ready));
		} catch {
			setFailed(true);
		} finally {
			await refresh();
			setPending(false);
		}
	}
	return (
		<details className="relative shrink-0 text-xs">
			<summary
				className={cn(
					"cursor-pointer rounded-lg border border-border-bright px-2 py-1.5",
					blocked.length ? "text-orange-200" : "text-text-secondary",
				)}
			>
				{blocked.length ? "换任待核对" : `${status.host}主持`}
			</summary>
			<section className="fixed left-3 z-20 mt-2 w-56 sm:absolute sm:right-0 sm:left-auto space-y-3 rounded-xl border border-border-bright bg-surface-1 p-4 shadow-xl">
				<h2 className="font-semibold">隔离体验 · {status.host}</h2>
				{status.targets.map((t) => (
					<p key={t.board} className={t.ready ? "text-text-secondary" : "text-orange-200"}>
						{t.board} · {t.ready ? "已确认" : "未确认，暂停写入"}
					</p>
				))}
				<button
					className="rounded-lg border border-border-bright px-3 py-2 text-orange-200"
					disabled={pending}
					type="button"
					onClick={() => void rotate()}
				>
					{blocked.length ? "重试确认" : `切换到${next}`}
				</button>
				{blocked
					.filter((t) => t.recovery)
					.map((t) => (
						<button
							key={t.board}
							type="button"
							disabled={pending}
							className="block text-orange-200"
							onClick={() => void rotate(t)}
						>
							重新接管{t.board}
						</button>
					))}
				{failed && <p role="alert">操作未确认，请核对各台状态</p>}
			</section>
		</details>
	);
}

type Message = Snapshot["messages"][number];
const briefFields = [
	["title", "卡片名称"],
	["goal", "目标"],
	["observations", "观察到的现象"],
	["decisions", "已定"],
	["pending", "未定"],
	["rejected", "已否决"],
	["acceptance", "完成标准"],
] as const;
function CardDialog({
	state,
	message,
	draft,
	close,
	submit,
}: {
	state: Snapshot;
	message: Message;
	draft: string;
	close: () => void;
	submit: (brief: Record<string, string> | undefined, take: boolean) => Promise<void>;
}) {
	const dialog = useRef<HTMLDialogElement>(null);
	const h = message.handoff;
	const recover = !!h && h.phase !== "ready";
	const [editing, setEditing] = useState(!h);
	const [verified, setVerified] = useState(false);
	const [sending, setSending] = useState(false);
	const [error, setError] = useState("");
	const [cursor] = useState(state.cursor);
	const [change] = useState(state.hosting?.change);
	const changed = cursor !== state.cursor || change !== state.hosting?.change;
	const local = state.hosting?.host === "本机" && state.hosting.targets.some((t) => t.ready && t.board === "本地看板");
	const defaults = h?.brief ?? {
		title: message.topic?.label ?? "",
		goal: message.text.slice(0, 1500),
		observations: "",
		decisions: "",
		pending: "",
		rejected: "",
		acceptance: "",
	};
	const pageActive = usePageActive();
	useEffect(() => {
		const element = dialog.current;
		if (!pageActive || !element) return;
		element.showModal();
		return () => {
			if (element.open) element.close();
		};
	}, [pageActive]);
	return (
		<dialog
			ref={dialog}
			className="m-auto max-h-[88dvh] w-[min(92vw,32rem)] rounded-2xl border border-border-bright bg-surface-1 p-5 text-sm text-text-primary backdrop:bg-black/60"
			onCancel={(e) => {
				e.preventDefault();
				if (!sending) close();
			}}
		>
			<div className="mb-3 flex items-center gap-3">
				<h2 className="flex-1 font-semibold">
					{h?.cardId ? `Backlog · ${h.cardId} · 第 ${h.revision} 版` : "转为未启动卡片"}
				</h2>
				<button type="button" disabled={sending} aria-label="关闭卡片" onClick={close}>
					<X size={18} />
				</button>
			</div>
			<p className="mb-4 text-xs leading-5 text-text-secondary">
				{recover
					? "原讨论暂停写入。请核对后续办，沿用原交接号。"
					: h
						? "已回主聊。卡片保留原讨论和依据，尚未启动。"
						: "核对讨论内容。没有的项目可填“无”。原话与出处随卡保存，转卡后回到主聊。"}
			</p>
			<form
				className="space-y-3"
				onSubmit={async (e) => {
					e.preventDefault();
					if (sending || changed || (!editing && !recover)) return;
					const data = new FormData(e.currentTarget);
					if (editing && briefFields.some(([name]) => !String(data.get(name) ?? "").trim())) {
						setError("请填写完整，空项可写无");
						return;
					}
					setSending(true);
					setError("");
					try {
						await submit(
							editing
								? Object.fromEntries(briefFields.map(([name]) => [name, String(data.get(name))]))
								: undefined,
							data.has("draft"),
						);
					} catch (e) {
						setError(e instanceof RejectedInput ? e.message : "未确认登记，请关闭并重新查看交接状态");
					} finally {
						setSending(false);
					}
				}}
			>
				{briefFields.map(([name, label]) => (
					<div className="block space-y-1" key={name}>
						<span className="block text-xs text-text-secondary">{label}</span>
						{editing ? (
							<input
								required
								aria-label={label}
								name={name}
								maxLength={name === "title" ? 80 : 1500}
								className="w-full rounded-lg border border-border-bright bg-surface-0 px-3 py-2"
								defaultValue={defaults[name]}
							/>
						) : (
							<span className="block whitespace-pre-wrap break-words">{defaults[name]}</span>
						)}
					</div>
				))}
				{h?.draft && (
					<p className="whitespace-pre-wrap break-words rounded-xl bg-surface-3 p-3">
						{h.conflict ? "草稿冲突，两份均保留" : "随卡草稿 · 未发送"}
						<br />
						{h.draft}
					</p>
				)}
				{!h && draft && (
					<label className="flex items-start gap-2">
						<input className="mt-1" type="checkbox" name="draft" />
						把当前未发草稿随这张卡保存
					</label>
				)}
				{(!local || changed || error) && (
					<p role="alert" className="text-orange-200">
						{error || (!local ? "本机尚未确认主持权" : "对话或主持权有变化，请关闭重新核对")}
					</p>
				)}
				{recover && h?.failure && (
					<p role="alert" className="text-orange-200">
						{h.failure}。无法核实时保持暂停，可关闭后另开干净讨论。
					</p>
				)}
				{h && !editing && !recover && (
					<div className="flex items-center gap-2">
						<button
							type="button"
							disabled={sending || changed || !local || !state.writable}
							className="rounded-lg border border-border-bright px-3 py-2"
							onClick={async () => {
								setSending(true);
								setVerified(false);
								setError("");
								try {
									await submit(undefined, false);
									setVerified(true);
								} catch (e) {
									setError(e instanceof RejectedInput ? e.message : "无法核对");
								} finally {
									setSending(false);
								}
							}}
						>
							核对首轮设置
						</button>
						{verified && !changed && <span className="text-emerald-200">本次核对一致，未启动</span>}
					</div>
				)}
				{h && !editing && !recover ? (
					<button
						type="button"
						className="rounded-lg border border-border-bright px-3 py-2"
						key="edit"
						onClick={(event) => {
							event.preventDefault();
							setEditing(true);
						}}
					>
						修订未启动卡
					</button>
				) : (
					<button
						className="rounded-lg bg-orange-200 px-4 py-2 text-black disabled:opacity-50"
						type="submit"
						disabled={!state.writable || sending || !local || changed}
					>
						{sending ? "正在核验…" : recover ? "继续登记" : h ? "撤销旧版并重签" : "确认转卡"}
					</button>
				)}
			</form>
		</dialog>
	);
}

function scrollPosition(el: HTMLElement) {
	return { top: el.scrollTop, height: el.scrollHeight, viewport: el.clientHeight };
}

function LookupReply({ reply, onRead }: { reply: string; onRead: () => void }) {
	// 旧查询只有材料，没有独立的短答。没有材料段的提示直接显示。
	const heading = "本次查询（";
	const separator = reply.indexOf(`\n\n${heading}`);
	const start = reply.startsWith(heading) ? 0 : separator < 0 ? -1 : separator + 2;
	if (start < 0) return <p className="whitespace-pre-wrap break-words">{reply}</p>;
	return (
		<>
			<p className="whitespace-pre-wrap break-words">
				{start === 0 ? "这条旧查询没有单独的回答，展开可查看当时的查询记录。" : reply.slice(0, separator)}
			</p>
			<details className="mt-2 text-sm leading-6 text-text-secondary">
				<summary className="cursor-pointer py-2 text-orange-200" onClick={onRead}>
					查看出处和查询范围
				</summary>
				<p className="whitespace-pre-wrap break-words">{reply.slice(start)}</p>
			</details>
		</>
	);
}

function TrialCorrection({
	message,
	transport,
	refresh,
	disabled,
}: {
	message: Message;
	transport: ConversationTransport;
	refresh: () => Promise<unknown>;
	disabled: boolean;
}) {
	const inFlight = useRef(false);
	const [pending, setPending] = useState(false);
	const [stale, setStale] = useState(false);
	const [notice, setNotice] = useState("");
	const { inputId, pendingChange, outsideTrial } = message;
	const { decideChange, reconsider } = transport;
	const result = pendingChange ? pendingChange.result : outsideTrial?.result;
	if (result)
		return (
			<p role="status" className="mt-2 text-sm leading-5 whitespace-pre-wrap text-text-secondary">
				{result}
			</p>
		);
	const options: { label: string; submit: () => Promise<void> }[] = [];
	if (pendingChange && decideChange) {
		const { revision, selectionId } = pendingChange;
		for (const action of ["confirmChange", "keepChange"] as const)
			options.push({
				label: action === "confirmChange" ? "确认改动" : "保持原要求",
				submit: () => decideChange({ action, inputId, revision, selectionId }),
			});
	} else if (!pendingChange && outsideTrial && reconsider) {
		options.push({ label: "按这张卡的改口核对", submit: () => reconsider(inputId, outsideTrial.revision) });
	} else return null;
	async function check(submit: () => Promise<void>) {
		if (inFlight.current || disabled || stale) return;
		inFlight.current = true;
		setPending(true);
		setNotice("");
		try {
			await submit();
			setNotice(pendingChange ? "已提交选择，等待结果。" : "已提交核对，等待结果。");
		} catch (cause) {
			setStale(cause instanceof StaleReference);
			setNotice(
				cause instanceof BrowserAccessLost
					? "会话已失效，请重新连接后核对。"
					: cause instanceof RejectedInput
						? cause.message
						: "核对结果未知，未自动重试。请查看最新消息。",
			);
		} finally {
			// 只从原消息读取结果，不把原文当作新的本人输入重新发送。
			await refresh();
			inFlight.current = false;
			setPending(false);
		}
	}
	return (
		<div className="mt-2 min-w-0 rounded-lg bg-surface-2 px-3 py-2 text-sm leading-5">
			{pendingChange ? (
				<>
					<p className="text-orange-200">把这张卡的要求改成下面这句吗？</p>
					<p className="mt-1 whitespace-pre-wrap break-words">{pendingChange.proposal}</p>
				</>
			) : (
				<>
					<p className="text-orange-200">这句没有算作对这张卡的改口。</p>
					<p className="text-xs text-text-secondary">可按原话重新判断，不会重发这条消息。</p>
				</>
			)}
			<div data-trial-correction="" className="mt-1 flex flex-wrap gap-2">
				{options.map(({ label, submit }) => (
					<button
						key={label}
						type="button"
						className="min-h-10 max-w-full rounded-lg border border-border-bright px-2 py-1 hover:bg-surface-3 disabled:opacity-50"
						disabled={disabled || pending || stale}
						onClick={() => void check(submit)}
					>
						{label}
					</button>
				))}
			</div>
			{(notice || pending) && (
				<p role="status" className="mt-1 text-xs text-orange-200">
					{pending ? "正在核对…" : notice}
				</p>
			)}
		</div>
	);
}

export function ConversationPanel({
	peer,
	foreignItem,
	panelVisible = true,
	trialMode,
	onActivity,
	unavailableContent,
	unavailableLabel,
	embedded,
	renderReference,
	subject,
	restoreInputId,
}: ReferenceProps & { embedded?: ConversationTransport } = {}) {
	const pageActive = usePageActive();
	const owner = peer?.id;
	const keys = useMemo(
		() =>
			owner
				? {
						draftKey: `chief.${owner}.draft`,
						legacyKey: `chief.${owner}.text`,
						replyKey: `chief.${owner}.reply`,
						movingDraftKey: `chief.${owner}.moving`,
						pendingKey: `chief.${owner}.pending`,
					}
				: embedded
					? embeddedKeys
					: previewKeys,
		[owner, embedded],
	);
	const referenceKey = owner ? `chief.${owner}.reference` : "chief-embedded-subject";
	const { draftKey, legacyKey, replyKey, movingDraftKey, pendingKey } = keys;
	const [problem, setProblem] = useState<RemoteUnavailable>();
	const [starting, setStarting] = useState(false);
	const [startFailed, setStartFailed] = useState(false);
	const [linked, setLinked] = useState(() => (embedded ? selectedSubject(referenceKey) : null));
	const attach = useCallback(
		(next: Subject | null) => {
			if (!embedded) return;
			if (next) sessionStorage.setItem(referenceKey, JSON.stringify(next));
			else sessionStorage.removeItem(referenceKey);
			setLinked(next);
		},
		[embedded, referenceKey],
	);
	const [unavailable, setUnavailable] = useState(false);
	const [state, setState] = useState<Snapshot>();
	const [selected, setSelected] = useState<string>();
	const [replyTo, setReplyTo] = useState<string | undefined>(() => sessionStorage.getItem(replyKey) ?? undefined);
	const fresh = replyTo === "new";
	useEffect(() => {
		if (replyTo) sessionStorage.setItem(replyKey, replyTo);
		else sessionStorage.removeItem(replyKey);
	}, [replyTo, replyKey]);
	const selectedMessage = state?.messages.find((m) => m.inputId === selected);
	const activeTopics = state?.messages.filter((m) => m.topic?.active && m.inputId === m.topic.id && !m.handoff) ?? [];
	const reply = activeTopics.find((m) => m.inputId === replyTo);
	const cards = embedded ? [] : (state?.messages.filter((m) => m.handoff) ?? []);
	async function transferCard(brief: Record<string, string> | undefined, take: boolean) {
		if (!state || !selectedMessage || !state.hosting || ime.current || unconfirmed || posting)
			throw new RejectedInput("请先核对输入状态");
		const before = currentDraft.current;
		const prior = selectedMessage.handoff;
		if (take)
			sessionStorage.setItem(movingDraftKey, JSON.stringify({ id: selectedMessage.inputId, text: before.text }));
		try {
			const result = await request<Snapshot>({
				action: "transfer",
				input: {
					topicId: selectedMessage.inputId,
					cursor: state.cursor,
					change: state.hosting.change,
					revision: prior?.revision ?? 0,
					brief,
					draft: take ? before.text : undefined,
				},
			});
			const updated = result.messages.find((m) => m.inputId === selectedMessage.inputId)?.handoff;
			if (updated?.phase === "ready" && !(prior?.phase === "ready" && !brief)) {
				if (take && !updated.conflict && updated.draft === before.text && currentDraft.current === before)
					confirmDraft(before.text);
				if (replyTo === selectedMessage.inputId) setReplyTo(undefined);
				setSelected(undefined);
				if (take) sessionStorage.removeItem(movingDraftKey);
			}
		} catch (error) {
			if (take && error instanceof RejectedInput) {
				const observed = await request<Snapshot>({ action: "snapshot" }).catch(() => null);
				if (
					observed &&
					!observed.messages.some((m) => m.inputId === selectedMessage.inputId && m.handoff?.draft === before.text)
				)
					sessionStorage.removeItem(movingDraftKey);
			}
			throw error;
		} finally {
			await refresh();
		}
	}
	const [expired, setExpired] = useState(false);
	const [notFound, setNotFound] = useState(false);
	const [online, setOnline] = useState(false);
	const [open, setOpen] = useState(false);
	const [draft, setDraft] = useState(() => readDraft(keys));
	const { text } = draft;
	const answers = new Map<string, RuntimeTaskChatMessage>();
	if (embedded)
		for (const m of state?.messages ?? []) {
			if (m.program || !m.reply || m.inputStatus !== "completed") continue;
			const short = m.lookup
				? m.reply.split(/(?:^|\n)(?:本次查询（|出处\s*·|查询范围[：:]|缺口[：:])/u, 1)[0]
				: m.reply;
			if (short?.trim())
				answers.set(m.inputId, {
					role: "assistant",
					content: short,
					id: m.inputId,
					createdAt: m.recordedAt,
					meta: { assistantTier: "turn_final_response" },
				});
		}
	const playback = useAnswerPlayback("chief", [...answers.values()], !embedded || !panelVisible);
	const [unconfirmed, setUnconfirmed] = useState(() => sessionStorage.getItem(pendingKey));
	const [posting, setPosting] = useState(false);
	const [error, setError] = useState("");
	const currentDraft = useRef(draft);
	const transfer = useRef<{ kind: Transfer } | null>(null);
	const ime = useRef(false);
	const compositionEnded = useRef(false);
	const endTimer = useRef<number | undefined>(undefined);
	useEffect(() => () => window.clearTimeout(endTimer.current), []);
	const bottom = useRef<HTMLDivElement>(null);
	const field = useRef<HTMLTextAreaElement>(null);
	const serial = useRef(0);
	const inFlight = useRef(false);
	const following = useRef(true);
	const confirmDraft = useCallback(
		(sent: string, expected?: string) => {
			if (expected && sessionStorage.getItem(pendingKey) !== expected) return;
			if (expected) following.current = true;
			sessionStorage.removeItem(pendingKey);
			setUnconfirmed(null);
			attach(null);
			if (currentDraft.current.text !== sent) return;
			for (const store of draftStores(keys)) {
				const raw = store.getItem(draftKey);
				if (raw) {
					try {
						if (JSON.parse(raw)?.text === sent) store.removeItem(draftKey);
					} catch {
						/* 保留读不出的另一份草稿。 */
					}
				}
				if (store.getItem(legacyKey) === sent) store.removeItem(legacyKey);
			}
			transfer.current = null;
			ime.current = false;
			currentDraft.current = emptyDraft();
			setDraft(currentDraft.current);
		},
		[attach, keys, draftKey, legacyKey, pendingKey],
	);
	const remoteFailure = useCallback((cause: unknown) => {
		if (cause instanceof BrowserAccessLost) {
			setProblem(undefined);
			setState(undefined);
			setUnavailable(false);
			setExpired(true);
			return true;
		}
		const failure = cause instanceof RemoteUnavailable ? cause : new RemoteUnavailable("offline");
		setProblem(failure);
		setUnavailable(failure.reason === "old" || (failure.reason === "off" && !failure.revision));
		if (failure.reason !== "offline" && failure.reason !== "busy") setState(undefined);
		return failure.reason === "denied" || failure.reason === "old";
	}, []);
	const refresh = useCallback(
		async (signal?: AbortSignal) => {
			const generation = ++serial.current;
			try {
				const expected = sessionStorage.getItem(pendingKey);
				const data = embedded
					? await embedded.snapshot(expected ?? undefined, signal)
					: await request<Snapshot>({ action: "snapshot", inputId: expected ?? undefined });
				if (!data) {
					if (generation === serial.current) {
						setOnline(false);
						setUnavailable(true);
						setState(undefined);
						setNotFound(false);
					}
					return null;
				}
				if (generation === serial.current) {
					const prior = sessionStorage.getItem(pendingKey);
					setNotFound(!inFlight.current && !!prior && expected === prior && data.inputStatus === "not_found");
					const accepted = prior ? data.messages.find((m) => !m.program && m.inputId === prior) : undefined;
					if (accepted) {
						setReplyTo(undefined);
						confirmDraft(accepted.text, accepted.inputId);
						setError("");
					}
					const moved = sessionStorage.getItem(movingDraftKey);
					if (moved && !prior && !inFlight.current && !ime.current) {
						const match = data.messages.find(
							(m) =>
								m.handoff?.phase === "ready" &&
								moved === JSON.stringify({ id: m.inputId, text: m.handoff.draft }),
						);
						if (match?.handoff) {
							sessionStorage.removeItem(movingDraftKey);
							if (!match.handoff.conflict && currentDraft.current.text === match.handoff.draft)
								confirmDraft(match.handoff.draft);
						}
					}
					setState(data);
					setExpired(false);
					setStartFailed(false);
					setProblem((prior) => (prior?.reason === "busy" ? prior : undefined));
					setUnavailable(false);
					setOnline(true);
				}
				return data.generation;
			} catch (cause) {
				if (generation === serial.current) {
					setOnline(false);
					setNotFound(false);
					if (owner && remoteFailure(cause)) return null;
					if (cause instanceof BrowserAccessLost) {
						setState(undefined);
						setExpired(true);
						return null;
					}
				}
			}
		},
		[confirmDraft, embedded, pendingKey, movingDraftKey, owner, remoteFailure],
	);
	const collapsed = !!owner && !panelVisible;
	useEffect(() => {
		if (embedded) {
			if (collapsed) {
				setState(undefined);
				setOnline(false);
				setProblem(undefined);
				setUnavailable(false);
				setStartFailed(false);
				return;
			}
			if (!pageActive || starting) return;
			if (owner) setProblem((previous) => (previous?.reason === "busy" ? undefined : previous));
			let timer: number | undefined;
			let retry = 600;
			let pending: AbortController | undefined;
			let stopped = false;
			const schedule = (delay: number) => {
				if (stopped) return;
				window.clearTimeout(timer);
				timer = window.setTimeout(() => void follow(), delay);
			};
			async function follow() {
				if (!embedded || stopped || document.hidden) return;
				const controller = new AbortController();
				pending?.abort();
				pending = controller;
				const after = await refresh(controller.signal);
				if (controller.signal.aborted) return;
				if (after === null) return;
				if (after) {
					try {
						// 长请求超时原号续等；只在变更、重启、重连或重新可见时重取快照。
						while (!controller.signal.aborted && !document.hidden) {
							const changed = await embedded.wait(after, controller.signal);
							if (controller.signal.aborted) return;
							retry = 600;
							if (owner) setProblem((previous) => (previous?.reason === "busy" ? undefined : previous));
							if (changed !== after) {
								schedule(0);
								return;
							}
						}
						return;
					} catch (cause) {
						if (controller.signal.aborted) return;
						if (owner && cause instanceof RemoteUnavailable && cause.reason === "busy") {
							// 仅等待名额不足，读写仍可用。退避期间靠下一次快照追平。
							setProblem(cause);
							schedule(retry);
							retry = Math.min(15000, retry * 2);
							return;
						}
						setOnline(false);
						setNotFound(false);
						if (cause instanceof BrowserAccessLost) {
							setState(undefined);
							setExpired(true);
							schedule(retry);
							return;
						}
						if (owner && remoteFailure(cause)) return;
					}
				}
				schedule(retry);
				retry = Math.min(15000, retry * 2);
			}
			const resume = () => {
				if (!document.hidden) schedule(0);
				else {
					++serial.current;
					pending?.abort();
				}
			};
			const offline = () => {
				pending?.abort();
				++serial.current;
				setOnline(false);
				setNotFound(false);
				if (owner) remoteFailure(new RemoteUnavailable("offline"));
				schedule(retry);
			};
			const show = (event: PageTransitionEvent) => {
				if (event.persisted) resume();
			};
			window.addEventListener("pageshow", show);
			window.addEventListener("online", resume);
			window.addEventListener("chief-trial-changed", resume);
			window.addEventListener("offline", offline);
			document.addEventListener("visibilitychange", resume);
			void follow();
			return () => {
				stopped = true;
				++serial.current;
				pending?.abort();
				window.clearTimeout(timer);
				window.removeEventListener("pageshow", show);
				window.removeEventListener("online", resume);
				window.removeEventListener("chief-trial-changed", resume);
				window.removeEventListener("offline", offline);
				document.removeEventListener("visibilitychange", resume);
			};
		}
		const events = new EventSource("/events");
		events.onmessage = () => void refresh();
		events.onerror = () => {
			++serial.current;
			setNotFound(false);
			setOnline(false);
			if (events.readyState === EventSource.CLOSED) setExpired(true);
		};
		return () => events.close();
	}, [pageActive, refresh, embedded, trialMode, collapsed, starting, owner, remoteFailure]);
	const current = state?.messages.at(-1);
	const busy = !current?.program && (current?.inputStatus === "received" || current?.inputStatus === "running");
	const latest = Array.from(answers.keys()).at(-1);
	const available = !!state;
	const fallback = !state && !!unavailableLabel;
	const issue = starting
		? "正在启动"
		: problem?.reason === "old"
			? "需要更新"
			: problem?.reason === "offline"
				? "连不上"
				: problem?.reason === "denied"
					? "权限不足"
					: problem?.reason === "off"
						? problem.revision
							? "未启动"
							: "请核对"
						: expired
							? "连接异常"
							: owner && !online
								? "连接中"
								: undefined;
	useEffect(() => {
		if (owner || available || unavailable || problem || expired)
			onActivity?.({
				busy,
				latest,
				available,
				issue,
			});
	}, [available, unavailable, busy, latest, onActivity, problem, expired, issue, owner]);
	const restored = useRef<string | null>(null);
	const list = useRef<HTMLDivElement>(null);
	const content = useRef<HTMLDivElement>(null);
	const hidden = useRef(false);
	const lastPosition = useRef<ReturnType<typeof scrollPosition> | null>(null);
	// 历史定位只保留到下一条输入，用户主动翻阅则按实际位置跟随。
	const resumeAfter = useRef<string | undefined>(undefined);
	useLayoutEffect(() => {
		if (!restoreInputId) restored.current = null;
		const region = list.current;
		const messages = content.current;
		if (!region || !messages || !state?.cursor) return;
		if (!embedded) {
			bottom.current?.scrollIntoView({ block: "end" });
			return;
		}
		const inputId = current?.inputId;
		const sync = () => {
			// 抽屉隐藏时无法定位或滚动。等尺寸恢复后再处理同一份快照。
			if (!region.clientHeight && typeof ResizeObserver !== "undefined") {
				hidden.current = true;
				return;
			}
			const reopened = hidden.current;
			hidden.current = false;
			if (restoreInputId && restored.current !== restoreInputId) {
				const match = Array.from(region.querySelectorAll<HTMLElement>("article[data-input]")).find(
					(a) => a.dataset.input === restoreInputId,
				);
				if (match) {
					match.scrollIntoView({ block: "nearest", behavior: "instant" });
					const position = scrollPosition(region);
					lastPosition.current = position;
					following.current =
						restoreInputId === inputId && position.height - position.viewport - position.top < 32;
					resumeAfter.current = following.current ? undefined : inputId;
					match.focus({ preventScroll: true });
					restored.current = restoreInputId;
					return;
				}
			}
			if (resumeAfter.current && inputId && inputId !== resumeAfter.current) {
				resumeAfter.current = undefined;
				following.current = true;
			}
			if (following.current || (!resumeAfter.current && region.scrollHeight <= region.clientHeight)) {
				following.current = true;
				region.scrollTop = region.scrollHeight;
			} else if (reopened && lastPosition.current) {
				region.scrollTop = lastPosition.current.top;
			}
			lastPosition.current = scrollPosition(region);
		};
		sync();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(sync);
		observer.observe(region);
		observer.observe(messages);
		return () => observer.disconnect();
	}, [state?.cursor, current?.inputId, restoreInputId, embedded]);
	function markTransfer(kind: Transfer, data: DataTransfer | undefined) {
		if (
			posting ||
			unconfirmed ||
			!data ||
			!["text/plain", "text/uri-list", "text/html"].some((type) => data.getData(type))
		)
			return;
		// 同一次默认插入以外的事件（例如取消、非文字拖放）不计入下次输入。
		const pending = { kind };
		transfer.current = pending;
		setTimeout(() => {
			if (transfer.current === pending) transfer.current = null;
		}, 0);
	}
	function edit(value: string, inputType = "programmatic", original?: string, verified = true) {
		if (!value || inputType === "programmatic") ime.current = false;
		sessionStorage.removeItem(movingDraftKey);
		const before = currentDraft.current;
		const next = updateDraft(before, value, inputType, transfer.current?.kind);
		if (embedded && value && (before.unverifiedInsertion || !verified)) next.unverifiedInsertion = true;
		if (embedded && (before.voiceInput || original)) {
			const history = next.history;
			const clean =
				!next.unverifiedInsertion && !!history && !history.pasted && !history.dropped && !history.programmatic;
			const voice = editVoice(before.voiceInput, before.text, value, original, clean, 48000, clean);
			if (voice) next.voiceInput = { ...voice, composed: voice.composed || !clean };
		}
		transfer.current = null;
		currentDraft.current = next;
		saveDraft(next, keys);
		setDraft(next);
	}
	async function send(retryId?: string) {
		const draftToSend = currentDraft.current;
		if (replyTo && !reply && !fresh) {
			setError("原讨论已关闭，请先选择自动接话");
			return;
		}
		if (
			sessionStorage.getItem(pendingKey) !== (retryId ?? null) ||
			posting ||
			!online ||
			!state?.writable ||
			busy ||
			!draftToSend.text.trim()
		)
			return;
		const input: Pending = {
			inputId: retryId ?? crypto.randomUUID(),
			...(linked?.itemRef
				? { itemRef: linked.itemRef }
				: linked?.conflictRef
					? { conflictRef: linked.conflictRef }
					: {}),
			text: draftToSend.text,
			...(fresh ? { fresh: true } : reply ? { replyTo: reply.inputId } : {}),
			inputEvidence: inputSource(draftToSend),
			draftHistory: draftToSend.history,
			...(embedded && draftToSend.voiceInput ? { voiceInput: draftToSend.voiceInput } : {}),
		};
		setError("");
		inFlight.current = true;
		setNotFound(false);
		setPosting(true);
		sessionStorage.setItem(pendingKey, input.inputId);
		setUnconfirmed(input.inputId);
		try {
			const accepted = embedded ? await embedded.send(input) : await request<Snapshot>({ action: "send", input });
			if (embedded && !accepted?.messages.some((m) => !m.program && m.inputId === input.inputId))
				throw new Error("未确认接收");
			if (sessionStorage.getItem(pendingKey) === input.inputId) setReplyTo(undefined);
			confirmDraft(input.text, input.inputId);
		} catch (reason) {
			const result = await (embedded
				? embedded.snapshot(input.inputId)
				: request<Snapshot>({ action: "snapshot", inputId: input.inputId })
			).catch(() => null);
			if (result?.messages.some((m) => !m.program && m.inputId === input.inputId)) {
				if (sessionStorage.getItem(pendingKey) === input.inputId) setReplyTo(undefined);
				confirmDraft(input.text, input.inputId);
			} else if (
				(reason instanceof RejectedInput || (owner && reason instanceof BrowserAccessLost)) &&
				sessionStorage.getItem(pendingKey) === input.inputId
			) {
				sessionStorage.removeItem(pendingKey);
				setUnconfirmed(null);
				if (reason instanceof StaleReference) attach(null);
				setError(reason instanceof BrowserAccessLost ? "本机会话失效，未发送。" : reason.message);
			}
		} finally {
			inFlight.current = false;
			setNotFound(false);
			setPosting(false);
			void refresh();
		}
	}
	async function stop() {
		if (!current) return;
		try {
			const after = embedded
				? await embedded.stop(current.inputId, current.turnId)
				: await request<Snapshot>({ action: "stop", inputId: current.inputId, turnId: current.turnId });
			if (!after || !["interrupted", "interrupted_before_start", "completed"].includes(after.inputStatus))
				setError("未确认停止，请核对本轮结果");
		} catch {
			setError("停止请求未确认，请核对当前回合");
		}
		void refresh();
	}
	return (
		<div
			className={cn(
				"relative flex overflow-hidden bg-surface-0 text-text-primary",
				embedded ? "h-full min-h-0 w-full min-w-0" : "h-dvh",
			)}
			data-testid={embedded ? "embedded-conversation" : undefined}
		>
			<main className="mx-auto flex min-w-0 flex-1 flex-col">
				{!embedded && state && selectedMessage && (
					<CardDialog
						key={selectedMessage.inputId}
						message={selectedMessage}
						state={state}
						close={() => setSelected(undefined)}
						draft={text}
						submit={transferCard}
					/>
				)}
				<header
					className={cn(
						"flex shrink-0 items-center gap-2 border-b border-border px-3",
						embedded ? "h-9 min-[1100px]:h-12" : "h-16 sm:gap-3 sm:px-8",
					)}
				>
					<Orbit className="text-orange-300" strokeWidth={1.6} size={23} />
					<h2 className="text-sm font-semibold tracking-tight">
						{embedded ? (
							<>
								<span className="hidden min-[1100px]:inline">全局 Agent 对话</span>
								<span className="min-[1100px]:hidden">主聊</span>
							</>
						) : (
							"全局 Agent"
						)}
					</h2>
					{!embedded && (
						<span className="hidden rounded-full border border-border-bright px-2.5 py-1 text-xs text-text-secondary sm:inline">
							隔离体验
						</span>
					)}
					{!peer && state?.hosting && (
						<HostSelector
							status={state.hosting}
							refresh={async () => {
								await refresh();
							}}
						/>
					)}
					<span className="ml-auto flex items-center gap-1.5 text-xs text-text-secondary">
						<span
							className={online ? "size-1.5 rounded-full bg-emerald-300" : "size-1.5 rounded-full bg-orange-300"}
						/>
						{(owner && issue) ||
							(unavailable || fallback
								? (unavailableLabel ?? "未连接")
								: online
									? owner
										? busy
											? "正在回答"
											: "空闲"
										: "已连接"
									: "重连中")}
					</span>
					{!embedded && (
						<button
							type="button"
							className="p-1 lg:hidden"
							aria-label="查看开场记录"
							onClick={() => setOpen(true)}
						>
							<BookOpenText size={20} />
						</button>
					)}
				</header>
				{peer && problem?.reason !== "old" && (
					<div className="px-3 py-1 text-xs text-text-secondary [overflow-wrap:anywhere]">
						现在这里只能问答，派活和改口请到 {peer.label}
						{foreignItem && <p>当前事项不在 {peer.label}，无法引用。</p>}
						{problem && (
							<div role="status" className="text-orange-200">
								{problem.reason === "offline"
									? `连不上 ${peer.label}，正在重连。请检查网络和对方看板。`
									: problem.reason === "denied"
										? `无法访问 ${peer.label}，请核对设备是否启用和配对权限。`
										: problem.reason === "busy"
											? "等待连接较多，已改为定期刷新"
											: problem.revision
												? starting
													? ""
													: "全局 Agent 未启动"
												: `请到 ${peer.label} 核对试用状态`}
								{startFailed && <p>启动未确认，请核对状态。</p>}
								{(problem.reason === "offline" ||
									problem.reason === "denied" ||
									(startFailed && problem.revision)) &&
									unavailableContent}
								{problem.revision && embedded?.start && (
									<button
										type="button"
										className="ml-2 min-h-10 underline"
										disabled={starting}
										onClick={async () => {
											if (!problem.revision || !embedded.start) return;
											setStarting(true);
											setStartFailed(false);
											setError("");
											try {
												await embedded.start(problem.revision);
											} catch {
												setStartFailed(true);
											} finally {
												setStarting(false);
											}
										}}
									>
										{starting ? "正在启动…" : `在 ${peer.label} 启动`}
									</button>
								)}
							</div>
						)}
					</div>
				)}
				{embedded && state && ((!state.writable && !busy) || state.gaps.length > 0) && (
					<p role="status" className="px-3 py-2 text-xs text-orange-200">
						{!state.writable && !busy && "对话已暂停写入。"}
						{state.gaps.join("。")}
					</p>
				)}
				{state?.hosting === null ? (
					<p role="alert" className="px-4 py-2 text-xs text-orange-200">
						主持权无法核对，暂停写入
					</p>
				) : (
					state?.hosting?.targets.some((t) => !t.ready) && (
						<p role="alert" className="px-4 py-2 text-xs text-orange-200">
							{state.hosting.targets
								.filter((t) => !t.ready)
								.map((t) => t.board)
								.join("、")}
							未确认换任，暂停写入
						</p>
					)
				)}
				<div
					ref={list}
					onScroll={(e) => {
						const position = scrollPosition(e.currentTarget);
						if (!position.viewport || hidden.current) return;
						const prior = lastPosition.current;
						lastPosition.current = position;
						// 程序滚动的延迟事件与简版撑高时的浏览器锚定都不代表用户翻阅。
						if (
							prior &&
							(position.height !== prior.height ||
								position.viewport !== prior.viewport ||
								Math.abs(position.top - prior.top) <= 1)
						)
							return;
						resumeAfter.current = undefined;
						following.current = position.height - position.viewport - position.top < 32;
					}}
					className={cn("min-h-0 flex-1 overflow-y-auto", embedded ? "px-3" : "px-5")}
				>
					<div ref={content} className="mx-auto flex min-h-full max-w-2xl flex-col py-8">
						{embedded && (unavailable || fallback) && unavailableContent}
						{embedded &&
							!problem &&
							!state?.messages.length &&
							!((unavailable || fallback) && unavailableContent) && (
								<div className="my-auto space-y-2 px-1 text-sm leading-6 text-text-secondary">
									<h3 className="text-base font-medium text-text-primary">
										{unavailable ? "对话尚未接入" : online ? "从这里开始对话" : "正在连接全局 Agent…"}
									</h3>
									<p>
										{unavailable
											? "仍可在驾驶舱查看和处理事项。"
											: subject
												? "可以引用当前详情。作答请使用问题下方的选项。"
												: "写下要讨论的事，或从驾驶舱选择一件事项。"}
									</p>
								</div>
							)}
						{!embedded && !state?.messages.length && (
							<div className="my-auto space-y-5 py-6">
								<div className="flex items-center gap-2 text-sm font-medium text-orange-300">
									<CircleDot size={15} />
									主聊
								</div>
								<h2 className="text-3xl leading-tight font-semibold tracking-tight sm:text-4xl">
									今天想接着聊什么？
								</h2>
								<p className="max-w-md text-sm leading-6 text-text-secondary">
									这里有一条关于周报的示例决定。可以先找回原话，再继续讨论。
								</p>
								<div className="flex flex-wrap gap-2">
									{["上次周报的要求是什么？", "帮我拟一份示例周报"].map((q) => (
										<button
											type="button"
											key={q}
											onClick={() => {
												edit(q);
												field.current?.focus();
											}}
											disabled={posting || !!unconfirmed || !!text}
											className="flex items-center gap-3 rounded-full border border-border-bright px-4 py-2.5 text-sm hover:bg-surface-2 disabled:opacity-50"
										>
											{q}
											<CornerDownLeft className="text-text-secondary" size={14} />
										</button>
									))}
								</div>
							</div>
						)}
						{state?.messages.map((m) => (
							<article
								data-input={m.inputId}
								tabIndex={-1}
								key={m.inputId}
								className="mb-7 min-w-0 text-[15px] leading-7 [overflow-wrap:anywhere]"
							>
								{m.program ? (
									<p className="border-l border-border-bright pl-3 text-sm text-text-secondary whitespace-pre-wrap break-words">
										执行卡回报 · {m.text}
									</p>
								) : (
									<p className="ml-auto w-fit max-w-[90%] rounded-2xl rounded-br-md bg-surface-3 px-4 py-2.5 whitespace-pre-wrap break-words">
										{m.text}
									</p>
								)}
								<div className="mt-5 mb-2 flex items-center gap-2 text-xs text-text-secondary">
									<Orbit size={16} className="text-orange-300" />
									全局 Agent · {clock(m.recordedAt)}
									{m.topic && (
										<span className="truncate text-orange-200">
											{m.corrects ? "更正至 " : ""}
											{m.topic.label}
										</span>
									)}
									{!embedded && m.handoff && (
										<button
											className="shrink-0 underline"
											type="button"
											onClick={() => setSelected(m.inputId)}
										>
											{m.handoff.phase === "ready" ? `查看卡片 ${m.handoff.cardId}` : "继续登记"}
										</button>
									)}
								</div>
								{m.lookup && m.reply ? (
									<LookupReply
										reply={m.reply}
										onRead={() => {
											// 展开材料时保持阅读位置，避免尺寸变化把用户带到材料末尾。
											if (!following.current) return;
											following.current = false;
											resumeAfter.current = current?.inputId;
										}}
									/>
								) : m.reply ? (
									<p className="whitespace-pre-wrap break-words">{m.reply}</p>
								) : (
									<div className="flex items-center gap-2 text-sm text-text-secondary" role="status">
										{m.inputStatus === "failed" ? (
											"本轮未完成，请检查模型与存储状态"
										) : m.inputStatus === "filtered" ? (
											"本轮已完成，回复不适合在体验环境显示"
										) : m.inputStatus === "timed_out" ? (
											"响应超时，结果未知，未重发"
										) : m.inputStatus === "not_recorded" ? (
											"原话未能保存，未提交给模型"
										) : m.inputStatus === "interrupted_before_start" ? (
											m.program ? (
												"等待补交回报"
											) : (
												"已在连接前停止"
											)
										) : m.inputStatus === "unknown" ? (
											"本轮结果未知，未重发"
										) : m.inputStatus === "interrupted" ? (
											"已停止这一轮"
										) : (
											<>
												<LoaderCircle className="animate-spin" size={14} />
												{m.turnId ? "正在回答…" : "已收到，正在连接模型…"}
											</>
										)}
									</div>
								)}
								{answers.has(m.inputId) && playback(answers.get(m.inputId)!)}
								{!peer && !m.program && (m.pendingChange || m.outsideTrial) && embedded && (
									<TrialCorrection
										key={
											m.pendingChange
												? `${m.pendingChange.revision}:${m.pendingChange.selectionId}`
												: m.outsideTrial?.revision
										}
										message={m}
										transport={embedded}
										disabled={!online || !state.writable || busy || posting || !!unconfirmed}
										refresh={refresh}
									/>
								)}
								{(m.itemRef || m.conflictRef) &&
									renderReference?.({ inputId: m.inputId, itemRef: m.itemRef, conflictRef: m.conflictRef })}
							</article>
						))}
						<div ref={bottom} />
					</div>
				</div>
				<div
					className={cn(
						"mx-auto w-full max-w-3xl",
						embedded ? "shrink-0 px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]" : "px-4 pb-5 sm:px-9",
					)}
				>
					{embedded && (subject || linked) && (
						<div className="mb-2 flex items-center gap-2 text-xs">
							{linked ? (
								<>
									<span className="min-w-0 flex-1 truncate text-orange-200">
										{sameSubject(linked, subject) ? "已引用当前" : "仍引用先前"}
										{linked.conflictRef ? "矛盾" : "事项"}
									</span>
									<button
										type="button"
										disabled={posting || !!unconfirmed}
										onClick={() => attach(null)}
										className="rounded-lg px-2 py-2 hover:bg-surface-2"
									>
										取消引用
									</button>
								</>
							) : (
								subject && (
									<button
										type="button"
										className="rounded-full border border-border-bright px-3 py-2 text-orange-200 hover:bg-surface-2"
										disabled={posting || !!unconfirmed || !online}
										onClick={() => {
											attach(subject);
											field.current?.focus();
										}}
									>
										引用当前{subject.conflictRef ? "矛盾" : "事项"}
									</button>
								)
							)}
						</div>
					)}
					{replyTo && !reply && !fresh && state && (
						<p className="text-xs text-orange-200">先前选择的讨论已关闭，草稿仍在。请选择自动接话或其他讨论。</p>
					)}
					{(!!state?.messages.length || !!replyTo) && (
						<nav
							aria-label="讨论与卡片"
							className="mb-2 flex min-h-9 gap-2 overflow-x-auto whitespace-nowrap py-1 text-xs"
						>
							{replyTo && (
								<button
									className="rounded-full bg-surface-3 px-3 text-orange-200"
									type="button"
									disabled={posting || !!unconfirmed}
									onClick={() => setReplyTo(undefined)}
								>
									自动接话
								</button>
							)}
							<button
								className={cn("rounded-full bg-surface-3 px-3 py-1.5", fresh && "text-orange-200")}
								type="button"
								disabled={posting || !!unconfirmed}
								aria-pressed={fresh}
								onClick={() => setReplyTo("new")}
							>
								{fresh ? "下条另开讨论" : "另开干净讨论"}
							</button>
							{activeTopics.map((m) => (
								<div key={m.inputId} className="flex items-center rounded-full border border-border-bright">
									<button
										type="button"
										className={cn("px-3 py-2", reply === m ? "text-orange-200" : "text-text-secondary")}
										disabled={posting || !!unconfirmed}
										aria-pressed={reply === m}
										onClick={() => {
											setReplyTo(m.inputId);
											field.current?.focus();
										}}
									>
										{reply === m ? "接着聊 · " : ""}
										{m.topic?.label}
									</button>
									{!embedded && (
										<button
											type="button"
											aria-label={`转卡 · ${m.topic?.label}`}
											disabled={!m.topic?.complete || !state?.writable || posting || !!unconfirmed}
											className="border-l border-border-bright px-3 text-orange-200 disabled:opacity-50"
											onClick={() => setSelected(m.inputId)}
										>
											{m.topic?.complete ? "转卡" : "有未完成回合"}
										</button>
									)}
								</div>
							))}
							{cards
								.slice()
								.reverse()
								.map((m) => (
									<button
										key={m.inputId}
										type="button"
										onClick={() => setSelected(m.inputId)}
										className="rounded-full border border-border-bright px-3 py-2 text-orange-200"
									>
										{m.handoff?.phase === "ready"
											? `未启动 · ${m.handoff.cardId}`
											: `待核对 · ${m.topic?.label}`}
									</button>
								))}
						</nav>
					)}
					{expired && (
						<p role="alert" className="mb-3 text-sm text-orange-200">
							会话已失效，
							<button type="button" className="underline" onClick={() => window.location.reload()}>
								刷新页面重新连接
							</button>
						</p>
					)}
					{unconfirmed && !posting && (
						<div role="status" className="mb-2 text-sm text-orange-200">
							接收结果未知，已保留原文。
							<button type="button" className="underline" onClick={() => void refresh()}>
								核对记录
							</button>{" "}
							{peer && online && notFound && (
								<button
									type="button"
									className="mr-2 underline disabled:opacity-50"
									disabled={!state?.writable || busy}
									onClick={() => void send(unconfirmed)}
								>
									查无记录，按原编号重试
								</button>
							)}
							{online && notFound && (
								<button
									type="button"
									className="underline"
									onClick={() => {
										sessionStorage.removeItem(pendingKey);
										setUnconfirmed(null);
										setNotFound(false);
									}}
								>
									查无这条记录，恢复编辑
								</button>
							)}
						</div>
					)}
					{error && (
						<p role="alert" className="mb-3 text-sm text-orange-200">
							{error}
						</p>
					)}
					{!peer && !draft.history && !!text.trim() && !unconfirmed && (
						<div role="status" className="mb-1 flex flex-wrap items-center gap-x-2 text-xs text-orange-200">
							<span className="min-w-36 flex-1">
								无法确认整条键入。可照常发送，若要作为要求请清空后重新键入。
							</span>
							<button
								type="button"
								className="min-h-10 px-1 underline"
								disabled={posting}
								onClick={() => {
									edit("");
									field.current?.focus();
								}}
							>
								清空重写
							</button>
						</div>
					)}
					<form
						className="rounded-2xl border border-border-bright bg-surface-1 p-3 shadow-lg focus-within:border-orange-300/60"
						onSubmit={(e) => {
							e.preventDefault();
							void send();
						}}
					>
						{embedded && draft.voiceInput && (
							<div role="status" className="text-xs text-text-secondary">
								语音草稿 · 核对后点发送，仅用于问答
								<button
									type="button"
									className="ml-2 underline"
									disabled={posting || !!unconfirmed}
									onClick={() => {
										setError("");
										edit("");
										field.current?.focus();
									}}
								>
									清空重写
								</button>
							</div>
						)}
						<textarea
							ref={field}
							aria-label="消息"
							readOnly={posting || !!unconfirmed}
							maxLength={6000}
							rows={embedded ? 2 : 3}
							className="max-h-48 w-full resize-none bg-transparent px-1.5 py-1 text-base outline-none placeholder:text-text-secondary"
							placeholder={embedded ? "写消息…" : "写一条模拟消息…"}
							value={text}
							onPaste={(e) => markTransfer("paste", e.clipboardData)}
							onDrop={(e) => markTransfer("drop", e.dataTransfer)}
							onBlur={() => {
								ime.current = false;
							}}
							onCompositionStart={() => {
								ime.current = true;
							}}
							onCompositionEnd={() => {
								ime.current = false;
								// 部分输入法先结束组字，再把同一次选词的回车交给页面。
								compositionEnded.current = true;
								window.clearTimeout(endTimer.current);
								endTimer.current = window.setTimeout(() => {
									compositionEnded.current = false;
								}, 0);
							}}
							onChange={(e) => {
								const event = e.nativeEvent as InputEvent;
								const composing = ime.current || event.isComposing;
								const inputType = event.inputType || "";
								edit(
									e.target.value,
									composing && inputType === "insertText" ? "insertCompositionText" : inputType,
									undefined,
									composing || keyboardEdit(event),
								);
							}}
							onKeyDown={(e) => {
								if (
									e.key === "Enter" &&
									!ime.current &&
									!compositionEnded.current &&
									!e.shiftKey &&
									!e.nativeEvent.isComposing &&
									e.keyCode !== 229
								) {
									e.preventDefault();
									if (!currentDraft.current.voiceInput) void send();
								}
							}}
						/>
						{embedded && panelVisible && (
							<VoiceInput
								purpose="chief_conversation"
								target={draftKey}
								workspaceId={null}
								textarea={field}
								value={text}
								originalLength={draft.voiceInput?.original.length}
								disabled={posting || !!unconfirmed || !state}
								onChange={(value, original) => edit(value, "insertFromDictation", original)}
							/>
						)}
						<div className="flex items-center justify-between gap-2 pl-2 text-xs text-text-secondary">
							<span className="inline-flex items-center gap-1.5">
								<AgentBrandIcon agentId="codex" size={12} />
								<span>Codex · Astra 6.3</span>
							</span>
							{busy ? (
								<button
									type="button"
									onClick={() => void stop()}
									className="flex items-center gap-2 rounded-full border border-border-bright px-3 py-2 text-text-primary"
								>
									<Square size={12} />
									停止
								</button>
							) : (
								<button
									type="submit"
									aria-label="发送"
									disabled={!!unconfirmed || posting || !state?.writable || !online || !text.trim() || busy}
									className="rounded-full bg-orange-300 p-2.5 text-neutral-900 hover:bg-orange-200 disabled:opacity-40"
								>
									<ArrowUp size={19} />
								</button>
							)}
						</div>
					</form>
					{!embedded && (
						<p className="pt-3 text-center text-xs text-text-secondary">仅使用合成内容 · 不操作真实看板</p>
					)}
				</div>
			</main>
			{state?.opening && !embedded && (
				<div
					className={cn(
						open
							? "absolute inset-0 z-10 ml-auto w-full max-w-sm lg:static"
							: "hidden w-80 shrink-0 lg:block xl:w-96",
					)}
				>
					<Context opening={state.opening} onClose={() => setOpen(false)} />
				</div>
			)}
		</div>
	);
}
