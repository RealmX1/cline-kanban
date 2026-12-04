import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import { z } from "zod";
import type { RuntimeBoardCard, RuntimeTaskSessionSummary } from "../../core/api-contract";
import {
	PEER_TASK_FRESH_MAIN_SESSION_HANDOVER_LAST_AGENT_MESSAGE_MAXIMUM_CHARACTERS,
	PEER_TASK_FRESH_MAIN_SESSION_HANDOVER_PLAN_TEXT_MAXIMUM_CHARACTERS,
} from "../../core/peer-task-claim-local-contract";
import type { TaskMainSessionHandoverMaterial } from "../../core/task-main-session-handover-contract";

// 主会话 fallback 成全新会话时交给新会话的两样来源材料：计划正文与最后一条 agent 回复。
// 来源冻结时用主会话交接现成的材料组装器取出（不启动 agent），随材料带到认领方。认领方只在主会话没能原生续接时
// 用它（原生续接时转录里本来就有）。取不到只记提示，不拦迁出。
//
// 装在 side_store_snapshot 里（用这个标签）：不认识这个标签的旧版认领方直接忽略，不会因此整条认领失败。
//
// 组装器由 runtime 注入、本模块不直接引用：迁出与认领服务也在 web-ui 的类型程序里，直接引用会把整条原生历史读取链
// 带进 web-ui 的类型检查。
export const MAIN_SESSION_FALLBACK_HANDOVER_MATERIAL_LABEL = "main_session_fallback_handover_material";

export const peerTaskMainSessionFallbackHandoverMaterialSchema = z.object({
	sourceTaskConversationSessionId: z.string().min(1),
	planText: z.string().max(PEER_TASK_FRESH_MAIN_SESSION_HANDOVER_PLAN_TEXT_MAXIMUM_CHARACTERS).nullable(),
	lastAgentMessageText: z
		.string()
		.max(PEER_TASK_FRESH_MAIN_SESSION_HANDOVER_LAST_AGENT_MESSAGE_MAXIMUM_CHARACTERS)
		.nullable(),
});
export type PeerTaskMainSessionFallbackHandoverMaterial = z.infer<
	typeof peerTaskMainSessionFallbackHandoverMaterialSchema
>;

// 计划文件只读开头与结尾各一段（超大文件不整读）：计划的结尾常是进度与下一步，不能只留开头。
const PLAN_FILE_READ_HEAD_BYTES = 128 * 1024;
const PLAN_FILE_READ_TAIL_BYTES = 128 * 1024;
const COLLECTION_TIMEOUT_MS = 10_000;

// 超长时保留开头与结尾（计划的结尾常是进度与下一步，回复的结尾常是结论），中间标明省略了多少。
export function truncatePeerTaskFallbackHandoverText(text: string, maximumCharacters: number): string {
	const trimmed = text.trim();
	if (trimmed.length <= maximumCharacters) return trimmed;
	const marker = (omitted: number) => `\n……（中间省略 ${omitted} 字）……\n`;
	const budget = maximumCharacters - marker(trimmed.length).length;
	const headLength = Math.ceil(budget / 2);
	const tailLength = budget - headLength;
	return `${trimmed.slice(0, headLength)}${marker(trimmed.length - headLength - tailLength)}${trimmed.slice(trimmed.length - tailLength)}`;
}

const isPathInside = (path: string, root: string) => path === root || path.startsWith(`${root}${sep}`);

