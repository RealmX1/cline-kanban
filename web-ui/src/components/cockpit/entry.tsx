import { Compass } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "@/components/ui/cn";
import {
	reacquireKanbanWebUiPageLoadRequestOriginNonceFromRuntime as issueNonce,
	readKanbanWebUiPageLoadRequestOriginNonceForOutgoingRuntimeRequests as readNonce,
} from "@/runtime/kanban-web-ui-page-load-request-origin-nonce-store";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";

export class SessionExpired extends Error {}

/** 只转换看板生成的角色和状态标签，不应用到用户引文、问题或评论。 */
export function cockpitLabel(text: string) {
	return text === "助理" ? "全局 Agent" : text.replace(/^助理判断 · /u, "全局 Agent 判断 · ");
}

export function cockpitEvidenceText(source: string, part: { partId: string; text: string }) {
	return source === "conflict" && part.partId === "count"
		? part.text.replace(" · 助理 ", " · 全局 Agent ")
		: part.text;
}

export async function cockpitClient(renew = false) {
	if (renew) {
		const status = await fetch("/api/passcode/status", { credentials: "same-origin", cache: "no-store" });
		if (status.status === 401 || status.status === 403) throw new SessionExpired();
		if (!status.ok) throw new Error("暂时无法连接看板");
		if ((await status.json())?.authenticated !== true) throw new SessionExpired();
	}
	if (renew || !readNonce()) await issueNonce();
	return getRuntimeTrpcClient(null).cockpit;
}

export function CockpitEntry({ compact = false }: { compact?: boolean }) {
	const [count, setCount] = useState<string>("");
	useEffect(() => {
		let active = true;
		async function refresh() {
			try {
				const { counts, complete } = await (await cockpitClient()).getInboxBadgeSummary.mutate();
				if (active) setCount(complete ? String(counts.pending) : counts.pending ? `≥${counts.pending}` : "…");
			} catch {
				if (active) setCount("");
			}
		}
		void refresh();
		window.addEventListener("focus", refresh);
		return () => {
			active = false;
			window.removeEventListener("focus", refresh);
		};
	}, []);
	return (
		<a
			href={`${location.pathname}?view=cockpit`}
			target="_blank"
			rel="noopener"
			data-verification-anchor="cockpit-entry"
			title="驾驶舱"
			aria-label={`驾驶舱 ${count}`}
			className={cn(
				"inline-flex shrink-0 items-center justify-center gap-1 rounded-md text-sm text-text-primary hover:bg-surface-3 focus-visible:outline-accent",
				compact ? "sticky left-0 z-10 bg-surface-1 min-h-11 min-w-11" : "px-2 h-8",
			)}
		>
			<Compass size={17} className="text-status-blue" />
			{!compact && "驾驶舱"}
			{count && count !== "0" && <span className="text-xs font-semibold tabular-nums">{count}</span>}
		</a>
	);
}
