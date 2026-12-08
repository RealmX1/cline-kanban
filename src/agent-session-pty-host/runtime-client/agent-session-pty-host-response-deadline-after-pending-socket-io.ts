// EXPERIMENT_NODE: 到期后观测到 socket 有真实在途 I/O 进展时，单步等待对端进程写出下一 chunk 或回应刚发出请求的有界步长。
const DEFAULT_ACTIVE_SOCKET_DRAIN_STEP_MILLISECONDS = 150;
// EXPERIMENT_NODE: 到期后因活跃 socket I/O 延长排空的硬上限；即使对端持续发送无关输出也必须封顶超时。
const DEFAULT_MAXIMUM_ACTIVE_SOCKET_DRAIN_MILLISECONDS = 1_000;

export interface AgentSessionPtyHostResponseDeadlineObservation {
	responseDeadlineMilliseconds: number;
	elapsedMilliseconds: number;
	responseDeadlineCallbackDelayMilliseconds: number;
}

export interface AgentSessionPtyHostSocketIoProgressSnapshot {
	// 随底层 socket 的真实进展单调递增（如收到 data chunk，或短连接完成 connect 并写出请求）。
	progressToken: number;
	// 最近一次进展发生时的 performance.now() 单调时间戳；尚未发生则为 null。
	lastProgressAtMonotonicMilliseconds: number | null;
}

export interface AgentSessionPtyHostResponseDeadlineOptions {
	readSocketIoProgress?: () => AgentSessionPtyHostSocketIoProgressSnapshot;
	// 为 true 时表示进入本次等待时请求/握手刚在原截止期后发出，允许首次复检进入一次有界等待步长。
	initialPostDeadlineIoProgressPending?: boolean;
	// 单次等待对端进程写入下一 chunk 或回应刚发出请求的有界步长（默认 150ms）。
	activeSocketDrainStepMilliseconds?: number;
	// 到期后因活跃 I/O 延长排空的硬上限（默认 1_000ms）。
	maximumActiveSocketDrainMilliseconds?: number;
}

