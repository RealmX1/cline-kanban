import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { fileToTaskImage, isAcceptedTaskImageFile } from "@/components/task-image-input-utils";
import { agentPromptFileAttachmentQueries } from "@/runtime/agent-prompt-file-attachment-query";
import { type FileExchangeUploadTarget, fileExchangeQueries } from "@/runtime/file-exchange-query";
import type { TaskImage } from "@/types";
import { readBrowserFileAsBase64 } from "@/utils/read-browser-file-as-base64";

export type RemotePromptFileExchangeUploadTarget = FileExchangeUploadTarget & { workspaceId: string };

export function useTaskPromptAttachmentUploads(input: {
	value: string;
	onValueChange: (value: string) => void;
	onImagesPrepared: (images: TaskImage[]) => void;
	onPreparationPendingChange?: (pending: boolean) => void;
	enabled: boolean;
	remoteFileExchangeUpload?: RemotePromptFileExchangeUploadTarget | null;
}) {
	const latestInputRef = useRef(input);
	latestInputRef.current = input;
	const uploadGenerationRef = useRef<symbol | null>(null);
	const pendingBatchCountRef = useRef(0);
	const [isPreparingAttachments, setIsPreparingAttachments] = useState(false);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);
	const remoteWorkspaceId = input.remoteFileExchangeUpload?.workspaceId ?? null;
	const remoteTargetKind = input.remoteFileExchangeUpload?.targetKind ?? null;
	const remoteTask =
		input.remoteFileExchangeUpload?.targetKind === "task_inbox" ? input.remoteFileExchangeUpload : null;
	useLayoutEffect(() => {
		// 将远端目标归属纳入上传代次：一旦用户在上传中途切换项目或任务，立刻作废旧批次，绝不将后续文件误发到另一设备或把旧路径写入新草稿。
		uploadGenerationRef.current = input.enabled ? Symbol("task-prompt-attachment-upload-generation") : null;
		setIsPreparingAttachments(false);
		setErrorMessage(null);
		return () => {
			uploadGenerationRef.current = null;
			pendingBatchCountRef.current = 0;
			latestInputRef.current.onPreparationPendingChange?.(false);
		};
	}, [
		input.enabled,
		remoteWorkspaceId,
		remoteTargetKind,
		remoteTask?.taskId,
		remoteTask?.expectedTargetTaskIncarnationCreatedAtEpochMs,
	]);

	const addAttachments = useCallback((files: File[]) => {
		const generation = uploadGenerationRef.current;
		if (!generation || !files.length) return;
		const capturedRemoteTarget = latestInputRef.current.remoteFileExchangeUpload
			? { ...latestInputRef.current.remoteFileExchangeUpload }
			: null;
		const isCurrentDraft = () => uploadGenerationRef.current === generation;
		pendingBatchCountRef.current += 1;
		setIsPreparingAttachments(true);
		latestInputRef.current.onPreparationPendingChange?.(true);
		setErrorMessage(null);
		void (async () => {
			try {
				for (const file of files) {
					if (!isCurrentDraft()) return;
					try {
						const isInlineImage = isAcceptedTaskImageFile(file);
						const maxMiB = capturedRemoteTarget && !isInlineImage ? 256 : 20;
						if (file.size > maxMiB * 1024 * 1024) {
							throw new Error(`${file.name} 超过单文件 ${maxMiB}MB 限额。`);
						}
						if (isInlineImage) {
							const image = await fileToTaskImage(file);
							if (!image) throw new Error(`${file.name} 图片读取失败，请重新选择。`);
							if (isCurrentDraft()) latestInputRef.current.onImagesPrepared([image]);
						} else if (capturedRemoteTarget) {
							const uploaded = await fileExchangeQueries.uploadFile({
								...capturedRemoteTarget,
								file,
								note: "Prompt 文件附件",
							});
							if (!isCurrentDraft()) return;
							const latest = latestInputRef.current;
							const reference = `附件：${JSON.stringify(file.name)}\n远端只读路径：${JSON.stringify(uploaded.landedFilePath)}`;
							const value = `${latest.value}${latest.value ? "\n\n" : ""}${reference}`;
							latestInputRef.current = { ...latest, value };
							latest.onValueChange(value);
						} else {
							const fileContentBase64 = await readBrowserFileAsBase64(file);
							if (!isCurrentDraft()) return;
							const saved = await agentPromptFileAttachmentQueries.save({
								fileName: file.name,
								fileContentBase64,
							});
							if (!isCurrentDraft()) return;
							const latest = latestInputRef.current;
							const reference = `附件：${JSON.stringify(saved.fileName)}\n持久路径：${JSON.stringify(saved.filePath)}`;
							const value = `${latest.value}${latest.value ? "\n\n" : ""}${reference}`;
							latestInputRef.current = { ...latest, value };
							latest.onValueChange(value);
						}
					} catch (error) {
						if (isCurrentDraft()) setErrorMessage(error instanceof Error ? error.message : String(error));
					}
				}
			} finally {
				if (isCurrentDraft()) {
					pendingBatchCountRef.current -= 1;
					const pending = pendingBatchCountRef.current > 0;
					setIsPreparingAttachments(pending);
					latestInputRef.current.onPreparationPendingChange?.(pending);
				}
			}
		})();
	}, []);
	return { addAttachments, isPreparingAttachments, errorMessage };
}
