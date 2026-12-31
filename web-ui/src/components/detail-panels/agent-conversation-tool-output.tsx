import { useMemo, useState } from "react";
import { buildUnifiedDiffRows, parsePatchToRows, ReadOnlyUnifiedDiff } from "@/components/shared/diff-renderer";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";

// 收起时只挂载开头和末尾。按需展开使用完整正文，避免流式写入时反复排版整份日志。
const PREVIEW_CHARS = 8192;
export function ToolOutput({ text, error = false }: { text: string; error?: boolean }) {
	const [expanded, setExpanded] = useState(false);
	const long = text.length > PREVIEW_CHARS * 2;
	return (
		<>
			{long && (
				<Button size="sm" variant="ghost" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
					{expanded ? "收起长输出" : "展开完整输出"}
				</Button>
			)}
			<pre
				className={cn(
					"max-h-72 overflow-auto rounded px-2 py-1.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all",
					error ? "bg-status-red/5 text-status-red" : "bg-surface-0 text-text-primary",
				)}
			>
				{!expanded && long
					? [text.slice(0, PREVIEW_CHARS), "… 中间内容已折叠 …", text.slice(-PREVIEW_CHARS)].join("\n")
					: text}
			</pre>
		</>
	);
}

export type ToolFileChange = { path: string } & (
	| { oldText: string | null; newText: string | null }
	| { patch: string }
);

/** Codex 返回按文件分组的补丁。仅在每一项都能解释时替代文本投影，避免吞掉部分修改。 */
export function readToolFilePatches(output: unknown): ToolFileChange[] {
	if (
		!output ||
		typeof output !== "object" ||
		!("type" in output) ||
		output.type !== "fileChange" ||
		!("changes" in output) ||
		!Array.isArray(output.changes)
	)
		return [];
	const patches: ToolFileChange[] = [];
	for (const entry of output.changes as unknown[]) {
		if (
			!entry ||
			typeof entry !== "object" ||
			!("path" in entry) ||
			!("diff" in entry) ||
			typeof entry.path !== "string" ||
			typeof entry.diff !== "string"
		)
			return [];
		patches.push({ path: entry.path, patch: entry.diff });
	}
	return patches;
}

export function StructuredDiffPreview({ diff }: { diff: ToolFileChange }) {
	// 逐行及词级 diff 只用于普通片段。遇到巨型文件、压缩单行或不规则补丁时保留原始文本。
	const rows = useMemo(() => {
		const source = "patch" in diff ? diff.patch : [diff.oldText, diff.newText].join("\n");
		if (source.length > 32768 || source.split("\n").length > 1000 || /[^\n]{2048}/.test(source)) return null;
		if ("patch" in diff)
			return /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m.test(diff.patch) ? parsePatchToRows(diff.patch) : null;
		return buildUnifiedDiffRows(diff.oldText, diff.newText ?? "");
	}, [diff]);
	return (
		<div className="overflow-hidden rounded border border-border bg-surface-0">
			<div className="break-all border-b border-border bg-surface-2 px-2 py-1 font-mono text-[11px] text-text-secondary">
				{diff.path}
			</div>
			{rows?.length ? (
				<div className="max-h-72 overflow-auto">
					<ReadOnlyUnifiedDiff rows={rows} path={diff.path} />
				</div>
			) : "patch" in diff ? (
				<ToolOutput text={diff.patch} />
			) : (
				<div className="space-y-1 text-xs text-text-tertiary">
					{diff.oldText !== null && (
						<>
							修改前
							<ToolOutput text={diff.oldText} />
						</>
					)}
					{diff.newText !== null && (
						<>
							修改后
							<ToolOutput text={diff.newText} />
						</>
					)}
				</div>
			)}
		</div>
	);
}
