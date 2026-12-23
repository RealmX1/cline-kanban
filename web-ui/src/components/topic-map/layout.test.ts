import { describe, expect, it } from "vitest";
import { computeLayout, type LayoutNode } from "./layout";

function sample(n: number): LayoutNode[] {
	return Array.from({ length: n }, (_, i) => ({
		key: `t${i}`,
		primary: `g${Math.floor(i / 24)}`,
		secondary: i % 24 === 23 ? [`g${Math.floor((i + 1) / 24)}`] : [],
	}));
}
describe("话题地图", () => {
	it("筛选只更新轮廓，标题跟随可见点，坐标保持不变", () => {
		const nodes = sample(60);
		const full = computeLayout({ nodes, links: [] });
		const one = computeLayout({ nodes, links: [], previous: full, visible: ["t2"], filterOnly: true });
		expect(one.points).toEqual(full.points);
		expect(Object.keys(one.zones)).toEqual(["g0"]);
		expect(one.zones.g0?.x).toEqual(full.points.t2?.x);
		expect(one.zones.g0?.path).not.toEqual(full.zones.g0?.path);
	});
	it("坐标可复现，拖动不改变归属", () => {
		const nodes = sample(50);
		const links = [{ source: "t1", target: "t32" }];
		const initial = computeLayout({ nodes, links });
		expect(computeLayout({ nodes, links })).toEqual(initial);
		const next = computeLayout({ nodes, links, previous: initial, fixed: { t1: { x: 5, y: 2 } } });
		expect(next.points.t1?.x).toBe(5);
		expect(next.points.t1?.y).toBeCloseTo(2);
		expect(nodes[1]?.primary).toBe("g0");
		expect(links[0]?.source).toBe("t1");
	});
	for (const n of [250, 1000, 3000])
		it(`合成任务 ${n} 张保持完整且坐标有限`, () => {
			const nodes = sample(n);
			const layout = computeLayout({
				nodes,
				links: nodes.slice(1).map((node, i) => ({ source: node.key, target: `t${i}` })),
			});
			expect(Object.keys(layout.points)).toHaveLength(n);
			expect(Object.values(layout.points).every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
			expect(Object.values(layout.zones).every((z) => z.path.startsWith("M") && !z.path.includes("NaN"))).toBe(true);
		}, 30000);
});
