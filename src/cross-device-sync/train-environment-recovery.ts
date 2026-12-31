import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { readControllerHealth } from "../../scripts/train-controller.mjs";
import { isTaskCardMainSessionNeverSuccessfullyLaunched } from "../core/session-activity";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";
import { lockedFileSystem } from "../fs/locked-file-system";
import {
	readMainlineTestTrainPolicyFromRepo,
	resolveAlertRemediationDispatchPolicy,
} from "../mainline-test-train/base-branch-sync-validation-planner";
import {
	readMainlineTestTrainWarnings,
	readNativeProbeFailure,
} from "../mainline-test-train/mainline-test-train-warning";
import { readTrainSupervision, type TrainEnvironmentCause } from "../mainline-test-train/train-supervision";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { readRegisteredWorkspaceBoardAndSessionsReadOnly } from "../state/workspace-state";
import { createTaskConversationSessionOperationStore } from "../task-conversation-sessions/task-conversation-session-operation-store";
import { validationPlatformKey } from "../validation-cache/shared-validation-receipt-store";
import { writeJsonAtomically } from "../validation-cache/validation-cache-io";
import { readCrossDeviceSyncConfig } from "./config";
import { dispatchFollowTask } from "./deploy-follow-cli-dispatch";
import { digest } from "./public-first";
import type { BaseRefreshResult } from "./refresh";

const labels: Record<TrainEnvironmentCause, string> = {
	python3: "Python",
	tmux: "tmux",
	chromium: "Chromium",
	node_modules: "依赖与锁文件不符",
	native_abi: "原生模块加载失败，核对 Node ABI",
	coordination: "跨机验证或协调条件未满足",
};

export interface EnvironmentBlock {
	platform: string;
	target: string;
	since: number;
	attempts: number;
	causes: string[];
	reason: string;
	ready: boolean;
}

// 运行时与列车可能使用不同的 Node。告警只用于定位平台，派修前必须回读对应的监督记录。
export async function observeEnvironment(
	commonDirectory: string,
	refresh?: BaseRefreshResult | null,
): Promise<EnvironmentBlock | null> {
	const root = { gitCommonDirectory: commonDirectory };
	const now = Date.now();
	const controller = readControllerHealth(commonDirectory);
	let pending: EnvironmentBlock | null = null;
	let unknown = false;
	if (controller.status === "unavailable" && controller.pendingSinceMs !== null && controller.platformKey) {
		pending = {
			platform: controller.platformKey,
			target: controller.lastObservedLocalTip ?? "",
			since: controller.pendingSinceMs,
			attempts: 0,
			causes: ["controller"],
			reason: "列车控制器不可用，核对启动入口、Node 版本和 SQLite 原生模块 ABI",
			ready:
				!!controller.lastObservedLocalTip &&
				now - controller.pendingSinceMs >= 30 * 60_000 &&
				now - (controller.observedAtMs ?? 0) < 15 * 60_000 &&
				controller.lastObservedLocalTip === refresh?.localTipAfter,
		};
	}
	const warnings = await readMainlineTestTrainWarnings(root);
	const platforms = new Set(
		warnings
			.filter((w) => w.baseRef === "main" && (w.reason === "environment_blocked" || w.reason === "stalled"))
			.reverse()
			.map((w) => w.platformKey),
	);
	platforms.add(validationPlatformKey());
	for (const platform of platforms) {
		const scope = { ...root, baseRef: "main", platformKey: platform };
		const state = await readTrainSupervision(scope).catch(() => null);
		if (!state || state.outage === "integrity") {
			unknown = true;
			continue;
		}
		const native = await readNativeProbeFailure(scope).catch(() => undefined);
		if (native === undefined) {
			unknown = true;
			continue;
		}
		if (native) {
			const abi = {
				platform,
				target: refresh?.localTipAfter ?? "",
				since: native.since,
				attempts: native.attempts,
				causes: ["native_abi"],
				reason: labels.native_abi,
				ready:
					!!refresh?.localTipAfter &&
					native.attempts >= 3 &&
					!state.inFlight.length &&
					now >= native.at &&
					now - native.at < 15 * 60_000,
			};
			if (abi.ready) return abi;
			pending ??= abi;
			continue;
		}
		const issue = state.issue;
		if (
			issue?.kind !== "environment_blocked" ||
			state.outage !== "environment_blocked" ||
			!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(issue.target)
		)
			continue;
		if (refresh?.remoteTip && issue.target !== refresh.remoteTip && issue.target !== refresh.localTipAfter) continue;
		const diverged =
			!!refresh?.remoteTip &&
			!!refresh.localTipAfter &&
			refresh.localTipAfter !== refresh.remoteTip &&
			refresh.status !== "local_ahead";
		const causes = issue.causes ?? [];
		const details = causes.map((key) => labels[key]);
		if (diverged)
			details.unshift(
				refresh.status === "skipped_dirty" || refresh.status === "skipped_untracked_would_be_overwritten"
					? "本地改动阻止主仓快进，先核对冲突路径"
					: "主仓与待验目标不同，先核对同步状态",
			);
		const diagnosis = {
			platform,
			target: issue.target,
			since: issue.since,
			attempts: issue.attempts,
			causes: diverged ? ["checkout", ...causes] : causes,
			reason: details.join("、") || "核对列车控制器和宿主工具",
			ready:
				issue.attempts >= 3 &&
				!state.inFlight.length &&
				(issue.target === refresh?.remoteTip || issue.target === refresh?.localTipAfter) &&
				now < issue.next + 15 * 60_000,
		};
		if (diagnosis.ready) return diagnosis;
		pending ??= diagnosis;
	}
	if (!pending && unknown) throw new Error("无法完整核对列车监督记录");
	return pending;
}

