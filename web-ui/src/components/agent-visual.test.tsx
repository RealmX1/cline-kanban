import { RUNTIME_AGENT_CATALOG } from "@runtime-agent-catalog";
import { runtimeAgentIdSchema } from "@runtime-contract";
import { Bot } from "lucide-react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { getAgentVisual } from "@/components/agent-visual";

function serializeSvgGeometryFingerprint(svg: SVGSVGElement): string {
	const viewBox = svg.getAttribute("viewBox")?.trim() ?? "";
	const primitives = Array.from(svg.querySelectorAll("path, circle, rect, polygon, ellipse, line, polyline")).map(
		(element) => {
			const tag = element.tagName.toLowerCase();
			const geometryAttrs = ["d", "cx", "cy", "r", "rx", "ry", "x", "y", "width", "height", "points", "fill-opacity"]
				.map((attr) => [attr, element.getAttribute(attr)] as const)
				.filter(([, value]) => value !== null)
				.map(([attr, value]) => `${attr}=${value?.replaceAll(/\s+/g, " ").trim()}`)
				.join(";");
			return `${tag}(${geometryAttrs})`;
		},
	);
	return `${viewBox}|${primitives.join("|")}`;
}

describe("agent-visual", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("maps every RuntimeAgentId (including retired cline) to a unique native brand SVG without fallback or duplicate geometry", async () => {
		const allAgentIds = runtimeAgentIdSchema.options;
		for (const catalogEntry of RUNTIME_AGENT_CATALOG) {
			expect(allAgentIds).toContain(catalogEntry.id);
		}
		expect(allAgentIds).toContain("cline");

		const seenIconRefs = new Map<unknown, string>();
		const seenGeometryFingerprints = new Map<string, string>();

		for (const agentId of allAgentIds) {
			const visual = getAgentVisual(agentId);
			expect(visual.Icon, `${agentId} must not fall back to Bot`).not.toBe(Bot);
			expect(
				seenIconRefs.has(visual.Icon),
				`${agentId} must not share icon component with ${seenIconRefs.get(visual.Icon)}`,
			).toBe(false);
			seenIconRefs.set(visual.Icon, agentId);

			const Icon = visual.Icon;
			await act(async () => {
				root.render(<Icon size={14} className={visual.className} />);
			});

			const svg = container.querySelector("svg");
			expect(svg, `${agentId} renders an <svg>`).not.toBeNull();
			expect(svg?.getAttribute("aria-hidden"), `${agentId} sets aria-hidden="true"`).toBe("true");
			expect(svg?.getAttribute("viewBox")?.trim().length, `${agentId} has viewBox`).toBeGreaterThan(0);
			expect(svg?.getAttribute("fill"), `${agentId} fills with currentColor`).toBe("currentColor");
			expect(svg?.getAttribute("class") ?? "", `${agentId} must not render a Lucide placeholder`).not.toContain(
				"lucide-",
			);
			const paths = Array.from(svg?.querySelectorAll("path") ?? []);
			expect(paths.length, `${agentId} has vector path geometry`).toBeGreaterThan(0);
			expect(
				paths.every((path) => (path.getAttribute("d")?.trim().length ?? 0) > 0),
				`${agentId} paths have non-empty d attribute`,
			).toBe(true);

			const fingerprint = serializeSvgGeometryFingerprint(svg!);
			expect(
				seenGeometryFingerprints.has(fingerprint),
				`${agentId} must not duplicate SVG geometry of ${seenGeometryFingerprints.get(fingerprint)}`,
			).toBe(false);
			seenGeometryFingerprints.set(fingerprint, agentId);
		}
	});

	it("preserves centered Kimi viewBox and official OpenCode inner translucent shadow path", async () => {
		const Kimi = getAgentVisual("kimi").Icon;
		await act(async () => {
			root.render(<Kimi size={14} />);
		});
		expect(container.querySelector("svg")?.getAttribute("viewBox")).toBe("2.4 -1 22 22");

		const OpenCode = getAgentVisual("opencode").Icon;
		await act(async () => {
			root.render(<OpenCode size={14} />);
		});
		const openCodePaths = Array.from(container.querySelectorAll("svg path"));
		expect(openCodePaths).toHaveLength(2);
		expect(openCodePaths.some((path) => path.getAttribute("fill-opacity") === "0.35")).toBe(true);
	});

	it("falls back to Bot for null, undefined, or unknown agent IDs", async () => {
		for (const unknownId of [null, undefined, "unknown-future-agent"]) {
			const visual = getAgentVisual(unknownId);
			expect(visual.Icon).toBe(Bot);

			const Icon = visual.Icon;
			await act(async () => {
				root.render(<Icon size={14} className={visual.className} />);
			});
			expect(container.querySelector("svg.lucide-bot")).not.toBeNull();
		}
	});
});
