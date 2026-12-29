import { KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_UNKNOWN_REACQUIRE_AND_RETRY_ERROR_MESSAGE } from "@runtime-kanban-web-ui-page-load-request-origin-nonce";
import {
	reacquireKanbanWebUiPageLoadRequestOriginNonceUnlessAlreadyReplacedSince,
	readKanbanWebUiPageLoadRequestOriginNonceForOutgoingRuntimeRequests,
} from "@/runtime/kanban-web-ui-page-load-request-origin-nonce-store";
import {
	buildRuntimeTrpcRequestHeadersWithWorkspaceScopeAndWebUiPageLoadNonce,
	getRuntimeTrpcClient,
} from "@/runtime/trpc-client";

export interface FileExchangeFileEntryItem {
	relativePath: string;
	byteLength: number;
	sha256: string;
}

export interface FileExchangeSourceAttributionSummary {
	originKind: "local_task" | "local_cli" | "local_web_ui" | "peer_instance" | "unknown";
	instanceId: string | null;
	instanceDisplayName: string | null;
	workspaceId: string | null;
	taskId: string | null;
	actorKind: string | null;
	declaredSummary: string | null;
}

export interface FileExchangeInboxManifestItem {
	transferId: string;
	targetKind: "task_inbox" | "workspace_inbox";
	workspaceId: string;
	taskId: string | null;
	label: string | null;
	note: string | null;
	receivedAtEpochMs: number;
	expiresAtEpochMs: number;
	pinned: boolean;
	totalBytes: number;
	payloadSha256: string;
	fileCount: number;
	storageMode: string;
	landedDirectoryPath: string;
	files: FileExchangeFileEntryItem[];
	sourceAttribution: FileExchangeSourceAttributionSummary;
}

export interface FileExchangeOutboxManifestItem {
	packageId: string;
	workspaceId: string;
	taskId: string;
	label: string | null;
	note: string | null;
	createdAtEpochMs: number;
	expiresAtEpochMs: number;
	pinned: boolean;
	totalBytes: number;
	archiveByteLength: number;
	archiveSha256: string;
	fileCount: number;
	files: FileExchangeFileEntryItem[];
	sourceAttribution: FileExchangeSourceAttributionSummary;
}

export interface FileExchangeListResult {
	ok: true;
	workspaceId: string;
	taskId: string | null;
	taskInbox: FileExchangeInboxManifestItem[];
	taskOutbox: FileExchangeOutboxManifestItem[];
	workspaceInbox: FileExchangeInboxManifestItem[];
}

export interface FileExchangeBrowserUploadResult {
	ok: true;
	deduplicated: boolean;
	manifest: FileExchangeInboxManifestItem;
	landedFilePath: string;
}

export type FileExchangeUploadTarget =
	| { targetKind: "task_inbox"; taskId: string; expectedTargetTaskIncarnationCreatedAtEpochMs: number }
	| { targetKind: "workspace_inbox" };

export function buildFileExchangeDownloadUrl(input: {
	workspaceId: string;
	scope: "task_inbox" | "task_outbox" | "task_outbox_archive" | "workspace_inbox";
	taskId?: string | null;
	entryId: string;
	relativePath?: string | null;
}): string {
	const search = new URLSearchParams({
		workspaceId: input.workspaceId,
		scope: input.scope,
		entryId: input.entryId,
		...(input.relativePath ? { file: input.relativePath } : {}),
		...(input.taskId ? { taskId: input.taskId } : {}),
	});
	return `/api/file-exchange/download?${search.toString()}`;
}

export const fileExchangeQueries = {
	list: async (
		workspaceId: string,
		input: { scope?: "task" | "workspace" | "all"; taskId?: string },
	): Promise<FileExchangeListResult> => {
		return (await getRuntimeTrpcClient(workspaceId).fileExchange.list.query({
			scope: input.scope ?? "all",
			...(input.taskId ? { taskId: input.taskId } : {}),
		})) as FileExchangeListResult;
	},

	getWorkspaceInboxSettings: async (workspaceId: string) => {
		return await getRuntimeTrpcClient(workspaceId).fileExchange.getWorkspaceInboxSettings.query();
	},

	setWorkspaceInboxSettings: async (
		workspaceId: string,
		input: { mode?: "disabled" | "runtime_home_only" | "repo_subdir"; repoRelativeDir?: string },
	) => {
		return await getRuntimeTrpcClient(workspaceId).fileExchange.setWorkspaceInboxSettings.mutate(input);
	},

	uploadFile: async (
		input: FileExchangeUploadTarget & {
			workspaceId: string;
			file: File;
			note?: string;
			idempotencyKey?: string;
		},
	): Promise<FileExchangeBrowserUploadResult> => {
		const search = new URLSearchParams({
			workspaceId: input.workspaceId,
			targetKind: input.targetKind,
			fileName: input.file.name,
			...(input.targetKind === "task_inbox"
				? {
						taskId: input.taskId,
						expectedTargetTaskIncarnationCreatedAtEpochMs: String(
							input.expectedTargetTaskIncarnationCreatedAtEpochMs,
						),
					}
				: {}),
			...(input.note?.trim() ? { note: input.note.trim() } : {}),
			...(input.idempotencyKey?.trim() ? { idempotencyKey: input.idempotencyKey.trim() } : {}),
		});
		const executeUploadOnce = async () => {
			const nonceBefore = readKanbanWebUiPageLoadRequestOriginNonceForOutgoingRuntimeRequests();
			if (!nonceBefore) {
				await reacquireKanbanWebUiPageLoadRequestOriginNonceUnlessAlreadyReplacedSince(null).catch(() => undefined);
			}
			const headers = buildRuntimeTrpcRequestHeadersWithWorkspaceScopeAndWebUiPageLoadNonce(input.workspaceId);
			const response = await fetch(`/api/file-exchange/upload?${search.toString()}`, {
				method: "POST",
				headers: {
					...headers,
					"content-type": "application/octet-stream",
				},
				body: input.file,
				credentials: "same-origin",
			});
			const rawText = await response.text();
			let parsed: unknown = null;
			try {
				parsed = JSON.parse(rawText);
			} catch {
				parsed = null;
			}
			return { response, parsed, nonceUsed: headers["x-kanban-web-ui-page-load-request-origin-nonce"] ?? null };
		};

		let attempt = await executeUploadOnce();
		if (
			attempt.response.status === 403 &&
			attempt.parsed &&
			typeof attempt.parsed === "object" &&
			"error" in attempt.parsed &&
			attempt.parsed.error === KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_UNKNOWN_REACQUIRE_AND_RETRY_ERROR_MESSAGE
		) {
			await reacquireKanbanWebUiPageLoadRequestOriginNonceUnlessAlreadyReplacedSince(attempt.nonceUsed);
			attempt = await executeUploadOnce();
		}
		if (!attempt.response.ok) {
			const errMessage =
				attempt.parsed &&
				typeof attempt.parsed === "object" &&
				"error" in attempt.parsed &&
				typeof attempt.parsed.error === "string"
					? attempt.parsed.error
					: `文件上传失败（HTTP ${attempt.response.status}）。`;
			throw new Error(errMessage);
		}
		if (!attempt.parsed || typeof attempt.parsed !== "object" || !("ok" in attempt.parsed)) {
			throw new Error("服务端返回了无效的文件上传回执。");
		}
		return attempt.parsed as FileExchangeBrowserUploadResult;
	},
};
