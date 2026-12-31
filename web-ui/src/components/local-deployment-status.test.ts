import { expect, it } from "vitest";
import { describeDeployment } from "@/components/local-deployment-status";
import type { LocalDeploymentStatusSnapshot } from "@/runtime/types";
import { deploymentAxes, describePair } from "./deployment-axes";

const snapshot: LocalDeploymentStatusSnapshot = {
	packageVersion: "0.1.68",
	platformKey: "darwin-arm64-node22",
	deployment: { commit: "a".repeat(40), deployedAtIso: "2026-10-01T00:00:00.000Z" },
	green: { commit: "b".repeat(40), verifiedAtIso: "2026-10-02T00:00:00.000Z" },
	distance: null,
};

it.each([
	[0, 0, "已追平"],
	[0, 12, "落后 12"],
	[2, 0, "领先 2"],
	[2, 12, "分叉"],
] as const)("以本机为参照显示提交差距 %i / %i", (ahead, behind, label) => {
	expect(describeDeployment({ ...snapshot, distance: { ahead, behind } }).label).toBe(label);
});

it("部署、绿水位和提交历史缺证时均不误报追平", () => {
	expect(describeDeployment(null).label).toBe("部署未确认");
	expect(describeDeployment({ ...snapshot, deployment: null }).label).toBe("部署未确认");
	expect(describeDeployment({ ...snapshot, green: null }).label).toBe("水位未知");
	expect(describeDeployment(snapshot).label).toBe("差距未知");
});

it("相同时间居中，缺失对象保留事件，进度按有效提交而非提交时间排列", () => {
	const left = "a".repeat(40),
		middle = "b".repeat(40),
		right = "c".repeat(40);
	const at = "2026-10-01T00:00:00.000Z";
	const axes = deploymentAxes({
		...snapshot,
		originMain: { commit: right, observedAtIso: at, stale: true },
		commitTimes: { [left]: at, [middle]: at, [right]: at },
		comparisons: [
			{ pair: "deploymentGreen", left, right: middle, effective: { ahead: 0, behind: 6 }, relation: "behind" },
			{ pair: "greenOrigin", left: middle, right, effective: { ahead: 0, behind: 7 }, relation: "behind" },
			{ pair: "deploymentOrigin", left, right, effective: { ahead: 0, behind: 13 }, relation: "behind" },
		],
	});
	expect(axes.positions.get("green")).toBe(6);
	expect(axes.progressX(6)).toBeCloseTo(600 / 13);
	expect(axes.segments.map((s) => s.count)).toEqual([6, 7]);
	const partial = deploymentAxes({
		...snapshot,
		originMain: { commit: right, observedAtIso: at, stale: false },
		commitTimes: { [left]: at, [middle]: at },
		comparisons: axes.pairs.map((pair) =>
			pair.right === right ? { ...pair, relation: "unknown", effective: null } : pair,
		),
	});
	expect(partial.points[0]?.time).toBeNaN();
	expect(partial.points[0]?.event).toBe(Date.parse(at));
	expect(partial.segments.map((s) => s.count)).toEqual([6]);
	expect(partial.positions.has("originMain")).toBe(false);
	expect(partial.missing).toEqual(["远端"]);
	const incomplete = deploymentAxes({
		...snapshot,
		comparisons: axes.pairs.map((p) =>
			p.pair === "deploymentOrigin" ? { ...p, relation: "unknown", effective: null } : p,
		),
	});
	expect(incomplete.partial).toHaveLength(2);
	expect(incomplete.positions.size).toBe(0);
	expect(axes.points[0]?.event).toBe(Date.parse(at));
	expect(axes.timeX(Date.parse(at))).toBe(0);
	expect(deploymentAxes({ ...snapshot, green: null }).timeX(Date.parse(at))).toBe(50);
});
it("没有有效提交的分叉不绘制线性进度", () => {
	const pair = {
		pair: "deploymentGreen",
		left: "a".repeat(40),
		right: "b".repeat(40),
		effective: { ahead: 0, behind: 0 },
		relation: "diverged",
	} as const;
	const axes = deploymentAxes({ ...snapshot, comparisons: [pair] });
	expect(axes.positions.size).toBe(0);
	expect(describePair(pair)).toContain("分叉");
	expect(describePair({ ...pair, relation: "behind" })).toContain("仅历史不同");
});