// 计划文件只读普通文件、不跟软链；给了允许的根目录时，文件的真实路径必须落在其中一个根下。
async function readPlanFile(
	absolutePath: string,
	allowedRootDirectoryPaths: readonly string[] | null,
): Promise<{ text: string; modifiedAtEpochMs: number } | null> {
	try {
		const entry = await lstat(absolutePath);
		if (!entry.isFile()) return null;
		if (allowedRootDirectoryPaths) {
			const actual = await realpath(absolutePath);
			const roots = await Promise.all(allowedRootDirectoryPaths.map((root) => realpath(root).catch(() => null)));
			if (!roots.some((root) => root !== null && isPathInside(actual, root))) return null;
		}
		const handle = await open(absolutePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
		try {
			const { size, mtimeMs } = await handle.stat();
			const readAt = async (position: number, length: number) => {
				const buffer = Buffer.alloc(length);
				const { bytesRead } = await handle.read(buffer, 0, length, position);
				return buffer.subarray(0, bytesRead).toString("utf8");
			};
			const text =
				size <= PLAN_FILE_READ_HEAD_BYTES + PLAN_FILE_READ_TAIL_BYTES
					? await readAt(0, size)
					: `${await readAt(0, PLAN_FILE_READ_HEAD_BYTES)}\n……（中间省略约 ${size - PLAN_FILE_READ_HEAD_BYTES - PLAN_FILE_READ_TAIL_BYTES} 字节）……\n${await readAt(size - PLAN_FILE_READ_TAIL_BYTES, PLAN_FILE_READ_TAIL_BYTES)}`;
			return text.trim() ? { text, modifiedAtEpochMs: mtimeMs } : null;
		} finally {
			await handle.close().catch(() => undefined);
		}
	} catch {
		return null;
	}
}

async function readMostRecentlyModifiedPlanFile(
	paths: readonly string[],
	allowedRootDirectoryPaths: readonly string[] | null,
): Promise<string | null> {
	let best: { text: string; modifiedAtEpochMs: number } | null = null;
	for (const path of new Set(paths)) {
		const read = await readPlanFile(path, allowedRootDirectoryPaths);
		if (read && (!best || read.modifiedAtEpochMs > best.modifiedAtEpochMs)) best = read;
	}
	return best?.text ?? null;
}

// Claude 的计划目录（与 Claude CLI 同口径：设置了 CLAUDE_CONFIG_DIR 时在它下面）。
function claudePlansDirectoryPath() {
	return join(process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude"), "plans");
}

// 计划正文的取法（每一档都取最新的一份）：
// 1. 已批准的计划文件（Claude ExitPlanMode 回执与正文逐字匹配）；
// 2. 转录里内嵌的计划（`<proposed_plan>`），取最后一份；
// 3. 未确认的计划文件：只认 Claude 计划目录或来源工作树里的文件，且不是任务需求里引用的那几份（需求里引用的多是
//    参考文档，不是这个会话的计划；工作树里的文件本来也随 Git 材料过去了）。转录里顺带提到的别处文件不读，
//    免得把与本任务无关的内容带到另一台机器。
async function selectPlanText(
	material: TaskMainSessionHandoverMaterial,
	context: { taskPromptText: string; sourceWorktreePath: string },
): Promise<string | null> {
	const approved = material.planReferences.filter((reference) => reference.approvalStatus === "approved");
	const approvedText = await readMostRecentlyModifiedPlanFile(
		approved.map((reference) => reference.absolutePath),
		null,
	);
	if (approvedText) return approvedText;
	const embedded = [...(material.embeddedPlanReferences ?? [])].reverse().find((reference) => reference.text.trim());
	if (embedded) return embedded.text;
	const unconfirmed = material.planReferences
		.filter((reference) => reference.approvalStatus !== "approved")
		.map((reference) => reference.absolutePath)
		.filter(
			(path) =>
				!context.taskPromptText.includes(path) &&
				!context.taskPromptText.includes(relative(context.sourceWorktreePath, path)),
		);
	return await readMostRecentlyModifiedPlanFile(unconfirmed, [claudePlansDirectoryPath(), context.sourceWorktreePath]);
}

export function buildPeerTaskMainSessionFallbackHandoverMaterialFromHandoverMaterial(
	sourceTaskConversationSessionId: string,
	material: TaskMainSessionHandoverMaterial,
	planText: string | null,
): PeerTaskMainSessionFallbackHandoverMaterial {
	const lastAgentMessageText = material.lastAgentMessage?.text.trim() ? material.lastAgentMessage.text : null;
	// 最后一条回复本身就带着这份计划（例如 Codex 的 `<proposed_plan>`）时只交回复，不重复。
	const distinctPlanText = planText && !lastAgentMessageText?.includes(planText.trim()) ? planText : null;
	return {
		sourceTaskConversationSessionId,
		planText: distinctPlanText
			? truncatePeerTaskFallbackHandoverText(
					distinctPlanText,
					PEER_TASK_FRESH_MAIN_SESSION_HANDOVER_PLAN_TEXT_MAXIMUM_CHARACTERS,
				)
			: null,
		lastAgentMessageText: lastAgentMessageText
			? truncatePeerTaskFallbackHandoverText(
					lastAgentMessageText,
					PEER_TASK_FRESH_MAIN_SESSION_HANDOVER_LAST_AGENT_MESSAGE_MAXIMUM_CHARACTERS,
				)
			: null,
	};
}

// 主会话交接的材料组装器（`collectTaskMainSessionHandoverMaterial` 的这一用法）。
export type CollectTaskMainSessionHandoverMaterialForPeerTaskFallback = (input: {
	workspaceId: string;
	card: RuntimeBoardCard;
	sourceSummary: RuntimeTaskSessionSummary;
	workspacePath: string;
}) => Promise<TaskMainSessionHandoverMaterial>;

// 两样都取不到时返回 null（不带这份材料）。组装与计划文件读取一起受时限约束（组装器读原生历史另有页数上限）；
// 超时后不再等，冻结照常继续。
export async function collectPeerTaskMainSessionFallbackHandoverMaterial(input: {
	workspaceId: string;
	card: RuntimeBoardCard;
	mainSessionSummary: RuntimeTaskSessionSummary;
	workspacePath: string;
	collectMaterial: CollectTaskMainSessionHandoverMaterialForPeerTaskFallback;
}): Promise<PeerTaskMainSessionFallbackHandoverMaterial | null> {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	const collect = async () => {
		const material = await input.collectMaterial({
			workspaceId: input.workspaceId,
			card: input.card,
			sourceSummary: input.mainSessionSummary,
			workspacePath: input.workspacePath,
		});
		return buildPeerTaskMainSessionFallbackHandoverMaterialFromHandoverMaterial(
			input.mainSessionSummary.taskId,
			material,
			await selectPlanText(material, { taskPromptText: input.card.prompt, sourceWorktreePath: input.workspacePath }),
		);
	};
	try {
		const built = await Promise.race([
			collect(),
			new Promise<never>((_resolve, reject) => {
				timeout = setTimeout(
					() => reject(new Error(`读取来源主会话的材料超过 ${COLLECTION_TIMEOUT_MS / 1000} 秒。`)),
					COLLECTION_TIMEOUT_MS,
				);
				timeout.unref?.();
			}),
		]);
		return built.planText || built.lastAgentMessageText ? built : null;
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}
