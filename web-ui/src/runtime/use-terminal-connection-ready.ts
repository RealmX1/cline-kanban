import { useCallback, useRef } from "react";

export interface UseTerminalConnectionReadyResult {
	markConnectionReady: (taskId: string) => void;
	prepareWaitForConnection: (taskId: string, timeoutMs?: number) => (signal?: AbortSignal) => Promise<boolean>;
}

export function useTerminalConnectionReady(): UseTerminalConnectionReadyResult {
	const connectionTokenByTaskIdRef = useRef<Record<string, number>>({});

	const markConnectionReady = useCallback((taskId: string) => {
		const current = connectionTokenByTaskIdRef.current[taskId] ?? 0;
		connectionTokenByTaskIdRef.current[taskId] = current + 1;
	}, []);

	const waitForConnectionSince = useCallback(
		async (taskId: string, previousToken: number, timeoutMs: number, signal?: AbortSignal): Promise<boolean> => {
			if (typeof window === "undefined") {
				return false;
			}
			return new Promise<boolean>((resolve) => {
				const startedAt = Date.now();
				const poll = () => {
					if (signal?.aborted || Date.now() - startedAt >= timeoutMs) {
						resolve(false);
						return;
					}
					const currentToken = connectionTokenByTaskIdRef.current[taskId] ?? 0;
					if (currentToken > previousToken) {
						resolve(true);
						return;
					}
					window.setTimeout(poll, Math.min(40, timeoutMs - (Date.now() - startedAt)));
				};
				poll();
			});
		},
		[],
	);

	const prepareWaitForConnection = useCallback(
		(taskId: string, timeoutMs = 2500) => {
			const previousToken = connectionTokenByTaskIdRef.current[taskId] ?? 0;
			return (signal?: AbortSignal) => waitForConnectionSince(taskId, previousToken, timeoutMs, signal);
		},
		[waitForConnectionSince],
	);

	return {
		markConnectionReady,
		prepareWaitForConnection,
	};
}
