import { useCallback, useLayoutEffect, useRef, useState } from "react";

import { showAppToast } from "@/components/app-toaster";
import type { PrepareTerminalForShortcutInput, PrepareTerminalForShortcutResult } from "@/hooks/use-terminal-panels";
import { fetchRuntimeConfig, saveRuntimeConfig } from "@/runtime/runtime-config-query";
import type { RuntimeProjectShortcut } from "@/runtime/types";
import { TERMINAL_INTERRUPT_AND_CLEAR_INPUT_LINE_SEQUENCE } from "@/terminal/terminal-control-key-sequences";
import { getTerminalController, waitForTerminalLikelyPrompt } from "@/terminal/terminal-controller-registry";
import type { SendTerminalInputOptions } from "@/terminal/terminal-input";

const TERMINAL_PROMPT_WAIT_TIMEOUT_MS = 3000;
const SHORTCUT_SEND_TIMEOUT_MS = 15_000;

interface UseShortcutActionsInput {
	currentProjectId: string | null;
	selectedTaskId?: string | null;
	reopenTerminal?: () => void;
	selectedShortcutLabel: string | null | undefined;
	shortcuts: RuntimeProjectShortcut[];
	refreshRuntimeProjectConfig: () => void;
	prepareTerminalForShortcut: (input: PrepareTerminalForShortcutInput) => Promise<PrepareTerminalForShortcutResult>;
	prepareWaitForTerminalConnectionReady: PrepareTerminalForShortcutInput["prepareWaitForTerminalConnectionReady"];
	sendTaskSessionInput: (
		taskId: string,
		text: string,
		options?: SendTerminalInputOptions,
	) => Promise<{ ok: boolean; message?: string }>;
}

interface UseShortcutActionsResult {
	runningShortcutStage: string | null;
	handleSelectShortcutLabel: (shortcutLabel: string) => void;
	handleRunShortcut: (shortcutLabel: string) => Promise<void>;
	handleCreateShortcut: (shortcut: RuntimeProjectShortcut) => Promise<{ ok: boolean; message?: string }>;
}