const prefix = "主线列车环境处置 ";
const receipt = z.object({
	key: z.string(),
	requestId: z.uuid(),
	missingAt: z.number().optional(),
	since: z.number(),
	attempts: z.number(),
	at: z.number(),
	status: z.enum(["checking", "creating", "created", "started", "failed"]),
	taskId: z.string().nullable(),
});
type Receipt = z.infer<typeof receipt>;
type Owner = { id: string; startable: boolean; closed: boolean; marker: string };
type Context = {
	repo: string;
	commonDirectory: string;
	groupIds: string[];
	workspacePaths?: ReadonlyMap<string, string>;
	stillCurrent: () => Promise<boolean>;
};

async function owners({ repo, groupIds, workspacePaths }: Context): Promise<Owner[]> {
	const result: Owner[] = [];
	for (const workspaceId of groupIds) {
		const { board, sessions, kind } = await readRegisteredWorkspaceBoardAndSessionsReadOnly(
			getRuntimeHomePath(),
			workspaceId,
		);
		if (!board) {
			if (kind === "uninitialized") continue;
			throw new Error("无法核对已有环境处置卡");
		}
		const operations = await createTaskConversationSessionOperationStore().read({
			workspaceId,
			workspacePath: workspacePaths?.get(workspaceId) ?? repo,
		});
		for (const column of board.columns)
			for (const card of column.cards) {
				if (!card.prompt.startsWith(prefix)) continue;
				const sessionId = resolveMainTaskConversationSessionId(card);
				result.push({
					id: card.id,
					marker: card.prompt.split("\n", 1)[0] ?? "",
					closed: column.id === "trash",
					startable:
						column.id === "backlog" &&
						!card.taskShelvingState?.isShelved &&
						!card.taskPeerInstanceOwnershipTransfer &&
						!operations.explicitlyStoppedSessionIds.includes(sessionId) &&
						isTaskCardMainSessionNeverSuccessfullyLaunched(card, sessions[sessionId]),
				});
			}
	}
	return result;
}

function policyFor(repo: string) {
	const policy = readMainlineTestTrainPolicyFromRepo(repo);
	const settings = resolveAlertRemediationDispatchPolicy(policy);
	return policy?.enabled && policy.environmentRemediation && settings?.enabled && settings.maxRetryAttempts > 0
		? settings
		: null;
}

