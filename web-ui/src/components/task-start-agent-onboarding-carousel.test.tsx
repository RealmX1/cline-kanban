import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	TASK_START_ONBOARDING_SLIDES,
	TaskStartAgentOnboardingCarousel,
} from "@/components/task-start-agent-onboarding-carousel";

describe("TaskStartAgentOnboardingCarousel", () => {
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

	it("renders a unique native brand SVG icon for every agent on the onboarding selection slide", async () => {
		const agentSlideIndex = TASK_START_ONBOARDING_SLIDES.findIndex((slide) => slide.kind === "agent-selection");
		expect(agentSlideIndex).toBeGreaterThanOrEqual(0);

		await act(async () => {
			root.render(
				<TaskStartAgentOnboardingCarousel
					open={true}
					selectedAgentId="antigravity"
					agents={[]}
					activeSlideIndex={agentSlideIndex}
				/>,
			);
		});

		const rows = Array.from(container.querySelectorAll<HTMLElement>('[role="button"]'));
		expect(rows.length).toBeGreaterThanOrEqual(8);

		const seenPaths = new Set<string>();
		for (const row of rows) {
			expect(row.querySelector("svg.lucide-bot")).toBeNull();
			const brandSvgs = Array.from(row.querySelectorAll("svg")).filter(
				(svg) => !(svg.getAttribute("class") ?? "").includes("lucide-"),
			);
			expect(brandSvgs).toHaveLength(1);
			const geometryKey = `${brandSvgs[0]?.getAttribute("viewBox") ?? ""}|${Array.from(
				brandSvgs[0]?.querySelectorAll("path") ?? [],
			)
				.map((path) => path.getAttribute("d") ?? "")
				.join("|")}`;
			expect(seenPaths.has(geometryKey)).toBe(false);
			seenPaths.add(geometryKey);
		}
	});
});
