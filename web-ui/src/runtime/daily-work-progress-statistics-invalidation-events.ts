// generation：进展统计变化；quietGeneration：重连等需静默重建基线的变化；
// tokenUsageGeneration：token 区块变化。只有 token 变化时不推进前两者，避免重读进展与庆祝领取。
let snapshot = { generation: 0, quietGeneration: 0, tokenUsageGeneration: 0 };
const listeners = new Set<() => void>();
export type DailyWorkProgressStatisticsChangedPart = "progress" | "token_usage";
export function observeDailyWorkProgressStatisticsUpdated(
	quiet = false,
	changedParts: readonly DailyWorkProgressStatisticsChangedPart[] = ["progress", "token_usage"],
): void {
	const progressChanged = changedParts.includes("progress");
	snapshot = {
		generation: snapshot.generation + (progressChanged ? 1 : 0),
		quietGeneration: snapshot.quietGeneration + (quiet && progressChanged ? 1 : 0),
		tokenUsageGeneration: snapshot.tokenUsageGeneration + (changedParts.includes("token_usage") ? 1 : 0),
	};
	for (const listener of listeners) listener();
}
export function subscribeToDailyWorkProgressStatisticsUpdates(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
export function readDailyWorkProgressStatisticsUpdateSnapshot() {
	return snapshot;
}
