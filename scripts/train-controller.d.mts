export function controllerDirectory(gitCommonDirectory: string): string;
export function controllerSource(gitCommonDirectory: string): string | null;
export function isStableController(entry?: string): boolean;
export function trainHostRepositoryRoot(moduleUrl: string, entry?: string): string;
export function observeControllerCoverage(gitCommonDirectory: string, startedAt: number, target: string, stable: boolean, remoteFirst?: boolean): void;
export function compatibleTrainController(targetRoot: string, entry?: string): boolean;
export function preserveTrainController(options: {
	gitCommonDirectory: string;
	source: string;
	targetRoot: string;
	runId: string;
	target: string;
	startedAt: number;
}): void;
export function readControllerHealth(gitCommonDirectory: string): {
	status: "current" | "fallback" | "unavailable" | "unknown";
	platformKey: string | null;
	lastUnavailableAtMs: number | null;
	observedAtMs: number | null;
	pendingSinceMs: number | null;
	firstObservedLocalTip: string | null;
	lastObservedLocalTip: string | null;
	verifiedSource: string | null;
	verifiedTarget: string | null;
};
export function mainControllerGitDirectory(root: string): string | null;
export function startTrainCommand(main: () => Promise<void>, label: string): Promise<void>;
export function observeAvailability(common: string | null, status: "current" | "fallback" | "unavailable"): void;
export function verifiedFallback(root: string, mode: "run" | "trigger", common: string | null): string | null;
