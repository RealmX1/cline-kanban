import type { RuntimeTaskSessionSummary, RuntimeTerminalWsExitReason } from "../core/api-contract";
import type { TerminalRestoreSnapshotRead, TerminalRestoreSnapshotRequest } from "./terminal-state-mirror";

export interface TerminalSessionExitNotificationDetails {
	reason?: RuntimeTerminalWsExitReason;
}

export interface TerminalSessionListener {
	onOutput?: (chunk: Buffer) => void;
	onState?: (summary: RuntimeTaskSessionSummary) => void;
	onExit?: (code: number | null, details?: TerminalSessionExitNotificationDetails) => void;
}

export interface TerminalSessionService {
	getSummary(taskId: string): RuntimeTaskSessionSummary | null;
	attach(taskId: string, listener: TerminalSessionListener): (() => void) | null;
	getRestoreSnapshot(taskId: string, request: TerminalRestoreSnapshotRequest): Promise<TerminalRestoreSnapshotRead>;
	recoverStaleSession(taskId: string): RuntimeTaskSessionSummary | null;
	writeInput(taskId: string, data: Buffer): RuntimeTaskSessionSummary | null;
	noteUserActivityForIdleRetention?(
		taskId: string,
		source: "task_opened" | "terminal_viewer_visible",
		observedAtMs?: number,
	): void;
	resize(taskId: string, cols: number, rows: number, pixelWidth?: number, pixelHeight?: number): boolean;
	pauseOutput(taskId: string): boolean;
	resumeOutput(taskId: string): boolean;
	stopTaskSession(taskId: string): RuntimeTaskSessionSummary | null;
}
