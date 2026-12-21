import { contours } from "d3-contour";
import { forceCollide, forceLink, forceSimulation, forceX, forceY, type SimulationNodeDatum } from "d3-force";

export type Point = { x: number; y: number };
export type LayoutNode = { key: string; primary: string; secondary: string[] };
export type LayoutInput = {
	nodes: LayoutNode[];
	links: { source: string; target: string }[];
	previous?: TopicLayout;
	visible?: string[];
	filterOnly?: boolean;
	fixed?: Record<string, Point>;
};
export type TopicLayout = {
	points: Record<string, Point>;
	zones: Record<string, Point & { path: string }>;
	centers: Record<string, Point>;
	groups: Record<string, string>;
};
type Particle = Point & SimulationNodeDatum & { key: string };
const angle = 2.399963;
const scale = 0.55;

// 在局部栅格累加紧支撑核。相邻任务贡献相同的密度场，稀疏地方自然留白。
function contour(points: Point[], core: Point[]) {
	const r = 160;
	const step = Math.max(
		18,
		(Math.max(...points.map((p) => p.x)) - Math.min(...points.map((p) => p.x))) / 400,
		(Math.max(...points.map((p) => p.y)) - Math.min(...points.map((p) => p.y))) / 400,
	);
	const x0 = Math.min(...points.map((p) => p.x)) - r,
		y0 = Math.min(...points.map((p) => p.y)) - r;
	const width = Math.ceil((Math.max(...points.map((p) => p.x)) + r - x0) / step) + 1;
	const height = Math.ceil((Math.max(...points.map((p) => p.y)) + r - y0) / step) + 1;
	const field = new Float32Array(width * height);
	for (const point of points) {
		const x = (point.x - x0) / step,
			y = (point.y - y0) / step;
		for (let j = Math.max(0, Math.floor(y - 9)); j <= Math.min(height - 1, y + 9); j++) {
			for (let i = Math.max(0, Math.floor(x - 9)); i <= Math.min(width - 1, x + 9); i++) {
				const q = 1 - ((x - i) ** 2 + (y - j) ** 2) / (r / step) ** 2;
				if (q > 0) field[j * width + i] = (field[j * width + i] ?? 0) + q * q;
			}
		}
	}
	const rings = contours().size([width, height]).contour(Array.from(field), 0.16).coordinates.flat();
	const path = rings
		.map((ring) => {
			const coords = ring.map(([x = 0, y = 0]): [number, number] => [
				Math.round(x0 + (x - 0.5) * step),
				Math.round((y0 + (y - 0.5) * step) * scale),
			]);
			const first = coords[0];
			if (!first) return "";
			return (
				"M" +
				first.join(",") +
				coords
					.slice(0, -1)
					.map(([x, y], i) => {
						const [nx, ny] = coords[i + 1] ?? first;
						return `Q${x},${y} ${(x + nx) / 2},${(y + ny) / 2}`;
					})
					.join("") +
				"Z"
			);
		})
		.join("");
	const top = (core.length ? core : points).reduce((a, b) => (a.y < b.y ? a : b));
	return { path, x: top.x, y: top.y * scale - 51 };
}
export function computeLayout({ nodes, links, previous, fixed = {}, visible, filterOnly }: LayoutInput): TopicLayout {
	if (filterOnly && previous) return projectZones(previous, nodes, visible);
	const groups = new Map<string, LayoutNode[]>();
	for (const n of nodes)
		for (const id of [n.primary, ...n.secondary]) {
			const rows = groups.get(id) ?? [];
			rows.push(n);
			groups.set(id, rows);
		}
	const sets = [...groups].sort(([a, x], [b, y]) => y.length - x.length || a.localeCompare(b));
	const centers = sets.map(([key, rows], i) => {
		const old = previous?.centers[key];
		const cols = Math.ceil(Math.sqrt(sets.length));
		return {
			key,
			x: old?.x ?? ((i % cols) - (cols - 1) / 2) * 520,
			y: old?.y ?? (Math.floor(i / cols) - (Math.ceil(sets.length / cols) - 1) / 2) * 520,
			radius: Math.sqrt(rows.length) * 94 + 68,
		};
	});
	forceSimulation(centers)
		.force("spread", forceCollide<(typeof centers)[number]>((d) => d.radius).iterations(3))
		.force("x", forceX().strength(0.022))
		.force("y", forceY().strength(0.02))
		.stop()
		.tick(55);
	const centerById = Object.fromEntries(centers.map((c) => [c.key, { x: c.x, y: c.y }]));
	const ordinals = new Map<string, number>();
	const particles = nodes.map(({ key, primary, secondary }) => {
		const index = ordinals.get(primary) ?? 0;
		ordinals.set(primary, index + 1);
		const center = centerById[primary] ?? { x: 0, y: 0 };
		const target = secondary.reduce((p, id) => {
			const other = centerById[id] ?? center;
			return { x: p.x * 0.58 + other.x * 0.42, y: p.y * 0.58 + other.y * 0.42 };
		}, center);
		const old = previous?.groups[key] === JSON.stringify([primary, ...secondary]) ? previous.points[key] : undefined;
		const x = old?.x ?? target.x + Math.sqrt(index) * 94 * Math.cos(angle * index);
		const y = old ? old.y / scale : target.y + Math.sqrt(index) * 94 * Math.sin(angle * index);
		return {
			key,
			x,
			y,
			fx: fixed[key]?.x,
			fy: fixed[key] ? fixed[key].y / scale : undefined,
			target: old ? { x: x * 0.8 + target.x * 0.2, y: y * 0.8 + target.y * 0.2 } : target,
		};
	});
	const keys = new Set(nodes.map((n) => n.key));
	const edges = links.filter((e) => keys.has(e.source) && keys.has(e.target)).map((e) => ({ ...e }));
	forceSimulation(particles)
		.force("x", forceX<(typeof particles)[number]>((d) => d.target.x).strength(0.2))
		.force("y", forceY<(typeof particles)[number]>((d) => d.target.y).strength(0.2))
		.force(
			"link",
			forceLink<Particle, (typeof edges)[number]>(edges)
				.id((d) => d.key)
				.distance(185)
				.strength(0.018),
		)
		.force("collide", forceCollide(86).iterations(2))
		.stop()
		.tick(previous ? 25 : 55);
	return projectZones(
		{
			groups: Object.fromEntries(nodes.map((node) => [node.key, JSON.stringify([node.primary, ...node.secondary])])),
			centers: centerById,
			points: Object.fromEntries(particles.map((p) => [p.key, { x: p.x, y: p.y * scale }])),
			zones: {},
		},
		nodes,
		visible,
	);
}

export function projectZones(layout: TopicLayout, nodes: LayoutNode[], visible?: string[]) {
	const selected = visible ? new Set(visible) : null;
	const sets = new Map<string, LayoutNode[]>();
	for (const node of nodes) {
		if ((selected && !selected.has(node.key)) || !layout.points[node.key]) continue;
		for (const id of [node.primary, ...node.secondary]) {
			const rows = sets.get(id) ?? [];
			rows.push(node);
			sets.set(id, rows);
		}
	}
	const zones: TopicLayout["zones"] = {};
	for (const [id, rows] of sets) {
		const points = rows.map(({ key }) => {
			const p = layout.points[key] ?? { x: 0, y: 0 };
			return { x: p.x, y: p.y / scale };
		});
		zones[id] = contour(
			points,
			points.filter((_, i) => rows[i]?.primary === id),
		);
	}
	return { ...layout, zones };
}
