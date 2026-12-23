import {
	Download,
	FileDiff,
	FileMinus,
	FileOutput,
	FilePlus,
	FileQuestion,
	FileText,
	Folder,
	FolderOpen,
} from "lucide-react";
import { useMemo } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import type { RuntimeWorkspaceFileChange } from "@/runtime/types";
import { buildFileTree, type FileTreeNode } from "@/utils/file-tree";

const FILE_STATUS_VISUAL: Readonly<Record<string, { Icon: typeof FileText; label: string; className: string }>> = {
	added: { Icon: FilePlus, label: "新增", className: "text-status-green" },
	modified: { Icon: FileDiff, label: "修改", className: "text-status-gold" },
	deleted: { Icon: FileMinus, label: "删除", className: "text-status-red" },
	renamed: { Icon: FileOutput, label: "重命名", className: "text-status-purple" },
	untracked: { Icon: FileQuestion, label: "未跟踪", className: "text-status-cyan" },
};

export function FileChangeStatusIcon({
	status,
	size = 14,
	isSelected = false,
}: {
	status?: string | null;
	size?: number;
	isSelected?: boolean;
}): React.ReactElement {
	const visual = status ? FILE_STATUS_VISUAL[status] : undefined;
	if (!visual) {
		return <FileText size={size} className="shrink-0" aria-hidden="true" />;
	}
	const { Icon, label, className } = visual;
	return (
		<Tooltip content={`文件状态：${label}`} side="top">
			<span
				className={cn("inline-flex shrink-0 items-center", isSelected ? "text-accent-fg" : className)}
				role="img"
				aria-label={label}
				data-file-change-status={status}
			>
				<Icon size={size} aria-hidden="true" />
			</span>
		</Tooltip>
	);
}

interface FileDiffStats {
	added: number;
	removed: number;
	status?: string;
}

function FileTreeRow({
	node,
	depth,
	selectedPath,
	onSelectPath,
	diffStatsByPath,
	onDownloadFile,
}: {
	node: FileTreeNode;
	depth: number;
	selectedPath: string | null;
	onSelectPath: (path: string) => void;
	diffStatsByPath: Record<string, FileDiffStats>;
	onDownloadFile?: (path: string) => void;
}): React.ReactElement {
	const isDirectory = node.type === "directory";
	const isSelected = !isDirectory && node.path === selectedPath;
	const fileStats = !isDirectory ? diffStatsByPath[node.path] : undefined;
	const rowClassName = `kb-file-tree-row${isDirectory ? " kb-file-tree-row-directory" : ""}${isSelected ? " kb-file-tree-row-selected" : ""}`;
	const addedStatClassName = isSelected ? "text-accent-fg" : "text-status-green";
	const removedStatClassName = isSelected ? "text-accent-fg" : "text-status-red";

	return (
		<div>
			<div className="flex min-w-0 items-center">
				<button
					type="button"
					className={`${rowClassName} min-w-0 flex-1`}
					style={{ paddingLeft: depth * 12 + 8 }}
					onClick={() => {
						if (!isDirectory) {
							onSelectPath(node.path);
						}
					}}
				>
					{isDirectory ? (
						<Folder size={14} />
					) : (
						<FileChangeStatusIcon status={fileStats?.status} size={14} isSelected={isSelected} />
					)}
					<span className="truncate">{node.name}</span>
					{fileStats ? (
						<span className="font-mono" style={{ marginLeft: "auto", fontSize: 10, display: "flex", gap: 4 }}>
							{fileStats.added > 0 ? <span className={addedStatClassName}>+{fileStats.added}</span> : null}
							{fileStats.removed > 0 ? <span className={removedStatClassName}>-{fileStats.removed}</span> : null}
						</span>
					) : null}
				</button>
				{!isDirectory && onDownloadFile ? (
					<Button
						size="xs"
						variant="ghost"
						className="shrink-0"
						aria-label={`下载文件 ${node.path}`}
						icon={<Download size={12} />}
						onClick={() => onDownloadFile(node.path)}
					/>
				) : null}
			</div>
			{node.children.length > 0 ? (
				<div>
					{node.children.map((child) => (
						<FileTreeRow
							key={child.path}
							node={child}
							depth={depth + 1}
							selectedPath={selectedPath}
							onSelectPath={onSelectPath}
							diffStatsByPath={diffStatsByPath}
							onDownloadFile={onDownloadFile}
						/>
					))}
				</div>
			) : null}
		</div>
	);
}

export function FileTreePanel({
	workspaceFiles,
	selectedPath,
	onSelectPath,
	panelFlex,
	onDownloadFile,
}: {
	workspaceFiles: RuntimeWorkspaceFileChange[] | null;
	selectedPath: string | null;
	onSelectPath: (path: string) => void;
	panelFlex?: string;
	onDownloadFile?: (path: string) => void;
}): React.ReactElement {
	const referencedPaths = useMemo(() => {
		return workspaceFiles?.map((file) => file.path) ?? [];
	}, [workspaceFiles]);
	const tree = useMemo(() => buildFileTree(referencedPaths), [referencedPaths]);
	const diffStatsByPath = useMemo(() => {
		const stats: Record<string, FileDiffStats> = {};
		for (const file of workspaceFiles ?? []) {
			stats[file.path] = {
				added: file.additions,
				removed: file.deletions,
				status: file.status,
			};
		}
		return stats;
	}, [workspaceFiles]);

	return (
		<div
			style={{
				display: "flex",
				flex: panelFlex ?? "0.6 1 0",
				flexDirection: "column",
				minWidth: 0,
				minHeight: 0,
				background: "var(--color-surface-0)",
			}}
		>
			<div style={{ flex: "1 1 0", minHeight: 0, overflowY: "auto", overscrollBehavior: "contain", padding: 8 }}>
				{tree.length === 0 ? (
					<div className="kb-empty-state-center">
						<div className="flex flex-col items-center justify-center gap-3 py-12 text-text-tertiary">
							<FolderOpen size={40} />
						</div>
					</div>
				) : (
					<div>
						{tree.map((node) => (
							<FileTreeRow
								key={node.path}
								node={node}
								depth={0}
								selectedPath={selectedPath}
								onSelectPath={onSelectPath}
								diffStatsByPath={diffStatsByPath}
								onDownloadFile={onDownloadFile}
							/>
						))}
					</div>
				)}
			</div>
		</div>
	);
}
