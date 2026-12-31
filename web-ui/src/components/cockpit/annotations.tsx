import type { CockpitAnnotations } from "@runtime-contract";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { delivery } from "./conversation";
import { accessLost, type OnChange, readCockpit } from "./request";

export function Annotations({
	onChange,
	owner,
	projects,
	move,
}: {
	onChange: OnChange;
	owner?: string;
	projects: string[];
	move: (href: string) => void;
}) {
	const [workspaceId, workspace] = useState("");
	const [sessionId, session] = useState("");
	const [data, setData] = useState<CockpitAnnotations>();
	const [earlier, setEarlier] = useState<CockpitAnnotations[]>([]);
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState(false);
	async function query(before?: number) {
		setBusy(true);
		setFailed(false);
		try {
			const page = await readCockpit(
				(c) =>
					c.listAnnotations.mutate({
						workspaceId: workspaceId || undefined,
						sessionId: sessionId.trim() || undefined,
						before,
					}),
				false,
				owner,
			);
			setEarlier(before && data ? [...earlier, data] : []);
			setData(page);
		} catch (e) {
			if (accessLost(e)) onChange("accessLost");
			else setFailed(true);
		} finally {
			setBusy(false);
		}
	}
	return (
		<section className="mt-3 space-y-2 border-t border-border pt-3 text-sm">
			<h3 className="font-semibold">问题标注</h3>
			<form
				className="flex flex-wrap items-center gap-2"
				onSubmit={(e) => {
					e.preventDefault();
					void query();
				}}
			>
				<select
					disabled={busy}
					aria-label="标注项目"
					value={workspaceId}
					className="max-w-36 rounded bg-surface-2 p-2"
					onChange={(e) => {
						workspace(e.target.value);
						setData(undefined);
					}}
				>
					<option value="">全部项目</option>
					{projects.map((p) => (
						<option key={p}>{p}</option>
					))}
				</select>
				<input
					disabled={busy}
					aria-label="提问会话"
					placeholder="提问会话 ID"
					className="min-w-24 flex-1 rounded border border-border bg-surface-0 p-2"
					value={sessionId}
					onChange={(e) => {
						session(e.target.value);
						setData(undefined);
					}}
				/>
				<Button disabled={busy} type="submit">
					查询标注
				</Button>
			</form>
			{failed && <p role="alert">标注暂不可读</p>}
			{data?.entries.length === 0 && <p>暂无标注</p>}
			{data?.entries.map((row) => (
				<div key={row.recordId} className="space-y-1 rounded-md bg-surface-2 p-2 [overflow-wrap:anywhere]">
					<p className="text-xs text-text-secondary">
						{row.workspaceId} · {row.sessionId} · {new Date(row.recordedAt).toLocaleString()}
					</p>
					<p className="text-xs text-text-secondary">
						版本 {row.revision.slice(0, 8)} · {delivery[row.deliveryOutcome]}
					</p>
					<button
						className="text-left hover:underline"
						type="button"
						onClick={() =>
							move(
								`?${new URLSearchParams({ view: "cockpit", ...(owner ? { owner } : {}), item: row.itemId, rev: row.revision })}`,
							)
						}
					>
						{row.question.trim() || "待核对的提问"}
					</button>
					<p className="whitespace-pre-wrap text-status-blue">{row.text}</p>
				</div>
			))}
			{data && earlier.length > 0 && (
				<Button
					disabled={busy}
					onClick={() => {
						setData(earlier.at(-1));
						setEarlier(earlier.slice(0, -1));
					}}
				>
					上一页
				</Button>
			)}
			{data?.next && (
				<Button disabled={busy} onClick={() => void query(data.next ?? undefined)}>
					更早的标注
				</Button>
			)}
		</section>
	);
}
