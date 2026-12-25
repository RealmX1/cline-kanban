import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";

const voice = () => getRuntimeTrpcClient(null).voice;
type Row = Awaited<ReturnType<ReturnType<typeof voice>["history"]["mutate"]>>[number];

export function Replay({ audio, name = "voice", reference }: { audio: Blob; name?: string; reference?: string }) {
	const [url, setUrl] = useState("");

	useEffect(() => {
		const src = URL.createObjectURL(audio);
		setUrl(src);
		return () => URL.revokeObjectURL(src);
	}, [audio]);
	function downloadText() {
		if (!reference) return;
		const link = document.createElement("a");
		const url = URL.createObjectURL(new Blob([reference], { type: "text/plain;charset=utf-8" }));
		link.href = url;
		link.download = `${name}.txt`;
		link.click();
		window.setTimeout(() => URL.revokeObjectURL(url), 1000);
	}
	return (
		<div className="w-full space-y-1">
			{/* biome-ignore lint/a11y/useMediaCaption: 原声用于核对旁边的逐段转写，尚未识别的录音没有字幕。 */}
			{url && <audio aria-label="回放原声" className="h-9 w-full" controls src={url} />}
			{url && (
				<a download={`${name}.wav`} className="underline" href={url}>
					下载 WAV
				</a>
			)}
			{reference && (
				<button type="button" className="ml-2 underline" onClick={downloadText}>
					下载对照文字
				</button>
			)}
		</div>
	);
}

