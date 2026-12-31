import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
	readHostTestResourceWaitEvents,
	STAGED_FULL_ROOT_TEST_PROJECTS,
} from "../../test/utilities/host-test-resource-concurrency-gate";
import { type TrainEvent, type TrainNode, trainEventSchema, trainNodeSchema } from "../core/device-activity-contract";
import { writeJsonAtomically } from "../validation-cache/validation-cache-io";
import type { MainlineTrainStageOutcome } from "./mainline-test-train-watermark-store";

const progressSchema = z.object({
	version: z.literal(1),
	runId: z.string(),
	platformKey: z.string(),
	baseRef: z.string(),
	target: z.string(),
	started: z.number(),
	plan: z.array(trainNodeSchema),
	events: z.array(trainEventSchema),
	ended: z.number().optional(),
});
export type TrainProgress = z.infer<typeof progressSchema>;
export async function readTrainProgress(directory: string, runId: string) {
	try {
		const data = progressSchema.parse(
			JSON.parse(await readFile(join(directory, "progress", runId + ".json"), "utf8")),
		);
		return data.runId === runId ? data : null;
	} catch {
		return null;
	}
}

// 只写旁证。严格的运行结果、收据、监督和发布不依赖这里的任何字段。
export function createTrainProgress(
	directory: string,
	identity: Pick<TrainProgress, "runId" | "platformKey" | "baseRef" | "target" | "started">,
	env: NodeJS.ProcessEnv,
) {
	const progress: TrainProgress = { ...identity, version: 1, plan: ["checkout"], events: [] };
	const observedWaits = new Set<string>();
	const collectWaits = () => {
		try {
			for (const item of readHostTestResourceWaitEvents({ env, sinceEpochMs: identity.started })) {
				if (item.testRun?.runId !== identity.runId || !item.wasQueued || item.waitedMs <= 0) continue;
				const node = trainNodeSchema.safeParse(item.testRun.stage).data;
				if (!node || !progress.plan.includes(node)) continue;
				const at = Date.parse(item.enqueuedAtIso);
				const acquired = item.acquiredAtIso ? Date.parse(item.acquiredAtIso) : null;
				const key = node + item.enqueuedAtIso;
				if (
					observedWaits.has(key) ||
					at < 0 ||
					!Number.isFinite(at) ||
					(acquired !== null && (!Number.isFinite(acquired) || acquired <= at))
				)
					continue;
				// 同毫秒的完成事件必须位于获槽之后，避免把已经完成的阶段显示成中断。
				const end = progress.events.findIndex(
					(event) =>
						event.node === node &&
						event.at >= (acquired ?? at) &&
						event.state !== "running" &&
						event.state !== "waiting",
				);
				if (end < 0) continue;
				progress.events.splice(
					end,
					0,
					{ node, state: "waiting", at },
					...(acquired === null ? [] : [{ node, state: "running" as const, at: acquired }]),
				);
				observedWaits.add(key);
			}
			progress.events.sort((a, b) => a.at - b.at);
		} catch {
			/* 只展示已观察的事件 */
		}
	};
	let current: TrainNode = "checkout";
	const save = async () => {
		try {
			await writeJsonAtomically(join(directory, "progress", identity.runId + ".json"), progress);
		} catch {
			/* 观测失败不影响列车 */
		}
	};
	const mark = async (node: TrainNode, state: TrainEvent["state"]) => {
		current = node;
		progress.events.push({ node, state, at: Date.now() });
		if (
			(state === "passed" || state === "failed" || state === "aborted") &&
			!["checkout", "root-tests", "concluding", "publication", "triage"].includes(node)
		)
			collectWaits();
		await save();
	};
	const settle = async (outcome: MainlineTrainStageOutcome | undefined, interrupted = false) => {
		if (!outcome) return;
		const node = outcome.stage;
		const last = progress.events
			.slice()
			.reverse()
			.find((e) => e.node === node);
		const state = interrupted && outcome.status === "failed" ? "aborted" : outcome.status;
		if (last?.state === state) return;
		if (node === "root-tests") {
			const start = last?.at ?? 0;
			const segments = progress.events.filter(
				(e) => e.at >= start && STAGED_FULL_ROOT_TEST_PROJECTS.some((name) => name === e.node),
			);
			if (segments.length === 0) {
				if (outcome.status === "reused" || outcome.status === "skipped") {
					for (const name of STAGED_FULL_ROOT_TEST_PROJECTS)
						progress.events.push({ node: name, state: outcome.status, at: Date.now() });
				} else {
					// 自定义执行器只报告整套结果时，不把失败或通过伪造成三份分段结果。
					const index = progress.plan.indexOf("precommit-safe");
					if (index >= 0) progress.plan.splice(index, STAGED_FULL_ROOT_TEST_PROJECTS.length, "root-tests");
				}
			} else {
				for (const name of STAGED_FULL_ROOT_TEST_PROJECTS) {
					const event = segments
						.slice()
						.reverse()
						.find((e) => e.node === name);
					if (!event || event.state === "running")
						progress.events.push({ node: name, state: event ? "aborted" : "skipped", at: Date.now() });
				}
			}
		}
		await mark(node, state);
	};
	return {
		mark,
		settle,
		async plan(nodes: TrainNode[]) {
			progress.plan = [
				"checkout",
				...nodes.flatMap((node): TrainNode[] =>
					node === "root-tests" ? [...STAGED_FULL_ROOT_TEST_PROJECTS] : [node],
				),
				"concluding",
				"publication",
			];
			await mark("checkout", "passed");
		},
		async conclude(triage: boolean, interrupted = false) {
			if (triage) progress.plan.splice(-1, 0, "triage");
			for (const node of progress.plan.slice(0, progress.plan.indexOf("concluding"))) {
				if (!progress.events.some((e) => e.node === node))
					progress.events.push({ node, state: "skipped", at: Date.now() });
			}
			await mark("concluding", interrupted ? "aborted" : "passed");
		},
		async finish() {
			if (progress.plan.length === 1) {
				await rm(join(directory, "progress", identity.runId + ".json"), { force: true }).catch(() => {});
				return;
			}
			if (progress.events.at(-1)?.state === "running") await mark(current, "aborted");
			collectWaits();
			progress.ended = Date.now();
			await save();
		},
	};
}
