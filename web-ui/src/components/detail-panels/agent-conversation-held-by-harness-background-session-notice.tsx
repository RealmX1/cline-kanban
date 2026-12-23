// 「要续跑的对话正被 harness 后台会话（Claude `/background` 或空输入框按 ←）占着、不能安全收回」的终端面板提示条。
//
// 服务端续跑预检拒绝时写入 summary sidecar（api-contract 的
// runtimeAgentNativeConversationHeldByHarnessBackgroundSessionObservationSchema），并武装盯梢。这里给人三条路：
//   ① 等：kanban 正在盯，能安全收回（idle 且输入框为空）时自动接回这个终端；盯梢有时限，过时会说明；
//   ② 去那边处理：复制 `claude attach <id>`，把草稿 / 对话框处理完再回来；
//   ③ 停止后台会话并在这里续跑：确认后无条件接管——在途回合、等着的对话框、没提交的输入（包括外部编辑器里的
//      草稿）都会丢，已记录的对话保留。
// 为什么不在这里替人判断：「能不能丢」只有人知道，服务端只负责在安全时自动接回。

import { Check, ChevronDown, ChevronUp, Copy, Hand } from "lucide-react";
import { type ReactElement, useState } from "react";

import { AgentBrandIcon } from "@/components/ui/agent-brand-icon";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogBody,
	AlertDialogCancel,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import type {
	RuntimeAgentNativeConversationHeldByHarnessBackgroundSessionObservation,
	RuntimeHarnessBackgroundSessionReclaimBlockedReason,
	RuntimeTaskSessionSummary,
} from "@/runtime/types";
import { writeTextToSystemClipboardWithInsecureContextFallback } from "@/utils/write-text-to-system-clipboard-with-insecure-context-fallback";

const DESCRIPTION_OF_WHY_HARNESS_BACKGROUND_SESSION_WAS_NOT_RECLAIMED: Record<
	RuntimeHarnessBackgroundSessionReclaimBlockedReason,
	string
> = {
	background_session_generating_response_mid_turn: "它正在跑一个回合",
	background_session_waiting_for_user_decision: "它停在一个等你回答的对话框或权限请求上",
	background_session_input_box_has_unsent_text_or_is_hidden:
		"它的输入框里有没提交的内容，或输入框被外部编辑器（Ctrl+G）等盖住了",
	background_session_activity_status_unrecognized: "看不出它此刻是否空闲",
	background_session_did_not_release_after_stop: "停止它之后它仍没有释放这段对话",
};

interface BackgroundSessionActions {
	isRestartingAgentSession: boolean;
	onForceStopHarnessBackgroundSessionAndResumeHere: () => Promise<void>;
}

export function AgentConversationHeldByHarnessBackgroundSessionNotice({
	workspaceId,
	summary,
	...actions
}: BackgroundSessionActions & {
	workspaceId: string | null;
	summary: RuntimeTaskSessionSummary | null;
}): ReactElement | null {
	const observation = summary?.agentNativeConversationHeldByHarnessBackgroundSessionObservation;
	if (!observation) {
		return null;
	}
	// 每个终端只记最近收起的一条。只有接管目标变化才重置确认框和复制状态。
	const storageKey = `kanban:collapsed-background-session-notice:${JSON.stringify([workspaceId, summary.taskId])}`;
	return (
		<BackgroundSessionNotice
			key={JSON.stringify([storageKey, observation.nativeSessionId, observation.harnessBackgroundSessionShortId])}
			storageKey={storageKey}
			observation={observation}
			{...actions}
		/>
	);
}

