import { CornerLeftUp } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo } from "react";

import { AgentBrandIcon } from "@/components/ui/agent-brand-icon";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import type { RuntimeAgentId } from "@/runtime/types";
import {
	findAntigravityPostPositionedSlashCommands,
	listUniqueAntigravitySlashCommandTokens,
	prependAntigravitySlashCommandsToPrompt,
} from "@/utils/antigravity-inline-slash-skill-hint";

export interface AntigravityInlineSlashSkillHintBannerProps {
	targetAgentId?: RuntimeAgentId | null;
	text: string;
	onApplyText: (nextText: string) => void;
	disabled?: boolean;
	className?: string;
}

/**
 * Antigravity CLI 仅在句首展开 `/skill`；在草稿中检测到后置 `/skill` 时提供非阻塞提醒与一键前置。
 * 不静默改写用户原文，且仅在目标 Agent 为 `antigravity` 时显示。
 */
export function AntigravityInlineSlashSkillHintBanner({
	targetAgentId,
	text,
	onApplyText,
	disabled = false,
	className,
}: AntigravityInlineSlashSkillHintBannerProps): ReactElement | null {
	const matches = useMemo(
		() => (targetAgentId === "antigravity" ? findAntigravityPostPositionedSlashCommands(text) : []),
		[targetAgentId, text],
	);
	const uniqueTokens = useMemo(() => listUniqueAntigravitySlashCommandTokens(matches), [matches]);

	if (targetAgentId !== "antigravity" || uniqueTokens.length === 0) {
		return null;
	}

	return (
		<div
			role="note"
			data-antigravity-inline-slash-skill-hint=""
			className={cn(
				"mt-1 flex flex-wrap items-center justify-between gap-1.5 rounded border border-status-orange/30 bg-status-orange/10 px-2 py-1 text-[11px] leading-4 text-status-orange",
				className,
			)}
		>
			<span className="flex min-w-0 items-center gap-1.5">
				<AgentBrandIcon agentId="antigravity" size={12} colorClassName="text-status-orange" />
				<span className="min-w-0 break-words">
					Antigravity 仅在句首展开 /skill（检测到后置 {uniqueTokens.join("、")}）
				</span>
			</span>
			<Button
				type="button"
				variant="ghost"
				size="xs"
				disabled={disabled}
				icon={<CornerLeftUp size={12} />}
				className="h-5 shrink-0 px-1.5 text-[11px] text-status-orange hover:bg-status-orange/15 hover:text-status-orange"
				onMouseDown={(event) => event.preventDefault()}
				onClick={() => onApplyText(prependAntigravitySlashCommandsToPrompt(text, matches))}
			>
				前置到句首
			</Button>
		</div>
	);
}