export function scheduleAgentSessionPtyHostResponseDeadlineAfterPendingSocketIo(
	responseDeadlineMilliseconds: number,
	onResponseDeadlineExceeded: (observation: AgentSessionPtyHostResponseDeadlineObservation) => void,
	options?: AgentSessionPtyHostResponseDeadlineOptions,
): () => void {
	const startedAtMonotonicMilliseconds = performance.now();
	const deadlineAtMonotonicMilliseconds = startedAtMonotonicMilliseconds + responseDeadlineMilliseconds;
	const readSocketIoProgress = options?.readSocketIoProgress;
	const initialPostDeadlineIoProgressPending = options?.initialPostDeadlineIoProgressPending === true;
	const activeSocketDrainStepMilliseconds = Math.max(
		1,
		options?.activeSocketDrainStepMilliseconds ?? DEFAULT_ACTIVE_SOCKET_DRAIN_STEP_MILLISECONDS,
	);
	const maximumActiveSocketDrainMilliseconds = Math.max(
		0,
		options?.maximumActiveSocketDrainMilliseconds ?? DEFAULT_MAXIMUM_ACTIVE_SOCKET_DRAIN_MILLISECONDS,
	);
	// 到期前极短窗口内（不超过单步排空且不超过原期限一半）刚出现的新进展，同样允许进入有界排空，
	// 避免「阻塞 D-3ms 刚收到半帧即被截断、阻塞 D+3ms 反而成功」的临界断崖或 libuv 亚毫秒提前触发漏判。
	const preDeadlineRecentProgressWindowMilliseconds = Math.min(
		activeSocketDrainStepMilliseconds,
		Math.floor(responseDeadlineMilliseconds / 2),
	);
	let responseDeadlineWasCancelled = false;
	let pendingSocketIoRecheck: NodeJS.Immediate | undefined;
	let activeSocketDrainStepTimer: NodeJS.Timeout | undefined;
	let deadlineCallbackFiredAtMonotonicMilliseconds: number | undefined;
	let activeSocketDrainHardDeadlineMonotonicMilliseconds: number | undefined;

	const exceedResponseDeadline = () => {
		if (responseDeadlineWasCancelled) return;
		responseDeadlineWasCancelled = true;
		const nowMonotonicMilliseconds = performance.now();
		const elapsedMilliseconds = Math.round(nowMonotonicMilliseconds - startedAtMonotonicMilliseconds);
		const callbackFiredAt = deadlineCallbackFiredAtMonotonicMilliseconds ?? nowMonotonicMilliseconds;
		onResponseDeadlineExceeded({
			responseDeadlineMilliseconds,
			elapsedMilliseconds,
			responseDeadlineCallbackDelayMilliseconds: Math.max(
				0,
				Math.round(callbackFiredAt - startedAtMonotonicMilliseconds - responseDeadlineMilliseconds),
			),
		});
	};

	const scheduleRecheckAfterPendingSocketIo = (
		baselineProgressToken: number,
		allowProgressObservedSinceDeadlineExpiry: boolean,
	) => {
		pendingSocketIoRecheck = setImmediate(() => {
			pendingSocketIoRecheck = undefined;
			if (responseDeadlineWasCancelled) return;
			const progress = readSocketIoProgress?.();
			const currentProgressToken = progress?.progressToken ?? baselineProgressToken;
			const callbackFiredAt = deadlineCallbackFiredAtMonotonicMilliseconds ?? performance.now();
			const observedRecentOrPostDeadlineProgress =
				allowProgressObservedSinceDeadlineExpiry &&
				(initialPostDeadlineIoProgressPending ||
					(progress !== undefined &&
						progress.lastProgressAtMonotonicMilliseconds !== null &&
						progress.lastProgressAtMonotonicMilliseconds > startedAtMonotonicMilliseconds &&
						(progress.lastProgressAtMonotonicMilliseconds >= deadlineAtMonotonicMilliseconds ||
							callbackFiredAt - progress.lastProgressAtMonotonicMilliseconds <
								preDeadlineRecentProgressWindowMilliseconds)));
			if (currentProgressToken === baselineProgressToken && !observedRecentOrPostDeadlineProgress) {
				exceedResponseDeadline();
				return;
			}
			const hardDeadline = activeSocketDrainHardDeadlineMonotonicMilliseconds;
			if (hardDeadline === undefined) {
				exceedResponseDeadline();
				return;
			}
			// 硬上限封顶的是「不再安排新一轮排空续期定时器」；若在最后一次 poll 期间完整响应已到达缓冲并先行取消，
			// 仍允许正常兑现该响应（避免对 spawn 等非幂等请求丢弃已收到的合法回执）。
			const remainingDrainMilliseconds = hardDeadline - performance.now();
			if (remainingDrainMilliseconds <= 0) {
				exceedResponseDeadline();
				return;
			}
			const observedProgressTokenBeforeDrainStep = currentProgressToken;
			const stepMilliseconds = Math.min(activeSocketDrainStepMilliseconds, Math.ceil(remainingDrainMilliseconds));
			activeSocketDrainStepTimer = setTimeout(() => {
				activeSocketDrainStepTimer = undefined;
				if (responseDeadlineWasCancelled) return;
				// 步长到期后再让已就绪的 socket I/O 完整处理一次，且仅当本步内有新进展才继续排空。
				scheduleRecheckAfterPendingSocketIo(observedProgressTokenBeforeDrainStep, false);
			}, stepMilliseconds);
		});
	};

	const responseDeadlineTimer = setTimeout(() => {
		if (responseDeadlineWasCancelled) return;
		const firedAt = performance.now();
		deadlineCallbackFiredAtMonotonicMilliseconds = firedAt;
		activeSocketDrainHardDeadlineMonotonicMilliseconds = firedAt + maximumActiveSocketDrainMilliseconds;
		const progressTokenAtDeadlineFire = readSocketIoProgress?.().progressToken ?? 0;
		// runtime 长阻塞后，到期计时器可能先于已就绪的 socket 回应执行；先给 I/O 一次处理机会。
		// 若到期后（含阻塞恢复后的 nextTick 建连写出或该轮 poll 收到分片）观测到真实在途 I/O，
		// 再进入有界排空窗口等待后续分片；无任何进展则立刻超时。
		scheduleRecheckAfterPendingSocketIo(progressTokenAtDeadlineFire, true);
	}, responseDeadlineMilliseconds);

	return () => {
		responseDeadlineWasCancelled = true;
		clearTimeout(responseDeadlineTimer);
		if (activeSocketDrainStepTimer) {
			clearTimeout(activeSocketDrainStepTimer);
			activeSocketDrainStepTimer = undefined;
		}
		if (pendingSocketIoRecheck) {
			clearImmediate(pendingSocketIoRecheck);
			pendingSocketIoRecheck = undefined;
		}
	};
}

export function describeAgentSessionPtyHostResponseDeadlineExceeded(
	requestType: string,
	observation: AgentSessionPtyHostResponseDeadlineObservation,
): string {
	return `PTY host 请求超时：${requestType}（期限 ${observation.responseDeadlineMilliseconds}ms，实际耗时 ${observation.elapsedMilliseconds}ms，超时回调延迟 ${observation.responseDeadlineCallbackDelayMilliseconds}ms）`;
}
