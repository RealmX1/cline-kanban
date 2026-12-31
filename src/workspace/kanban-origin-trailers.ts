export function parseKanbanOriginTrailersFromCommitMessage(commitMessage: string, rejectConflicts = false) {
	let originInstanceId: string | null = null;
	let originWorkspaceId: string | null = null;
	let originTaskId: string | null = null;
	for (const rawLine of commitMessage.split(/\r?\n/u)) {
		const match = /^Kanban-Origin-(Instance-Id|Workspace-Id|Task-Id)\s*:\s*(.+)$/iu.exec(rawLine.trim());
		if (!match) continue;
		const key = match[1]?.toLowerCase();
		const value = match[2]?.trim() || null;
		if (!value) continue;
		const previous: string | null =
			key === "instance-id" ? originInstanceId : key === "workspace-id" ? originWorkspaceId : originTaskId;
		if (rejectConflicts && previous && previous !== value)
			return { originInstanceId: null, originWorkspaceId: null, originTaskId: null, conflict: true };
		if (key === "instance-id") originInstanceId = value;
		else if (key === "workspace-id") originWorkspaceId = value;
		else if (key === "task-id") originTaskId = value;
	}
	return { originInstanceId, originWorkspaceId, originTaskId };
}
