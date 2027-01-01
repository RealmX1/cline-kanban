// 在进程内校准一次计量的扰动。禁用真实业务输入、写入 journal 与后台模型。
import assert from "node:assert/strict";
import {
	journalDequeued,
	journalQueued,
	journalWritten,
	recordLatency,
	startPerformanceWindows,
	takePerformanceWindow,
} from "../../../../src/diagnostics/performance-window.ts";
import { measureCodexTurn } from "../../../../src/agent-conversation/codex-turn-performance.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { cpus } from "node:os";

const turns = 500;
const windows = 20;
const payload = JSON.stringify({ message: "sample".repeat(100) });
function measure(enabled) {
	const start = performance.now();
	const cpu = process.cpuUsage();
	const stop = enabled ? startPerformanceWindows() : undefined;
	let maxBytes = 0;
	let signature = 0;
	for (let i = 0; i < windows; i++) {
		for (let j = 0; j < turns; j++) {
			const queued = journalQueued();
			journalDequeued(queued);
			journalWritten(100);
			const turn = enabled ? measureCodexTurn() : undefined;
			turn?.accepted("a");
			turn?.observe("item/agentMessage/delta", { turnId: "a", delta: "delta" });
			turn?.observe("item/completed", {
				turnId: "a",
				item: { type: "commandExecution", id: "tool", durationMs: j },
			});
			turn?.observe("turn/completed", { turn: { id: "a" } });
			turn?.finish("completed");
			recordLatency(j % 2 ? "deliveryConfirmed" : "deliveryFailed", j);
			signature += JSON.parse(payload).message.length;
		}
		const performanceWindow = takePerformanceWindow();
		const bytes = Buffer.byteLength(JSON.stringify({ performanceWindow })) - 2;
		if (enabled) assert.equal(performanceWindow.journalWrites, turns);
		maxBytes = Math.max(maxBytes, bytes);
	}
	stop?.();
	assert.equal(signature, turns * windows * 600);
	const used = process.cpuUsage(cpu);
	return { enabled, elapsedMs: performance.now() - start, cpuMs: (used.user + used.system) / 1000, maxBytes };
}
measure(false);
measure(true);
function pairs(compare) {
	return Array.from({ length: 5 }, (_, i) => {
		const [a, b] = i % 2 === 0 ? [measure(false), measure(compare)] : [measure(compare), measure(false)].reverse();
		return { a, b, cpuDeltaUsPerTurn: ((b.cpuMs - a.cpuMs) * 1000) / (windows * turns) };
	});
}
const control = pairs(false);
const treatment = pairs(true);
const median = (xs) => xs.map((p) => p.cpuDeltaUsPerTurn).sort((a, b) => a - b)[2];
const noise = Math.max(...control.map((r) => Math.abs(r.cpuDeltaUsPerTurn)));
const maxBytes = Math.max(...treatment.map((p) => p.b.maxBytes));
const digest = createHash("sha256");
for (const f of [
	import.meta.url,
	"../../../../src/diagnostics/performance-window.ts",
	"../../../../src/agent-conversation/codex-turn-performance.ts",
]) {
	digest.update(readFileSync(new URL(f, import.meta.url)));
}
process.stdout.write(
	JSON.stringify({
		node: process.version,
		cpu: cpus()[0]?.model,
		source: digest.digest("hex"),
		turns,
		windows,
		noiseUsPerTurn: noise,
		medianDeltaUsPerTurn: median(treatment),
		aboveNoise: median(treatment) > noise,
		extraBytesPerDayAtSampleSize: (maxBytes + 1) * 2880,
		control,
		treatment,
	}) + "\n",
);
