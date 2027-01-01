import { looksLikePeerKanbanInstanceQualifiedWorkspaceId } from "@runtime-peer-kanban-instance-qualified-workspace-id";
import { TRPCClientError } from "@trpc/client";
import { createWorkspaceTrpcClient, readTrpcConflictRevision } from "@/runtime/trpc-client";
import type {
	RuntimeTaskWorkspaceInfoRequest,
	RuntimeTaskWorkspaceInfoResponse,
	RuntimeWorkspaceStateResponse,
	RuntimeWorkspaceStateSaveRequest,
} from "@/runtime/types";

export class WorkspaceStateConflictError extends Error {
	readonly currentRevision: number;

	constructor(currentRevision: number, message = "Workspace state revision conflict.") {
		super(message);
		this.name = "WorkspaceStateConflictError";
		this.currentRevision = currentRevision;
	}
}

export async function fetchWorkspaceState(
	workspaceId: string,
	signal?: AbortSignal,
): Promise<RuntimeWorkspaceStateResponse> {
	const trpcClient = createWorkspaceTrpcClient(workspaceId);
	return await trpcClient.workspace.getState.query(undefined, { signal });
}

/** 读取项目分支始终使用独立请求。旧设备只提供引用，不能据此推断仓库默认分支。 */
export async function fetchTaskEditorBranchSource(
	workspaceId: string,
	signal?: AbortSignal,
	supportsGitRepositoryInfo = false,
): Promise<Pick<RuntimeWorkspaceStateResponse, "git"> & { defaultUnknown?: boolean }> {
	const client = createWorkspaceTrpcClient(workspaceId);
	const options = { signal, context: { sendAsIndependentHttpRequest: true } };
	if (supportsGitRepositoryInfo || !looksLikePeerKanbanInstanceQualifiedWorkspaceId(workspaceId)) {
		return { git: await client.workspace.getGitRepositoryInfo.query(undefined, options) };
	}
	const result = await client.workspace.getGitRefs.query(null, options);
	if (!result.ok) throw new Error("所属设备无法读取 Git 引用。");
	const local = result.refs.filter((ref) => ref.type === "branch");
	return {
		defaultUnknown: true,
		git: {
			currentBranch: local.find((ref) => ref.isHead)?.name ?? null,
			defaultBranch: null,
			branches: local.map(({ name }) => ({ name })),
		},
	};
}

export async function fetchTaskWorkspaceInfoForWorkspace(
	workspaceId: string,
	request: RuntimeTaskWorkspaceInfoRequest,
): Promise<RuntimeTaskWorkspaceInfoResponse> {
	return await createWorkspaceTrpcClient(workspaceId).workspace.getTaskContext.query(request);
}

export async function saveWorkspaceState(
	workspaceId: string,
	payload: RuntimeWorkspaceStateSaveRequest,
): Promise<RuntimeWorkspaceStateResponse> {
	const trpcClient = createWorkspaceTrpcClient(workspaceId);
	try {
		return await trpcClient.workspace.saveState.mutate(payload);
	} catch (error) {
		if (error instanceof TRPCClientError) {
			const conflictRevision = readTrpcConflictRevision(error);
			if (typeof conflictRevision === "number") {
				throw new WorkspaceStateConflictError(conflictRevision, error.message);
			}
		}
		throw error;
	}
}
