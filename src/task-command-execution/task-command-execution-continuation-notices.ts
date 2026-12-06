import { readFile } from "node:fs/promises";
import { z } from "zod";
import {
	type TaskCommandExecutionContinuationNotice,
	type TaskCommandExecutionRecord,
	taskCommandExecutionContinuationNoticeSchema,
} from "../core/task-command-execution-contract";

import { readOnlyTaskCommandExecutionRecoveryEvidenceObservation } from "./read-only-task-command-execution-recovery-evidence-observation";

const continuationNoticeManifestSchema = z.object({
	notices: z.array(taskCommandExecutionContinuationNoticeSchema),
	backgroundPresentation: z.unknown().optional(),
});
const backgroundPresentationSchema = z.object({
	materialSha256: z.string().regex(/^[a-f0-9]{64}$/u),
	notice: taskCommandExecutionContinuationNoticeSchema.optional(),
});

async function readContinuationNoticeManifest(record: TaskCommandExecutionRecord) {
	if (!record.specification.continuationNoticesFile) return null;
	try {
		const manifest = continuationNoticeManifestSchema.parse(
			JSON.parse(await readFile(record.specification.continuationNoticesFile, "utf8")),
		);
		const presentation = backgroundPresentationSchema.safeParse(manifest.backgroundPresentation);
		const background =
			!manifest.notices.length &&
			record.specification.readOnlyRecoveryEvidenceObservationCommand &&
			presentation.success &&
			presentation.data.materialSha256 === record.specification.materialSha256
				? presentation.data
				: undefined;
		return { notices: manifest.notices, background };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

export async function hasBackgroundTaskCommandPresentation(record: TaskCommandExecutionRecord) {
	return !!(await readContinuationNoticeManifest(record))?.background;
}

export async function readEligibleTaskCommandContinuationNotices(
	record: TaskCommandExecutionRecord,
	result: Record<string, unknown> | null,
): Promise<TaskCommandExecutionContinuationNotice[]> {
	if (record.specification.continuationNoticesFile) {
		const manifest = await readContinuationNoticeManifest(record);
		if (!manifest) return [];
		// 发布通知只写入扩展区。旧版能读取该清单，但看不到新版的后台通知。
		const notices = [...manifest.notices, ...(manifest.background?.notice ? [manifest.background.notice] : [])];
		if (new Set(notices.map((notice) => notice.noticeId)).size !== notices.length)
			throw new Error("后台事件清单含重复 noticeId");
		const currentNotice = taskCommandExecutionContinuationNoticeSchema.safeParse(result?.agentContinuationNotice);
		return notices.filter(
			(notice) =>
				!notice.requiresCurrentResultNoticeMatch ||
				(currentNotice.success &&
					currentNotice.data.requiresCurrentResultNoticeMatch === true &&
					currentNotice.data.noticeId === notice.noticeId &&
					currentNotice.data.stage === notice.stage &&
					currentNotice.data.text === notice.text),
		);
	}
	if (result?.agentContinuationNotice !== undefined)
		return [taskCommandExecutionContinuationNoticeSchema.parse(result.agentContinuationNotice)];
	return [];
}

export async function assertTaskCommandContinuationNoticeStillEligible(
	record: TaskCommandExecutionRecord,
): Promise<void> {
	const delivery = record.resultDelivery;
	if (!delivery) return;
	let result: Record<string, unknown> | null = null;
	try {
		result = JSON.parse(await readFile(record.specification.resultFile, "utf8")) as Record<string, unknown>;
	} catch (error) {
		// reviewer 阶段可能先于业务结果发布；损坏或不可读的既有原件继续阻止写入。
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const notices = await readEligibleTaskCommandContinuationNotices(record, result);
	if (!delivery.producerNoticeId) {
		if (notices.length > 0) throw new Error("后台事件已被新补充或结果修订替代，先对账既有接受，再选择当前有效事件");
		const disposition = result?.disposition;
		const expected =
			disposition === "agent_review_ready" || disposition === "agent_judgment_required"
				? formatTaskCommandContinuationNotice({ ...record, businessDisposition: disposition })
				: null;
		if (expected !== delivery.text) throw new Error("通用回退正文已与当前结果不一致，不能套用先前文案");
		return;
	}
	const notice = notices.find((item) => item.noticeId === delivery.producerNoticeId);
	if (!notice) throw new Error("原后台通知已从当前可投递清单撤下，可能已被消费或被新结果替换。");
	if (delivery.text !== formatTaskCommandContinuationNotice(record, notice))
		throw new Error("原后台通知的冻结正文与当前修订不一致。");
	if ((await readContinuationNoticeManifest(record))?.background?.notice?.noticeId === notice.noticeId) {
		// 资格检查取注册规格中已冻结的只读观察，不从通知文件接收可执行命令。
		const command = record.specification.readOnlyRecoveryEvidenceObservationCommand;
		if (!command) throw new Error("后台通知缺少已冻结的只读资格核验");
		const evidence = await readOnlyTaskCommandExecutionRecoveryEvidenceObservation({
			command,
			workingDirectory: record.specification.workingDirectory,
			signal: AbortSignal.timeout(5_000),
		});
		if (!/^[a-f0-9]{64}$/u.test(evidence)) throw new Error("后台通知的当前通知资格未证明");
	}
}

export function formatTaskCommandContinuationNotice(
	record: TaskCommandExecutionRecord,
	notice?: TaskCommandExecutionContinuationNotice,
): string {
	return notice
		? `【所属执行后台事件：${record.specification.label}】\n${notice.text}`
		: `【所属执行后台事件：${record.specification.label}】\n结果：${record.businessDisposition ?? "待审阅"}。\n原始结果：${record.specification.resultFile}\n按本任务已有授权继续。`;
}