/** 仅处理本机环境。先登记创建意图，结果未知时只对账，不参与质量红灯认领和部署授权。 */
export async function followTrainEnvironment(
	context: Context,
	block: EnvironmentBlock,
	deps: {
		history?: typeof owners;
		dispatch?: typeof dispatchFollowTask;
		now?: () => number;
	} = {},
): Promise<string | null> {
	const { repo, commonDirectory } = context;
	const policy = policyFor(repo);
	if (!policy || !block.ready) return null;
	const key = digest(JSON.stringify([block.platform, block.since]));
	const requestId = randomUUID();
	const marker = prefix + requestId;
	const file = join(commonDirectory, "kanban-train-environment.json");
	const readOwners = deps.history ?? owners;
	const now = (deps.now ?? Date.now)();
	return lockedFileSystem.withLock({ type: "file", path: file, retries: 0 }, async () => {
		const last = await readFile(file, "utf8")
			.then((s) => receipt.parse(JSON.parse(s)))
			.catch((e: NodeJS.ErrnoException) => {
				if (e.code !== "ENOENT") throw e;
				return null;
			});
		const previous = last?.key === key && last.since === block.since ? last : null;
		const current = await readOwners(context);
		const open = current.find((o) => !o.closed);
		if (open) return `已有关联处置卡 ${open.id}`;
		if (last?.status === "creating" && !current.some((o) => o.marker === prefix + last.requestId)) {
			// 对齐部署跟进的缺失确认。同一事件不重发，后续独立事件须至少两轮完整观察相隔两分钟。
			if (last.missingAt === undefined) await writeJsonAtomically(file, { ...last, missingAt: now });
			if (previous || last.missingAt === undefined || now - last.missingAt < 120_000)
				return "建卡结果待核对，暂停重复派发";
		}
		if (previous && previous.status !== "failed" && previous.status !== "checking")
			return "本次阻塞已有处置记录，等待复核";
		const attempts = previous && ["checking", "failed"].includes(previous.status) ? previous.attempts : 0;
		if (
			attempts &&
			previous &&
			(attempts >= policy.maxRetryAttempts || now - previous.at < policy.retryCooldownMinutes * 60_000)
		)
			return "处置卡派发失败，等待复核";
		const save = (status: Receipt["status"], taskId: string | null = null) =>
			writeJsonAtomically(file, {
				key,
				requestId,
				since: block.since,
				attempts: attempts + 1,
				at: now,
				status,
				taskId,
			} satisfies Receipt);
		const verify = async () => {
			const config = await readCrossDeviceSyncConfig(repo, { requireReadable: true });
			if (
				!config.autoRefresh ||
				!(await context.stillCurrent()) ||
				JSON.stringify(policyFor(repo)) !== JSON.stringify(policy)
			)
				throw new Error("处置条件已变化");
		};
		await verify();
		await save("checking");
		const result = await (deps.dispatch ?? dispatchFollowTask)({
			repoPath: repo,
			baseRef: "main",
			title: "[OPS,CI]恢复本机主线列车验证环境",
			description: `${block.platform} 主线列车环境持续受阻，排查并恢复验证。`,
			startInPlanMode: policy.monitorFixTaskStartInPlanMode,
			start: policy.autoStartMonitorFixTask,
			prompt: [
				marker,
				`核对本机 main 测试列车环境。目标 ${block.target}，平台 ${block.platform}。`,
				block.reason,
				"先核对当前主线、实际执行器、最近预检与既有修复或部署卡。问题消失时记录证据后结束，已有任务承接时避免重复操作。",
				"按仓库规范保全本地修改，仅执行无冲突快进、空闲时按锁文件补齐普通依赖和受控复验。分别报告列车、绿水位、deploy-ready 和实际部署。",
				"不得丢弃修改、覆盖原生包、切换系统 Node、重启系统服务、推送或部署。涉及额外授权时提供证据和选项。",
			].join("\n"),
			beforeCreate: async () => {
				await verify();
				if ((await readOwners(context)).some((o) => !o.closed)) throw new Error("已有关联处置卡");
				await save("creating");
			},
			onCreated: async (id) => {
				await save("created", id);
				if (!policy.autoStartMonitorFixTask) return;
				await verify();
				const created = (await readOwners(context)).filter((o) => o.id === id && o.marker === marker);
				if (created.length !== 1 || !created[0]?.startable) throw new Error("处置卡启动资格已变化");
			},
		});
		if (!result.ok) {
			if (result.definitelyNotCreated) await save("failed");
			return result.definitelyNotCreated ? "处置卡创建失败" : "建卡结果待核对，暂停重复派发";
		}
		await save(result.started ? "started" : "created", result.taskId);
		return (result.started ? "已启动处置卡 " : "已创建处置卡，待启动 ") + result.taskId;
	});
}
