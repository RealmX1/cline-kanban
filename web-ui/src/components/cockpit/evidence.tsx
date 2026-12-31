import type { CockpitItem, CockpitOriginal } from "@runtime-contract";
import { ArrowUpRight, ChevronsLeftRight, FileText, GitBranch } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { accessLost, type OnChange, readCockpit } from "./request";

export type Mark = { partId: string; point?: { x: number; y: number } };

export function Original({
	item,
	partId,
	mark,
	onChange,
}: {
	item: CockpitItem & { owner?: string };
	partId: string;
	mark?: (m: Mark) => void;
	onChange: OnChange;
}) {
	const [preview, setPreview] = useState<CockpitOriginal>();
	const [busy, setBusy] = useState(false);
	async function open() {
		setBusy(true);
		const { itemId, revision, occurrenceId } = item;
		try {
			setPreview(
				await readCockpit(
					(client) => client.getEvidence.mutate({ itemId, revision, occurrenceId, partId }),
					false,
					item.owner,
				),
			);
		} catch (error) {
			if (accessLost(error)) {
				onChange("accessLost");
				return;
			}
			setPreview({ kind: "unavailable", reason: "unavailable" });
		} finally {
			setBusy(false);
		}
	}
	const reasons = {
		unconnected: "材料生产方尚未接入",
		missing: "未找到原件",
		expired: "原件已变更或撤销",
		forbidden: "原件未授权",
		unavailable: "暂时无法读取原件",
	};
	return (
		<div className="mt-2 space-y-2">
			<Button
				size="sm"
				disabled={busy}
				icon={<FileText size={14} />}
				onClick={() => (preview ? setPreview(undefined) : void open())}
			>
				{busy
					? "读取中…"
					: `${preview ? "收起" : "查看"}${item.source === "ask" && partId === "chat-answer" ? "原话" : "原件"}`}
			</Button>
			{preview?.kind === "unavailable" && (
				<p role="status" className="text-status-orange">
					{reasons[preview.reason]}
				</p>
			)}
			{preview?.kind === "text" && (
				<pre className="max-h-80 overflow-auto rounded-md bg-surface-0 p-3 text-xs whitespace-pre-wrap">
					{preview.text}
				</pre>
			)}
			{preview?.kind === "png" && (
				<>
					<button
						type="button"
						disabled={!mark}
						aria-label="在图上标注"
						className="relative block w-full enabled:cursor-crosshair"
						onClick={(event) => {
							const rect = event.currentTarget.getBoundingClientRect();
							const clamp = (n: number) => Math.max(0, Math.min(1, n));
							mark?.({
								partId,
								point: event.detail
									? {
											x: clamp((event.clientX - rect.left) / rect.width),
											y: clamp((event.clientY - rect.top) / rect.height),
										}
									: { x: 0.5, y: 0.5 },
							});
						}}
					>
						<img className="block h-auto w-full" alt="核验原图" src={`data:image/png;base64,${preview.base64}`} />
						{item.comments?.map((c) =>
							c.partId === partId && c.point && c.revision === item.revision ? (
								<span
									className="absolute size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-status-orange"
									key={c.recordId}
									title={c.text}
									style={{ left: `${100 * c.point.x}%`, top: `${100 * c.point.y}%` }}
								/>
							) : null,
						)}
					</button>
					{mark && <p className="text-xs text-text-secondary">点图中位置留下评论</p>}
				</>
			)}
		</div>
	);
}

export function localHref(href: string, owner?: string) {
	const url = new URL(href, location.origin);
	if (owner) url.searchParams.set("owner", owner);
	else url.searchParams.delete("owner");
	return location.pathname + url.search;
}
export function Context({ item, move }: { item: CockpitItem & { owner?: string }; move: (href: string) => void }) {
	function navigate(href: string) {
		return {
			href: localHref(href, item.owner),
			onClick: (e: React.MouseEvent<HTMLAnchorElement>) => {
				if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
				e.preventDefault();
				move(localHref(href, item.owner));
			},
		};
	}
	const comparison = item.comparison;
	return (
		<>
			{comparison && (
				<details className="rounded-lg border border-border-bright">
					<summary className="cursor-pointer p-3 font-medium">
						<ChevronsLeftRight className="mr-2 inline" size={16} />
						前后对比
					</summary>
					<div className="grid gap-px border-t border-border bg-border lg:grid-cols-2">
						{[
							{ name: "之前", text: comparison.before, ref: comparison.beforeRevision },
							{ name: "这次", text: comparison.after, ref: comparison.afterRevision },
						].map(({ name, text, ref }) => (
							<div key={name} className="min-w-0 space-y-2 bg-surface-1 p-3">
								<p className="flex items-center gap-2 text-xs text-text-secondary">
									<span className="shrink-0">{name}</span>
									<span className="truncate font-mono" title={ref}>
										{ref}
									</span>
								</p>
								<p className="whitespace-pre-wrap leading-relaxed">{text}</p>
							</div>
						))}
					</div>
					{comparison.previousHref && (
						<a
							className="block border-t border-border px-3 py-2 text-accent hover:underline"
							{...navigate(comparison.previousHref)}
						>
							打开上一版 <ArrowUpRight className="inline" size={14} />
						</a>
					)}
				</details>
			)}
			{item.related?.length ? (
				<section className="space-y-2">
					<h2 className="flex items-center gap-2 font-semibold">
						<GitBranch size={15} />
						相关脉络
					</h2>
					<ol className="ml-2 space-y-3 border-l border-border-bright pl-4">
						{item.related.map((link) => (
							<li key={link.itemId} className="relative">
								<span className="absolute -left-[1.3rem] top-2 size-2 rounded-full bg-accent" />
								<p className="text-xs text-text-secondary">{link.relation}</p>
								<a className="block py-1 hover:underline" {...navigate(link.href)}>
									{link.headline} <ArrowUpRight className="inline" size={13} />
								</a>
							</li>
						))}
					</ol>
				</section>
			) : null}
		</>
	);
}