function Recording({
	onSaved,
	target,
	row,
	onRetry,
	disabled,
}: {
	target: string;
	row: Row;
	onSaved: (row: Row) => void;
	onRetry: (audio: Blob) => void;
	disabled: boolean;
}) {
	const [audio, setAudio] = useState<Blob>();
	const [revision, setRevision] = useState(row.revision || row.original);
	const [term, setTerm] = useState(row.term);
	const [status, setStatus] = useState("");
	const [loading, setLoading] = useState(false);
	const id = row.id;
	useEffect(() => {
		let disposed = false;
		void voice()
			.audio.mutate({ target, id }, { context: { sendAsIndependentHttpRequest: true } })
			.then((encoded) => {
				if (disposed) return;
				if (!encoded) throw new Error();
				const raw = atob(encoded);
				const bytes = new Uint8Array(raw.length);
				for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
				setAudio(new Blob([bytes], { type: "audio/wav" }));
			})
			.catch(() => {
				if (!disposed) setStatus("无法读取原声");
			});
		return () => {
			disposed = true;
		};
	}, [target, id]);
	async function save() {
		if (term.trim() && (!revision.includes(term.trim()) || !/^[\p{L}\p{M}\p{N} .+#_-]+$/u.test(term.trim()))) {
			setStatus("请填写校正文字中的词语，可包含空格、数字和 . + # _ -");
			return;
		}
		setLoading(true);
		try {
			if (!(await voice().revise.mutate({ target, id, revision, term }))) throw new Error();
			onSaved({ ...row, revision: revision.trim(), term: term.trim() });
			setStatus("校正已保存");
		} catch {
			setStatus("校正保存失败，请重新打开记录后重试");
		} finally {
			setLoading(false);
		}
	}
	return (
		<section className="space-y-2 rounded border border-border p-2">
			<p className="break-words text-text-secondary">{row.model} · 原文</p>
			<p className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words">{row.original}</p>
			{audio && <Replay audio={audio} name={id} reference={revision} />}
			<textarea
				className="w-full rounded bg-surface-2 p-2"
				rows={3}
				aria-label="校正文字"
				maxLength={500000}
				value={revision}
				onChange={(e) => {
					setRevision(e.target.value);
					setStatus("");
				}}
			/>
			<label className="block">
				记住术语（可选）
				<input
					type="text"
					maxLength={64}
					value={term}
					className="mt-1 w-full rounded bg-surface-2 p-2"
					placeholder="填入校正中的术语，清空可撤销"
					onChange={(e) => {
						setTerm(e.target.value);
						setStatus("");
					}}
				/>
			</label>
			<p className="text-text-secondary">
				术语会用于本机各任务后续听写，选云端时也会发送给服务商。校正不会改写草稿。
			</p>
			<div className="flex flex-wrap gap-2">
				<Button size="sm" disabled={loading} onClick={() => void save()}>
					保存校正
				</Button>
				<Button size="sm" disabled={!audio || disabled} onClick={() => audio && onRetry(audio)}>
					用所选引擎重新识别
				</Button>
			</div>
			<span role="status">{status}</span>
		</section>
	);
}

export function VoiceHistory({
	target,
	version,
	disabled,
	onRetry,
}: {
	target: string;
	version: number;
	disabled: boolean;
	onRetry: (audio: Blob) => void;
}) {
	const [rows, setRows] = useState<Row[]>([]);
	const [search, setSearch] = useState("");
	const [input, setInput] = useState("");
	const [selected, select] = useState<string>();
	const [ids, setIds] = useState<string[]>([]);
	const [status, setStatus] = useState("");
	const [pages, setPages] = useState<number[]>([]);
	const [revision, refresh] = useState(0);
	const [confirm, setConfirm] = useState(false);
	useEffect(() => {
		let disposed = false;
		setIds([]);
		setConfirm(false);

		setStatus("读取历史…");
		void voice()
			.history.mutate({ target, search, before: pages.at(-1) })
			.then((result) => {
				if (disposed) return;
				setRows(result);
				setStatus(result.length ? "" : "没有匹配的录音");
			})
			.catch(() => {
				if (!disposed) {
					setRows([]);
					setStatus("历史读取失败，请重新搜索");
				}
			});
		return () => {
			disposed = true;
		};
	}, [target, search, version, revision, pages]);
	async function remove() {
		if (!confirm) {
			setConfirm(true);
			return;
		}
		setConfirm(false);
		try {
			await voice().remove.mutate({ target, ids });
			setRows((current) => current.filter((row) => !ids.includes(row.id)));
			refresh((r) => r + 1);
		} catch {
			setStatus("未能删除录音");
		}
	}
	return (
		<section className="space-y-2 border-t border-border pt-2">
			<div className="flex items-center gap-1">
				<strong>本会话历史</strong>
				<input
					className="min-w-0 flex-1 rounded bg-surface-2 px-2 py-1"
					placeholder="搜索原文和校正"
					maxLength={128}
					value={input}
					onChange={(e) => setInput(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter" && !e.nativeEvent.isComposing) {
							e.preventDefault();
							setPages([]);
							setSearch(input);
						}
					}}
				/>
				<Button
					size="xs"
					onClick={() => {
						setPages([]);
						setSearch(input);
					}}
				>
					搜索
				</Button>
			</div>
			{status && <span role="status">{status}</span>}
			{ids.length > 0 && (
				<Button size="sm" onClick={() => void remove()}>
					{confirm ? "确认永久删除" : "删除所选"}（{ids.length}）
				</Button>
			)}
			{rows.map((row) => (
				<div key={row.id}>
					<div className="flex items-center gap-2">
						<input
							type="checkbox"
							aria-label="选择录音"
							checked={ids.includes(row.id)}
							onChange={(e) => {
								setConfirm(false);
								setIds(e.target.checked ? [...ids, row.id] : ids.filter((id) => id !== row.id));
							}}
						/>
						<button
							type="button"
							onClick={() => select(row.id === selected ? undefined : row.id)}
							className="min-w-0 flex-1 rounded px-1 py-1 text-left hover:bg-surface-2"
							aria-expanded={selected === row.id}
						>
							<span className="text-text-secondary">
								{new Date(row.at).toLocaleString()} · {row.inserted ? "已插入过草稿" : "未确认插入"}
							</span>
							<span className="block truncate">{row.revision || row.original}</span>
						</button>
					</div>
					{selected === row.id && (
						<Recording
							onSaved={(saved) =>
								setRows((current) =>
									current.map((entry) =>
										entry.id === saved.id ? { ...entry, revision: saved.revision, term: saved.term } : entry,
									),
								)
							}
							row={row}
							target={target}
							disabled={disabled}
							onRetry={onRetry}
						/>
					)}
				</div>
			))}
			{pages.length > 0 && (
				<Button size="sm" onClick={() => setPages(pages.slice(0, -1))}>
					上一页
				</Button>
			)}
			{rows.length === 20 && (
				<Button size="sm" onClick={() => setPages([...pages, rows[19]!.position])}>
					下一页
				</Button>
			)}
		</section>
	);
}
