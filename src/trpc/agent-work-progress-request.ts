import { createHash } from "node:crypto";
import type { RuntimeRecordCurrentTaskProgressRequest, RuntimeTaskSessionSummary } from "../core/api-contract";

// 输入已由严格的请求 schema 按字段顺序解析。只使用请求携带的前驱和版本，不能在重试时读最新值代替。
export function resolveProgressRequest(
	input: RuntimeRecordCurrentTaskProgressRequest,
	task: { id: string; createdAt: number },
	summary: RuntimeTaskSessionSummary,
) {
	const nativeId = summary.agentNativeConversationSessionIdentity?.nativeSessionId;
	const owner = nativeId ? ["native", nativeId] : ["runtime", summary.runtimeSessionIncarnationId];
	const progressEntryId =
		input.progressEntryId ??
		`auto-${createHash("sha256")
			.update(JSON.stringify([task.id, task.createdAt, summary.taskId, owner, input]))
			.digest("hex")
			.slice(0, 32)}`;
	// 显式 ID 继续使用旧版字段顺序和指纹，确保升级前的请求仍能重放。
	const { progressEntryId: _id, ...fields } = input;
	const request = { progressEntryId, ...fields };
	const fingerprint = createHash("sha256")
		.update(JSON.stringify([request, nativeId, summary.taskId]))
		.digest("hex");
	return { request, fingerprint };
}