function BackgroundSessionNotice({
	storageKey,
	observation,
	isRestartingAgentSession,
	onForceStopHarnessBackgroundSessionAndResumeHere,
}: BackgroundSessionActions & {
	storageKey: string;
	observation: RuntimeAgentNativeConversationHeldByHarnessBackgroundSessionObservation;
}): ReactElement {
	// 普通摘要推送不重置，运行时重启可能只改变等待状态而沿用观测时间。
	const observationKey = JSON.stringify([
		observation.nativeSessionId,
		observation.harnessBackgroundSessionShortId,
		observation.observedAt,
		observation.reclaimBlockedReason,
		observation.automaticReclaimWatchActive,
	]);
	const [collapsedObservationKey, setCollapsedObservationKey] = useState(() => {
		try {
			return window.sessionStorage.getItem(storageKey);
		} catch {
			return null;
		}
	});
	const isCollapsed = collapsedObservationKey === observationKey;
	const [isTakeoverConfirmOpen, setIsTakeoverConfirmOpen] = useState(false);
	const [hasCopiedAttachCommand, setHasCopiedAttachCommand] = useState(false);
	const toggleCollapsed = () => {
		setCollapsedObservationKey(isCollapsed ? null : observationKey);
		try {
			if (isCollapsed) {
				window.sessionStorage.removeItem(storageKey);
			} else {
				window.sessionStorage.setItem(storageKey, observationKey);
			}
		} catch {
			// 禁用存储或配额不足时，仍可在当前面板收起和展开。
		}
	};
	const attachCommand = `claude attach ${observation.harnessBackgroundSessionShortId}`;
	const copyAttachCommand = async () => {
		try {
			await writeTextToSystemClipboardWithInsecureContextFallback(attachCommand);
			setHasCopiedAttachCommand(true);
		} catch {
			// 连降级的原生复制也失败时，命令本身就在文案里，人可以手动选中复制。
		}
	};
	return (
		<div className="@container flex min-w-0 flex-col gap-2 border-t border-status-orange/30 bg-status-orange/10 px-3 py-1.5 text-xs">
			<div className={cn("flex gap-1.5 text-status-orange", isCollapsed ? "items-center" : "items-start")}>
				<AgentBrandIcon
					agentId="claude"
					size={14}
					className={cn(!isCollapsed && "mt-1")}
					colorClassName="text-status-orange"
				/>
				{isCollapsed ? (
					<span className="flex min-w-0 flex-1 items-center gap-1 whitespace-nowrap leading-6">
						<span className="hidden @[280px]:inline">
							<span className="hidden @[360px]:inline">Claude Code </span>后台会话
						</span>
						<span className="font-mono">{observation.harnessBackgroundSessionShortId}</span>
						<span className="truncate">
							· {observation.automaticReclaimWatchActive ? "正在自动等待" : "已停止自动等待"}
						</span>
					</span>
				) : (
					<span className="min-w-0 flex-1 py-0.5">
						这段对话在 Claude Code 后台会话 {observation.harnessBackgroundSessionShortId} 里（例如终端里执行过
						/background，或在空输入框按了 ←），
						{DESCRIPTION_OF_WHY_HARNESS_BACKGROUND_SESSION_WAS_NOT_RECLAIMED[observation.reclaimBlockedReason]}
						，为了不丢东西没有自动收回。
						{observation.automaticReclaimWatchActive
							? "Kanban 正在盯着它，能安全收回时会自动接回这个终端。"
							: // 停止的原因不止一种（时限、人工停止 / 启动、运行时重启、终端里已有活会话……），观测里也不记是哪一种，
								// 所以不在文案里枚举，免得列举跟不上取消点而说错。
								"Kanban 已停止自动等待；处理完后重启终端即可接回。"}
					</span>
				)}
				<Button
					variant="ghost"
					size="compact"
					className="shrink-0 text-status-orange! [@media(hover:none),(pointer:coarse)]:-my-1.5 [@media(hover:none),(pointer:coarse)]:min-h-11 [@media(hover:none),(pointer:coarse)]:min-w-11"
					aria-expanded={!isCollapsed}
					aria-label={isCollapsed ? "展开后台会话提示" : "收起后台会话提示"}
					icon={isCollapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
					onClick={toggleCollapsed}
				>
					{isCollapsed ? "展开" : "收起"}
				</Button>
			</div>
			{!isCollapsed && (
				<div className="flex flex-wrap items-center gap-2">
					<Button
						size="sm"
						variant="default"
						disabled={isRestartingAgentSession}
						onClick={() => setIsTakeoverConfirmOpen(true)}
					>
						{isRestartingAgentSession ? <Spinner size={12} /> : <Hand size={12} />}
						<span className="ml-1.5">停止后台会话并在这里续跑</span>
					</Button>
					<Button size="sm" variant="ghost" onClick={() => void copyAttachCommand()}>
						{hasCopiedAttachCommand ? <Check size={12} className="text-status-green" /> : <Copy size={12} />}
						<span className="ml-1.5 font-mono">{hasCopiedAttachCommand ? "已复制" : attachCommand}</span>
					</Button>
				</div>
			)}
			<AlertDialog
				open={isTakeoverConfirmOpen}
				onOpenChange={(isOpen) => {
					if (!isOpen) {
						setIsTakeoverConfirmOpen(false);
					}
				}}
			>
				<AlertDialogHeader>
					<AlertDialogTitle>停止后台会话并在这里续跑？</AlertDialogTitle>
				</AlertDialogHeader>
				<AlertDialogBody>
					<AlertDialogDescription>
						会执行 <code className="font-mono">claude stop {observation.harnessBackgroundSessionShortId}</code>
						，再在这个终端里按 id
						续跑同一段对话。已记录的对话都会保留；正在进行的回合、等着你回答的对话框，以及没提交的输入（包括外部编辑器里的草稿）会丢失。需要保留的话，先用{" "}
						<code className="font-mono">{attachCommand}</code> 去那边处理。
					</AlertDialogDescription>
				</AlertDialogBody>
				<AlertDialogFooter>
					<AlertDialogCancel asChild>
						<Button variant="default" onClick={() => setIsTakeoverConfirmOpen(false)}>
							取消
						</Button>
					</AlertDialogCancel>
					<AlertDialogAction asChild>
						<Button
							variant="primary"
							onClick={() => {
								setIsTakeoverConfirmOpen(false);
								void onForceStopHarnessBackgroundSessionAndResumeHere();
							}}
						>
							停止并在这里续跑
						</Button>
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialog>
		</div>
	);
}