export function useShortcutActions({
	currentProjectId,
	selectedTaskId,
	reopenTerminal,
	selectedShortcutLabel,
	shortcuts,
	refreshRuntimeProjectConfig,
	prepareTerminalForShortcut,
	prepareWaitForTerminalConnectionReady,
	sendTaskSessionInput,
}: UseShortcutActionsInput): UseShortcutActionsResult {
	const [runningShortcutStage, setRunningShortcutStage] = useState<string | null>(null);
	const activeRun = useRef<AbortController | null>(null);
	const target = useRef<{ currentProjectId: string | null; selectedTaskId?: string | null } | null>(null);
	const reopen = useRef(reopenTerminal);

	useLayoutEffect(() => {
		reopen.current = reopenTerminal;
	}, [reopenTerminal]);

	// 首页终端的 ID 在各项目间复用。切换归属后，迟到的准备结果和旧通知都不能操作新终端。
	useLayoutEffect(() => {
		target.current = { currentProjectId, selectedTaskId };
		setRunningShortcutStage(null);
		return () => {
			target.current = null;
			const previous = activeRun.current;
			activeRun.current = null;
			previous?.abort();
		};
	}, [currentProjectId, selectedTaskId]);

	const getNextShortcutLabel = useCallback(
		(baseLabel: string, existingShortcuts: RuntimeProjectShortcut[]): string => {
			const normalizedTakenLabels = new Set(
				existingShortcuts
					.map((shortcut) => shortcut.label.trim().toLowerCase())
					.filter((label) => label.length > 0),
			);
			const normalizedBaseLabel = baseLabel.trim().toLowerCase();
			if (!normalizedTakenLabels.has(normalizedBaseLabel)) {
				return baseLabel;
			}

			let suffix = 2;
			while (normalizedTakenLabels.has(`${normalizedBaseLabel} ${suffix}`)) {
				suffix += 1;
			}
			return `${baseLabel} ${suffix}`;
		},
		[],
	);

	const saveSelectedShortcutPreference = useCallback(
		async (nextShortcutLabel: string | null): Promise<boolean> => {
			if (!currentProjectId) {
				return false;
			}
			try {
				await saveRuntimeConfig(currentProjectId, {
					selectedShortcutLabel: nextShortcutLabel,
				});
				refreshRuntimeProjectConfig();
				return true;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				showAppToast(
					{
						intent: "danger",
						icon: "error",
						message: `Could not save shortcut selection: ${message}`,
						timeout: 5000,
					},
					"shortcut-selection-save-failed",
				);
				return false;
			}
		},
		[currentProjectId, refreshRuntimeProjectConfig],
	);

	const handleSelectShortcutLabel = useCallback(
		(shortcutLabel: string) => {
			if (shortcutLabel === selectedShortcutLabel) {
				return;
			}
			void saveSelectedShortcutPreference(shortcutLabel);
		},
		[saveSelectedShortcutPreference, selectedShortcutLabel],
	);

	const handleRunShortcut = useCallback(
		async (shortcutLabel: string) => {
			const shortcut = shortcuts.find((item) => item.label === shortcutLabel);
			const originalTarget = target.current;
			if (
				!shortcut ||
				!currentProjectId ||
				activeRun.current ||
				originalTarget?.currentProjectId !== currentProjectId ||
				originalTarget.selectedTaskId !== selectedTaskId
			)
				return;

			const controller = new AbortController();
			activeRun.current = controller;
			const { signal } = controller;
			const cancelled = new Promise<never>((_, reject) => {
				signal.addEventListener("abort", () => reject(signal.reason), { once: true });
			});
			let stage = "打开终端";
			let sendingCommand = false;
			const report = (next: string) => {
				signal.throwIfAborted();
				stage = next;
				setRunningShortcutStage(stage);
			};
			const timeout = window.setTimeout(() => {
				controller.abort(
					new Error(
						sendingCommand ? "发送超时，结果未知。请先查看终端，避免重复执行。" : "等待超时，未发送快捷命令。",
					),
				);
			}, SHORTCUT_SEND_TIMEOUT_MS);
			try {
				report(stage);
				// 每一步单独竞争取消信号，超时后即便旧操作结束，也不会继续发 Ctrl+C 或命令。
				const prepared = await Promise.race([
					prepareTerminalForShortcut({
						prepareWaitForTerminalConnectionReady,
						onConnecting: () => report("连接终端"),
						signal,
					}),
					cancelled,
				]);
				if (!prepared.ok || !prepared.targetTaskId) {
					throw new Error(prepared.message ?? "无法打开终端。");
				}
				const taskId = prepared.targetTaskId;
				const shell = getTerminalController(taskId);
				if (!shell?.isReadyForInput?.()) throw new Error("终端未连接，未发送命令。");
				const waitForLikelyPrompt = waitForTerminalLikelyPrompt(
					taskId,
					TERMINAL_PROMPT_WAIT_TIMEOUT_MS,
					!prepared.hadExistingOpenTerminal,
				);
				if (prepared.hadExistingOpenTerminal) {
					report("中断原命令");
					const interruptResult = await Promise.race([
						sendTaskSessionInput(taskId, TERMINAL_INTERRUPT_AND_CLEAR_INPUT_LINE_SEQUENCE, {
							appendNewline: false,
							requireTerminalInputSuccess: true,
						}),
						cancelled,
					]);
					if (!interruptResult.ok) throw new Error(interruptResult.message ?? "无法中断原命令。");
				}
				report("等待提示符");
				const promptReady = await Promise.race([waitForLikelyPrompt, cancelled]);
				if (getTerminalController(taskId) !== shell || !shell.isReadyForInput?.()) {
					throw new Error("终端连接已改变，未发送命令。");
				}
				if (!promptReady) {
					throw new Error("等待超时，未识别到 Shell 提示符。命令未发送，请确认终端已就绪后手动执行。");
				}
				report("发送命令");
				sendingCommand = true;
				const runResult = await Promise.race([
					sendTaskSessionInput(taskId, shortcut.command, {
						appendNewline: true,
						requireTerminalInputSuccess: true,
					}),
					cancelled,
				]);
				signal.throwIfAborted();
				if (!runResult.ok) throw new Error(runResult.message ?? "无法发送命令。");
				showAppToast(
					{
						message: `「${shortcut.label}」已发送到${originalTarget.selectedTaskId ? "任务" : "项目"}终端。`,
						action: {
							label: "查看输出",
							onClick: () => {
								if (target.current !== originalTarget) {
									showAppToast({ message: "请返回执行命令时的项目或任务查看终端输出。" });
									return;
								}
								const terminal = getTerminalController(taskId);
								if (!terminal) {
									reopen.current?.();
									return;
								}
								terminal.scrollToLatest?.();
								terminal.focus?.();
							},
						},
					},
					"shortcut-sent",
				);
			} catch (error) {
				if (activeRun.current !== controller) return;
				const message = error instanceof Error ? error.message : String(error);
				showAppToast(
					{
						intent: "danger",
						icon: "error",
						message: `「${shortcut.label}」${stage}时，${message}`,
						timeout: 6000,
					},
					`shortcut-run-failed:${shortcut.label}`,
				);
			} finally {
				window.clearTimeout(timeout);
				if (activeRun.current === controller) {
					activeRun.current = null;
					setRunningShortcutStage(null);
				}
			}
		},
		[
			currentProjectId,
			selectedTaskId,
			prepareTerminalForShortcut,
			prepareWaitForTerminalConnectionReady,
			sendTaskSessionInput,
			shortcuts,
		],
	);

	const handleCreateShortcut = useCallback(
		async (shortcut: RuntimeProjectShortcut): Promise<{ ok: boolean; message?: string }> => {
			if (!currentProjectId) {
				return { ok: false, message: "Select a project first." };
			}
			const normalizedCommand = shortcut.command.trim();
			if (normalizedCommand.length === 0) {
				return { ok: false, message: "Command is required." };
			}
			const baseLabel = shortcut.label.trim().length > 0 ? shortcut.label.trim() : "Run";
			try {
				const latestShortcuts = (await fetchRuntimeConfig(currentProjectId)).shortcuts ?? [];
				const nextLabel = getNextShortcutLabel(baseLabel, latestShortcuts);
				await saveRuntimeConfig(currentProjectId, {
					shortcuts: [
						...latestShortcuts,
						{
							label: nextLabel,
							command: normalizedCommand,
							description: shortcut.description?.trim() || undefined,
							icon: shortcut.icon,
						},
					],
					selectedShortcutLabel: nextLabel,
				});
				refreshRuntimeProjectConfig();
				return { ok: true };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				showAppToast(
					{
						intent: "danger",
						icon: "error",
						message: `Could not save shortcut: ${message}`,
						timeout: 5000,
					},
					"shortcut-save-failed",
				);
				return { ok: false, message: `Could not save shortcut: ${message}` };
			}
		},
		[currentProjectId, getNextShortcutLabel, refreshRuntimeProjectConfig],
	);

	return {
		runningShortcutStage,
		handleSelectShortcutLabel,
		handleRunShortcut,
		handleCreateShortcut,
	};
}
