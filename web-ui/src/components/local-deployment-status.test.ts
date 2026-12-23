import { expect, it } from "vitest";
import { describeDeployment } from "@/components/local-deployment-status";
import type { LocalDeploymentStatusSnapshot } from "@/runtime/types";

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
