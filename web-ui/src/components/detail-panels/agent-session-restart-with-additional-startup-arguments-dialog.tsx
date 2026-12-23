import { parseAdditionalAgentStartupArguments } from "@runtime-parse-additional-agent-startup-arguments";
import { RotateCcw } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useFloatingFormSubmissionProgress } from "@/components/floating-form-submission-progress";
import { hostNonModalFloatingForm } from "@/components/host-non-modal-floating-form";
import { AgentBrandIcon } from "@/components/ui/agent-brand-icon";
import { Button } from "@/components/ui/button";
import { DialogBody, DialogDescription, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { NonModalFormDialog as Dialog } from "@/components/ui/non-modal-form-dialog";
import { Spinner } from "@/components/ui/spinner";
import {
	FORM_PRIMARY_ACTION_SUBMIT_SHORTCUT_BUTTON_PROPS,
	useFormPrimaryActionSubmitKeyboardShortcut,
} from "@/hooks/use-form-primary-action-submit-keyboard-shortcut";

function AgentSessionRestartWithAdditionalStartupArgumentsDialogForm({
	agentId = "codex",
	open,
	onOpenChange,
	isAgentSessionInActiveTurn,
	onRestartAgentSession,
	disabled = false,
}: {
	agentId?: string | null;
	workspaceId?: string | null;
	conversationSessionId?: string;
	runtimeSessionIncarnationId?: string | null;
	open: boolean;
	openingRequestSequence?: number;
	onOpenChange: (open: boolean) => void;
	isAgentSessionInActiveTurn: boolean;
	onRestartAgentSession: (additionalAgentStartupArgumentsForThisRestart: string[]) => Promise<void>;
	disabled?: boolean;
}) {
	const isAntigravity = agentId === "antigravity";
	const dialogTitle = isAntigravity ? "带参数重启 Google Antigravity" : "带参数重启 Codex";
	const placeholderText = isAntigravity
		? '--model gemini-4-neon-xhigh --effort xhigh --add-dir "/path with spaces"'
		: '--cd "/path with spaces" -c \'tui.resume_cwd="current"\'';
	const inputId = useId();
	const descriptionId = useId();
	const errorId = useId();
	const [argumentText, setArgumentText] = useState("");
	const [errorMessage, setErrorMessage] = useState<string | null>(null);
	const [isSubmitting, setIsSubmitting] = useState(false);
	const submissionInProgressRef = useRef(false);
	const submissionProgress = useFloatingFormSubmissionProgress();
	const clearSubmissionProgress = submissionProgress.clear;
	useEffect(() => {
		if (!open) {
			clearSubmissionProgress();
		}
	}, [open, clearSubmissionProgress]);
	const submitRestartWithAdditionalStartupArguments = async () => {
		if (submissionInProgressRef.current || disabled) return;
		setErrorMessage(null);
		let arguments_: string[];
		try {
			arguments_ = parseAdditionalAgentStartupArguments(argumentText);
		} catch (error) {
			setErrorMessage(error instanceof Error ? error.message : String(error));
			return;
		}
		submissionInProgressRef.current = true;
		setIsSubmitting(true);
		submissionProgress.begin({
			currentStageLabel: "正在停止当前会话并带参数重启…",
			stages: [
				{ id: "parsing_args", label: "校验附加启动参数" },
				{ id: "restarting_session", label: "停止当前会话并带参数重启" },
			],
			activeStageId: "restarting_session",
			detailSummary: arguments_.length > 0 ? `附加参数：${arguments_.join(" ")}` : "使用当前设置重启",
			diagnostics: { agentId, argumentCount: arguments_.length },
		});
		try {
			await onRestartAgentSession(arguments_);
			submissionProgress.complete({ currentStageLabel: "会话已重启" });
			clearSubmissionProgress();
			onOpenChange(false);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			setErrorMessage(message);
			submissionProgress.fail(message, {
				diagnostics: { agentId, argumentCount: arguments_.length },
			});
		} finally {
			submissionInProgressRef.current = false;
			setIsSubmitting(false);
		}
	};
	const handleRestartWithArgumentsPrimaryActionKeyDown = useFormPrimaryActionSubmitKeyboardShortcut({
		onSubmit: submitRestartWithAdditionalStartupArguments,
		disabled: isSubmitting || disabled,
	});
	return (
		<Dialog
			open={open}
			submissionProgress={submissionProgress.progress}
			onOpenChange={(nextOpen) => {
				if (!submissionInProgressRef.current) onOpenChange(nextOpen);
			}}
			contentAriaDescribedBy={descriptionId}
		>
			<DialogHeader title={dialogTitle} icon={<AgentBrandIcon agentId={agentId ?? "codex"} size={16} />} />
			<form
				className="flex min-h-0 flex-1 flex-col"
				onKeyDown={handleRestartWithArgumentsPrimaryActionKeyDown}
				onSubmit={(event) => {
					event.preventDefault();
					void submitRestartWithAdditionalStartupArguments();
				}}
			>
				<DialogBody className="space-y-3">
					<DialogDescription id={descriptionId} className="text-sm text-text-secondary">
						补传参数优先，仅用于本次重启及自动重试。留空则按当前设置重启。
					</DialogDescription>
					{isAgentSessionInActiveTurn ? (
						<p className="text-sm text-status-yellow">
							当前回合仍在运行，重启会终止进程；尚未保存的内容可能丢失。
						</p>
					) : null}
					<label htmlFor={inputId} className="block text-sm text-text-primary">
						额外启动参数
					</label>
					<textarea
						id={inputId}
						value={argumentText}
						onChange={(event) => setArgumentText(event.target.value)}
						disabled={isSubmitting || disabled}
						rows={4}
						spellCheck={false}
						aria-invalid={errorMessage !== null}
						aria-describedby={errorMessage ? errorId : undefined}
						placeholder={placeholderText}
						className="w-full resize-y rounded-md border border-border-bright bg-surface-2 p-2 font-mono text-sm text-text-primary placeholder:text-text-secondary focus:outline-accent disabled:opacity-50"
					/>
					<p className="text-xs text-text-secondary">
						支持引号和反斜杠转义；不展开变量或执行 shell 命令。可显式指定原生会话与连接参数。
					</p>
					{errorMessage ? (
						<p id={errorId} role="alert" className="text-sm text-status-red">
							{errorMessage}
						</p>
					) : null}
				</DialogBody>
				<DialogFooter>
					<Button disabled={isSubmitting} onClick={() => onOpenChange(false)}>
						取消
					</Button>
					<Button
						{...FORM_PRIMARY_ACTION_SUBMIT_SHORTCUT_BUTTON_PROPS}
						type="submit"
						variant={isAgentSessionInActiveTurn ? "danger" : "primary"}
						disabled={isSubmitting || disabled}
						icon={isSubmitting ? <Spinner size={14} /> : <RotateCcw size={14} />}
					>
						{isSubmitting ? "正在重启…" : "重启会话"}
					</Button>
				</DialogFooter>
			</form>
		</Dialog>
	);
}

export const AgentSessionRestartWithAdditionalStartupArgumentsDialog = hostNonModalFloatingForm(
	AgentSessionRestartWithAdditionalStartupArgumentsDialogForm,
	{
		formKind: "session-restart-with-arguments",
		openingRequestIdentity: (props) => props.openingRequestSequence,
		isOpen: (props) => props.open,
		instanceIdentity: (props) =>
			JSON.stringify([props.workspaceId, props.conversationSessionId, props.runtimeSessionIncarnationId]),
		ownership: (props) => ({
			workspaceId: props.workspaceId,
			conversationSessionId: props.conversationSessionId,
			sourceIdentity: props.runtimeSessionIncarnationId ?? undefined,
		}),
		withClose: (props, close) => ({
			...props,
			open: true,
			onOpenChange: (open) => {
				if (!open) close();
			},
		}),
		onClosed: (props) => props.onOpenChange(false),
	},
);
